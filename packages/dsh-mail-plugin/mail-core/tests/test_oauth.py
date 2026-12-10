"""Tests for OAuth 2.0 PKCE loopback, token refresh, and Schema v19 metadata."""

from __future__ import annotations

import json
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from mail_core import oauth
from mail_core.protocol import AUTH_EXPIRED, MailCoreError
from mail_core.store import SCHEMA_VERSION, Store
from tests.support import install_test_crypto, workspace_temporary_directory


class OAuthCoreTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.store = Store(Path(self._tmp.name) / "mail.db")
        self.addCleanup(self.store.close)

    def test_pkce_s256_and_xoauth2_formatting(self):
        # RFC 7636 Appendix B test vector
        verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        self.assertEqual(oauth.compute_code_challenge(verifier), expected)
        gen = oauth.generate_code_verifier()
        self.assertGreaterEqual(len(gen), 43)
        self.assertLessEqual(len(gen), 128)
        self.assertEqual(
            oauth.build_xoauth2_string("alice@gmail.com", "ya29.tok"),
            "user=alice@gmail.com\x01auth=Bearer ya29.tok\x01\x01",
        )

    def test_provider_endpoints_and_tenant_validation(self):
        g = oauth.provider_endpoints("gmail")
        self.assertEqual(g["provider"], "google")
        self.assertEqual(g["loopbackHost"], "127.0.0.1")
        self.assertIn("https://mail.google.com/", g["scopes"])

        ms = oauth.provider_endpoints("microsoft", tenant_id="contoso.onmicrosoft.com")
        self.assertEqual(ms["provider"], "microsoft")
        self.assertEqual(ms["loopbackHost"], "localhost")
        self.assertIn("contoso.onmicrosoft.com", ms["authUrl"])
        self.assertIn("Mail.ReadWrite", ms["scopes"])
        self.assertIn("Mail.Send", ms["scopes"])

        with self.assertRaises(MailCoreError):
            oauth.provider_endpoints("microsoft", tenant_id="bad/tenant")

    def test_schema_v20_account_folder_message_and_sync_state(self):
        self.assertEqual(self.store.schema_version, SCHEMA_VERSION)
        self.assertEqual(SCHEMA_VERSION, 20)

        # Secrets passed in oauth_config must be stripped from plaintext column.
        self.store.add_account(
            account_id="acc_ms",
            address="bob@contoso.com",
            display_name="Bob",
            protocol="graph",
            provider="microsoft",
            auth_type="oauth2",
            oauth_config={
                "provider": "microsoft",
                "clientId": "client-123",
                "tenantId": "common",
                "accessToken": "SHOULD_NOT_BE_STORED_HERE",
                "refreshToken": "SHOULD_NOT_BE_STORED_HERE",
            },
            imap_host="",
            imap_port=0,
            imap_security="ssl",
            username="bob@contoso.com",
            password_blob=oauth.encrypt_token_bundle(
                {
                    "accessToken": "at_1",
                    "refreshToken": "rt_1",
                    "expiresAt": 2000000000.0,
                }
            ),
        )
        account = self.store.get_account("acc_ms")
        self.assertIsNotNone(account)
        self.assertEqual(account["provider"], "microsoft")
        self.assertEqual(account["authType"], "oauth2")
        self.assertEqual(account["oauthConfig"]["clientId"], "client-123")
        self.assertNotIn("accessToken", account["oauthConfig"])
        self.assertNotIn("refreshToken", account["oauthConfig"])

        # Folders: IMAP omits remoteId when empty, Graph preserves remoteId when set.
        self.store.replace_folders(
            "acc_ms",
            [
                {"name": "INBOX", "delimiter": "/", "flags": [], "remoteId": "AAMkInbox"},
                {"name": "Sent Items", "delimiter": "/", "flags": ["\\Sent"], "remoteId": "AAMkSent"},
            ],
        )
        folders = self.store.list_folders("acc_ms")
        self.assertEqual(folders[0]["remoteId"], "AAMkInbox")
        self.assertEqual(folders[1]["flags"], ["\\Sent"])

        # Messages: remote_id lookup & delete.
        inserted = self.store.insert_message(
            account_id="acc_ms",
            folder="INBOX",
            uidvalidity=0,
            uid=1001,
            message_id="<m1@contoso.com>",
            subject="Hello Graph",
            remote_id="AAMkMsg1",
        )
        self.assertTrue(inserted)
        msg = self.store.get_message_by_remote_id("acc_ms", "AAMkMsg1")
        self.assertIsNotNone(msg)
        self.assertEqual(msg["remoteId"], "AAMkMsg1")
        self.assertEqual(
            self.store.get_message_remote_ids([msg["id"]]),
            {msg["id"]: "AAMkMsg1"},
        )
        self.assertTrue(self.store.delete_message_by_remote_id("acc_ms", "AAMkMsg1"))
        self.assertIsNone(self.store.get_message_by_remote_id("acc_ms", "AAMkMsg1"))

        # Sync state delta_token preservation when omitted, and update when set.
        self.store.set_sync_state("acc_ms", "INBOX", delta_token="https://graph/delta?1")
        self.assertEqual(
            self.store.get_sync_state("acc_ms", "INBOX")["deltaToken"],
            "https://graph/delta?1",
        )
        self.store.set_sync_state("acc_ms", "INBOX", status="error", error="net")
        self.assertEqual(
            self.store.get_sync_state("acc_ms", "INBOX")["deltaToken"],
            "https://graph/delta?1",
        )

    def test_ensure_fresh_access_token_caches_refreshes_and_serializes(self):
        now_box = [1_700_000_000.0]
        refresh_calls = []

        def fake_opener(url, data, headers, timeout):
            form = urllib.parse.parse_qs((data or b"").decode("utf-8"))
            refresh_calls.append((url, form))
            time.sleep(0.05)
            return (
                200,
                json.dumps(
                    {
                        "access_token": f"fresh_tok_{len(refresh_calls)}",
                        "expires_in": 3600,
                        "token_type": "Bearer",
                    }
                ).encode("utf-8"),
            )

        self.store.add_account(
            account_id="acc_g",
            address="alice@gmail.com",
            protocol="imap",
            provider="gmail",
            auth_type="oauth2",
            oauth_config={"provider": "google", "clientId": "gid-1"},
            imap_host="imap.gmail.com",
            imap_port=993,
            imap_security="ssl",
            username="alice@gmail.com",
            password_blob=oauth.encrypt_token_bundle(
                {
                    "accessToken": "initial_tok",
                    "refreshToken": "keep_this_rt",
                    "expiresAt": now_box[0] + 600,
                    "clientSecret": "gsecret-xyz",
                }
            ),
        )
        account = self.store.get_account("acc_g")
        lock = threading.Lock()
        db_lock = threading.RLock()

        # 1) Valid token -> returns cached without HTTP call.
        tok = oauth.ensure_fresh_access_token(
            self.store,
            account,
            refresh_lock=lock,
            db_lock=db_lock,
            http_opener=fake_opener,
            now_fn=lambda: now_box[0],
        )
        self.assertEqual(tok, "initial_tok")
        self.assertEqual(len(refresh_calls), 0)

        # 2) Move clock into 120s refresh buffer -> concurrent callers share ONE refresh.
        now_box[0] += 520
        results: list[str] = []

        def worker():
            results.append(
                oauth.ensure_fresh_access_token(
                    self.store,
                    account,
                    refresh_lock=lock,
                    db_lock=db_lock,
                    http_opener=fake_opener,
                    now_fn=lambda: now_box[0],
                )
            )

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(len(refresh_calls), 1)
        self.assertEqual(results, ["fresh_tok_1"] * 4)
        # Verify refreshToken and clientSecret were preserved in DPAPI bundle.
        stored_bundle = oauth.decrypt_token_bundle(self.store.get_credential("acc_g"))
        self.assertEqual(stored_bundle["refreshToken"], "keep_this_rt")
        self.assertEqual(stored_bundle["clientSecret"], "gsecret-xyz")
        self.assertEqual(stored_bundle["accessToken"], "fresh_tok_1")
        self.assertTrue(self.store.get_account("acc_g")["oauthConfig"].get("expiresAt"))

    def test_refresh_invalid_grant_maps_to_auth_expired_and_redacts_secrets(self):
        def failing_opener(url, data, headers, timeout):
            return (
                400,
                json.dumps(
                    {
                        "error": "invalid_grant",
                        "error_description": "Token expired for refresh_secret_999",
                    }
                ).encode("utf-8"),
            )

        with self.assertRaises(MailCoreError) as ctx:
            oauth.refresh_access_token(
                "google",
                client_id="gid-1",
                refresh_token="refresh_secret_999",
                client_secret="csec_777",
                http_opener=failing_opener,
            )
        self.assertEqual(ctx.exception.code, AUTH_EXPIRED)
        self.assertNotIn("refresh_secret_999", ctx.exception.message)

    def test_loopback_pkce_flow_end_to_end_and_csrf_protection(self):
        seen_token_forms = []

        def fake_opener(url, data, headers, timeout):
            if "oauth2.googleapis.com/token" in url:
                form = urllib.parse.parse_qs((data or b"").decode("utf-8"))
                seen_token_forms.append(form)
                return (
                    200,
                    json.dumps(
                        {
                            "access_token": "ya29.loopback_ok",
                            "refresh_token": "1//refresh_ok",
                            "expires_in": 3600,
                            "token_type": "Bearer",
                        }
                    ).encode("utf-8"),
                )
            if "userinfo" in url:
                return (
                    200,
                    json.dumps({"email": "alice@gmail.com", "name": "Alice Gmail"}).encode("utf-8"),
                )
            return 404, b"{}"

        completed = []
        manager = oauth.OAuthFlowManager(http_opener=fake_opener)
        self.addCleanup(manager.shutdown)

        started = manager.start_flow(
            "google",
            client_id="gid-demo",
            client_secret="gsec-demo",
            timeout_seconds=30,
            on_complete=lambda payload: (
                completed.append(payload),
                {"accountId": "acc_new", "address": payload["email"], "displayName": payload["displayName"]},
            )[1],
        )
        self.assertEqual(started["status"], "pending")
        parsed_auth = urllib.parse.urlsplit(started["authUrl"])
        auth_qs = urllib.parse.parse_qs(parsed_auth.query)
        state = auth_qs["state"][0]
        self.assertEqual(auth_qs["code_challenge_method"][0], "S256")

        # 1) Wrong state must be rejected with HTTP 400 and leave flow pending.
        bad_url = f"{started['redirectUri']}?code=abc&state=wrong_state"
        with self.assertRaises(urllib.error.HTTPError) as http_err:
            urllib.request.urlopen(bad_url, timeout=5)
        self.assertEqual(http_err.exception.code, 400)
        self.assertEqual(manager.get_status(started["flowId"])["status"], "pending")

        # 2) Valid state + code completes flow and exchanges PKCE verifier.
        good_url = f"{started['redirectUri']}?code=auth_code_42&state={urllib.parse.quote(state)}"
        with urllib.request.urlopen(good_url, timeout=5) as resp:
            self.assertEqual(resp.status, 200)
            html_body = resp.read().decode("utf-8")
            self.assertIn("alice@gmail.com", html_body)

        status = manager.get_status(started["flowId"])
        self.assertEqual(status["status"], "completed")
        self.assertEqual(status["result"]["address"], "alice@gmail.com")
        # Public status never leaks tokens or client_secret.
        serialized = json.dumps(status)
        self.assertNotIn("ya29.loopback_ok", serialized)
        self.assertNotIn("1//refresh_ok", serialized)
        self.assertNotIn("gsec-demo", serialized)
        self.assertEqual(len(seen_token_forms), 1)
        verifier_sent = seen_token_forms[0]["code_verifier"][0]
        self.assertEqual(
            oauth.compute_code_challenge(verifier_sent), auth_qs["code_challenge"][0]
        )


if __name__ == "__main__":
    unittest.main()
