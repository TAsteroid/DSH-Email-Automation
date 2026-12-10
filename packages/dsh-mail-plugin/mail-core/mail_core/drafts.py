"""Draft content hashing: the value an approval is bound to.

An approval is granted for one exact draft revision, so the hash must be
stable across ``draft.save`` and ``action.execute`` and must change when any
content field changes.  The material is ``to``, ``cc``, subject, body and
optional ``bodyHtml`` joined with ``\\n`` after CRLF/CR are normalised to
``\\n`` (a draft typed in a browser must hash the same as the same text pasted
from a file), and the result is the lowercase hexadecimal SHA-256 of its UTF-8
bytes.
"""

from __future__ import annotations

import hashlib

HASH_SEPARATOR = "\n"


def normalize(text: str) -> str:
    """Unify line endings so ``\\r\\n`` and ``\\n`` hash identically."""
    return str(text or "").replace("\r\n", "\n").replace("\r", "\n")


def content_hash(
    to_addr: str,
    cc_addr: str,
    subject: str,
    body: str,
    body_html: str = "",
    bcc_addr: str = "",
    calendar_ics: str = "",
    calendar_method: str = "",
) -> str:
    """Return SHA-256 hex digest over normalized draft fields.

    Optional ``bcc_addr``, ``calendar_method`` and ``calendar_ics`` are appended
    only when non-empty so existing plain/HTML drafts keep their exact hash.
    """
    fields = [to_addr, cc_addr, subject, body, body_html]
    if normalize(bcc_addr):
        fields.append(bcc_addr)
    if normalize(calendar_method) or normalize(calendar_ics):
        fields.append(f"CALENDAR:{normalize(calendar_method).strip().upper()}")
        fields.append(calendar_ics)
    material = HASH_SEPARATOR.join(normalize(value) for value in fields)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()
