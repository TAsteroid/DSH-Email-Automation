"""OAuth 2.0 (PKCE loopback) and token lifecycle helpers for Mail Core.

Pure Python standard library implementation (no third-party dependencies)
supporting:

* **Google (Gmail)** — Desktop OAuth 2.0 with PKCE S256 over loopback
  ``http://127.0.0.1:<port>/oauth/callback`` and SASL ``XOAUTH2`` for IMAP/SMTP.
* **Microsoft (Exchange Online / M365 / Outlook.com)** — Entra ID v2.0 public
  client with PKCE S256 over loopback ``http://localhost:<port>/oauth/callback``
  and Microsoft Graph API scopes (``Mail.ReadWrite``, ``Mail.Send``).

Secrets (``accessToken``, ``refreshToken``, optional ``clientSecret``) are
packed as JSON and encrypted with Windows DPAPI through :mod:`mail_core.crypto`
so nothing secret is ever written in plaintext or included in error messages.
"""

from __future__ import annotations

import base64
import hashlib
import html as html_lib
import json
import secrets
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import nullcontext
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Iterable, Optional

from . import crypto
from .protocol import AUTH_EXPIRED, CREDENTIAL_MISSING, OAUTH_ERROR, MailCoreError

DEFAULT_HTTP_TIMEOUT = 20.0
DEFAULT_FLOW_TIMEOUT = 300.0
REFRESH_BUFFER_SECONDS = 120

OAUTH_PROVIDERS = ("google", "microsoft")

GOOGLE_SCOPES = (
    "https://mail.google.com/",
    "https://www.googleapis.com/auth/calendar",
    "openid",
    "email",
    "profile",
)

MICROSOFT_SCOPES = (
    "offline_access",
    "openid",
    "profile",
    "email",
    "User.Read",
    "Mail.ReadWrite",
    "Mail.Send",
    "Calendars.ReadWrite",
)

_EXPIRED_GRANT_CODES = frozenset(
    {
        "invalid_grant",
        "interaction_required",
        "consent_required",
        "login_required",
    }
)


class OAuthError(MailCoreError):
    """OAuth flow or token exchange/refresh failure."""

    def __init__(self, message: str, *, code: str = OAUTH_ERROR) -> None:
        super().__init__(code, message)


def _redact(text: str, secrets_to_hide: Iterable[str] = ()) -> str:
    cleaned = " ".join(str(text or "").split())
    for secret in secrets_to_hide:
        if secret and len(str(secret)) >= 4:
            cleaned = cleaned.replace(str(secret), "***")
    return cleaned


def _iso_from_epoch(epoch: float) -> str:
    return datetime.fromtimestamp(float(epoch), tz=timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ"
    )


def normalize_provider(provider: str) -> str:
    value = str(provider or "").strip().lower()
    if value in ("gmail", "google"):
        return "google"
    if value in ("microsoft", "exchange", "m365", "outlook", "office365"):
        return "microsoft"
    raise OAuthError(f"unsupported OAuth provider: {provider!r}")


def provider_endpoints(provider: str, tenant_id: str = "common") -> dict:
    """Return OAuth endpoints, default scopes, and loopback host for ``provider``."""
    canonical = normalize_provider(provider)
    if canonical == "google":
        return {
            "provider": "google",
            "authUrl": "https://accounts.google.com/o/oauth2/v2/auth",
            "tokenUrl": "https://oauth2.googleapis.com/token",
            "userinfoUrl": "https://openidconnect.googleapis.com/v1/userinfo",
            "scopes": list(GOOGLE_SCOPES),
            "loopbackHost": "127.0.0.1",
            "extraAuthParams": {
                "access_type": "offline",
                "prompt": "select_account consent",
            },
        }
    tenant = str(tenant_id or "").strip() or "common"
    # Keep tenant path-safe (GUID, domain name, common, organizations, consumers).
    if any(ch in tenant for ch in ("/", "\\", "?", "#", " ")):
        raise OAuthError(f"invalid Microsoft tenantId: {tenant!r}")
    return {
        "provider": "microsoft",
        "authUrl": f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize",
        "tokenUrl": f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token",
        "userinfoUrl": (
            "https://graph.microsoft.com/v1.0/me"
            "?$select=mail,userPrincipalName,displayName"
        ),
        "scopes": list(MICROSOFT_SCOPES),
        "loopbackHost": "localhost",
        "extraAuthParams": {
            "response_mode": "query",
            "prompt": "select_account",
        },
    }


