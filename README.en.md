# DSH Email Automation Plugin

English | [中文](README.md)

Brings a full-featured, AI-native mailbox into DeepSeek Harness: real-time IMAP IDLE & all-folder sync, dynamic custom mailbox folders, native embedded DSH AI collaboration split-pane, Knowledge Base explorer, compact 4-tool Agent mode, and human-approved Agent sending.

The plugin has two halves: a DSH host plugin (`packages/dsh-mail-plugin/`) and a pure-stdlib Python Core (`mail-core/`, spawned and supervised by the plugin — you never run it yourself). All data lives in a local SQLite database; mailbox passwords are encrypted with Windows DPAPI.

Current version: **v0.5.1** (npm package `dsh-email-plugin`, database schema v17; requires DSH `>=0.2.3-alpha.2`, automatically enables native embedded conversation & new model catalog on DSH `>=0.2.3-alpha.4`)

![DSH Email Automation Plugin Workspace Showcase](https://raw.githubusercontent.com/TAsteroid/DSH-Email-Automation/main/docs/assets/showcase.jpg)

## What it does

| Capability | Detail |
|---|---|
| Realtime sync & dynamic folders | IMAP **IDLE push** + reconnect INBOX catch-up + all-folder heartbeat sync + silent folder tab refresh; auto-discovers custom folders in a collapsible **Other folders** sidebar tree (hides `\All` / All Mail) |
| Unread & bulk actions | DB-backed All / Unread filter, one-click Mark all read, per-account & per-folder unread badges; multi-select mark read/unread, move to real server folders, delete, select all |
| Reading & inline images | **HTML / plain-text** toggle in a strict-CSP sandboxed iframe with dark-theme adaptation and per-message remote image toggle; MIME `cid:` raster image inlining with on-demand backfill |
| Rich composing & direct send | Rich text toolbar, HTML signature (CID inline images), HTML source toggle, save as draft; humans can **send directly** from the compose modal (audited as `direct-user-send`) |
| Embedded AI split-pane | Collapsible, resizable right-side AI panel across Mail, Knowledge Base, Templates, and Contacts; native DSH embedded conversation, per-account workspaces, model/reasoning switcher, 0ms session retention, and floating suggestion bubbles |
| Compact Agent tool mode | 25 underlying Agent tools; defaults to **Compact mode exposing 4 core tools** (`mail_help`, `mail_call`, `mail_request_approval`, `mail_send_draft`) to cut tool schema context by ~80%, switchable to Full 25 tools in Settings → AI Model |
| Agent send approval | Agent sending is strictly restricted to standalone `mail_send_draft`, requiring human **Allow** in the DSH approval dialog; no HTTP approve/execute endpoint exists |
| Knowledge base explorer | Dual-pane nested folder tree with drag-and-drop filing, native DSH file preview, AI auto-attach, 8-category summaries, and stdlib text extraction (PDF/xlsx/docx/txt) |
| Templates & contacts | Split-pane AI template editor with Markdown/JSON export; inline sender/recipient contact card popover, custom contact groups, bidirectional blocklist (syncs to IMAP Spam), and drag-to-AI contact creation |
| Collapsible rail & settings | One-click 56px Icon Rail sidebar collapse; 5-category Settings (Accounts / Sync & Data / AI Model / Auto-Triage / Maintenance & Security), backup/restore, DB relocation, and guarded 30-day body cleanup |

## Quick start

### Install from npm (recommended)

The plugin is published on npm as [`dsh-email-plugin`](https://www.npmjs.com/package/dsh-email-plugin) and can be installed directly via the DSH CLI:

```powershell
# Desktop profile
dsh plugin --profile desktop add dsh-email-plugin

# Web profile
dsh plugin --profile web add dsh-email-plugin
```

`dsh` is the CLI shipped with DSH; it installs the package into the profile and registers it in both `dependencies` and `dsh.profile.bundles`. Restart DSH afterwards.

### Install from a GitHub Release tarball (offline)

```powershell
# download the tgz from https://github.com/TAsteroid/DSH-Email-Automation/releases/latest
dsh plugin --profile desktop add file:<path>/dsh-email-plugin-0.5.1.tgz
```

### Build and install from source

```powershell
node scripts/build-package.mjs     # produces dist\dsh-email-plugin-<version>.tgz
dsh plugin --profile desktop add file:./dist/dsh-email-plugin-0.5.1.tgz
```

> On another machine, copy the `.tgz` over and replace `./dist/...` with its real path.

### Install from the source checkout

```powershell
pwsh -File scripts/install.ps1 -Profile desktop
```

The script creates the directory junction, writes the profile configuration and creates data directories. Restart DSH afterwards.

### First configuration

Settings → Accounts → Add account: IMAP/SMTP host and port, address, password (enterprise mailboxes usually need an **app password**), then "Test connection" — you should see the folder count and `smtp ok`.

## How it works

```
DSH host plugin (Node, native ESM modules)
 ├── 25 underlying agent tools (default Compact 4-tool mode saves ~80% tokens; switchable to Full 25; cooperative cancel)
 ├── 91 local HTTP routes (DSH auth: 'required' + same-origin guard)
 ├── SSE real-time event stream & opt-in DSH Schedule auto-triage source
 └── spawns and supervises the Python Core (stdio JSON-RPC, ThreadPoolExecutor non-blocking concurrency)
        └── SQLite (WAL, schema v17, 19 tables) · DPAPI credentials · IMAP/POP3/SMTP · FTS5 · attachments · signature images
```

**Security model**: Agent sending can only be started by the standalone agent tool `mail_send_draft`, and only after the harness approval prompt is allowed by a human. There is no HTTP approve/execute endpoint (`/actions/execute` always returns `403`). Human-initiated sends from the Compose modal use a strictly guarded UI endpoint (`POST /api/dsh-mail/drafts/send`, requiring authenticated `peer` + same-origin + `X-DSH-Mail-UI: 1`) and are audited separately as `direct-user-send`.

## Status

| Phase | State |
|---|---|
| Plugin reconnaissance / concurrent Core / IMAP IDLE & all-folder sync | ✅ |
| Dynamic Other Folders tree · parsing · inline images · cache · backup · backfill | ✅ |
| Rich composing · human direct send · Agent approval send · HTML signature | ✅ |
| Native embedded AI split-pane · Compact 4-tool mode · model switcher | ✅ |
| Knowledge base explorer · Templates AI & export · Contact groups & blocklist | ✅ |
| Collapsible Icon Rail · 5-category Settings · opt-in Schedule auto-triage | ✅ |
| Install / upgrade / docs / automated GitHub Release / DSH Market | ✅ |
| Reopen draft in editor / Cross-mail entity index | ⏳ planned |

Database schema v17 (requires DSH `>=0.2.3-alpha.2`); **262 Python tests** plus two JS suites (fake host child process, real React 19.3.1 rendering).

## Documentation

| Document | Content |
|---|---|
| [Changelog](CHANGELOG.md) | Consolidated release notes for all versions |
| [User guide](docs/USER_GUIDE.md) | Install, accounts, UI tour, troubleshooting, upgrade/uninstall |
| [Plan delta](docs/PLAN_DELTA.md) | How the implementation diverges from the original plan (authoritative) |
| [Core protocol](docs/IPC_PROTOCOL.md) | stdio JSON-RPC methods, fields, error codes, migrations |
| [Scripts](scripts/README.md) | install/uninstall/upgrade parameters and packaging |

The original requirements plan is a private local document (`docs/PLAN.md`, not committed). `docs/PLAN_DELTA.md` is the source of truth for the actual state.

## Known limitations

- Mail is only synced while DSH runs; there is no standalone background service
- Automatic summarization is opt-in: enable the DSH `schedule` plugin and configure it in Settings → Auto-Triage
- Plain-text mail clients cannot see the HTML signature or formatting
- HTML reading adapts canvas/foreground colors to the active host theme and blocks remote images by default (with a per-message toggle)
- Rich text is built on `contenteditable`; pasted complex HTML is only roughly cleaned
- Drafts can be saved but not reopened for editing from the draft list yet
- Moving mail deletes the local row; the mail is re-imported when the target folder syncs (its summary state is lost)
- PDF text extraction covers only the text layer — hand scanned files to the agent directly
- POP3 cannot fetch attachments on demand or discover custom folders; deleting only removes the local copy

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
