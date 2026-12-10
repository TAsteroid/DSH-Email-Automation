"""HTML signature sanitising and preview helpers.

The signature is user-authored HTML, so safe layout/formatting tags and
attributes survive while active/dangerous constructs are stripped using a
standard-library ``html.parser`` allow-list (never a regex blacklist).
"""

from __future__ import annotations

import html as html_lib
import re
from html.parser import HTMLParser
from typing import Optional

MAX_SIGNATURE_CHARS = 20000
MAX_IMAGE_BYTES = 512 * 1024

# Magic bytes -> (mime, extension).  The extension only names the local file;
# the stored MIME type always comes from the bytes, never from the filename.
_IMAGE_SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", "image/png", "png"),
    (b"\xff\xd8\xff", "image/jpeg", "jpg"),
    (b"GIF87a", "image/gif", "gif"),
    (b"GIF89a", "image/gif", "gif"),
)

_ALLOWED_TAGS = frozenset(
    {
        "a",
        "b",
        "blockquote",
        "br",
        "code",
        "div",
        "em",
        "font",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "hr",
        "i",
        "img",
        "li",
        "ol",
        "p",
        "pre",
        "small",
        "span",
        "strong",
        "sub",
        "sup",
        "table",
        "tbody",
        "td",
        "tfoot",
        "th",
        "thead",
        "tr",
        "u",
        "ul",
    }
)

_VOID_TAGS = frozenset({"br", "hr", "img"})

# Elements whose inner text/markup must be discarded completely.
_DROP_CONTENT_TAGS = frozenset(
    {"script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript"}
)

_GLOBAL_ATTRS = frozenset({"style", "title", "align", "valign", "dir"})
_TAG_ATTRS = {
    "a": frozenset({"href", "target", "rel"}),
    "img": frozenset({"src", "alt", "width", "height", "border"}),
    "table": frozenset({"cellpadding", "cellspacing", "border", "width", "height"}),
    "td": frozenset({"colspan", "rowspan", "width", "height", "nowrap"}),
    "th": frozenset({"colspan", "rowspan", "width", "height", "nowrap"}),
    "font": frozenset({"color", "face", "size"}),
}

_SAFE_HREF_SCHEMES = ("http://", "https://", "mailto:")
_SAFE_IMG_SCHEMES = ("cid:", "https://", "http://", "data:image/")
_UNSAFE_CSS = re.compile(
    r"(?:expression\s*\(|javascript\s*:|vbscript\s*:|@import|behavior\s*:|-moz-binding\s*:|url\s*\()",
    re.IGNORECASE,
)
_CTRL_AND_SPACE = re.compile(r"[\x00-\x20]+")
_TAG = re.compile(r"<[^>]*>", re.DOTALL)
_BLOCK_BREAK = re.compile(
    r"<\s*(?:br|/p|/div|/li|/tr|/h[1-6])\s*/?\s*>", re.IGNORECASE
)


def _normalize_scheme_check(value: str) -> str:
    decoded = html_lib.unescape(str(value or ""))
    return _CTRL_AND_SPACE.sub("", decoded).lower()


def _sanitize_href(value: str) -> Optional[str]:
    cleaned = str(value or "").strip()
    if not cleaned:
        return None
    normalized = _normalize_scheme_check(cleaned)
    if normalized.startswith(_SAFE_HREF_SCHEMES):
        return cleaned
    return None


def _sanitize_img_src(value: str) -> Optional[str]:
    cleaned = str(value or "").strip()
    if not cleaned:
        return None
    normalized = _normalize_scheme_check(cleaned)
    if normalized.startswith(_SAFE_IMG_SCHEMES):
        return cleaned
    return None


def _sanitize_style(value: str) -> Optional[str]:
    decoded = html_lib.unescape(str(value or ""))
    if _UNSAFE_CSS.search(decoded):
        # Strip unsafe declarations rather than dropping benign styles when semicolon-separated.
        safe_parts = []
        for decl in decoded.split(";"):
            part = decl.strip()
            if not part or _UNSAFE_CSS.search(part):
                continue
            safe_parts.append(part)
        return ";".join(safe_parts) if safe_parts else None
    stripped = str(value or "").strip()
    return stripped or None


