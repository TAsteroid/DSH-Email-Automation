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
) -> str:
    """Return ``sha256(to\\ncc\\nsubject\\nbody\\nbodyHtml[\\nbcc])`` in hexadecimal."""
    fields = [to_addr, cc_addr, subject, body, body_html]
    if normalize(bcc_addr):
        fields.append(bcc_addr)
    material = HASH_SEPARATOR.join(normalize(value) for value in fields)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()
