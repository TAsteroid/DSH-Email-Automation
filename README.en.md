# DSH Email Automation Plugin

English | [中文](README.md)

Brings a real mailbox into DeepSeek Harness: real-time mail push, automatic follow-up items, one-click hand-off of a mail (and its attachments) to an Agent for summarization, and human-approved sending.

The plugin has two halves: a DSH host plugin (`packages/dsh-mail-plugin/`) and a pure-stdlib Python Core (`mail-core/`, spawned and supervised by the plugin — you never run it yourself). All data lives in a local SQLite database; mailbox passwords are encrypted with Windows DPAPI.

Current version: **v0.4.0** (database schema v15)

## What it does

| Capability | Detail |
|---|---|
| Receive | IMAP accounts use **IDLE push** (mail shows up within ~30s); POP3 accounts poll on an interval |
| Unread & bulk | Inbox marks unread (bold + dot); every tab supports multi-select: mark read/unread, move, delete, select all |
| Reading | Detail view switches between **HTML and plain text**; HTML renders in a sandboxed iframe with dark-theme adaptation |
| Composing | **Rich text editor**: bold/italic/lists/links/clear formatting, insert signature, HTML source toggle, save as draft |
| Follow-up list | New mail becomes a to-do with the body inline; an Agent chat box sits under the body |
| Agent summaries | One click opens a session and hands the mail (attachments included as files) to an Agent, filed under 8 categories |
| Send approval | You must click **Allow** in the DSH approval prompt; the agent cannot approve itself and no HTTP approve endpoint exists |
| Signature | Per-account, HTML with **inline images** (CID, renders in Outlook); at the end for new mail, before the quote for replies |
| Attachments | Metadata only until you download; once downloaded they can be **passed to the Agent as real files** |
| Search | FTS5 full-text search (with CJK substring fallback), thread grouping, historical backfill |
| Knowledge base | Summaries / documents / spreadsheets / images / calendar / archives / videos / other; search, collapse, delete |
| Data management | Backup / restore / move the database directory / 30-day body cleanup with guards |

## Quick start

### Install from a release (recommended)

```powershell
# download the tgz from https://github.com/TAsteroid/DSH-Email-Automation/releases/latest
dsh plugin --profile desktop add file:<path>/dsh-mail-plugin-0.4.0.tgz
```

`dsh` is the CLI shipped with DSH; it installs the package into the profile and registers it in both `dependencies` and `dsh.profile.bundles`.

### Build and install from source

```powershell
node scripts/build-package.mjs     # produces dist\dsh-mail-plugin-<version>.tgz
dsh plugin --profile desktop add file:./dist/dsh-mail-plugin-0.4.0.tgz
```

> On another machine, copy the `.tgz` over and replace `./dist/...` with its real path.

### Install from the source checkout

```powershell
pwsh -File scripts/install.ps1 -Profile desktop
```

The script creates the directory junction, writes the profile configuration and creates data directories. Restart DSH afterwards.

### First configuration

Settings → add account: IMAP/SMTP host and port, address, password (enterprise mailboxes usually need an **app password**), then "Test connection" — you should see the folder count and `smtp ok`.

## How it works

```
DSH host plugin (Node, native ESM modules)
 ├── 19 agent tools (read-only queries / draft / request approval / send / summarize; cooperative cancel)
 ├── 68 local HTTP routes (DSH auth: 'required' + same-origin guard)
 ├── SSE real-time event stream & opt-in DSH Schedule auto-triage source
 └── spawns and supervises the Python Core (stdio JSON-RPC)
        └── SQLite (WAL) · DPAPI credentials · IMAP/POP3/SMTP · FTS5 · attachments · signature images
```

**Security model**: sending can only be started by the agent tool `mail_send_draft`, and only after the harness approval prompt is allowed by a human. There is no HTTP approve/execute endpoint. Approval rows carry a content hash, expiry, idempotency key and an audit field describing how the approval happened.

## Status

| Phase | State |
|---|---|
| Plugin reconnaissance / Core / sync | ✅ |
| Parsing · cache · backup · threads · backfill | ✅ |
| Drafts · approval · controlled sending · HTML signature | ✅ |
| Follow-ups · summaries · attachments · realtime | ✅ |
| Multi-select · unread state · knowledge categories | ✅ |
| Rich composing · HTML reading · save as draft | ✅ |
| Install / upgrade / docs / releases | ✅ |
| Automatic summarization (opt-in via DSH Schedule) | ✅ Disabled by default; enable with an active Schedule task ID |
| Cross-mail knowledge index | ⏳ not started |

Database schema v15 (requires DSH `>=0.2.3-alpha.2`); 238 Python tests plus two JS suites (fake host child process, real React 19 rendering).

## Documentation

| Document | Content |
|---|---|
| [Changelog](CHANGELOG.md) | Consolidated release notes for all versions |
| [User guide](docs/USER_GUIDE.md) | Install, accounts, UI tour, troubleshooting, upgrade/uninstall |
| [Plan delta](docs/PLAN_DELTA.md) | How the implementation diverges from the original plan (authoritative) |
| [Core protocol](docs/IPC_PROTOCOL.md) | stdio JSON-RPC methods, fields, error codes, migrations |
| [Follow-up & summary design](docs/PLAN_TODO_SUMMARY.md) | To-do registration, summary flow, categories |
| [Scripts](scripts/README.md) | install/uninstall/upgrade parameters and packaging |

The original requirements plan is a private local document (`docs/PLAN.md`, not committed). `docs/PLAN_DELTA.md` is the source of truth for the actual state.

## Known limitations

- Mail is only synced while DSH runs; there is no standalone background service
- Automatic summarization is opt-in: enable the DSH `schedule` plugin and configure `autoTriageEnabled` + `autoTriageScheduleId` to trigger summaries automatically on new mail
- Plain-text mail clients cannot see the HTML signature or formatting
- HTML reading adapts canvas/foreground colors to the active host theme and blocks remote images by default (with a per-message toggle)
- Rich text is built on `contenteditable`; pasted complex HTML is only roughly cleaned
- Drafts can be saved but not reopened for editing from the draft list yet
- Moving mail deletes the local row; the mail is re-imported when the target folder syncs (its summary/to-do state is lost)
- PDF text extraction covers only the text layer — hand scanned files to the agent directly
- POP3 cannot fetch attachments on demand; deleting only removes the local copy

## Development

```powershell
# Python Core tests
python -m unittest discover -s mail-core/tests -t mail-core

# Host/client static verification
node scripts/verify-host.mjs
node scripts/verify-client.mjs

# Package
node scripts/build-package.mjs
```