# -- PKCE & SASL XOAUTH2 --------------------------------------------------


def generate_code_verifier() -> str:
    """Generate an RFC 7636 PKCE code_verifier (43..128 URL-safe chars)."""
    return secrets.token_urlsafe(48)


def compute_code_challenge(verifier: str) -> str:
    """Return ``BASE64URL(SHA256(verifier))`` with trailing ``=`` stripped."""
    digest = hashlib.sha256(str(verifier).encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def build_xoauth2_string(username: str, access_token: str) -> str:
    """Format the RFC 7628 / Google SASL XOAUTH2 initial client response."""
    return f"user={username}\x01auth=Bearer {access_token}\x01\x01"


# -- DPAPI token bundle serialization -------------------------------------


def encode_token_bundle(bundle: dict) -> str:
    """Serialize an OAuth token bundle to compact JSON for DPAPI encryption."""
    payload = {
        "accessToken": str(bundle.get("accessToken") or ""),
        "refreshToken": str(bundle.get("refreshToken") or ""),
        "expiresAt": float(bundle.get("expiresAt") or 0),
        "tokenType": str(bundle.get("tokenType") or "Bearer"),
    }
    client_secret = str(bundle.get("clientSecret") or "")
    if client_secret:
        payload["clientSecret"] = client_secret
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def decode_token_bundle(raw: str) -> dict:
    """Parse a decrypted OAuth token bundle JSON string."""
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        raise OAuthError(
            "stored OAuth credential is malformed", code=CREDENTIAL_MISSING
        ) from None
    if not isinstance(parsed, dict):
        raise OAuthError(
            "stored OAuth credential must be a JSON object", code=CREDENTIAL_MISSING
        )
    return {
        "accessToken": str(parsed.get("accessToken") or ""),
        "refreshToken": str(parsed.get("refreshToken") or ""),
        "expiresAt": float(parsed.get("expiresAt") or 0),
        "tokenType": str(parsed.get("tokenType") or "Bearer"),
        "clientSecret": str(parsed.get("clientSecret") or ""),
    }


def encrypt_token_bundle(bundle: dict) -> str:
    return crypto.encrypt_password(encode_token_bundle(bundle))


def decrypt_token_bundle(blob: str) -> dict:
    return decode_token_bundle(crypto.decrypt_password(blob))


# -- HTTP helpers ---------------------------------------------------------

HttpOpener = Callable[[str, Optional[bytes], dict[str, str], float], tuple[int, bytes]]


def default_http_opener(
    url: str,
    data: Optional[bytes],
    headers: dict[str, str],
    timeout: float = DEFAULT_HTTP_TIMEOUT,
) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=data, headers=headers)
    context = ssl.create_default_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=context) as resp:
            return int(resp.status), resp.read()
    except urllib.error.HTTPError as exc:
        body = b""
        try:
            body = exc.read()
        except Exception:
            pass
        return int(exc.code), body
    except (urllib.error.URLError, OSError, ssl.SSLError, TimeoutError) as exc:
        raise OAuthError(f"OAuth network error: {type(exc).__name__}: {exc}") from None