class _AllowlistSanitizer(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self._out: list[str] = []
        self._drop_stack: list[str] = []

    def _clean_attrs(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> list[tuple[str, str]]:
        allowed = _GLOBAL_ATTRS | _TAG_ATTRS.get(tag, frozenset())
        cleaned: list[tuple[str, str]] = []
        for raw_name, raw_value in attrs:
            name = str(raw_name or "").strip().lower()
            if not name or name.startswith("on") or name not in allowed:
                continue
            value = "" if raw_value is None else str(raw_value)
            if name == "href":
                safe = _sanitize_href(value)
                if safe is None:
                    continue
                value = safe
            elif name == "src":
                safe = _sanitize_img_src(value)
                if safe is None:
                    continue
                value = safe
            elif name == "style":
                safe = _sanitize_style(value)
                if safe is None:
                    continue
                value = safe
            cleaned.append((name, value))
        return cleaned

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        lower = tag.lower()
        if lower in _DROP_CONTENT_TAGS:
            self._drop_stack.append(lower)
            return
        if self._drop_stack or lower not in _ALLOWED_TAGS:
            return
        cleaned = self._clean_attrs(lower, attrs)
        attr_text = "".join(
            f' {name}="{html_lib.escape(val, quote=True)}"' for name, val in cleaned
        )
        self._out.append(f"<{lower}{attr_text}>")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        lower = tag.lower()
        if lower in _DROP_CONTENT_TAGS or self._drop_stack or lower not in _ALLOWED_TAGS:
            return
        cleaned = self._clean_attrs(lower, attrs)
        attr_text = "".join(
            f' {name}="{html_lib.escape(val, quote=True)}"' for name, val in cleaned
        )
        self._out.append(f"<{lower}{attr_text}>")

    def handle_endtag(self, tag: str) -> None:
        lower = tag.lower()
        if self._drop_stack:
            if lower in self._drop_stack:
                while self._drop_stack:
                    popped = self._drop_stack.pop()
                    if popped == lower:
                        break
            return
        if lower not in _ALLOWED_TAGS or lower in _VOID_TAGS:
            return
        self._out.append(f"</{lower}>")

    def handle_data(self, data: str) -> None:
        if self._drop_stack:
            return
        self._out.append(html_lib.escape(data, quote=False))

    def handle_entityref(self, name: str) -> None:
        if self._drop_stack:
            return
        self._out.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._drop_stack:
            return
        self._out.append(f"&#{name};")

    def result(self) -> str:
        return "".join(self._out)


def sanitize_html(value: str) -> str:
    """Remove active content from a signature using an HTML allow-list."""
    parser = _AllowlistSanitizer()
    parser.feed(str(value or ""))
    parser.close()
    return parser.result()


def plain_text(value: str) -> str:
    """The visible text of an HTML fragment (for matching against the body)."""
    text = _BLOCK_BREAK.sub("\n", str(value or ""))
    text = _TAG.sub("", text)
    text = html_lib.unescape(text)
    return text.strip()


def plain_fragment(value: str, length: int = 40) -> str:
    """First ``length`` characters of the de-tagged, single-spaced signature."""
    text = re.sub(r"\s+", " ", plain_text(value)).strip()
    return text[:length]


def detect_image_mime(data: bytes) -> Optional[tuple[str, str]]:
    """Return ``(mime, extension)`` from magic bytes, or ``None`` if unknown."""
    payload = bytes(data or b"")
    for magic, mime, extension in _IMAGE_SIGNATURES:
        if payload.startswith(magic):
            return mime, extension
    if (
        len(payload) >= 12
        and payload[:4] == b"RIFF"
        and payload[8:12] == b"WEBP"
    ):
        return "image/webp", "webp"
    return None
