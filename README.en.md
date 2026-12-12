# DSH Email Automation Plugin

English | [中文](README.md)

Brings a full-featured, AI-native mailbox into DeepSeek Harness: real-time IMAP IDLE & all-folder sync, dynamic custom mailbox folders, native embedded DSH AI collaboration split-pane, Knowledge Base explorer, compact 4-tool Agent mode, and human-approved Agent sending.

The plugin has two halves: a DSH host plugin and a bundled pure-stdlib Python Core (both under `packages/dsh-mail-plugin/`, spawned and supervised by the plugin — you never run it yourself). All data lives in a local SQLite database; mailbox passwords are encrypted with Windows DPAPI.

Current version: **v1.0.0** (npm package `dsh-email-plugin`, database schema v20; requires DSH `>=0.2.3-alpha.4`)

![DSH Email Automation Plugin Workspace Showcase](https://raw.githubusercontent.com/TAsteroid/DSH-Email-Plugin/main/docs/assets/showcase.jpg)

![DSH Email Automation Plugin Calendar & AI Assistant Showcase](https://raw.githubusercontent.com/TAsteroid/DSH-Email-Plugin/main/docs/assets/calendar-showcase.jpg)

## What it does

| Capability | Detail |
|---|---|
| Realtime sync & dynamic folders | Supports **IMAP / POP3**, **Gmail (App Password & OAuth 2.0 XOAUTH2)**, and **Microsoft 365 / Exchange Online / Outlook.com (OAuth 2.0 + Microsoft Graph API)**; IMAP **IDLE push** + Graph **Delta sync**; auto-discovers custom folders in a collapsible **Other folders** sidebar tree (hides `\All` / `\Noselect`) |
| Unread & bulk actions | DB-backed All / Unread filter, one-click Mark all read, per-account & per-folder unread badges; multi-select mark read/unread, move to real server folders, delete, select all |
| Reading & inline images | **HTML / plain-text** toggle in a strict-CSP sandboxed iframe with dark-theme adaptation and per-message remote image toggle; MIME `cid:` raster image inlining with on-demand backfill |
| Rich composing & direct send | Rich text toolbar, HTML signature (CID inline images), HTML source toggle, save as draft; humans can **send directly** from the compose modal (audited as `direct-user-send`) |
| Embedded AI split-pane | Collapsible, resizable right-side AI panel across Mail, Calendar, Knowledge Base, Templates, and Contacts; native DSH embedded conversation, per-account workspaces, model/reasoning switcher, 0ms session retention, and floating suggestion bubbles |
| Compact Agent tool mode | 32 underlying Agent tools (including 7 calendar tools); defaults to **Compact mode exposing 4 core tools** (`mail_help`, `mail_call`, `mail_request_approval`, `mail_send_draft`) to cut tool schema context by ~80%, switchable to Full 32 tools in Settings → AI Model |
| Agent send approval | Agent sending (including `.ics` meeting invites/RSVPs) is strictly restricted to standalone `mail_send_draft`, requiring human **Allow** in the DSH approval dialog; no HTTP approve/execute endpoint exists |
| Knowledge base explorer | Dual-pane nested folder tree with drag-and-drop filing, native DSH file preview, AI auto-attach, 8-category summaries, and stdlib text extraction (PDF/xlsx/docx/txt) |
| Templates & contacts | Split-pane AI template editor with Markdown/JSON export; inline sender/recipient contact card popover, custom contact groups, bidirectional blocklist (syncs to IMAP Spam), and drag-to-AI contact creation |
| Calendar & multi-provider sync | **Month / Week / Day / Agenda** 4-view calendar with per-calendar custom color palette & leading event accent bars, RRULE expansion, real-time conflict detection, `.ics` import/export, and reminders; supports **Google Calendar (API v3 two-way)**, **Microsoft 365 / Exchange (Graph Calendar two-way)**, **CalDAV two-way sync**, and read-only **`.ics` feed subscriptions** (`https://` / `webcal://` with ETag/304 conditional polling) |
| Collapsible rail & settings | One-click 56px Icon Rail sidebar collapse; 6-category Settings (Accounts / Calendar & Sync / Sync & Data / AI Model / Auto-Triage / Maintenance & Security), backup/restore, DB relocation, and guarded 30-day body cleanup |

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
# download the tgz from https://github.com/TAsteroid/DSH-Email-Plugin/releases/latest
dsh plugin --profile desktop add file:<path>/dsh-email-plugin-1.0.0.tgz
```

### Build and install from source

```powershell
node scripts/build-package.mjs     # produces dist\dsh-email-plugin-<version>.tgz
dsh plugin --profile desktop add file:./dist/dsh-email-plugin-1.0.0.tgz
```

> On another machine, copy the `.tgz` over and replace `./dist/...` with its real path.

### Install from the source checkout

```powershell
pwsh -File scripts/install.ps1 -Profile desktop
```

The script creates the directory junction, writes the profile configuration and creates data directories. Restart DSH afterwards.

### First configuration

Open **Settings → Accounts → Add account** and choose one of the three provider presets:

1. **Custom IMAP / POP3**: Enter IMAP/SMTP host, port, address, and password (enterprise mailboxes usually require an **app password**), then click **Test connection** to verify folder count and `smtp ok`.
2. **Gmail (Dual Mode)**:
   - **App Password (Recommended · Zero setup)**:
     1. Enable **2-Step Verification** on your Google Account;
     2. Create a 16-character password under **Google Account → Security → App passwords**;
     3. Select **Gmail → App Password** in the plugin, enter your Gmail address, and paste the 16-character password (`imap.gmail.com:993 (SSL)` and `smtp.gmail.com:465 (SSL)` are pre-filled and pasted spaces are stripped automatically).
   - **OAuth 2.0 (Browser PKCE · XOAUTH2)**:
     1. In [Google Cloud Console](https://console.cloud.google.com/), configure your OAuth consent screen (add your Gmail as a test user if in Testing mode); to sync Google Calendar, also enable **Google Calendar API** under **APIs & Services → Library**;
     2. Under **Credentials → Create Credentials → OAuth client ID**, choose **Desktop app** to obtain your `Client ID` and `Client Secret` (loopback `http://127.0.0.1` callback is handled automatically);
     3. Select **Gmail → OAuth 2.0** in the plugin, enter `Client ID` (remembered locally for reuse) and `Client Secret`, then click **Sign in with Google**.
3. **Microsoft 365 / Exchange Online & Outlook.com (OAuth 2.0 + Microsoft Graph API)**:
   - Works even when tenant admins disable IMAP/SMTP AUTH — all folder discovery, Delta sync, attachments, and sending use Microsoft Graph REST API v1.0.
   - Setup steps:
     1. Open [Microsoft Entra admin center](https://entra.microsoft.com/) → **App registrations → New registration** (choose *"Accounts in any organizational directory and personal Microsoft accounts"* to support both M365 and Outlook.com);
     2. Under **Authentication → Add a platform → Mobile and desktop applications**, add the redirect URI `http://localhost` (no Client Secret needed for public client PKCE);
     3. Under **API permissions → Add a permission → Microsoft Graph → Delegated permissions**, add: `Mail.ReadWrite`, `Mail.Send`, `User.Read`, `offline_access`, and `Calendars.ReadWrite` if you want Exchange / Outlook calendar sync;
     4. Copy the **Application (client) ID**, select **Microsoft 365 / Exchange** in the plugin, enter your `Entra ID Client ID` and `Tenant ID` (default `common`; use `organizations` or your tenant GUID/domain for single-tenant orgs), and click **Sign in with Microsoft** to authorize and trigger initial sync.
4. **Online Calendar Sync (Settings → Calendar & Sync)**:
   - **Google Calendar / Microsoft 365**: Select your connected OAuth account in the matching tab, click Discover, and import selected calendars for two-way sync (previously linked accounts encountering a 403 scope error just need one click on **Re-authorize** under Email Accounts);
   - **`.ics` Feed (Read-only)**: Subscribe to any `https://` or `webcal://` URL (including Google Calendar's *Secret address in iCal format* for App Password Gmail users) with automatic `X-WR-CALNAME` detection and `304 Not Modified` conditional polling;
   - **CalDAV**: Built-in Aliyun/QQ/163/126/iCloud/Fastmail presets plus custom CalDAV two-way sync.

> All secrets (passwords, app passwords, OAuth `accessToken` / `refreshToken` / optional `clientSecret`) are encrypted by Mail Core with Windows DPAPI before touching disk and never appear in plaintext configs or logs.

## How it works

```
DSH host plugin (Node, native ESM modules)
 ├── 32 underlying agent tools (default Compact 4-tool mode saves ~80% tokens; switchable to Full 32; cooperative cancel)
 ├── 114 local HTTP routes (DSH auth: 'required' + same-origin guard)
 ├── SSE real-time event stream & opt-in DSH Schedule auto-triage source
 └── spawns and supervises the Python Core (stdio JSON-RPC, ThreadPoolExecutor non-blocking concurrency)
        └── SQLite (WAL, schema v20, 22 tables) · DPAPI credentials · IMAP/POP3/SMTP/XOAUTH2 · Microsoft Graph v1.0 · Google Calendar v3 / Graph Calendar / CalDAV / .ics feeds · FTS5 · attachments · signature images
```

**Security model**: Agent sending can only be started by the standalone agent tool `mail_send_draft`, and only after the harness approval prompt is allowed by a human. There is no HTTP approve/execute endpoint (`/actions/execute` always returns `403`). Human-initiated sends from the Compose modal use a strictly guarded UI endpoint (`POST /api/dsh-mail/drafts/send`, requiring authenticated `peer` + same-origin + `X-DSH-Mail-UI: 1`) and are audited separately as `direct-user-send`.

## Status

| Phase | State |
|---|---|
| Plugin reconnaissance / concurrent Core / IMAP IDLE & all-folder sync | ✅ |
| Dynamic Other Folders tree · parsing · inline images · cache · backup · backfill | ✅ |
| Rich composing · human direct send · Agent approval send · HTML signature | ✅ |
| Calendar 4-view UI · custom color palette & accent bars · Google/Exchange/CalDAV/.ics sync · reminders | ✅ |
| Gmail dual auth (App Password & OAuth 2.0 XOAUTH2) · Microsoft 365 Graph API | ✅ |
| Native embedded AI split-pane · Compact 4-tool mode · model switcher | ✅ |
| Knowledge base explorer · Templates AI & export · Contact groups & blocklist | ✅ |
| Collapsible Icon Rail · 6-category Settings · opt-in Schedule auto-triage | ✅ |
| Install / upgrade / docs / automated GitHub Release / DSH Market | ✅ |
| Reopen draft in editor / Cross-mail entity index | ⏳ planned |

Database schema v20 (requires DSH `>=0.2.3-alpha.4`); **318 Python tests** plus two JS suites (fake host child process, real React 19.3.1 rendering).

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
python -m unittest discover -s packages/dsh-mail-plugin/mail-core/tests -t packages/dsh-mail-plugin/mail-core

# Host/client static verification
node scripts/verify-host.mjs
node scripts/verify-client.mjs

# Package
node scripts/build-package.mjs
```