def _parse_oauth_error(
    status: int, body: bytes, secrets_to_hide: Iterable[str] = ()
) -> OAuthError:
    err_code = ""
    description = ""
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
        if isinstance(parsed, dict):
            err_code = str(parsed.get("error") or "").strip()
            description = str(
                parsed.get("error_description")
                or (parsed.get("error") if isinstance(parsed.get("error"), dict) else "")
                or ""
            ).strip()
            if isinstance(parsed.get("error"), dict):
                err_code = str(parsed["error"].get("code") or "")
                description = str(parsed["error"].get("message") or "")
    except ValueError:
        description = body.decode("utf-8", "replace").strip()[:300]

    code = AUTH_EXPIRED if err_code in _EXPIRED_GRANT_CODES else OAUTH_ERROR
    detail = f"{err_code}: {description}" if err_code and description else (description or err_code or f"HTTP {status}")
    return OAuthError(_redact(detail, secrets_to_hide), code=code)


def _post_form(
    url: str,
    form: dict[str, str],
    *,
    http_opener: Optional[HttpOpener] = None,
    timeout: float = DEFAULT_HTTP_TIMEOUT,
    secrets_to_hide: Iterable[str] = (),
) -> dict:
    opener = http_opener or default_http_opener
    encoded = urllib.parse.urlencode(form).encode("utf-8")
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    }
    status, body = opener(url, encoded, headers, timeout)
    if status < 200 or status >= 300:
        raise _parse_oauth_error(status, body, secrets_to_hide)
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        raise OAuthError("OAuth token endpoint returned invalid JSON") from None
    if not isinstance(parsed, dict):
        raise OAuthError("OAuth token endpoint returned unexpected payload")
    return parsed


def _get_json(
    url: str,
    access_token: str,
    *,
    http_opener: Optional[HttpOpener] = None,
    timeout: float = DEFAULT_HTTP_TIMEOUT,
) -> dict:
    opener = http_opener or default_http_opener
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
    }
    status, body = opener(url, None, headers, timeout)
    if status < 200 or status >= 300:
        raise _parse_oauth_error(status, body, secrets_to_hide=(access_token,))
    try:
        parsed = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        raise OAuthError("OAuth profile endpoint returned invalid JSON") from None
    if not isinstance(parsed, dict):
        raise OAuthError("OAuth profile endpoint returned unexpected payload")
    return parsed


# -- Token exchange, refresh, and user profile ----------------------------


def exchange_authorization_code(
    provider: str,
    *,
    client_id: str,
    code: str,
    code_verifier: str,
    redirect_uri: str,
    client_secret: str = "",
    tenant_id: str = "common",
    http_opener: Optional[HttpOpener] = None,
    now_fn: Callable[[], float] = time.time,
) -> dict:
    """Exchange an authorization code + PKCE verifier for OAuth tokens."""
    endpoints = provider_endpoints(provider, tenant_id)
    form = {
        "grant_type": "authorization_code",
        "client_id": client_id,
        "code": code,
        "redirect_uri": redirect_uri,
        "code_verifier": code_verifier,
    }
    if client_secret:
        form["client_secret"] = client_secret
    if endpoints["provider"] == "microsoft":
        form["scope"] = " ".join(endpoints["scopes"])

    payload = _post_form(
        endpoints["tokenUrl"],
        form,
        http_opener=http_opener,
        secrets_to_hide=(code, code_verifier, client_secret),
    )
    access_token = str(payload.get("access_token") or "").strip()
    if not access_token:
        raise OAuthError("OAuth token response missing access_token")
    expires_in = int(payload.get("expires_in") or 3600)
    expires_at = float(now_fn()) + max(expires_in, 60)
    return {
        "accessToken": access_token,
        "refreshToken": str(payload.get("refresh_token") or "").strip(),
        "expiresAt": expires_at,
        "tokenType": str(payload.get("token_type") or "Bearer").strip() or "Bearer",
        "clientSecret": client_secret,
        "scope": str(payload.get("scope") or "").strip(),
    }


