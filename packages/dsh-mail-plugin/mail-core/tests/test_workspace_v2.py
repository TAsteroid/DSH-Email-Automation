"""Tests for Schema v17, KB folder move/clear, template updates, direct send, contact groups, and blocklist."""

from __future__ import annotations

import sqlite3
import unittest
from pathlib import Path
from unittest import mock

from mail_core import crypto, sender, sync
from mail_core.protocol import MailCoreError
from mail_core.service import Service
from mail_core.store import BLACKLIST_GROUP_ID, SCHEMA_VERSION, Store
from tests.support import workspace_temporary_directory


class WorkspaceV2CoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = Path(self._tmp.name)
        self.service = Service(self.data_dir)
        self.addCleanup(self.service.close)

    def _dispatch(self, method: str, params: dict):
        return self.service.dispatch(method, params)

    def _seed_account(self, address: str = "me@example.com") -> str:
        patcher = mock.patch.object(crypto, "decrypt_password", return_value="secret-pw-123")
        patcher.start()
        self.addCleanup(patcher.stop)
        account_id = "acc_test_1"
        self.service.store.add_account(
            account_id=account_id,
            address=address,
            display_name="Me",
            imap_host="imap.example.com",
            imap_port=993,
            imap_security="ssl",
            smtp_host="smtp.example.com",
            smtp_port=465,
            smtp_security="ssl",
            username=address,
            password_blob="mock-blob",
        )
        return account_id

    def test_kb_folder_move_and_cycle_guard(self):
        root_a = self._dispatch("kbFolder.create", {"name": "Projects"})["folder"]
        child_b = self._dispatch(
            "kbFolder.create", {"name": "Client B", "parentId": root_a["id"]}
        )["folder"]
        grandchild_c = self._dispatch(
            "kbFolder.create", {"name": "Quotes", "parentId": child_b["id"]}
        )["folder"]
        root_d = self._dispatch("kbFolder.create", {"name": "Archive"})["folder"]

        # Self-move rejected
        with self.assertRaises(MailCoreError) as ctx:
            self._dispatch("kbFolder.move", {"id": root_a["id"], "parentId": root_a["id"]})
        self.assertEqual(ctx.exception.code, "BAD_REQUEST")

        # Moving into descendant rejected
        with self.assertRaises(MailCoreError) as ctx:
            self._dispatch("kbFolder.move", {"id": root_a["id"], "parentId": grandchild_c["id"]})
        self.assertEqual(ctx.exception.code, "BAD_REQUEST")

        # Missing parent rejected
        with self.assertRaises(MailCoreError) as ctx:
            self._dispatch("kbFolder.move", {"id": child_b["id"], "parentId": "kbf_missing"})
        self.assertEqual(ctx.exception.code, "NOT_FOUND")

        # Valid move under root_d
        moved = self._dispatch("kbFolder.move", {"id": child_b["id"], "parentId": root_d["id"]})["folder"]
        self.assertEqual(moved["parentId"], root_d["id"])

        # Valid move back to root
        to_root = self._dispatch("kbFolder.move", {"id": child_b["id"], "parentId": ""})["folder"]
        self.assertEqual(to_root["parentId"], "")

        # Assign and clear items
        self._dispatch(
            "kbFolder.assign",
            {
                "folderId": root_d["id"],
                "items": [{"itemKind": "attachment", "itemId": "att_1"}],
                "replace": True,
            },
        )
        listed = self._dispatch("kbFolder.list", {})
        self.assertEqual(len(listed["items"]), 1)
        cleared = self._dispatch(
            "kbFolder.clearItems",
            {"items": [{"itemKind": "attachment", "itemId": "att_1"}]},
        )
        self.assertEqual(cleared["cleared"], 1)
        self.assertEqual(self._dispatch("kbFolder.list", {})["items"], [])

    def test_template_in_place_update_and_get(self):
        created = self._dispatch(
            "template.add", {"name": "Follow-up", "subject": "Hi", "body": "Body v1"}
        )
        tid = created["id"]
        fetched = self._dispatch("template.get", {"id": tid})["template"]
        self.assertEqual(fetched["body"], "Body v1")

        updated = self._dispatch(
            "template.add",
            {"id": tid, "name": "Follow-up v2", "subject": "Hello", "body": "Body v2"},
        )
        self.assertEqual(updated["id"], tid)
        self.assertTrue(updated["updated"])
        templates = self._dispatch("template.list", {})["templates"]
        self.assertEqual(len(templates), 1)
        self.assertEqual(templates[0]["name"], "Follow-up v2")
        self.assertEqual(templates[0]["body"], "Body v2")

    def test_draft_send_direct_success_and_smtp_error_sanitized(self):
        account_id = self._seed_account()
        draft = self._dispatch(
            "draft.save",
            {
                "accountId": account_id,
                "to": "bob@example.com",
                "subject": "Direct test",
                "body": "Hello direct!",
            },
        )
        with mock.patch.object(sender, "send_draft", return_value="<msg-direct-1@example.com>") as mock_send:
            res = self._dispatch("draft.sendDirect", {"draftId": draft["id"]})
        self.assertTrue(res["sent"])
        self.assertEqual(res["messageId"], "<msg-direct-1@example.com>")
        mock_send.assert_called_once()
        self.assertEqual(self._dispatch("draft.get", {"id": draft["id"]})["status"], "sent")
        actions = self.service.store.list_mail_actions("direct-user-send")
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["result"], "sent")

        draft2 = self._dispatch(
            "draft.save",
            {
                "accountId": account_id,
                "to": "bob@example.com",
                "subject": "Fail test",
                "body": "Hello fail!",
            },
        )
        with mock.patch.object(
            sender, "send_draft", side_effect=RuntimeError("auth failed for secret-pw-123")
        ):
            with self.assertRaises(MailCoreError) as ctx:
                self._dispatch("draft.sendDirect", {"draftId": draft2["id"]})
        self.assertEqual(ctx.exception.code, "SMTP_ERROR")
        self.assertNotIn("secret-pw-123", ctx.exception.message)
        actions = self.service.store.list_mail_actions("direct-user-send")
        self.assertEqual(len(actions), 2)
        self.assertEqual({a["result"] for a in actions}, {"sent", "failed"})

    def test_contact_groups_and_blacklist_bidirectional_sync(self):
        # Built-in groups cannot be deleted
        for builtin_id in ("", "__uncategorized__", "__blacklist__"):
            with self.assertRaises(MailCoreError) as ctx:
                self._dispatch("contactGroup.delete", {"id": builtin_id})
            self.assertEqual(ctx.exception.code, "BAD_REQUEST")

        # Reserved names rejected
        with self.assertRaises(MailCoreError):
            self._dispatch("contactGroup.create", {"name": "黑名单"})
        with self.assertRaises(MailCoreError):
            self._dispatch("contactGroup.create", {"name": "未分类"})

        vip = self._dispatch("contactGroup.create", {"name": "VIP客户"})["group"]
        c1 = self._dispatch(
            "contact.add",
            {"name": "Alice", "email": "alice@client.com", "groupId": vip["id"]},
        )["id"]
        c2 = self._dispatch(
            "contact.add",
            {"name": "Bob", "email": "bob@client.com"},
        )["id"]

        listed_contacts = {c["id"]: c for c in self._dispatch("contact.list", {})["contacts"]}
        self.assertEqual(listed_contacts[c1]["groupId"], vip["id"])
        self.assertEqual(listed_contacts[c2]["groupId"], "")

        # Deleting custom group moves its contacts back to uncategorized ('')
        self._dispatch("contactGroup.delete", {"id": vip["id"]})
        listed_contacts = {c["id"]: c for c in self._dispatch("contact.list", {})["contacts"]}
        self.assertEqual(listed_contacts[c1]["groupId"], "")

        # Updating contact into blacklist adds to blocked_senders
        self._dispatch("contact.update", {"id": c2, "groupId": BLACKLIST_GROUP_ID})
        blocked = [row["email"] for row in self._dispatch("blocklist.list", {})["blocked"]]
        self.assertIn("bob@client.com", blocked)

        # Updating contact out of blacklist removes from blocked_senders
        self._dispatch("contact.update", {"id": c2, "groupId": ""})
        blocked = [row["email"] for row in self._dispatch("blocklist.list", {})["blocked"]]
        self.assertNotIn("bob@client.com", blocked)

        # Blocking unknown sender creates a blacklist contact & moves existing INBOX mail to Junk
        account_id = self._seed_account()
        self.service.store.replace_folders(
            account_id,
            [{"name": "INBOX", "delimiter": "/", "flags": []}, {"name": "Spam", "delimiter": "/", "flags": ["\\Junk"]}],
        )
        self.service.store.insert_message(
            account_id=account_id,
            folder="INBOX",
            uidvalidity=1,
            uid=101,
            message_id="<spam1@bad.org>",
            subject="Buy now",
            from_addr="Spammer <spam@bad.org>",
            to_addr="me@example.com",
            date="2026-12-08T00:00:00+00:00",
            snippet="promo",
            body_text="promo",
            todo_state="pending",
        )
        with mock.patch.object(sync, "move_messages_remote", side_effect=RuntimeError("offline")):
            res = self._dispatch(
                "blocklist.add",
                {"email": "spam@bad.org", "name": "Spammer", "accountId": account_id},
            )
        self.assertTrue(res["blocked"])
        self.assertEqual(res["movedMessages"], 1)
        spam_contact = self.service.store.get_contact(res["contactId"])
        self.assertEqual(spam_contact["groupId"], BLACKLIST_GROUP_ID)

        # Existing inbox message was moved locally to Spam and cleared from pending todo
        _, inbox_msgs = self.service.store.list_messages(account_id=account_id, folder="INBOX")
        _, spam_msgs = self.service.store.list_messages(account_id=account_id, folder="Spam")
        self.assertEqual(len(inbox_msgs), 0)
        self.assertEqual(len(spam_msgs), 1)
        self.assertEqual(
            self._dispatch("todo.list", {"accountId": account_id, "state": "pending"})["todos"],
            [],
        )

        # New incoming sync message from blocked sender routes directly to Spam with empty todo_state
        sync._insert(
            self.service.store,
            account_id,
            "INBOX",
            1,
            102,
            {
                "messageId": "<spam2@bad.org>",
                "inReplyTo": "",
                "references": "",
                "subject": "Another promo",
                "fromAddr": "Spammer <spam@bad.org>",
                "toAddr": "me@example.com",
                "ccAddr": "",
                "date": "2026-12-08T01:00:00+00:00",
                "snippet": "promo 2",
                "text": "promo 2",
                "html": "",
                "size": 100,
                "attachments": [],
            },
            todo_state="pending",
        )
        _, inbox_msgs = self.service.store.list_messages(account_id=account_id, folder="INBOX")
        _, spam_msgs = self.service.store.list_messages(account_id=account_id, folder="Spam")
        self.assertEqual(len(inbox_msgs), 0)
        self.assertEqual(len(spam_msgs), 2)
        self.assertEqual(
            self._dispatch("todo.list", {"accountId": account_id, "state": "pending"})["todos"],
            [],
        )

        # Unblocking moves contact back to uncategorized
        self._dispatch("blocklist.remove", {"email": "spam@bad.org"})
        spam_contact_after = self.service.store.get_contact(res["contactId"])
        self.assertEqual(spam_contact_after["groupId"], "")

    def test_schema_v17_migration(self):
        self.assertGreaterEqual(SCHEMA_VERSION, 17)
        self.assertEqual(self.service.store.schema_version, SCHEMA_VERSION)

    def test_dynamic_folders_and_unread_by_folder(self):
        account_id = self.service.store.add_account(
            account_id="acc_dyn_1",
            address="dyn@example.com",
            imap_host="imap.example.com",
            imap_port=993,
            imap_security="ssl",
            username="dyn@example.com",
        )
        self.service.store.replace_folders(
            account_id,
            [
                {"name": "INBOX", "delimiter": "/", "flags": []},
                {"name": "Sent", "delimiter": "/", "flags": ["\\Sent"]},
                {"name": "客户/华东", "delimiter": "/", "flags": []},
                {"name": "Archive", "delimiter": "/", "flags": ["\\Archive"]},
            ],
        )
        self.service.store.insert_message(
            account_id=account_id,
            folder="客户/华东",
            uidvalidity=1,
            uid=11,
            message_id="<c1@example.com>",
            subject="华东报价",
            from_addr="vip@client.com",
            to_addr="dyn@example.com",
            date="2026-12-08T00:00:00+00:00",
            snippet="hi",
            body_text="hi",
            seen=False,
        )
        self.service.store.insert_message(
            account_id=account_id,
            folder="客户/华东",
            uidvalidity=1,
            uid=12,
            message_id="<c2@example.com>",
            subject="已读回执",
            from_addr="vip@client.com",
            to_addr="dyn@example.com",
            date="2026-12-08T00:05:00+00:00",
            snippet="ok",
            body_text="ok",
            seen=True,
        )

        all_folders = self._dispatch("folder.listAll", {})["foldersByAccount"]
        self.assertIn(account_id, all_folders)
        self.assertEqual([f["name"] for f in all_folders[account_id]], ["INBOX", "Sent", "客户/华东", "Archive"])

        status = self._dispatch("sync.status", {})
        self.assertIn(account_id, status["foldersByAccount"])
        self.assertEqual(status["counters"]["unreadByFolder"][account_id]["客户/华东"], 1)

        # POP3 folder.refresh returns INBOX cleanly without IMAP network calls
        pop_id = self.service.store.add_account(
            account_id="acc_pop_dyn",
            address="pop@example.com",
            protocol="pop3",
            imap_host="pop.example.com",
            imap_port=995,
            imap_security="ssl",
            username="pop@example.com",
        )
        self.service.store.set_credential(pop_id, b"test-cred")
        refreshed = self._dispatch("folder.refresh", {"accountId": pop_id})
        self.assertEqual([f["name"] for f in refreshed["folders"]], ["INBOX"])


if __name__ == "__main__":
    unittest.main()
