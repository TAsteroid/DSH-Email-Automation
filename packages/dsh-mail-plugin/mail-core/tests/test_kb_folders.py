"""Custom Knowledge Base folders (schema v16): migration, store CRUD and RPC."""

from __future__ import annotations

import sqlite3
import unittest
from pathlib import Path

from mail_core.protocol import BAD_REQUEST, NOT_FOUND, MailCoreError
from mail_core.service import Service
from mail_core.store import MIGRATIONS, SCHEMA_VERSION, Store
from tests.support import install_test_crypto, workspace_temporary_directory


ACCOUNT_ROW = """
INSERT INTO accounts (
    id, address, display_name, imap_host, imap_port, imap_security,
    smtp_host, smtp_port, smtp_security, username, password_blob,
    enabled, created_at, updated_at
) VALUES (
    'acc_1', 'me@example.com', 'Me', 'imap.example.com', 993, 'ssl',
    '', 465, 'ssl', 'me@example.com', NULL,
    1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
)
"""

MESSAGE_ROW = """
INSERT INTO messages (id, account_id, folder, uid, subject, created_at)
VALUES ('msg_1', 'acc_1', 'INBOX', 1, 'Contract', '2026-01-01T00:00:00Z')
"""


class SchemaV16MigrationTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    def test_v15_upgrades_to_v16_preserving_existing_data(self):
        db = self.tmp / "v15.db"
        conn = sqlite3.connect(str(db))
        try:
            conn.execute("PRAGMA synchronous = OFF")
            for ver in range(1, 16):
                step = MIGRATIONS[ver]
                if isinstance(step, str):
                    conn.executescript(step)
                else:
                    step(conn)
            conn.execute("PRAGMA user_version = 15")
            conn.execute(ACCOUNT_ROW)
            conn.execute(MESSAGE_ROW)
            conn.execute(
                "INSERT INTO summaries (id, message_id, category, summary, created_at) "
                "VALUES ('sum_1', 'msg_1', '合同协议', '关键条款', '2026-01-02T00:00:00Z')"
            )
            conn.commit()
        finally:
            conn.close()

        store = Store(db)
        self.addCleanup(store.close)
        self.assertEqual(store.migrate(), SCHEMA_VERSION)
        self.assertGreaterEqual(SCHEMA_VERSION, 16)
        # Idempotent re-run
        self.assertEqual(store.migrate(), SCHEMA_VERSION)

        # Existing summary stays intact and KB folders start empty
        self.assertEqual(store.count_summaries(), 1)
        listed = store.list_kb_folders()
        self.assertEqual(listed["folders"], [])
        self.assertEqual(listed["items"], [])


class KbFolderServiceTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)
        self.service = Service(self.tmp)
        self.addCleanup(self.service.store.close)

        # Seed one account, message, summary and attachment
        conn = self.service.store._conn
        with conn:
            conn.execute(ACCOUNT_ROW)
            conn.execute(MESSAGE_ROW)
            conn.execute(
                "INSERT INTO summaries (id, message_id, category, summary, created_at) "
                "VALUES ('sum_1', 'msg_1', '合同协议', '摘要内容', '2026-01-02T00:00:00Z')"
            )
            conn.execute(
                "INSERT INTO attachments (id, message_id, part_id, filename, content_type, size, fetched_at, local_path, created_at) "
                "VALUES ('att_1', 'msg_1', '2', 'contract.pdf', 'application/pdf', 1024, '2026-01-02T00:00:00Z', 'contract.pdf', '2026-01-02T00:00:00Z')"
            )

    def _call(self, method: str, params: dict | None = None) -> dict:
        return self.service.dispatch(method, params or {})

    def test_create_rename_list_and_validation(self):
        created = self._call("kbFolder.create", {"name": "Q4 合同归档"})
        folder = created["folder"]
        self.assertTrue(folder["id"].startswith("kbf_"))
        self.assertEqual(folder["name"], "Q4 合同归档")
        self.assertEqual(folder["itemCount"], 0)

        renamed = self._call("kbFolder.rename", {"id": folder["id"], "name": "核心客户合同"})
        self.assertEqual(renamed["folder"]["name"], "核心客户合同")

        listed = self._call("kbFolder.list")
        self.assertEqual(len(listed["folders"]), 1)
        self.assertEqual(listed["folders"][0]["name"], "核心客户合同")

        with self.assertRaises(MailCoreError) as ctx_blank:
            self._call("kbFolder.create", {"name": "   "})
        self.assertEqual(ctx_blank.exception.code, BAD_REQUEST)

        with self.assertRaises(MailCoreError) as ctx_parent:
            self._call("kbFolder.create", {"name": "子目录", "parentId": "kbf_missing"})
        self.assertEqual(ctx_parent.exception.code, NOT_FOUND)

        with self.assertRaises(MailCoreError) as ctx_rename_missing:
            self._call("kbFolder.rename", {"id": "kbf_missing", "name": "X"})
        self.assertEqual(ctx_rename_missing.exception.code, NOT_FOUND)

    def test_assign_multi_folder_move_unassign_and_delete_preserves_files(self):
        f1 = self._call("kbFolder.create", {"name": "项目 A"})["folder"]
        f2 = self._call("kbFolder.create", {"name": "财务资料"})["folder"]
        child = self._call("kbFolder.create", {"name": "子文件夹", "parentId": f1["id"]})["folder"]

        # Batch assign both a summary and an attachment to f1
        res = self._call(
            "kbFolder.assign",
            {
                "folderId": f1["id"],
                "items": [
                    {"itemKind": "summary", "itemId": "sum_1"},
                    {"itemKind": "attachment", "itemId": "att_1"},
                ],
            },
        )
        self.assertEqual(res["assigned"], 2)

        # Idempotent duplicate assign + multi-folder assign (replace=False)
        self._call("kbFolder.assign", {"folderId": f1["id"], "itemKind": "attachment", "itemId": "att_1"})
        self._call("kbFolder.assign", {"folderId": f2["id"], "itemKind": "attachment", "itemId": "att_1"})

        listed = self._call("kbFolder.list")
        counts = {f["id"]: f["itemCount"] for f in listed["folders"]}
        self.assertEqual(counts[f1["id"]], 2)
        self.assertEqual(counts[f2["id"]], 1)

        # Exclusive move (replace=True) moves att_1 solely into f2
        self._call(
            "kbFolder.assign",
            {"folderId": f2["id"], "itemKind": "attachment", "itemId": "att_1", "replace": True},
        )
        listed = self._call("kbFolder.list")
        att_folders = [it["folderId"] for it in listed["items"] if it["itemId"] == "att_1"]
        self.assertEqual(att_folders, [f2["id"]])

        # Unassign att_1 from f2
        un = self._call("kbFolder.unassign", {"folderId": f2["id"], "itemKind": "attachment", "itemId": "att_1"})
        self.assertTrue(un["removed"])
        listed = self._call("kbFolder.list")
        self.assertEqual([it for it in listed["items"] if it["itemId"] == "att_1"], [])

        # Delete f1: removes links, reparents child to root '', NEVER deletes sum_1 or att_1
        deleted = self._call("kbFolder.delete", {"id": f1["id"]})
        self.assertTrue(deleted["deleted"])
        listed = self._call("kbFolder.list")
        folder_map = {f["id"]: f for f in listed["folders"]}
        self.assertNotIn(f1["id"], folder_map)
        self.assertEqual(folder_map[child["id"]]["parentId"], "")
        self.assertEqual(listed["items"], [])

        # Underlying summary and attachment rows MUST remain untouched!
        self.assertEqual(self.service.store.count_summaries(), 1)
        atts = self.service.store.list_attachments(message_id="msg_1")
        self.assertEqual(len(atts), 1)
        self.assertEqual(atts[0]["id"], "att_1")

    def test_invalid_item_kind_and_summary_delete_cleanup(self):
        f1 = self._call("kbFolder.create", {"name": "合同"})["folder"]
        with self.assertRaises(MailCoreError) as ctx_kind:
            self._call("kbFolder.assign", {"folderId": f1["id"], "itemKind": "unknown", "itemId": "x"})
        self.assertEqual(ctx_kind.exception.code, BAD_REQUEST)

        self._call("kbFolder.assign", {"folderId": f1["id"], "itemKind": "summary", "itemId": "sum_1"})
        self._call("summary.delete", {"id": "sum_1"})
        listed = self._call("kbFolder.list")
        self.assertEqual(listed["items"], [])


if __name__ == "__main__":
    unittest.main()
