"""Turn raw RFC 822 bytes into the message fields the IPC protocol exposes.

Only the standard library is used.  Everything here is best-effort: a broken
message must still be storable, so header/charset problems degrade to
``errors="replace"`` instead of raising.

Body handling follows the size rule from the sync spec: a message larger than
1 MB keeps at most the first 512 KB of its body text/html, and its snippet
carries :data:`TRUNCATION_MARKER`.
"""

from __future__ import annotations

import base64
import email
import email.header
import email.utils
import hashlib
import html as _html
import re
from datetime import timezone
from html.parser import HTMLParser
from typing import Any
from urllib.parse import unquote

from . import ical

MAX_RAW_BYTES = 1024 * 1024
MAX_BODY_BYTES = 512 * 1024
MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024
MAX_INLINE_TOTAL_BYTES = 4 * 1024 * 1024
TRUNCATION_MARKER = " [truncated]"
SNIPPET_LENGTH = 200

# Only safe raster image types are inlined as data: URIs (never SVG).
_INLINE_IMAGE_TYPES = frozenset(
    {
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/pjpeg",
        "image/x-png",
        "image/gif",
        "image/webp",
        "image/bmp",
        "image/x-ms-bmp",
        "image/avif",
        "image/x-icon",
        "image/vnd.microsoft.icon",
    }
)
_INLINE_IMAGE_ALIASES = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
    "image/x-ms-bmp": "image/bmp",
}
_CID_ATTR = re.compile(
    r"""(\b(?:src|background)\s*=\s*)(?:(?:"\s*cid:([^"]+?)")|(?:'\s*cid:([^']+?)')|(?:\s*cid:([^\s>"']+)))""",
    re.IGNORECASE,
)
_ANY_SRC_ATTR = re.compile(
    r"""(\b(?:src|background)\s*=\s*)(?:(?:"([^"]+?)")|(?:'([^']+?)')|([^\s>"']+))""",
    re.IGNORECASE,
)
_IMG_TAG_SRC = re.compile(
    r"""<\s*(?:img|v:imagedata|v:fill)\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))""",
    re.IGNORECASE,
)

# Block-level tags get a line break in the text rendering of an HTML body.
_BLOCK_TAGS = frozenset(
    {
        "address",
        "article",
        "blockquote",
        "br",
        "dd",
        "div",
        "dl",
        "dt",
        "footer",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "header",
        "hr",
        "li",
        "main",
        "ol",
        "p",
        "pre",
        "section",
        "table",
        "td",
        "th",
        "tr",
        "ul",
    }
)
_SKIP_TAGS = frozenset({"script", "style", "head", "title"})
# Whitespace that RFC 5322 allows in a folded header.
_HEADER_WS = re.compile(r"[\t\r\n]+")


def _decode_bytes(raw: bytes, charset: str | None) -> str:
    """Decode with ``replace`` and fall back to UTF-8/Latin-1 on bad charset."""
    if charset:
        try:
            return raw.decode(charset, "replace")
        except (LookupError, ValueError, TypeError):
            pass
    try:
        return raw.decode("utf-8", "replace")
    except (LookupError, ValueError, TypeError):  # pragma: no cover - defensive
        return raw.decode("latin-1", "replace")


def decode_header_value(value: Any) -> str:
    """Decode one RFC 2047 header value and collapse folded whitespace.

    ``email.header.make_header`` is tried first (it is the canonical decoder);
    if it trips over an unknown charset or broken bytes, the parts are decoded
    manually with ``errors="replace"``.
    """
    if value is None:
        return ""
    try:
        if isinstance(value, bytes):
            parts = email.header.decode_header(value.decode("utf-8", "replace"))
        else:
            parts = email.header.decode_header(str(value))
    except Exception:
        return _HEADER_WS.sub(" ", str(value)).strip()

    try:
        text = str(email.header.make_header(parts))
    except Exception:
        chunks: list[str] = []
        for part, charset in parts:
            if isinstance(part, str):
                chunks.append(part)
            else:
                chunks.append(_decode_bytes(part, charset))
        text = "".join(chunks)
    return _HEADER_WS.sub(" ", text).strip()