def refresh_access_token(
    provider: str,
    *,
    client_id: str,
    refresh_token: str,
    client_secret: str = "",
    tenant_id: str = "common",
    scopes: Optional[Iterable[str]] = None,
    http_opener: Optional[HttpOpener] = None,
    now_fn: Callable[[], float] = time.time,
) -> dict:
    """Refresh an expired/expiring OAuth access token using ``refresh_token``."""
    if not refresh_token:
        raise OAuthError(
            "OAuth refresh token is missing; please re-authorize the account",
            code=AUTH_EXPIRED,
        )
    endpoints = provider_endpoints(provider, tenant_id)
    form = {
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": refresh_token,
    }
    if client_secret:
        form["client_secret"] = client_secret
    if endpoints["provider"] == "microsoft":
        scope_list = list(scopes) if scopes else endpoints["scopes"]
        form["scope"] = " ".join(scope_list)

    payload = _post_form(
        endpoints["tokenUrl"],
        form,
        http_opener=http_opener,
        secrets_to_hide=(refresh_token, client_secret),
    )
    access_token = str(payload.get("access_token") or "").strip()
    if not access_token:
        raise OAuthError("OAuth refresh response missing access_token")
    expires_in = int(payload.get("expires_in") or 3600)
    expires_at = float(now_fn()) + max(expires_in, 60)
    rotated_refresh = str(payload.get("refresh_token") or "").strip()
    return {
        "accessToken": access_token,
        "refreshToken": rotated_refresh or refresh_token,
        "expiresAt": expires_at,
        "tokenType": str(payload.get("token_type") or "Bearer").strip() or "Bearer",
        "clientSecret": client_secret,
    }


def fetch_user_profile(
    provider: str,
    access_token: str,
    *,
    tenant_id: str = "common",
    http_opener: Optional[HttpOpener] = None,
) -> dict:
    """Fetch the authorized user's primary email address and display name."""
    endpoints = provider_endpoints(provider, tenant_id)
    data = _get_json(endpoints["userinfoUrl"], access_token, http_opener=http_opener)
    if endpoints["provider"] == "google":
        email = str(data.get("email") or "").strip()
        display_name = str(data.get("name") or "").strip()
    else:
        email = str(
            data.get("mail") or data.get("userPrincipalName") or ""
        ).strip()
        display_name = str(data.get("displayName") or "").strip()
    return {"email": email, "displayName": display_name}


def _lock_ctx(lock: Any):
    return lock if lock is not None else nullcontext()


def ensure_fresh_access_token(
    store: Any,
    account: dict,
    *,
    refresh_lock: Optional[threading.Lock] = None,
    db_lock: Any = None,
    force_refresh: bool = False,
    http_opener: Optional[HttpOpener] = None,
    now_fn: Callable[[], float] = time.time,
) -> str:
    """Return a valid OAuth2 access token for ``account``, refreshing if needed.

    Uses double-checked locking via ``refresh_lock`` so concurrent folder syncs
    or IDLE workers share one refresh round-trip instead of racing, while
    ``db_lock`` serialises short SQLite reads/writes without ever being held
    across network I/O.
    """
    account_id = str(account["id"])

    def _read_bundle() -> dict:
        with _lock_ctx(db_lock):
            blob = store.get_credential(account_id)
        if not blob:
            raise MailCoreError(
                CREDENTIAL_MISSING, "no OAuth credential stored for this account"
            )
        try:
            return decrypt_token_bundle(blob)
        except MailCoreError:
            raise
        except Exception:
            raise MailCoreError(
                CREDENTIAL_MISSING, "stored OAuth credential could not be decrypted"
            ) from None

    bundle = _read_bundle()
    now = float(now_fn())
    if (
        not force_refresh
        and bundle["accessToken"]
        and bundle["expiresAt"] - now >= REFRESH_BUFFER_SECONDS
    ):
        return bundle["accessToken"]

    lock = refresh_lock or threading.Lock()
    with lock:
        bundle = _read_bundle()
        now = float(now_fn())
        if (
            not force_refresh
            and bundle["accessToken"]
            and bundle["expiresAt"] - now >= REFRESH_BUFFER_SECONDS
        ):
            return bundle["accessToken"]

        oauth_cfg = dict(account.get("oauthConfig") or {})
        provider = normalize_provider(
            oauth_cfg.get("provider") or account.get("provider") or ""
        )
        client_id = str(oauth_cfg.get("clientId") or "").strip()
        if not client_id:
            raise OAuthError(
                "OAuth clientId is missing on this account; please re-authorize",
                code=AUTH_EXPIRED,
            )
        tenant_id = str(oauth_cfg.get("tenantId") or "common").strip() or "common"
        scopes = oauth_cfg.get("scopes") or None

        refreshed = refresh_access_token(
            provider,
            client_id=client_id,
            refresh_token=bundle["refreshToken"],
            client_secret=bundle.get("clientSecret") or "",
            tenant_id=tenant_id,
            scopes=scopes,
            http_opener=http_opener,
            now_fn=now_fn,
        )
        new_blob = encrypt_token_bundle(refreshed)
        oauth_cfg["expiresAt"] = _iso_from_epoch(refreshed["expiresAt"])
        with _lock_ctx(db_lock):
            store.set_credential(account_id, new_blob)
            store.update_account_oauth_config(account_id, oauth_cfg)
        return refreshed["accessToken"]


