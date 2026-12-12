"""Pure-stdlib CalDAV (RFC 4791 / WebDAV RFC 4918) HTTP/XML client.

Uses only Python standard-library modules (``http.client``, ``ssl``,
``urllib.parse``, ``xml.etree.ElementTree``) so Mail Core remains zero-dep.

Supports:
- Service discovery (``/.well-known/caldav`` -> ``current-user-principal`` ->
  ``calendar-home-set`` -> VEVENT calendar collections)
- HTTP Basic Auth and RFC 2617/7616 Digest Auth fallback
- CTag change detection, ``REPORT calendar-query`` ETag listing, and batched
  ``REPORT calendar-multiget``
- Conditional ``PUT`` (``If-None-Match: *`` / ``If-Match: <etag>``) and
  ``DELETE`` with explicit ``412 Precondition Failed`` conflict reporting
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import os
import re
import ssl
import urllib.parse
import xml.etree.ElementTree as ET
from typing import Any, Iterable, Optional

DEFAULT_TIMEOUT = 20.0
MAX_REDIRECTS = 5

DAV_NS = "DAV:"
CALDAV_NS = "urn:ietf:params:xml:ns:caldav"
CS_NS = "http://calendarserver.org/ns/"
APPLE_NS = "http://apple.com/ns/ical/"

CALDAV_PRESETS: list[dict[str, str]] = [
    {
        "id": "aliyun",
        "name": "阿里邮箱",
        "caldavUrl": "https://caldav.mxhichina.com/",
        "hint": "使用邮箱地址与客户端授权码/密码",
    },
    {
        "id": "qq",
        "name": "QQ 邮箱",
        "caldavUrl": "https://dav.qq.com/",
        "hint": "需在 QQ 邮箱设置中开启 CalDAV 并使用授权码",
    },
    {
        "id": "netease163",
        "name": "网易 163 邮箱",
        "caldavUrl": "https://caldav.163.com/",
        "hint": "使用 163 邮箱地址与客户端授权密码",
    },
    {
        "id": "netease126",
        "name": "网易 126 邮箱",
        "caldavUrl": "https://caldav.126.com/",
        "hint": "使用 126 邮箱地址与客户端授权密码",
    },
    {
        "id": "icloud",
        "name": "Apple iCloud",
        "caldavUrl": "https://caldav.icloud.com/",
        "hint": "需在 appleid.apple.com 生成 App 专用密码",
    },
    {
        "id": "fastmail",
        "name": "Fastmail",
        "caldavUrl": "https://caldav.fastmail.com/",
        "hint": "使用 Fastmail App Password",
    },
    {
        "id": "custom",
        "name": "自定义 CalDAV (Nextcloud / Radicale 等)",
        "caldavUrl": "",
        "hint": "填写 CalDAV 入口地址或日历集合 URL",
    },
]


class CalDavError(Exception):
    """Base error for CalDAV network/protocol failures (always secret-free)."""

    def __init__(self, message: str, *, status: int = 0) -> None:
        super().__init__(message)
        self.status = int(status)


class CalDavAuthError(CalDavError):
    """HTTP 401/403 authentication or authorization failure."""


class CalDavNotFoundError(CalDavError):
    """HTTP 404/410 resource not found."""


class CalDavConflictError(CalDavError):
    """HTTP 412 Precondition Failed (ETag mismatch / concurrent update)."""


def describe_error(exc: BaseException, secrets: Iterable[str] = ()) -> str:
    """One-line ``Type: text`` with every secret replaced by ``***``."""
    text = " ".join(str(exc).split())
    described = f"{type(exc).__name__}: {text}" if text else type(exc).__name__
    for secret in secrets:
        if secret:
            described = described.replace(str(secret), "***")
    return described


def _xml_escape(text: str) -> str:
    return (
        str(text or "")
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _normalize_etag(raw: Optional[str]) -> str:
    if not raw:
        return ""
    return str(raw).strip()


def _parse_digest_challenge(header: str) -> Optional[dict[str, str]]:
    text = str(header or "").strip()
    if not text.lower().startswith("digest "):
        return None
    params: dict[str, str] = {}
    for match in re.finditer(r'([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))', text[7:]):
        key = match.group(1).lower()
        val = match.group(2) if match.group(2) is not None else match.group(3)
        params[key] = val
    return params if "realm" in params and "nonce" in params else None


def _build_digest_header(
    challenge: dict[str, str],
    *,
    method: str,
    uri: str,
    username: str,
    password: str,
) -> str:
    realm = challenge.get("realm", "")
    nonce = challenge.get("nonce", "")
    qop_raw = challenge.get("qop", "")
    algorithm = (challenge.get("algorithm") or "MD5").upper()
    opaque = challenge.get("opaque", "")

    hash_fn = hashlib.sha256 if "SHA-256" in algorithm or "SHA256" in algorithm else hashlib.md5

    def _h(data: str) -> str:
        return hash_fn(data.encode("utf-8")).hexdigest()

    ha1 = _h(f"{username}:{realm}:{password}")
    ha2 = _h(f"{method.upper()}:{uri}")
    qop_choices = [q.strip().lower() for q in qop_raw.split(",") if q.strip()]
    cnonce = os.urandom(8).hex()
    nc = "00000001"
    if "auth" in qop_choices:
        resp = _h(f"{ha1}:{nonce}:{nc}:{cnonce}:auth:{ha2}")
        parts = [
            f'username="{username}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'qop=auth',
            f'nc={nc}',
            f'cnonce="{cnonce}"',
            f'response="{resp}"',
        ]
    else:
        resp = _h(f"{ha1}:{nonce}:{ha2}")
        parts = [
            f'username="{username}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'response="{resp}"',
        ]
    if opaque:
        parts.append(f'opaque="{opaque}"')
    if challenge.get("algorithm"):
        parts.append(f'algorithm={challenge["algorithm"]}')
    return "Digest " + ", ".join(parts)


class CalDavClient:
    """Thin WebDAV/CalDAV HTTP client using Python stdlib ``http.client``."""

    def __init__(
        self,
        username: str = "",
        password: str = "",
        *,
        timeout: float = DEFAULT_TIMEOUT,
        ssl_context: Optional[ssl.SSLContext] = None,
    ) -> None:
        self.username = str(username or "")
        self.password = str(password or "")
        self.timeout = float(timeout)
        self._ssl_context = ssl_context or ssl.create_default_context()

    def _basic_auth_header(self) -> str:
        token = base64.b64encode(
            f"{self.username}:{self.password}".encode("utf-8")
        ).decode("ascii")
        return f"Basic {token}"

    def _raw_request(
        self,
        method: str,
        url: str,
        *,
        body: Optional[bytes] = None,
        headers: Optional[dict[str, str]] = None,
        auth_header: Optional[str] = None,
    ) -> tuple[int, dict[str, str], bytes, str]:
        parsed = urllib.parse.urlsplit(url)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https"):
            raise CalDavError(f"unsupported CalDAV URL scheme: {scheme!r}")
        if not parsed.hostname:
            raise CalDavError("CalDAV URL is missing a hostname")

        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        req_headers = {
            "User-Agent": "DSH-Mail-Plugin/CalDAV",
            "Accept": "application/xml, text/xml, text/calendar, */*",
        }
        if headers:
            req_headers.update(headers)
        if auth_header:
            req_headers["Authorization"] = auth_header
        elif self.username or self.password:
            req_headers["Authorization"] = self._basic_auth_header()
        if body is not None:
            req_headers["Content-Length"] = str(len(body))

        conn: http.client.HTTPConnection
        if scheme == "https":
            conn = http.client.HTTPSConnection(
                parsed.hostname,
                parsed.port or 443,
                timeout=self.timeout,
                context=self._ssl_context,
            )
        else:
            conn = http.client.HTTPConnection(
                parsed.hostname,
                parsed.port or 80,
                timeout=self.timeout,
            )
        try:
            conn.request(method.upper(), path, body=body, headers=req_headers)
            resp = conn.getresponse()
            resp_body = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_headers, resp_body, url
        except (OSError, http.client.HTTPException, ssl.SSLError) as exc:
            raise CalDavError(
                describe_error(exc, secrets=(self.password,))
            ) from None
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def request(
        self,
        method: str,
        url: str,
        *,
        body: Optional[bytes | str] = None,
        headers: Optional[dict[str, str]] = None,
    ) -> tuple[int, dict[str, str], bytes, str]:
        """Issue one WebDAV/CalDAV request with redirect and Digest-auth handling."""
        payload = body.encode("utf-8") if isinstance(body, str) else body
        current_url = url
        auth_header: Optional[str] = None
        tried_digest = False

        for _ in range(MAX_REDIRECTS + 1):
            status, resp_headers, resp_body, final_url = self._raw_request(
                method,
                current_url,
                body=payload,
                headers=headers,
                auth_header=auth_header,
            )
            if status in (301, 302, 303, 307, 308):
                location = resp_headers.get("location")
                if not location:
                    return status, resp_headers, resp_body, final_url
                current_url = urllib.parse.urljoin(final_url, location)
                continue

            if status == 401 and not tried_digest and (self.username or self.password):
                www_auth = resp_headers.get("www-authenticate", "")
                challenge = _parse_digest_challenge(www_auth)
                if challenge is not None:
                    tried_digest = True
                    parsed = urllib.parse.urlsplit(final_url)
                    uri = parsed.path or "/"
                    if parsed.query:
                        uri = f"{uri}?{parsed.query}"
                    auth_header = _build_digest_header(
                        challenge,
                        method=method,
                        uri=uri,
                        username=self.username,
                        password=self.password,
                    )
                    continue

            return status, resp_headers, resp_body, final_url

        raise CalDavError("too many redirects while contacting CalDAV server")

    def _raise_for_status(self, status: int, action: str) -> None:
        if status in (401, 403):
            raise CalDavAuthError(
                f"CalDAV {action} rejected (HTTP {status}): check username/password",
                status=status,
            )
        if status in (404, 410):
            raise CalDavNotFoundError(
                f"CalDAV {action} not found (HTTP {status})", status=status
            )
        if status == 412:
            raise CalDavConflictError(
                f"CalDAV {action} conflict (HTTP 412 Precondition Failed)",
                status=status,
            )
        if status >= 400:
            raise CalDavError(
                f"CalDAV {action} failed with HTTP {status}", status=status
            )

    @staticmethod
    def _parse_multistatus(xml_bytes: bytes) -> list[ET.Element]:
        try:
            root = ET.fromstring(xml_bytes)
        except ET.ParseError as exc:
            raise CalDavError(f"invalid CalDAV XML response: {exc}") from None
        return list(root.findall(f"{{{DAV_NS}}}response"))

    @staticmethod
    def _extract_ok_prop(response_el: ET.Element) -> Optional[ET.Element]:
        for propstat in response_el.findall(f"{{{DAV_NS}}}propstat"):
            status_el = propstat.find(f"{{{DAV_NS}}}status")
            if status_el is not None and " 200 " in (status_el.text or ""):
                prop = propstat.find(f"{{{DAV_NS}}}prop")
                if prop is not None:
                    return prop
        # Fallback to first propstat if status omitted
        first = response_el.find(f"{{{DAV_NS}}}propstat/{{{DAV_NS}}}prop")
        return first

    def _propfind(self, url: str, body: str, *, depth: str = "0") -> tuple[list[ET.Element], str]:
        status, _headers, resp_body, final_url = self.request(
            "PROPFIND",
            url,
            body=body,
            headers={
                "Depth": depth,
                "Content-Type": "application/xml; charset=utf-8",
            },
        )
        self._raise_for_status(status, "PROPFIND")
        if not resp_body.strip():
            return [], final_url
        return self._parse_multistatus(resp_body), final_url

    def _first_href(self, responses: list[ET.Element], tag: str, base_url: str) -> str:
        for resp in responses:
            prop = self._extract_ok_prop(resp)
            if prop is None:
                continue
            container = prop.find(tag)
            if container is None:
                continue
            href_el = container.find(f"{{{DAV_NS}}}href")
            if href_el is not None and (href_el.text or "").strip():
                return urllib.parse.urljoin(base_url, href_el.text.strip())
        return ""

    def discover_calendars(self, base_url: str) -> list[dict[str, Any]]:
        """Discover VEVENT calendar collections from a CalDAV entry URL."""
        entry = str(base_url or "").strip()
        if not entry:
            raise CalDavError("CalDAV URL is required")
        parsed = urllib.parse.urlsplit(entry)
        probe_url = entry

        # Try /.well-known/caldav when user entered a root host URL
        if parsed.path in ("", "/"):
            wk_url = urllib.parse.urljoin(entry.rstrip("/") + "/", ".well-known/caldav")
            try:
                st, _hdrs, _body, resolved = self.request(
                    "PROPFIND",
                    wk_url,
                    body=(
                        '<?xml version="1.0" encoding="utf-8"?>'
                        '<d:propfind xmlns:d="DAV:">'
                        "<d:prop><d:current-user-principal/></d:prop>"
                        "</d:propfind>"
                    ),
                    headers={
                        "Depth": "0",
                        "Content-Type": "application/xml; charset=utf-8",
                    },
                )
                if st in (401, 403):
                    self._raise_for_status(st, "discovery")
                if 200 <= st < 300:
                    probe_url = resolved
            except CalDavAuthError:
                raise
            except CalDavError:
                pass

        # Step 1: discover current-user-principal (or direct calendar-home-set)
        principal_body = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
            "<d:prop>"
            "<d:current-user-principal/>"
            "<c:calendar-home-set/>"
            "<d:resourcetype/>"
            "</d:prop>"
            "</d:propfind>"
        )
        responses, resolved_entry = self._propfind(probe_url, principal_body, depth="0")
        home_url = self._first_href(responses, f"{{{CALDAV_NS}}}calendar-home-set", resolved_entry)
        principal_url = self._first_href(responses, f"{{{DAV_NS}}}current-user-principal", resolved_entry)

        # If user passed a direct calendar collection URL, return it directly
        if not home_url and not principal_url:
            direct = self._extract_collections(responses, resolved_entry, resolved_entry)
            if direct:
                return direct

        # Step 2: query principal for calendar-home-set
        if not home_url and principal_url:
            home_body = (
                '<?xml version="1.0" encoding="utf-8"?>'
                '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
                "<d:prop><c:calendar-home-set/></d:prop>"
                "</d:propfind>"
            )
            p_resps, p_final = self._propfind(principal_url, home_body, depth="0")
            home_url = self._first_href(p_resps, f"{{{CALDAV_NS}}}calendar-home-set", p_final)

        target_home = home_url or resolved_entry

        # Step 3: enumerate calendar collections under calendar-home-set
        list_body = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" '
            'xmlns:cs="http://calendarserver.org/ns/" '
            'xmlns:ic="http://apple.com/ns/ical/">'
            "<d:prop>"
            "<d:resourcetype/>"
            "<d:displayname/>"
            "<cs:getctag/>"
            "<ic:calendar-color/>"
            "<c:supported-calendar-component-set/>"
            "<d:current-user-privilege-set/>"
            "</d:prop>"
            "</d:propfind>"
        )
        col_resps, home_final = self._propfind(target_home, list_body, depth="1")
        return self._extract_collections(col_resps, home_final, home_final)

    def _extract_collections(
        self, responses: list[ET.Element], base_url: str, home_url: str
    ) -> list[dict[str, Any]]:
        calendars: list[dict[str, Any]] = []
        seen_urls: set[str] = set()
        for resp in responses:
            href_el = resp.find(f"{{{DAV_NS}}}href")
            if href_el is None or not (href_el.text or "").strip():
                continue
            cal_url = urllib.parse.urljoin(base_url, href_el.text.strip())
            prop = self._extract_ok_prop(resp)
            if prop is None:
                continue
            rtype = prop.find(f"{{{DAV_NS}}}resourcetype")
            if rtype is None or rtype.find(f"{{{CALDAV_NS}}}calendar") is None:
                continue

            # If server declares supported components, require VEVENT
            comp_set = prop.find(f"{{{CALDAV_NS}}}supported-calendar-component-set")
            if comp_set is not None:
                comps = [
                    (el.attrib.get("name") or "").upper()
                    for el in comp_set.findall(f"{{{CALDAV_NS}}}comp")
                ]
                if comps and "VEVENT" not in comps:
                    continue

            if cal_url in seen_urls:
                continue
            seen_urls.add(cal_url)

            name_el = prop.find(f"{{{DAV_NS}}}displayname")
            name = (name_el.text or "").strip() if name_el is not None else ""
            if not name:
                tail = [seg for seg in urllib.parse.urlsplit(cal_url).path.split("/") if seg]
                name = urllib.parse.unquote(tail[-1]) if tail else "CalDAV 日历"

            ctag_el = prop.find(f"{{{CS_NS}}}getctag")
            ctag = (ctag_el.text or "").strip() if ctag_el is not None else ""

            color_el = prop.find(f"{{{APPLE_NS}}}calendar-color")
            raw_color = (color_el.text or "").strip() if color_el is not None else ""
            color = raw_color[:7].lower() if re.match(r"^#[0-9a-fA-F]{6}", raw_color) else ""

            read_only = False
            priv_set = prop.find(f"{{{DAV_NS}}}current-user-privilege-set")
            if priv_set is not None:
                priv_tags = {
                    child.tag
                    for priv in priv_set.findall(f"{{{DAV_NS}}}privilege")
                    for child in list(priv)
                }
                if priv_tags and f"{{{DAV_NS}}}write" not in priv_tags and f"{{{DAV_NS}}}all" not in priv_tags:
                    read_only = True

            calendars.append(
                {
                    "calendarUrl": cal_url,
                    "calendarHomeUrl": home_url,
                    "name": name,
                    "color": color,
                    "ctag": ctag,
                    "readOnly": read_only,
                }
            )
        return calendars

    def get_ctag(self, calendar_url: str) -> str:
        body = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<d:propfind xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">'
            "<d:prop><cs:getctag/></d:prop>"
            "</d:propfind>"
        )
        responses, _ = self._propfind(calendar_url, body, depth="0")
        for resp in responses:
            prop = self._extract_ok_prop(resp)
            if prop is None:
                continue
            ctag_el = prop.find(f"{{{CS_NS}}}getctag")
            if ctag_el is not None and (ctag_el.text or "").strip():
                return ctag_el.text.strip()
        return ""

    def list_etags(self, calendar_url: str) -> dict[str, str]:
        """Return ``{absolute_href: etag}`` for every VEVENT resource in the calendar."""
        body = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
            "<d:prop><d:getetag/></d:prop>"
            "<c:filter>"
            '<c:comp-filter name="VCALENDAR">'
            '<c:comp-filter name="VEVENT"/>'
            "</c:comp-filter>"
            "</c:filter>"
            "</c:calendar-query>"
        )
        status, _headers, resp_body, final_url = self.request(
            "REPORT",
            calendar_url,
            body=body,
            headers={
                "Depth": "1",
                "Content-Type": "application/xml; charset=utf-8",
            },
        )
        self._raise_for_status(status, "REPORT calendar-query")
        if not resp_body.strip():
            return {}
        etags: dict[str, str] = {}
        for resp in self._parse_multistatus(resp_body):
            href_el = resp.find(f"{{{DAV_NS}}}href")
            if href_el is None or not (href_el.text or "").strip():
                continue
            abs_href = urllib.parse.urljoin(final_url, href_el.text.strip())
            prop = self._extract_ok_prop(resp)
            if prop is None:
                continue
            etag_el = prop.find(f"{{{DAV_NS}}}getetag")
            etag = _normalize_etag(etag_el.text if etag_el is not None else "")
            if abs_href.rstrip("/") != final_url.rstrip("/"):
                etags[abs_href] = etag
        return etags

    def multiget(
        self, calendar_url: str, hrefs: Iterable[str], *, batch_size: int = 50
    ) -> list[dict[str, str]]:
        """Fetch ``calendar-data`` and ``getetag`` for a list of resource hrefs."""
        href_list = [str(h).strip() for h in hrefs if str(h).strip()]
        if not href_list:
            return []
        results: list[dict[str, str]] = []
        for i in range(0, len(href_list), max(1, int(batch_size))):
            chunk = href_list[i : i + max(1, int(batch_size))]
            href_xml = "".join(
                f"<d:href>{_xml_escape(urllib.parse.urlsplit(h).path or h)}</d:href>"
                for h in chunk
            )
            body = (
                '<?xml version="1.0" encoding="utf-8"?>'
                '<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
                "<d:prop><d:getetag/><c:calendar-data/></d:prop>"
                f"{href_xml}"
                "</c:calendar-multiget>"
            )
            status, _headers, resp_body, final_url = self.request(
                "REPORT",
                calendar_url,
                body=body,
                headers={
                    "Depth": "1",
                    "Content-Type": "application/xml; charset=utf-8",
                },
            )
            self._raise_for_status(status, "REPORT calendar-multiget")
            if not resp_body.strip():
                continue
            for resp in self._parse_multistatus(resp_body):
                href_el = resp.find(f"{{{DAV_NS}}}href")
                if href_el is None or not (href_el.text or "").strip():
                    continue
                abs_href = urllib.parse.urljoin(final_url, href_el.text.strip())
                prop = self._extract_ok_prop(resp)
                if prop is None:
                    continue
                etag_el = prop.find(f"{{{DAV_NS}}}getetag")
                data_el = prop.find(f"{{{CALDAV_NS}}}calendar-data")
                ical_text = (data_el.text or "") if data_el is not None else ""
                if ical_text.strip():
                    results.append(
                        {
                            "href": abs_href,
                            "etag": _normalize_etag(
                                etag_el.text if etag_el is not None else ""
                            ),
                            "ical": ical_text,
                        }
                    )
        return results

    def get_event(self, event_url: str) -> tuple[str, str]:
        """Fetch one iCalendar resource directly via HTTP GET; returns ``(ical, etag)``."""
        status, headers, resp_body, _ = self.request("GET", event_url)
        self._raise_for_status(status, "GET event")
        return resp_body.decode("utf-8", "replace"), _normalize_etag(headers.get("etag"))

    def put_event(
        self,
        event_url: str,
        ics_text: str,
        *,
        etag: Optional[str] = None,
        create_only: bool = False,
    ) -> str:
        """Create or update one VEVENT resource via HTTP PUT; returns the new ETag."""
        req_headers = {"Content-Type": "text/calendar; charset=utf-8"}
        if create_only:
            req_headers["If-None-Match"] = "*"
        elif etag:
            req_headers["If-Match"] = etag
        status, resp_headers, _resp_body, final_url = self.request(
            "PUT", event_url, body=ics_text, headers=req_headers
        )
        self._raise_for_status(status, "PUT event")
        new_etag = _normalize_etag(resp_headers.get("etag"))
        if not new_etag:
            # Some CalDAV servers omit ETag on PUT 201/204; fetch it cleanly.
            try:
                _text, fetched_etag = self.get_event(final_url)
                new_etag = fetched_etag
            except CalDavError:
                pass
        return new_etag

    def delete_event(self, event_url: str, *, etag: Optional[str] = None) -> bool:
        """Delete one VEVENT resource via HTTP DELETE; 404/410 is idempotent success."""
        req_headers: dict[str, str] = {}
        if etag:
            req_headers["If-Match"] = etag
        status, _resp_headers, _resp_body, _ = self.request(
            "DELETE", event_url, headers=req_headers
        )
        if status in (404, 410):
            return True
        self._raise_for_status(status, "DELETE event")
        return True