def decode_date(value: Any) -> str:
    """Convert a ``Date:`` header to ``YYYY-MM-DDTHH:MM:SSZ`` (UTC).

    Returns ``""`` when the header is missing or unparsable.  A date without a
    timezone is treated as UTC.
    """
    text = decode_header_value(value)
    if not text:
        return ""
    try:
        parsed = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError, OverflowError):
        return ""
    if parsed is None:
        return ""
    try:
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (OverflowError, ValueError):
        return ""


def _decode_part(part: email.message.Message) -> str:
    """Decode a text part, preferring its declared charset."""
    payload = part.get_payload(decode=True)
    if payload is None:
        raw = part.get_payload()
        if isinstance(raw, str):
            return raw
        return ""
    return _decode_bytes(payload, part.get_content_charset())


class _HtmlTextExtractor(HTMLParser):
    """Rough HTML-to-text: keep text, break on block elements, drop scripts."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._chunks: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs) -> None:  # noqa: ANN001
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            self._skip_depth += 1
        elif tag in _BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            if self._skip_depth:
                self._skip_depth -= 1
        elif tag in _BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skip_depth:
            self._chunks.append(data)

    def get_text(self) -> str:
        return "".join(self._chunks)


def html_to_text(html: str) -> str:
    """Strip tags from an HTML body; collapses whitespace within each line."""
    if not html:
        return ""
    parser = _HtmlTextExtractor()
    try:
        parser.feed(html)
        parser.close()
    except Exception:
        # Malformed HTML: keep whatever was collected before the failure.
        pass
    lines = [" ".join(line.split()) for line in parser.get_text().splitlines()]
    return "\n".join(line for line in lines if line)


def _normalize_cid(value: str) -> str:
    text = _html.unescape(str(value or ""))
    text = _HEADER_WS.sub("", text).strip()
    while len(text) >= 2 and (
        (text[0] == "<" and text[-1] == ">")
        or (text[0] == '"' and text[-1] == '"')
        or (text[0] == "'" and text[-1] == "'")
    ):
        text = text[1:-1].strip()
    if text.lower().startswith("cid:"):
        text = text[4:].strip()
        while len(text) >= 2 and text[0] == "<" and text[-1] == ">":
            text = text[1:-1].strip()
    return unquote(text).strip().lower()


def _sniff_raster_image_type(raw_bytes: bytes) -> str:
    """Identify safe raster image formats from magic bytes (never SVG)."""
    if len(raw_bytes) < 6:
        return ""
    if raw_bytes.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw_bytes.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw_bytes.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(raw_bytes) >= 12 and raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return "image/webp"
    if len(raw_bytes) >= 12 and raw_bytes[4:8] == b"ftyp" and raw_bytes[8:12] in (b"avif", b"avis"):
        return "image/avif"
    if len(raw_bytes) >= 14 and raw_bytes.startswith(b"BM"):
        return "image/bmp"
    if raw_bytes.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    return ""


def _resolve_inline_image_type(part: email.message.Message, raw_bytes: bytes) -> str:
    """Return a safe raster MIME type for a MIME part, or ``""`` if unsafe/non-image."""
    content_type = (part.get_content_type() or "").lower()
    if content_type == "image/svg+xml":
        return ""
    if content_type in _INLINE_IMAGE_TYPES:
        return _INLINE_IMAGE_ALIASES.get(content_type, content_type)
    # Corporate clients (AliMail / Foxmail / Outlook / Exchange) frequently label
    # inline signature PNG/JPG parts as application/octet-stream or generic binary.
    if content_type in (
        "",
        "application/octet-stream",
        "binary/octet-stream",
        "application/binary",
        "image/octet-stream",
    ) or content_type.startswith("image/"):
        return _sniff_raster_image_type(raw_bytes)
    return ""


def has_unresolved_inline_images(html_text: str) -> bool:
    """True when ``html_text`` contains ``cid:`` or relative inline image references."""
    if not html_text:
        return False
    if "cid:" in html_text.lower():
        return True
    for match in _IMG_TAG_SRC.finditer(html_text):
        raw_val = (match.group(1) or match.group(2) or match.group(3) or "").strip()
        if not raw_val:
            continue
        low = _html.unescape(raw_val).strip().lower()
        if not low or low.startswith(("#", "data:", "http://", "https://", "//", "mailto:", "javascript:")):
            continue
        return True
    return False


def inline_cid_images(
    message: email.message.Message, html_text: str
) -> tuple[str, int]:
    """Rewrite ``cid:`` and ``Content-Location`` image references using embedded MIME parts.

    Only safe raster image parts within size bounds are converted into
    ``data:<mime>;base64,...`` URIs so sandboxed HTML previews (whose CSP
    allows ``img-src data:``) display embedded logos/signatures locally without
    any network request.
    """
    if not html_text:
        return html_text, 0
    has_cid = "cid:" in html_text.lower()
    has_src = has_cid or ("src=" in html_text.lower() or "background=" in html_text.lower())
    if not has_src:
        return html_text, 0

    by_cid: dict[str, tuple[str, bytes]] = {}
    by_cid_local: dict[str, tuple[str, bytes]] = {}
    by_location: dict[str, tuple[str, bytes]] = {}
    by_name: dict[str, tuple[str, bytes]] = {}
    inline_entries: list[tuple[str, bytes]] = []

    for part in message.walk():
        if part.is_multipart():
            continue
        try:
            raw = part.get_payload(decode=True)
        except Exception:
            raw = None
        if not isinstance(raw, (bytes, bytearray)) or not raw:
            continue
        raw_bytes = bytes(raw)
        if len(raw_bytes) > MAX_INLINE_IMAGE_BYTES:
            continue
        content_type = _resolve_inline_image_type(part, raw_bytes)
        if not content_type:
            continue
        entry = (content_type, raw_bytes)
        disposition = _disposition(part)
        cid_header = part.get("Content-ID")
        location = part.get("Content-Location")
        filename = _attachment_filename(part)
        if cid_header:
            key = _normalize_cid(cid_header)
            if key:
                by_cid.setdefault(key, entry)
                if "@" in key:
                    local = key.split("@", 1)[0]
                    if local:
                        by_cid_local.setdefault(local, entry)
        if location:
            loc_key = _normalize_cid(location)
            if loc_key:
                by_location.setdefault(loc_key, entry)
                by_name.setdefault(loc_key, entry)
                base_name = loc_key.rsplit("/", 1)[-1]
                if base_name:
                    by_name.setdefault(base_name, entry)
        if filename:
            fn_key = filename.strip().lower()
            if fn_key:
                by_name.setdefault(fn_key, entry)
                base_fn = fn_key.rsplit("/", 1)[-1].rsplit("\\", 1)[-1]
                if base_fn:
                    by_name.setdefault(base_fn, entry)
        if cid_header or location or disposition == "inline" or disposition != "attachment":
            inline_entries.append(entry)

    if not by_cid and not by_name and not by_location and not inline_entries:
        return html_text, 0

    encoded_cache: dict[int, str] = {}
    used_entry_ids: set[int] = set()
    total_raw_used = 0
    resolved = 0

    def _to_data_uri(entry: tuple[str, bytes]) -> str | None:
        nonlocal total_raw_used
        eid = id(entry)
        cached = encoded_cache.get(eid)
        if cached is not None:
            return cached
        content_type, raw_bytes = entry
        if total_raw_used + len(raw_bytes) > MAX_INLINE_TOTAL_BYTES:
            return None
        total_raw_used += len(raw_bytes)
        b64 = base64.b64encode(raw_bytes).decode("ascii")
        data_uri = f"data:{content_type};base64,{b64}"
        encoded_cache[eid] = data_uri
        used_entry_ids.add(eid)
        return data_uri

    def _lookup_cid(key: str) -> tuple[str, bytes] | None:
        entry = by_cid.get(key) or by_name.get(key)
        if entry is not None:
            return entry
        if "@" in key:
            local = key.split("@", 1)[0]
            if local:
                return by_cid.get(local) or by_cid_local.get(local) or by_name.get(local)
        return by_cid_local.get(key)

    unresolved_cid_keys: set[str] = set()

    def _replace_cid(match: re.Match) -> str:
        nonlocal resolved
        prefix = match.group(1)
        raw_ref = match.group(2) or match.group(3) or match.group(4) or ""
        key = _normalize_cid(raw_ref)
        if not key:
            return match.group(0)
        entry = _lookup_cid(key)
        if entry is None:
            unresolved_cid_keys.add(key)
            return match.group(0)
        data_uri = _to_data_uri(entry)
        if data_uri is None:
            return match.group(0)
        resolved += 1
        return f'{prefix}"{data_uri}"'

    updated = _CID_ATTR.sub(_replace_cid, html_text) if has_cid else html_text

    # Single-unmatched fallback: some mail gateways rewrite a part's Content-ID
    # without rewriting the HTML.  When there is exactly one unresolved cid: key
    # and exactly one unused inline raster part, bind them safely.
    if len(unresolved_cid_keys) == 1:
        unused = [e for e in inline_entries if id(e) not in used_entry_ids]
        if len(unused) == 1:
            sole_entry = unused[0]

            def _replace_sole(match: re.Match) -> str:
                nonlocal resolved
                prefix = match.group(1)
                raw_ref = match.group(2) or match.group(3) or match.group(4) or ""
                if _normalize_cid(raw_ref) not in unresolved_cid_keys:
                    return match.group(0)
                data_uri = _to_data_uri(sole_entry)
                if data_uri is None:
                    return match.group(0)
                resolved += 1
                return f'{prefix}"{data_uri}"'

            updated = _CID_ATTR.sub(_replace_sole, updated)

    # Pass 2: resolve RFC 2557 Content-Location / relative filename references
    # (e.g. <img src="image001.png"> or exact Content-Location URLs embedded in MIME).
    if by_location or by_name:
        def _replace_rel(match: re.Match) -> str:
            nonlocal resolved
            prefix = match.group(1)
            raw_ref = match.group(2) or match.group(3) or match.group(4) or ""
            cleaned = _html.unescape(raw_ref).strip()
            low = cleaned.lower()
            if not low or low.startswith(("data:", "cid:", "#", "mailto:", "javascript:")):
                return match.group(0)
            key = _normalize_cid(cleaned)
            if not key:
                return match.group(0)
            if low.startswith(("http://", "https://", "//")):
                entry = by_location.get(key)
            else:
                entry = by_location.get(key) or by_name.get(key) or by_name.get(key.rsplit("/", 1)[-1])
            if entry is None:
                return match.group(0)
            data_uri = _to_data_uri(entry)
            if data_uri is None:
                return match.group(0)
            resolved += 1
            return f'{prefix}"{data_uri}"'

        updated = _ANY_SRC_ATTR.sub(_replace_rel, updated)

    return updated, resolved


def _extract_raw_bodies(message: email.message.Message) -> tuple[str, str]:
    plain: list[str] = []
    html: list[str] = []
    for part in message.walk():
        if part.is_multipart():
            continue
        content_type = part.get_content_type()
        if content_type == "text/plain":
            decoded = _decode_part(part)
            if decoded.strip():
                plain.append(decoded)
        elif content_type == "text/html":
            decoded = _decode_part(part)
            if decoded.strip():
                html.append(decoded)
    return "\n".join(plain), "\n".join(html)


def extract_bodies(message: email.message.Message) -> tuple[str, str]:
    """Return ``(text, html)``; text falls back to a tag-stripped HTML body."""
    text, html_text = _extract_raw_bodies(message)
    if html_text:
        try:
            html_text, _ = inline_cid_images(message, html_text)
        except Exception:
            pass
    if not text.strip() and html_text.strip():
        text = html_to_text(html_text)
    return text, html_text


def make_snippet(text: str) -> str:
    """First 200 characters of the body, squeezed onto one line."""
    return " ".join((text or "").split())[:SNIPPET_LENGTH]


# -- attachments -----------------------------------------------------------

# Parts that render the message body.  They are only treated as attachments
# when they carry a filename or an explicit attachment disposition (a mailed
# `.txt` file is an attachment, the readable body is not).
_BODY_TYPES = frozenset({"text/plain", "text/html"})


def _iter_parts(message, prefix: str = ""):
    """Yield ``(imap_section, part)`` pairs matching IMAP body sections.

    ``multipart/mixed`` children are ``1``, ``2`` …; nested containers extend
    the path (``1.1``, ``1.2`` …).  A single-part message yields ``1``.  A
    ``message/rfc822`` part is itself an attachment, not a container to walk
    into.
    """
    if message.is_multipart() and message.get_content_type() != "message/rfc822":
        payload = message.get_payload()
        if not isinstance(payload, list):
            yield prefix or "1", message
            return
        for index, child in enumerate(payload, start=1):
            part_id = f"{prefix}.{index}" if prefix else str(index)
            yield from _iter_parts(child, part_id)
    else:
        yield prefix or "1", message


def _disposition(part) -> str:
    raw = part.get("Content-Disposition") or ""
    return str(raw).split(";", 1)[0].strip().lower()


def _attachment_filename(part) -> str:
    """Decoded filename (RFC 2231 handled by ``get_filename``, 2047 on top)."""
    try:
        name = part.get_filename()
    except Exception:
        name = None
    if not name:
        return ""
    text = str(name).strip()
    if "=?" in text:
        text = decode_header_value(text)
    return text


def _part_size(part) -> int:
    """Byte length of the transfer-decoded part content."""
    try:
        payload = part.get_payload(decode=True)
    except Exception:
        payload = None
    if isinstance(payload, (bytes, bytearray)):
        return len(payload)
    raw = part.get_payload()
    if isinstance(raw, list):
        total = 0
        for item in raw:
            encoder = getattr(item, "as_bytes", None)
            if callable(encoder):
                total += len(encoder())
        return total
    if isinstance(raw, (bytes, bytearray)):
        return len(raw)
    if isinstance(raw, str):
        return len(raw.encode("utf-8", "replace"))
    return 0


def extract_attachments(message: email.message.Message) -> list[dict]:
    """List the attachment parts of a parsed message.

    Detection follows the product rule: a part counts when it has a filename
    or an explicit ``attachment`` disposition, body text parts do not count,
    and inline resources (Content-ID / ``inline`` disposition) are flagged
    ``inline`` so the list RPC can keep them out of the "to analyse" queue.
    """
    try:
        parts = list(_iter_parts(message))
    except Exception:  # a broken MIME tree must not fail the whole sync
        return []

    attachments: list[dict] = []
    for part_id, part in parts:
        try:
            content_type = (part.get_content_type() or "").lower()
            filename = _attachment_filename(part)
            disposition = _disposition(part)
            has_content_id = bool(part.get("Content-ID"))
            is_body = (
                content_type in _BODY_TYPES
                and not filename
                and disposition != "attachment"
            )
            if is_body:
                continue
            if not filename and disposition != "attachment":
                continue
            inline = disposition == "inline" or (
                has_content_id and disposition != "attachment"
            )
            attachments.append(
                {
                    "filename": filename,
                    "contentType": content_type or "application/octet-stream",
                    "size": _part_size(part),
                    "partId": part_id,
                    "inline": inline,
                }
            )
        except Exception:  # one malformed part must not hide the others
            continue
    return attachments


def decode_part_bytes(mime_bytes: bytes, body_bytes: bytes) -> bytes:
    """Decode a fetched IMAP body part using its MIME headers.

    ``BODY[<part>.MIME]`` gives the headers (Content-Type /
    Content-Transfer-Encoding) and ``BODY[<part>]`` gives the still-encoded
    body; reassembling them and calling ``get_payload(decode=True)`` is the
    standard-library way to undo base64 / quoted-printable.  When the server
    declines the MIME fetch, the body is returned untouched.
    """
    if not mime_bytes:
        return body_bytes
    try:
        headers = mime_bytes.rstrip(b"\r\n")
        part = email.message_from_bytes(headers + b"\r\n\r\n" + body_bytes)
        decoded = part.get_payload(decode=True)
        if isinstance(decoded, (bytes, bytearray)):
            return bytes(decoded)
    except Exception:
        pass
    return body_bytes


def _truncate_utf8(text: str) -> tuple[str, bool]:
    """Keep at most :data:`MAX_BODY_BYTES` UTF-8 bytes."""
    if not text:
        return "", False
    encoded = text.encode("utf-8", "replace")
    if len(encoded) <= MAX_BODY_BYTES:
        return text, False
    return encoded[:MAX_BODY_BYTES].decode("utf-8", "ignore"), True


_CALENDAR_TYPES = frozenset({"text/calendar", "application/ics", "text/x-vcalendar"})
_CALENDAR_EXTENSIONS = (".ics", ".ical", ".ifb")


def extract_calendar_parts(message: email.message.Message) -> list[dict]:
    """Extract RFC 5545 / RFC 6047 calendar invitations from MIME parts.

    Unlike :func:`extract_attachments`, inline ``text/calendar`` parts inside
    ``multipart/alternative`` (which commonly omit both a filename and
    ``Content-Disposition: attachment``) are always inspected.  Duplicate
    events emitted in both an inline alternative and an ``invite.ics``
    attachment are deduplicated by ``(uid, sequence, method)``.
    """
    invites: list[dict] = []
    seen: set[tuple[str, int, str]] = set()
    for part in message.walk():
        if part.is_multipart():
            continue
        try:
            content_type = (part.get_content_type() or "").lower()
            filename = _attachment_filename(part).lower()
            is_cal = content_type in _CALENDAR_TYPES or filename.endswith(
                _CALENDAR_EXTENSIONS
            )
            if not is_cal:
                continue
            raw_text = _decode_part(part)
            if not raw_text or "BEGIN:VCALENDAR" not in raw_text.upper():
                continue
            header_method = str(part.get_param("method") or "").strip().upper()
            parsed = ical.parse_ics(raw_text)
            effective_method = header_method or parsed.get("method") or "REQUEST"
            for event in parsed.get("events", []):
                ev_method = effective_method or event.get("method") or "REQUEST"
                dedupe_key = (
                    str(event.get("uid") or ""),
                    int(event.get("sequence") or 0),
                    ev_method,
                )
                if dedupe_key in seen:
                    continue
                seen.add(dedupe_key)
                item = dict(event)
                item["method"] = ev_method
                invites.append(item)
        except Exception:  # one broken calendar part must never fail sync
            continue
    return invites


def _empty_message(size: int) -> dict:
    return {
        "subject": "",
        "fromAddr": "",
        "toAddr": "",
        "ccAddr": "",
        "messageId": "",
        "inReplyTo": "",
        "references": "",
        "date": "",
        "snippet": "",
        "text": "",
        "html": "",
        "size": int(size),
        "attachments": [],
        "invites": [],
    }


def _fallback_message_id(payload: bytes) -> str:
    """Content-derived Message-ID for mail whose header is missing/empty.

    Hashing the raw message keeps the value stable across repeated syncs of
    the same bytes; the sync layer passes a UID-derived id when it has one
    (that stays stable even if the server rewrites the message).
    """
    return f"<{hashlib.sha1(payload).hexdigest()}@mail-core>"


def parse_message(
    raw: bytes,
    size: int | None = None,
    *,
    fallback_message_id: str = "",
) -> dict:
    """Parse raw RFC 822 bytes into the columns of the ``messages`` table.

    The returned keys use the protocol spelling; the sync layer maps them to
    the snake_case store parameters.  ``inReplyTo`` / ``references`` are the
    decoded header values (thread assembly parses them with
    :func:`mail_core.threads.reference_chain`).
    """
    payload = raw or b""
    total_size = int(size) if size is not None and int(size) > 0 else len(payload)
    try:
        message = email.message_from_bytes(payload)
    except Exception:  # pragma: no cover - parser is normally very tolerant
        return _empty_message(total_size)

    text, html_text = "", ""
    truncated = False
    try:
        raw_text, raw_html = _extract_raw_bodies(message)
        if not raw_text.strip() and raw_html.strip():
            raw_text = html_to_text(raw_html)
        if total_size > MAX_RAW_BYTES:
            raw_text, text_cut = _truncate_utf8(raw_text)
            raw_html, html_cut = _truncate_utf8(raw_html)
            truncated = text_cut or html_cut
        text = raw_text
        html_text = raw_html
        if html_text:
            try:
                html_text, _ = inline_cid_images(message, html_text)
            except Exception:
                pass
    except Exception:  # a broken MIME tree must not fail the whole sync
        pass
    try:
        attachments = extract_attachments(message)
    except Exception:
        attachments = []
    try:
        invites = extract_calendar_parts(message)
    except Exception:
        invites = []

    snippet = make_snippet(text)
    if truncated:
        snippet = f"{snippet}{TRUNCATION_MARKER}"

    message_id = decode_header_value(message.get("Message-ID"))
    if not message_id:
        message_id = fallback_message_id or _fallback_message_id(payload)

    return {
        "subject": decode_header_value(message.get("Subject")),
        "fromAddr": decode_header_value(message.get("From")),
        "toAddr": decode_header_value(message.get("To")),
        "ccAddr": decode_header_value(message.get("Cc")),
        "messageId": message_id,
        "inReplyTo": decode_header_value(message.get("In-Reply-To")),
        "references": decode_header_value(message.get("References")),
        "date": decode_date(message.get("Date")),
        "snippet": snippet,
        "text": text,
        "html": html_text,
        "size": total_size,
        "attachments": attachments,
        "invites": invites,
    }