# -- RFC 8252 loopback PKCE flow manager ----------------------------------

_SUCCESS_HTML = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DSH Mail — 授权成功</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e8eaed;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1b1f27;border:1px solid #2e3440;border-radius:14px;padding:28px 32px;max-width:440px;text-align:center}
h2{margin:0 0 10px;font-size:18px;color:#81c995}p{margin:0;color:#9aa0a6;font-size:14px;line-height:1.6}</style></head>
<body><div class="card"><h2>授权成功 / Authorization Complete</h2>
<p>账号 <strong>%s</strong> 已完成授权，您可以关闭此标签页并返回 DSH。</p></div></body></html>
"""

_ERROR_HTML = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DSH Mail — 授权失败</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e8eaed;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1b1f27;border:1px solid #4a2828;border-radius:14px;padding:28px 32px;max-width:460px;text-align:center}
h2{margin:0 0 10px;font-size:18px;color:#f28b82}p{margin:0;color:#9aa0a6;font-size:14px;line-height:1.6;word-break:break-word}</style></head>
<body><div class="card"><h2>授权未完成 / Authorization Failed</h2>
<p>%s</p></div></body></html>
"""


class _OAuthFlow:
    def __init__(
        self,
        *,
        flow_id: str,
        provider: str,
        state: str,
        code_verifier: str,
        client_id: str,
        client_secret: str,
        tenant_id: str,
        scopes: list[str],
        redirect_uri: str,
        auth_url: str,
        expires_at: float,
        account_id: Optional[str],
        server: ThreadingHTTPServer,
    ) -> None:
        self.flow_id = flow_id
        self.provider = provider
        self.state = state
        self.code_verifier = code_verifier
        self.client_id = client_id
        self.client_secret = client_secret
        self.tenant_id = tenant_id
        self.scopes = scopes
        self.redirect_uri = redirect_uri
        self.auth_url = auth_url
        self.expires_at = expires_at
        self.account_id = account_id
        self.server = server
        self.status = "pending"  # pending | completed | error | cancelled
        self.error = ""
        self.result: dict = {}
        self.done_event = threading.Event()
        self.thread: Optional[threading.Thread] = None
        self.timer: Optional[threading.Timer] = None

    def public_status(self) -> dict:
        payload = {
            "flowId": self.flow_id,
            "provider": self.provider,
            "status": self.status,
            "authUrl": self.auth_url,
            "redirectUri": self.redirect_uri,
            "expiresAt": _iso_from_epoch(self.expires_at),
        }
        if self.error:
            payload["error"] = self.error
        if self.result:
            payload["result"] = dict(self.result)
        return payload


class OAuthFlowManager:
    """Manages short-lived local loopback HTTP servers for PKCE browser auth."""

    def __init__(
        self,
        *,
        http_opener: Optional[HttpOpener] = None,
        now_fn: Callable[[], float] = time.time,
    ) -> None:
        self._http_opener = http_opener
        self._now_fn = now_fn
        self._lock = threading.Lock()
        self._flows: dict[str, _OAuthFlow] = {}

    def start_flow(
        self,
        provider: str,
        *,
        client_id: str,
        client_secret: str = "",
        tenant_id: str = "common",
        account_id: Optional[str] = None,
        login_hint: str = "",
        timeout_seconds: float = DEFAULT_FLOW_TIMEOUT,
        on_complete: Optional[Callable[[dict], dict]] = None,
    ) -> dict:
        canonical = normalize_provider(provider)
        clean_client_id = str(client_id or "").strip()
        if not clean_client_id:
            raise OAuthError("clientId is required to start OAuth authorization")
        endpoints = provider_endpoints(canonical, tenant_id)
        flow_id = f"oauth_{uuid.uuid4().hex[:16]}"
        state = secrets.token_urlsafe(24)
        verifier = generate_code_verifier()
        challenge = compute_code_challenge(verifier)

        manager = self
        flow_holder: dict[str, _OAuthFlow] = {}

        class CallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, _format: str, *_args: Any) -> None:  # pragma: no cover
                return

            def do_GET(self) -> None:  # noqa: N802
                flow = flow_holder.get("flow")
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path != "/oauth/callback":
                    self.send_response(404)
                    self.end_headers()
                    return
                if flow is None:
                    self.send_response(500)
                    self.end_headers()
                    return
                qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
                recv_state = (qs.get("state") or [""])[0]
                if not recv_state or not secrets.compare_digest(recv_state, flow.state):
                    self._send_html(400, _ERROR_HTML % html_lib.escape("Invalid OAuth state (CSRF check failed)."))
                    return

                err = (qs.get("error") or [""])[0]
                if err:
                    desc = (qs.get("error_description") or [""])[0]
                    msg = f"{err}: {desc}" if desc else err
                    manager._finish_flow(flow, status="error", error=msg)
                    self._send_html(400, _ERROR_HTML % html_lib.escape(msg))
                    return

                code = (qs.get("code") or [""])[0]
                if not code:
                    msg = "Missing authorization code in callback"
                    manager._finish_flow(flow, status="error", error=msg)
                    self._send_html(400, _ERROR_HTML % html_lib.escape(msg))
                    return

                try:
                    tokens = exchange_authorization_code(
                        flow.provider,
                        client_id=flow.client_id,
                        code=code,
                        code_verifier=flow.code_verifier,
                        redirect_uri=flow.redirect_uri,
                        client_secret=flow.client_secret,
                        tenant_id=flow.tenant_id,
                        http_opener=manager._http_opener,
                        now_fn=manager._now_fn,
                    )
                    profile = fetch_user_profile(
                        flow.provider,
                        tokens["accessToken"],
                        tenant_id=flow.tenant_id,
                        http_opener=manager._http_opener,
                    )
                    oauth_config = {
                        "provider": flow.provider,
                        "clientId": flow.client_id,
                        "tenantId": flow.tenant_id if flow.provider == "microsoft" else "",
                        "scopes": list(flow.scopes),
                        "expiresAt": _iso_from_epoch(tokens["expiresAt"]),
                    }
                    completed_payload = {
                        "provider": flow.provider,
                        "accountId": flow.account_id,
                        "email": profile.get("email") or "",
                        "displayName": profile.get("displayName") or "",
                        "tokens": tokens,
                        "oauthConfig": oauth_config,
                    }
                    public_result = (
                        on_complete(completed_payload)
                        if on_complete is not None
                        else {
                            "accountId": flow.account_id or "",
                            "address": completed_payload["email"],
                            "displayName": completed_payload["displayName"],
                        }
                    )
                    manager._finish_flow(
                        flow, status="completed", result=public_result
                    )
                    label = html_lib.escape(
                        public_result.get("address")
                        or completed_payload["email"]
                        or flow.provider
                    )
                    self._send_html(200, _SUCCESS_HTML % label)
                except Exception as exc:
                    msg = _redact(
                        str(exc),
                        (flow.client_secret, flow.code_verifier, code),
                    )
                    manager._finish_flow(flow, status="error", error=msg)
                    self._send_html(500, _ERROR_HTML % html_lib.escape(msg))

            def _send_html(self, status_code: int, body: str) -> None:
                raw = body.encode("utf-8")
                self.send_response(status_code)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(raw)

        server = ThreadingHTTPServer(("127.0.0.1", 0), CallbackHandler)
        server.daemon_threads = True
        port = int(server.server_address[1])
        redirect_uri = f"http://{endpoints['loopbackHost']}:{port}/oauth/callback"

        auth_params = {
            "client_id": clean_client_id,
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": " ".join(endpoints["scopes"]),
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            **endpoints["extraAuthParams"],
        }
        if login_hint and str(login_hint).strip():
            auth_params["login_hint"] = str(login_hint).strip()
        auth_url = f"{endpoints['authUrl']}?{urllib.parse.urlencode(auth_params)}"

        expires_at = float(self._now_fn()) + max(float(timeout_seconds), 10.0)
        flow = _OAuthFlow(
            flow_id=flow_id,
            provider=canonical,
            state=state,
            code_verifier=verifier,
            client_id=clean_client_id,
            client_secret=str(client_secret or "").strip(),
            tenant_id=str(tenant_id or "common").strip() or "common",
            scopes=list(endpoints["scopes"]),
            redirect_uri=redirect_uri,
            auth_url=auth_url,
            expires_at=expires_at,
            account_id=account_id,
            server=server,
        )
        flow_holder["flow"] = flow

        def _serve() -> None:
            try:
                server.serve_forever(poll_interval=0.1)
            except Exception:
                pass
            finally:
                try:
                    server.server_close()
                except Exception:
                    pass

        def _on_timeout() -> None:
            self._finish_flow(flow, status="error", error="OAuth authorization timed out")

        flow.thread = threading.Thread(target=_serve, daemon=True)
        flow.timer = threading.Timer(max(float(timeout_seconds), 10.0), _on_timeout)
        flow.timer.daemon = True

        with self._lock:
            self._flows[flow_id] = flow

        flow.thread.start()
        flow.timer.start()
        return flow.public_status()

    def _finish_flow(
        self,
        flow: _OAuthFlow,
        *,
        status: str,
        error: str = "",
        result: Optional[dict] = None,
    ) -> None:
        with self._lock:
            if flow.status != "pending":
                return
            flow.status = status
            flow.error = error
            if result is not None:
                flow.result = dict(result)
            timer = flow.timer
            flow.timer = None
        if timer is not None:
            timer.cancel()
        flow.done_event.set()
        threading.Thread(target=self._shutdown_server, args=(flow.server,), daemon=True).start()

    @staticmethod
    def _shutdown_server(server: ThreadingHTTPServer) -> None:
        try:
            server.shutdown()
        except Exception:
            pass
        try:
            server.server_close()
        except Exception:
            pass

    def get_status(self, flow_id: str) -> Optional[dict]:
        with self._lock:
            flow = self._flows.get(flow_id)
            return flow.public_status() if flow is not None else None

    def cancel_flow(self, flow_id: str) -> bool:
        with self._lock:
            flow = self._flows.get(flow_id)
        if flow is None:
            return False
        self._finish_flow(flow, status="cancelled")
        return True

    def shutdown(self) -> None:
        with self._lock:
            flows = list(self._flows.values())
        for flow in flows:
            self._finish_flow(flow, status="cancelled")
