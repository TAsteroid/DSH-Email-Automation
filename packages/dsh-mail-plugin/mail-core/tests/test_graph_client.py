"""Comprehensive tests for Microsoft Graph API client & Service integration."""

from __future__ import annotations

import base64
import email as email_mod
import hashlib
import json
import unittest
import urllib.parse
from pathlib import Path

from mail_core import graph_client, oauth
from mail_core.protocol import GRAPH_ERROR, MailCoreError
from mail_core.service import Service
from tests.support import install_test_crypto, workspace_temporary_directory


def _json_resp(status: int, payload: dict, headers: dict | None = None):
    return (
        status,
        headers or {"content-type": "application/json"},
        json.dumps(payload).encode("utf-8"),
    )


class GraphClientTests(unittest.TestCase):
    def setUp(self):
        install_test_crypto(self)
        self._tmp = workspace_temporary_directory()
        self.addCleanup(self._tmp.cleanup)
        self.service = Service(Path(self._tmp.name) / "data")
        self.addCleanup(self.service.close)
        self.account_id = self._add_graph_account()

    def _add_graph_account(
        self,
        *,
        access_token: str = "eyJ.initial_graph_token",
        refresh_token: str = "0.graph_refresh_tok",
        expires_at: float = 2_000_000_000.0,
    ) -> str:
        acc_id = "acc_graph_1"
        self.service.store.add_account(
            account_id=acc_id,
            address="carol@contoso.com",
            display_name="Carol",
            protocol="graph",
            provider="microsoft",
            auth_type="oauth2",
            oauth_config={
                "provider": "microsoft",
                "clientId": "ms-client-id-1",
                "tenantId": "common",
            },
            imap_host="",
            imap_port=0,
            imap_security="ssl",
            smtp_host="",
            smtp_port=0,
            smtp_security="ssl",
            username="carol@contoso.com",
            password_blob=oauth.encrypt_token_bundle(
                {
                    "accessToken": access_token,
                    "refreshToken": refresh_token,
                    "expiresAt": expires_at,
                }
            ),
            enabled=True,
        )
        return acc_id

    # -- 1. Folder discovery & special-use normalization -------------------

    def test_recursive_folder_discovery_and_special_use_mapping(self):
        def fake_graph(method, url, body, headers, timeout):
            parsed = urllib.parse.urlsplit(url)
            path = parsed.path
            if path.endswith("/mailFolders/inbox"):
                return _json_resp(200, {"id": "fid_inbox", "displayName": "收件箱"})
            if path.endswith("/mailFolders/sentitems"):
                return _json_resp(200, {"id": "fid_sent", "displayName": "Sent Items"})
            if path.endswith("/mailFolders/drafts"):
                return _json_resp(200, {"id": "fid_drafts", "displayName": "Drafts"})
            if path.endswith("/mailFolders/deleteditems"):
                return _json_resp(200, {"id": "fid_trash", "displayName": "Deleted Items"})
            if path.endswith("/mailFolders/junkemail"):
                return _json_resp(200, {"id": "fid_junk", "displayName": "Junk Email"})
            if path.endswith("/mailFolders/archive"):
                return _json_resp(200, {"id": "fid_archive", "displayName": "Archive"})
            if path.endswith("/me/mailFolders") and "page2" not in parsed.query:
                return _json_resp(
                    200,
                    {
                        "value": [
                            {"id": "fid_sent", "displayName": "Sent Items", "childFolderCount": 0},
                            {"id": "fid_inbox", "displayName": "收件箱", "childFolderCount": 0},
                            {"id": "fid_projects", "displayName": "Projects", "childFolderCount": 1},
                        ],
                        "@odata.nextLink": f"{graph_client.GRAPH_BASE_URL}/me/mailFolders?page2=1",
                    },
                )
            if path.endswith("/me/mailFolders") and "page2" in parsed.query:
                return _json_resp(
                    200,
                    {
                        "value": [
                            {"id": "fid_drafts", "displayName": "Drafts", "childFolderCount": 0},
                            {"id": "fid_trash", "displayName": "Deleted Items", "childFolderCount": 0},
                            {"id": "fid_junk", "displayName": "Junk Email", "childFolderCount": 0},
                            {"id": "fid_archive", "displayName": "Archive", "childFolderCount": 0},
                        ]
                    },
                )
            if path.endswith("/mailFolders/fid_projects/childFolders"):
                return _json_resp(
                    200,
                    {
                        "value": [
                            {"id": "fid_proj_2026", "displayName": "2026", "childFolderCount": 0},
                        ]
                    },
                )
            return _json_resp(404, {"error": {"code": "ErrorItemNotFound", "message": "not found"}})

        self.service._graph_http_opener = fake_graph
        tested = self.service.dispatch("account.test", {"id": self.account_id})
        self.assertTrue(tested["ok"])
        self.assertEqual(tested["protocol"], "graph")
        self.assertNotIn("smtp", tested)

        by_name = {f["name"]: f for f in tested["folders"]}
        self.assertEqual(tested["folders"][0]["name"], "INBOX")
        self.assertEqual(by_name["INBOX"]["remoteId"], "fid_inbox")
        self.assertEqual(by_name["Sent Items"]["flags"], ["\\Sent"])
        self.assertEqual(by_name["Drafts"]["flags"], ["\\Drafts"])
        self.assertEqual(by_name["Deleted Items"]["flags"], ["\\Trash"])
        self.assertEqual(by_name["Junk Email"]["flags"], ["\\Junk"])
        self.assertEqual(by_name["Archive"]["flags"], ["\\Archive"])
        self.assertIn("Projects/2026", by_name)
        self.assertEqual(by_name["Projects/2026"]["remoteId"], "fid_proj_2026")

        # Verify folder.refresh also works for Graph.
        refreshed = self.service.dispatch("folder.refresh", {"accountId": self.account_id})
        self.assertEqual(len(refreshed["folders"]), len(tested["folders"]))

    # -- 2. Delta incremental sync, isRead updates, @removed, 410 Gone -----

    def test_delta_sync_incremental_updates_removed_and_410_recovery(self):
        self.service.store.replace_folders(
            self.account_id,
            [
                {"name": "INBOX", "delimiter": "/", "flags": [], "remoteId": "fid_inbox"},
                {"name": "Junk Email", "delimiter": "/", "flags": ["\\Junk"], "remoteId": "fid_junk"},
            ],
        )

        phase = {"step": 1}

        def fake_graph(method, url, body, headers, timeout):
            if "/attachments" in url and "msg_1" in url:
                return _json_resp(
                    200,
                    {
                        "value": [
                            {
                                "id": "att_pdf_1",
                                "name": "quote.pdf",
                                "contentType": "application/pdf",
                                "size": 1234,
                                "isInline": False,
                                "contentId": "",
                            },
                            {
                                "id": "att_inline_1",
                                "name": "logo.png",
                                "contentType": "image/png",
                                "size": 200,
                                "isInline": True,
                                "contentId": "logo_cid",
                            },
                        ]
                    },
                )
            if "delta_token=step1" in url:
                if phase["step"] == 2:
                    return _json_resp(
                        200,
                        {
                            "value": [
                                # Existing message read state flipped to True
                                {"id": "msg_1", "isRead": True},
                                # Removed message tombstone
                                {"id": "msg_2", "@removed": {"reason": "deleted"}},
                                # Brand new unread message -> todo_state='pending'
                                {
                                    "id": "msg_3",
                                    "internetMessageId": "<m3@contoso.com>",
                                    "subject": "Follow-up",
                                    "from": {"emailAddress": {"name": "Alice", "address": "alice@example.com"}},
                                    "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                                    "receivedDateTime": "2026-12-12T08:00:00Z",
                                    "bodyPreview": "Please review",
                                    "body": {"contentType": "text", "content": "Please review ASAP"},
                                    "isRead": False,
                                    "hasAttachments": False,
                                },
                            ],
                            "@odata.deltaLink": f"{graph_client.GRAPH_BASE_URL}/me/mailFolders/fid_inbox/messages/delta?delta_token=step2",
                        },
                    )
            if "delta_token=step2" in url:
                # Simulate expired delta token -> 410 Gone
                return _json_resp(410, {"error": {"code": "syncStateNotFound", "message": "Delta token expired"}})
            if "/messages/delta" in url:
                if phase["step"] == 1:
                    return _json_resp(
                        200,
                        {
                            "value": [
                                {
                                    "id": "msg_1",
                                    "internetMessageId": "<m1@contoso.com>",
                                    "subject": "Initial Mail",
                                    "from": {"emailAddress": {"name": "Bob", "address": "bob@example.com"}},
                                    "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                                    "ccRecipients": [{"emailAddress": {"name": "Dan", "address": "dan@example.com"}}],
                                    "receivedDateTime": "2026-12-11T10:00:00Z",
                                    "bodyPreview": "Hello HTML",
                                    "body": {"contentType": "html", "content": "<p>Hello <b>HTML</b></p>"},
                                    "isRead": False,
                                    "hasAttachments": True,
                                },
                                {
                                    "id": "msg_2",
                                    "internetMessageId": "<m2@contoso.com>",
                                    "subject": "To Be Deleted",
                                    "from": {"emailAddress": {"address": "bob@example.com"}},
                                    "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                                    "receivedDateTime": "2026-12-11T09:00:00Z",
                                    "bodyPreview": "Bye",
                                    "body": {"contentType": "text", "content": "Bye"},
                                    "isRead": True,
                                    "hasAttachments": False,
                                },
                            ],
                            "@odata.deltaLink": f"{graph_client.GRAPH_BASE_URL}/me/mailFolders/fid_inbox/messages/delta?delta_token=step1",
                        },
                    )
                # Recovery after 410 Gone
                return _json_resp(
                    200,
                    {
                        "value": [
                            {
                                "id": "msg_4",
                                "internetMessageId": "<m4@contoso.com>",
                                "subject": "Recovered After 410",
                                "from": {"emailAddress": {"address": "recover@example.com"}},
                                "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                                "receivedDateTime": "2026-12-12T09:00:00Z",
                                "bodyPreview": "Back online",
                                "body": {"contentType": "text", "content": "Back online"},
                                "isRead": False,
                                "hasAttachments": False,
                            }
                        ],
                        "@odata.deltaLink": f"{graph_client.GRAPH_BASE_URL}/me/mailFolders/fid_inbox/messages/delta?delta_token=step3",
                    },
                )
            return _json_resp(404, {"error": {"code": "NotFound", "message": url}})

        self.service._graph_http_opener = fake_graph

        # Step 1: initial sync (baseline -> todo_state='')
        res1 = self.service.dispatch("sync.run", {"accountId": self.account_id, "folder": "INBOX"})
        self.assertEqual(res1["stored"], 2)
        m1 = self.service.store.get_message_by_remote_id(self.account_id, "msg_1")
        self.assertIsNotNone(m1)
        self.assertFalse(m1["seen"])
        todos_step1 = self.service.dispatch("todo.list", {"state": "pending"})["todos"]
        self.assertEqual(todos_step1, [])
        atts = self.service.store.list_attachments(message_id=m1["id"])
        self.assertEqual(len(atts), 1)
        att_detail = self.service.store.get_attachment(atts[0]["id"])
        self.assertEqual(att_detail["partId"], "att_pdf_1")
        self.assertEqual(att_detail["filename"], "quote.pdf")

        # Step 2: incremental delta -> msg_1 seen=True, msg_2 deleted, msg_3 pending
        phase["step"] = 2
        res2 = self.service.dispatch("sync.run", {"accountId": self.account_id, "folder": "INBOX"})
        self.assertEqual(res2["stored"], 1)
        self.assertTrue(self.service.store.get_message_by_remote_id(self.account_id, "msg_1")["seen"])
        self.assertIsNone(self.service.store.get_message_by_remote_id(self.account_id, "msg_2"))
        m3 = self.service.store.get_message_by_remote_id(self.account_id, "msg_3")
        self.assertIsNotNone(m3)
        todos_step2 = self.service.dispatch("todo.list", {"state": "pending"})["todos"]
        self.assertEqual([item["messageId"] for item in todos_step2], [m3["id"]])

        # Step 3: 410 Gone -> clears delta token & recovers seamlessly
        phase["step"] = 3
        res3 = self.service.dispatch("sync.run", {"accountId": self.account_id, "folder": "INBOX"})
        self.assertEqual(res3["stored"], 1)
        self.assertIsNotNone(self.service.store.get_message_by_remote_id(self.account_id, "msg_4"))
        state = self.service.store.get_sync_state(self.account_id, "INBOX")
        self.assertIn("delta_token=step3", state["deltaToken"])

    # -- 3. History backfill leaves delta_token untouched ------------------

    def test_history_backfill_preserves_delta_token(self):
        self.service.store.replace_folders(
            self.account_id,
            [{"name": "INBOX", "delimiter": "/", "flags": [], "remoteId": "fid_inbox"}],
        )
        self.service.store.set_sync_state(
            self.account_id, "INBOX", delta_token="https://graph/keep_me"
        )

        seen_urls = []

        def fake_graph(method, url, body, headers, timeout):
            seen_urls.append(url)
            return _json_resp(
                200,
                {
                    "value": [
                        {
                            "id": "msg_old_1",
                            "internetMessageId": "<old1@contoso.com>",
                            "subject": "Older Mail",
                            "from": {"emailAddress": {"address": "old@example.com"}},
                            "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                            "receivedDateTime": "2025-06-01T12:00:00Z",
                            "bodyPreview": "Historical",
                            "body": {"contentType": "text", "content": "Historical body"},
                            "isRead": True,
                            "hasAttachments": False,
                        }
                    ]
                },
            )

        self.service._graph_http_opener = fake_graph
        bf = self.service.dispatch(
            "history.backfill",
            {
                "accountId": self.account_id,
                "folder": "INBOX",
                "before": "2026-01-01T00:00:00Z",
                "limit": 20,
            },
        )
        self.assertEqual(bf["stored"], 1)
        self.assertEqual(bf["oldestDate"], "2025-06-01T12:00:00Z")
        self.assertIn("receivedDateTime", urllib.parse.unquote(seen_urls[0]))
        self.assertEqual(
            self.service.store.get_sync_state(self.account_id, "INBOX")["deltaToken"],
            "https://graph/keep_me",
        )
        # Idempotent second call stores 0
        bf2 = self.service.dispatch(
            "history.backfill",
            {
                "accountId": self.account_id,
                "folder": "INBOX",
                "before": "2026-01-01T00:00:00Z",
                "limit": 20,
            },
        )
        self.assertEqual(bf2["stored"], 0)

    # -- 4. Batch markSeen, move, delete (soft & permanent), restore -------

    def test_batch_mark_seen_move_delete_and_restore(self):
        self.service.store.replace_folders(
            self.account_id,
            [
                {"name": "INBOX", "delimiter": "/", "flags": [], "remoteId": "fid_inbox"},
                {"name": "Archive", "delimiter": "/", "flags": ["\\Archive"], "remoteId": "fid_archive"},
                {"name": "Deleted Items", "delimiter": "/", "flags": ["\\Trash"], "remoteId": "fid_trash"},
                {"name": "Junk Email", "delimiter": "/", "flags": ["\\Junk"], "remoteId": "fid_junk"},
            ],
        )

        # Insert 25 unread messages to exercise /$batch chunking (20 + 5).
        local_ids = []
        for idx in range(25):
            rid = f"AAMkMsg_{idx}"
            self.service.store.insert_message(
                account_id=self.account_id,
                folder="INBOX",
                uidvalidity=0,
                uid=graph_client.graph_message_uid(rid),
                remote_id=rid,
                message_id=f"<m{idx}@contoso.com>",
                subject=f"Msg {idx}",
                from_addr="spam@bad.example" if idx == 24 else "peer@example.com",
                seen=False,
            )
            local_ids.append(self.service.store.get_message_by_remote_id(self.account_id, rid)["id"])

        # Also insert one message already in Trash for restore & permanent delete tests.
        self.service.store.insert_message(
            account_id=self.account_id,
            folder="Deleted Items",
            uidvalidity=0,
            uid=graph_client.graph_message_uid("AAMkTrash_1"),
            remote_id="AAMkTrash_1",
            message_id="<trash1@contoso.com>",
            subject="Trashed",
        )
        trash_msg_id = self.service.store.get_message_by_remote_id(self.account_id, "AAMkTrash_1")["id"]

        recorded = []

        def fake_graph(method, url, body, headers, timeout):
            payload = json.loads(body.decode("utf-8")) if body else None
            recorded.append((method, url, payload))
            if url.endswith("/$batch"):
                return _json_resp(200, {"responses": [{"id": r["id"], "status": 200} for r in payload["requests"]]})
            if method == "DELETE":
                return (204, {}, b"")
            return _json_resp(200, {"id": "ok"})

        self.service._graph_http_opener = fake_graph

        # 1) markSeen across 25 messages -> 2 /$batch calls (20 + 5)
        seen_res = self.service.dispatch("message.markSeen", {"ids": local_ids, "seen": True})
        self.assertEqual(seen_res["updated"], 25)
        self.assertTrue(seen_res["remote"])
        batch_calls = [r for r in recorded if r[1].endswith("/$batch")]
        self.assertEqual(len(batch_calls), 2)
        self.assertEqual(len(batch_calls[0][2]["requests"]), 20)
        self.assertEqual(len(batch_calls[1][2]["requests"]), 5)

        # 2) move message to Archive -> POST /move {destinationId: fid_archive}
        move_res = self.service.dispatch("message.move", {"ids": [local_ids[0]], "folder": "Archive"})
        self.assertEqual(move_res["moved"], 1)
        self.assertIsNone(self.service.store.get_message(local_ids[0]))
        move_call = [r for r in recorded if "/move" in r[1]][-1]
        self.assertEqual(move_call[2]["destinationId"], "fid_archive")

        # 3) soft delete -> move to deleteditems
        del_soft = self.service.dispatch("message.delete", {"id": local_ids[1], "permanent": False})
        self.assertEqual(del_soft, {"deleted": True, "trashed": True, "localOnly": False})
        self.assertEqual(recorded[-1][2]["destinationId"], "deleteditems")

        # 4) permanent delete -> DELETE /me/messages/{id}
        del_perm = self.service.dispatch("message.delete", {"id": local_ids[2], "permanent": True})
        self.assertEqual(del_perm, {"deleted": True, "trashed": False, "localOnly": False})
        self.assertEqual(recorded[-1][0], "DELETE")

        # 5) restore from Deleted Items -> move to fid_inbox
        rest_res = self.service.dispatch("message.restore", {"id": trash_msg_id, "folder": "INBOX"})
        self.assertEqual(rest_res, {"restored": True, "folder": "INBOX"})
        self.assertEqual(recorded[-1][2]["destinationId"], "fid_inbox")

        # 6) blocklist.add moves existing INBOX mail from sender to Junk remotely + locally
        blk = self.service.dispatch("blocklist.add", {"email": "spam@bad.example"})
        self.assertEqual(blk["movedMessages"], 1)
        self.assertEqual(recorded[-1][2]["destinationId"], "fid_junk")

    # -- 5. Attachment download & inline CID hydration ---------------------

    def test_attachment_download_and_inline_cid_hydration(self):
        png_bytes = b"\x89PNG\r\n\x1a\nfake_png_payload"
        pdf_bytes = b"%PDF-1.4 sample attachment bytes"
        self.service.store.insert_message(
            account_id=self.account_id,
            folder="INBOX",
            uidvalidity=0,
            uid=graph_client.graph_message_uid("AAMkInline"),
            remote_id="AAMkInline",
            message_id="<inl@contoso.com>",
            subject="With Inline & PDF",
            body_html='<p>See <img src="cid:img_01"></p>',
            attachments=[
                {
                    "partId": "att_file_1",
                    "filename": "contract.pdf",
                    "contentType": "application/pdf",
                    "size": len(pdf_bytes),
                }
            ],
        )
        msg = self.service.store.get_message_by_remote_id(self.account_id, "AAMkInline")
        att_id = self.service.store.list_attachments(message_id=msg["id"])[0]["id"]

        def fake_graph(method, url, body, headers, timeout):
            if url.endswith("/attachments/att_file_1/$value"):
                return (200, {"content-type": "application/pdf"}, pdf_bytes)
            if url.endswith("/attachments"):
                return _json_resp(
                    200,
                    {
                        "value": [
                            {
                                "id": "att_inline_01",
                                "name": "logo.png",
                                "contentType": "image/png",
                                "isInline": True,
                                "contentId": "img_01",
                                "contentBytes": base64.b64encode(png_bytes).decode("ascii"),
                            }
                        ]
                    },
                )
            return _json_resp(404, {"error": {"code": "NotFound", "message": url}})

        self.service._graph_http_opener = fake_graph

        # 1) attachment.fetch
        fetched = self.service.dispatch("attachment.fetch", {"id": att_id})
        self.assertEqual(fetched["size"], len(pdf_bytes))
        self.assertEqual(fetched["sha256"], hashlib.sha256(pdf_bytes).hexdigest())
        self.assertTrue(Path(fetched["path"]).is_file())
        self.assertEqual(Path(fetched["path"]).read_bytes(), pdf_bytes)

        # 2) message.hydrateInline
        hydrated = self.service.dispatch("message.hydrateInline", {"id": msg["id"]})
        self.assertEqual(hydrated["resolved"], 1)
        expected_b64 = base64.b64encode(png_bytes).decode("ascii")
        self.assertIn(f"data:image/png;base64,{expected_b64}", hydrated["html"])
        # Persisted back to DB
        refetched_msg = self.service.store.get_message(msg["id"])
        self.assertIn(f"data:image/png;base64,{expected_b64}", refetched_msg["html"])

    # -- 6. sendMail (JSON with BCC + inline signature image, and MIME iMIP)

    def test_send_mail_json_with_bcc_signature_inline_and_imip_mime(self):
        # Add signature image & HTML signature on the Graph account.
        sig_img_bytes = b"\x89PNG\r\n\x1a\nsig_logo"
        added_img = self.service.dispatch(
            "account.addSignatureImage",
            {
                "accountId": self.account_id,
                "filename": "logo.png",
                "contentBase64": base64.b64encode(sig_img_bytes).decode("ascii"),
            },
        )
        cid = added_img["cid"]
        self.service.dispatch(
            "account.setSignature",
            {
                "accountId": self.account_id,
                "html": f'<p>Carol<br><img src="cid:{cid}"></p>',
            },
        )

        sent_requests = []

        def fake_graph(method, url, body, headers, timeout):
            sent_requests.append((method, url, headers, body))
            return (202, {}, b"")

        self.service._graph_http_opener = fake_graph

        # 1) Normal draft with To, Cc, Bcc + signature inline image -> JSON /me/sendMail
        draft = self.service.dispatch(
            "draft.save",
            {
                "accountId": self.account_id,
                "to": "Alice <alice@example.com>",
                "cc": "bob@example.com",
                "bcc": "secret@example.com",
                "subject": "Quarterly Update",
                "body": "Hello team!",
            },
        )
        sent = self.service.dispatch("draft.sendDirect", {"draftId": draft["id"]})
        self.assertTrue(sent["sent"])
        self.assertIn("@contoso.com>", sent["messageId"])

        method, url, headers, raw_body = sent_requests[0]
        self.assertEqual(method, "POST")
        self.assertTrue(url.endswith("/me/sendMail"))
        self.assertEqual(headers["Content-Type"], "application/json")
        payload = json.loads(raw_body.decode("utf-8"))
        self.assertTrue(payload["saveToSentItems"])
        msg_obj = payload["message"]
        self.assertEqual(msg_obj["subject"], "Quarterly Update")
        self.assertEqual(msg_obj["toRecipients"][0]["emailAddress"]["address"], "alice@example.com")
        self.assertEqual(msg_obj["ccRecipients"][0]["emailAddress"]["address"], "bob@example.com")
        self.assertEqual(msg_obj["bccRecipients"][0]["emailAddress"]["address"], "secret@example.com")
        self.assertEqual(msg_obj["body"]["contentType"], "HTML")
        self.assertIn(f"cid:{cid}", msg_obj["body"]["content"])
        self.assertEqual(len(msg_obj["attachments"]), 1)
        att = msg_obj["attachments"][0]
        self.assertEqual(att["@odata.type"], "#microsoft.graph.fileAttachment")
        self.assertTrue(att["isInline"])
        self.assertEqual(att["contentId"], cid)
        self.assertEqual(base64.b64decode(att["contentBytes"]), sig_img_bytes)

        # 2) Calendar iMIP draft -> MIME base64 /me/sendMail (Content-Type: text/plain)
        ics_draft = {
            "id": "d_cal",
            "accountId": self.account_id,
            "to": "alice@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Meeting Invite",
            "body": "Join us",
            "bodyHtml": "",
            "calendarIcs": (
                "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nMETHOD:REQUEST\r\n"
                "BEGIN:VEVENT\r\nUID:evt-graph-1\r\nDTSTART:20261215T090000Z\r\n"
                "DTEND:20261215T100000Z\r\nSUMMARY:Sync\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
            ),
            "calendarMethod": "REQUEST",
        }
        account = self.service.store.get_account(self.account_id)
        cal_msg_id = graph_client.send_draft(
            account,
            "eyJ.tok",
            ics_draft,
            http_opener=fake_graph,
        )
        self.assertIn("@contoso.com>", cal_msg_id)
        _m2, _u2, headers2, raw_body2 = sent_requests[1]
        self.assertEqual(headers2["Content-Type"], "text/plain")
        parsed_mime = email_mod.message_from_bytes(base64.b64decode(raw_body2))
        cal_parts = [
            part.get_payload(decode=True).decode("utf-8", "replace")
            for part in parsed_mime.walk()
            if part.get_content_type() == "text/calendar"
        ]
        self.assertEqual(len(cal_parts), 1)
        self.assertIn("evt-graph-1", cal_parts[0])

    # -- 6b. Multi-folder sync.runAccount with error isolation -------------

    def test_sync_account_refreshes_folders_and_isolates_folder_errors(self):
        def fake_graph(method, url, body, headers, timeout):
            parsed = urllib.parse.urlsplit(url)
            path = parsed.path
            if path.endswith("/mailFolders/inbox"):
                return _json_resp(200, {"id": "fid_inbox", "displayName": "Inbox"})
            if path.endswith("/mailFolders/sentitems"):
                return _json_resp(200, {"id": "fid_sent", "displayName": "Sent Items"})
            if path.endswith("/me/mailFolders"):
                return _json_resp(
                    200,
                    {
                        "value": [
                            {"id": "fid_inbox", "displayName": "Inbox", "childFolderCount": 0},
                            {"id": "fid_sent", "displayName": "Sent Items", "childFolderCount": 0},
                        ]
                    },
                )
            if "/mailFolders/fid_inbox/messages/delta" in path:
                return _json_resp(
                    200,
                    {
                        "value": [
                            {
                                "id": "msg_acc_1",
                                "internetMessageId": "<acc1@contoso.com>",
                                "subject": "Account Sync OK",
                                "from": {"emailAddress": {"address": "peer@example.com"}},
                                "toRecipients": [{"emailAddress": {"address": "carol@contoso.com"}}],
                                "receivedDateTime": "2026-12-12T10:00:00Z",
                                "bodyPreview": "Hi",
                                "body": {"contentType": "text", "content": "Hi"},
                                "isRead": False,
                                "hasAttachments": False,
                            }
                        ],
                        "@odata.deltaLink": f"{graph_client.GRAPH_BASE_URL}/me/mailFolders/fid_inbox/messages/delta?d=1",
                    },
                )
            if "/mailFolders/fid_sent/messages/delta" in path:
                return _json_resp(500, {"error": {"code": "ServerError", "message": "temporary outage"}})
            return _json_resp(404, {"error": {"code": "NotFound", "message": path}})

        self.service._graph_http_opener = fake_graph
        out = self.service.dispatch(
            "sync.runAccount",
            {"accountId": self.account_id, "folders": ["INBOX", "Sent Items"], "limit": 20},
        )
        self.assertTrue(out["foldersChanged"])
        self.assertEqual(len(out["results"]), 2)
        self.assertEqual(out["results"][0]["folder"], "INBOX")
        self.assertEqual(out["results"][0]["stored"], 1)
        self.assertEqual(out["results"][1]["folder"], "Sent Items")
        self.assertIn("error", out["results"][1])

    # -- 7. 429 Retry-After backoff, 401 refresh retry, token redaction ----

    def test_429_backoff_401_token_refresh_and_secret_redaction(self):
        sleeps = []
        calls = []

        def fake_graph(method, url, body, headers, timeout):
            calls.append(headers["Authorization"])
            if len(calls) == 1:
                return _json_resp(429, {"error": {"code": "TooManyRequests", "message": "Slow down"}}, {"Retry-After": "2"})
            if len(calls) == 2:
                return _json_resp(401, {"error": {"code": "InvalidAuthenticationToken", "message": "Token expired"}})
            return _json_resp(200, {"value": []})

        refresh_count = [0]

        def fake_refresher():
            refresh_count[0] += 1
            return "eyJ.refreshed_graph_token"

        res = graph_client.graph_request(
            "GET",
            "/me/mailFolders",
            "eyJ.stale_graph_token",
            http_opener=fake_graph,
            token_refresher=fake_refresher,
            sleep_fn=sleeps.append,
        )
        self.assertEqual(res, {"value": []})
        self.assertEqual(sleeps, [2.0])
        self.assertEqual(refresh_count[0], 1)
        self.assertEqual(
            calls,
            [
                "Bearer eyJ.stale_graph_token",
                "Bearer eyJ.stale_graph_token",
                "Bearer eyJ.refreshed_graph_token",
            ],
        )

        # Verify error redacts Bearer token completely.
        def failing_graph(method, url, body, headers, timeout):
            return _json_resp(
                500,
                {"error": {"code": "InternalError", "message": "Boom for eyJ.secret_bearer_999"}},
            )

        with self.assertRaises(MailCoreError) as err_ctx:
            graph_client.graph_request(
                "GET",
                "/me/mailFolders",
                "eyJ.secret_bearer_999",
                http_opener=failing_graph,
            )
        self.assertEqual(err_ctx.exception.code, GRAPH_ERROR)
        self.assertNotIn("eyJ.secret_bearer_999", err_ctx.exception.message)


if __name__ == "__main__":
    unittest.main()
