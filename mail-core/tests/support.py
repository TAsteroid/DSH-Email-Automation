"""Test helpers.

Why this exists: inside the DSH sandbox ``tempfile.TemporaryDirectory`` makes
its directory with mode ``0o700``; on Windows that directory then refuses new
files (``PermissionError``) and SQLite cannot even create its database there.
The platform temp root is blocked for child processes as well.

So tests create directories under the workspace with the default mode, and
cleanup failures are swallowed (a leftover directory must never fail a test).

This module also provides a non-Windows test-only crypto stub so business logic
unit tests can run in Linux CI without weakening production ``mail_core.crypto``.
"""

from __future__ import annotations

import base64
import os
import shutil
import sys
import unittest
import uuid
from pathlib import Path
from unittest import mock

from mail_core import crypto

_WORKSPACE_TMP = Path(__file__).resolve().parents[2] / ".tmp" / "mail-core-tests"
_TEST_TOKEN_PREFIX = "test-dpapi:"


class WorkspaceTempDir:
    """Drop-in subset of ``tempfile.TemporaryDirectory`` with the right permissions."""

    def __init__(self) -> None:
        _WORKSPACE_TMP.mkdir(parents=True, exist_ok=True)
        self.name = str(_WORKSPACE_TMP / f"tmp{uuid.uuid4().hex[:12]}")
        os.makedirs(self.name)

    def cleanup(self) -> None:
        shutil.rmtree(self.name, ignore_errors=True)

    def __enter__(self) -> str:
        return self.name

    def __exit__(self, *exc_info: object) -> bool:
        self.cleanup()
        return False


def workspace_temporary_directory() -> WorkspaceTempDir:
    """A temporary directory a sandboxed child process may actually write to."""
    return WorkspaceTempDir()


def _test_encrypt_password(password: str) -> str:
    if not isinstance(password, str):
        raise crypto.DpapiError("password must be a string")
    raw = password.encode("utf-8")
    # Obfuscate with a deterministic XOR mask so tests asserting ciphertext != plaintext hold.
    masked = bytes(byte ^ 0x5A for byte in raw)
    return _TEST_TOKEN_PREFIX + base64.b64encode(masked).decode("ascii")


def _test_decrypt_password(token: str) -> str:
    if not isinstance(token, str) or not token.startswith(_TEST_TOKEN_PREFIX):
        raise crypto.DpapiError("stored credential is missing or malformed")
    payload = token[len(_TEST_TOKEN_PREFIX) :]
    try:
        masked = base64.b64decode(payload.encode("ascii"), validate=True)
        return bytes(byte ^ 0x5A for byte in masked).decode("utf-8")
    except Exception:
        raise crypto.DpapiError("stored credential is not valid base64") from None


def install_test_crypto(testcase: unittest.TestCase) -> None:
    """Patch ``mail_core.crypto`` on non-Windows hosts for business-logic tests.

    On Windows this is a no-op so tests always exercise real Windows DPAPI.
    Production code in ``mail_core.crypto`` is never modified.
    """
    if sys.platform == "win32":
        return
    enc = mock.patch.object(crypto, "encrypt_password", side_effect=_test_encrypt_password)
    dec = mock.patch.object(crypto, "decrypt_password", side_effect=_test_decrypt_password)
    enc.start()
    dec.start()
    testcase.addCleanup(dec.stop)
    testcase.addCleanup(enc.stop)
