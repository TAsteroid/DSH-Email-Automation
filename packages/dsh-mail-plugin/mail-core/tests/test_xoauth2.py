"""Tests for SASL XOAUTH2 across IMAP, SMTP, IDLE reconnect, and Gmail Trash detection."""

from __future__ import annotations

import threading
import time
import unittest
from pathlib import Path

from mail_core import delete, idle, imap_client, oauth, sender, sync
from mail_core.protocol import AUTH_EXPIRED, MailCoreError
from mail_core.store import Store
from tests.fake_servers import FakeImapServer, FakeSmtpServer, make_message
from tests.support import install_test_crypto, workspace_temporary_directory


class XOAuth2TransportTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.store = Store(Path(self._tmp.name) / "mail.db")
        self.addCleanup(self.store.close)

    def test_imap_test_connection_and_sync_use_xoauth2(self):
        msg_bytes = make_message(
            subject="Gmail OAuth Sync",
            from_addr="friend@example.com",
            to_addr="alice@gmail.com",
            body="Hello over XOAUTH2",
        )
        with FakeImapServer(messages={"INBOX": [(10, msg_bytes)]}) as server:
            folders = imap_client.test_connection(
                server.host,
                server.port,
                "none",
                "alice@gmail.com",
                "ya29.access_token_1",
                auth_type="oauth2",
            )
            self.assertTrue(any(f["name"] == "INBOX" for f in folders))
            self.assertIn(("alice@gmail.com", "ya29.access_token_1"), server.logins)
            self.assertTrue(any("AUTHENTICATE XOAUTH2" in cmd for cmd in server.commands))

            self.store.add_account(
                account_id="acc_gmail",
                address="alice@gmail.com",
                protocol="imap",
                provider="gmail",
                auth_type="oauth2",
                oauth_config={"provider": "google", "clientId": "gid-1"},
                imap_host=server.host,
                imap_port=server.port,
                imap_security="none",
                username="alice@gmail.com",
                password_blob=oauth.encrypt_token_bundle(
                    {
                        "accessToken": "ya29.access_token_2",
                        "refreshToken": "rt_1",
                        "expiresAt": 2_000_000_000.0,
                    }
                ),
            )
            account = self.store.get_account("acc_gmail")
            result = sync.run_sync(self.store, account, "ya29.access_token_2", "INBOX")
            self.assertEqual(result["stored"], 1)
            self.assertIn(("alice@gmail.com", "ya29.access_token_2"), server.logins)

    def test_smtp_send_draft_uses_xoauth2_and_redacts_token_on_error(self):
        with FakeSmtpServer(auth=True) as server:
            account = {
                "address": "alice@gmail.com",
                "username": "alice@gmail.com",
                "authType": "oauth2",
                "smtpHost": server.host,
                "smtpPort": server.port,
                "smtpSecurity": "none",
                "signatureHtml": "",
            }
            draft = {
                "to": "bob@example.com",
                "cc": "",
                "bcc": "hidden@example.org",
                "subject": "XOAUTH2 Send",
                "body": "Sent via Gmail OAuth",
                "bodyHtml": "",
            }
            msg_id = sender.send_draft(account, "ya29.smtp_secret_tok", draft)
            self.assertTrue(msg_id.startswith("<"))
            self.assertIn(("alice@gmail.com", "ya29.smtp_secret_tok"), server.logins)
            self.assertTrue(any(cmd.startswith("AUTH XOAUTH2 ") for cmd in server.commands))
            self.assertEqual(len(server.messages), 1)

            # Rejected XOAUTH2 raises SendError without leaking token.
            server.reject_xoauth2 = True
            with self.assertRaises(sender.SendError) as ctx:
                sender.send_draft(account, "ya29.smtp_secret_tok", draft)
            self.assertNotIn("ya29.smtp_secret_tok", str(ctx.exception))

    def test_idle_worker_uses_dynamic_credential_provider_for_xoauth2(self):
        tokens = iter(["ya29.first_tok", "ya29.refreshed_tok"])
        calls = 0

        def provider():
            nonlocal calls
            calls += 1
            return "oauth2", next(tokens)

        with FakeImapServer(messages={"INBOX": []}) as server:
            server.concurrent = True
            account = {
                "id": "acc_idle_oauth",
                "address": "alice@gmail.com",
                "username": "alice@gmail.com",
                "authType": "oauth2",
                "imapHost": server.host,
                "imapPort": server.port,
                "imapSecurity": "none",
            }
            worker = idle.IdleWorker(
                account=account,
                password="ya29.stale_initial",
                on_new_mail=lambda _aid: None,
                credential_provider=provider,
                idle_timeout=0.3,
                backoff_initial=0.05,
            )
            worker.start()
            try:
                deadline = time.time() + 3.0
                while time.time() < deadline and worker.status()["state"] != "idling":
                    time.sleep(0.05)
                self.assertEqual(worker.status()["state"], "idling")
                self.assertGreaterEqual(calls, 1)
                self.assertIn(("alice@gmail.com", "ya29.first_tok"), server.logins)
            finally:
                worker.stop(join=True, timeout=3.0)

    def test_idle_worker_stops_with_auth_failed_when_oauth_expired(self):
        def expired_provider():
            raise MailCoreError(AUTH_EXPIRED, "refresh token revoked")

        worker = idle.IdleWorker(
            account={
                "id": "acc_expired",
                "address": "alice@gmail.com",
                "username": "alice@gmail.com",
                "authType": "oauth2",
                "imapHost": "127.0.0.1",
                "imapPort": 1,
                "imapSecurity": "none",
            },
            password="",
            on_new_mail=lambda _aid: None,
            credential_provider=expired_provider,
            backoff_initial=0.05,
        )
        worker.start()
        worker.join(timeout=3.0)
        status = worker.status()
        self.assertEqual(status["state"], "auth-failed")
        self.assertIn("revoked", status["lastError"])

    def test_find_trash_folder_prefers_special_use_flag_for_localized_gmail(self):
        folders = [
            {"name": "[Gmail]", "delimiter": "/", "flags": ["\\HasChildren", "\\Noselect"]},
            {"name": "[Gmail]/Bin", "delimiter": "/", "flags": ["\\HasNoChildren", "\\Trash"]},
            {"name": "Work/Trash Archive", "delimiter": "/", "flags": ["\\HasNoChildren"]},
        ]
        # \Trash special-use flag must win over regex match on an unrelated folder.
        self.assertEqual(delete.find_trash_folder(folders), "[Gmail]/Bin")

        german_gmail = [
            {"name": "[Gmail]/Papierkorb", "delimiter": "/", "flags": ["\\Trash"]},
        ]
        self.assertEqual(delete.find_trash_folder(german_gmail), "[Gmail]/Papierkorb")


if __name__ == "__main__":
    unittest.main()
