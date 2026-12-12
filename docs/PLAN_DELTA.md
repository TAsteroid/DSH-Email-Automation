# 计划书进度对照与条款变更

> **本文是唯一准绳。** `docs/PLAN.md` 定格为 v1.0 历史文档，不再修改；
> 两者冲突时以本文为准。计划书里没被本文列出的条款仍然有效。

对照对象：`docs/PLAN.md`（v1.0，不再更新）
更新时间：2026-12-12
代码：`packages/dsh-mail-plugin/`（Cordis 插件，npm 包 `dsh-email-plugin`，Host 拆分为 `lib/host/*.js`，内置 Python Core `mail-core/`），**schema v20**，插件版本 **v1.0.0**（正式版，要求 DSH `>=0.2.3-alpha.4`），真实账号已接入

---

## 0. 怎么读这份文档

- **第 1 节**：哪个阶段做到哪了（含证据）
- **第 2 节**：计划书里**已经不成立**的条款，以及现在是什么
- **第 3 节**：计划书**没写但已实现**的功能
- **第 4 节**：§19 首期交付清单逐条状态
- **第 5 节**：计划书**没覆盖、需要决策**的空白
- **第 6 节**：建议的后续阶段顺序
- **第 7 节**：发送安全模型

---

## 1. Phase 0–8 状态

| 阶段 | 计划书要求 | 实际状态 | 证据 |
|---|---|---|---|
| Phase 0 插件勘察 | 兼容性文档 + 最小插件 + 三项验收 | ✅ 完成 | `DSH_PLUGIN_COMPATIBILITY.md` 与 `docs/compat/{host-runtime,ui}.md`（已按 DSH `>=0.2.3-alpha.2` / `alpha.4` 官方仓库复核）；`mail_status`、`main` 面板、`sidebar.panellist` + `trailing` 角标与原生 `conversation.content` 嵌入实测 |
| Phase 1 Mail Core 基础 | 服务可启停、库可迁移、API 认证、任务队列可恢复 | ✅ 主体 | Core 由插件 `ctx.subprocess` 拉起（仅传必需增量 env）；`ThreadPoolExecutor` 并发派发网络 RPC 不阻塞 SQLite 读取；schema 自动迁移 v1→v20（迁移前自动备份）；**持久化任务队列未做**（同步为非阻塞并发调用） |
| Phase 2 连接与同步 | IMAP/IDLE/增量、UIDVALIDITY、去重、线程关联 | ✅ 完成 | IMAP + POP3 + **Gmail（App Password & OAuth 2.0 XOAUTH2）** + **Microsoft 365 / Exchange Online / Outlook.com（Microsoft Graph REST API v1.0 + `/messages/delta` 增量同步）**；UIDVALIDITY / 410 Gone 重置、幂等去重、多账户隔离、线程关联；IMAP IDLE 实时推送 + 断线重连 INBOX 补拉 + 全文件夹心跳同步；单暖连接复用与 10 封批量 FETCH；RFC 6154 SPECIAL-USE 匹配（含 Gmail `\Trash`）；动态发现并同步自定义文件夹（自动过滤 `\All` / `\Noselect`）；切入文件夹 30 秒节流静默增量刷新；同步时自动解析内联 `text/calendar` 与 `.ics` 会议邀请；内置纯标准库 **Google Calendar API v3 / Microsoft Graph Calendar / CalDAV 双向同步与通用 `.ics` 只读订阅** |
| Phase 3 解析/缓存/知识库 | MIME 解析、FTS5、30 天缓存、备份 | ✅ 完成 | MIME 解析（含 `cid:` 内嵌光栅图片魔数识别、2 MB 单图内联、RFC 2557 `Content-Location`、RFC 5545/6047 会议邀请与历史邮件按需自愈）、FTS5（最新优先排序 + 中文子串回退）、历史回溯、备份（迁移前自动 + 手动，保留 10 份）、**从备份恢复**、**30 天正文清理（带守卫，schema v12）**；知识库升级为**双面板文件资源管理器**（支持无限级自定义目录 `kb_folders` / `kb_folder_items`、DSH 原生预览、AI 协作自动附带文件） |
| Phase 4 AI 工作流 | Agent Adapter、摘要/分类/提取/待办 | ✅ 原生嵌入分屏 + 可选自动触发 | **DSH 原生嵌入式 AI 协作分屏**：在 DSH `>=0.2.3-alpha.4` 中嵌入原生 `conversation.content`（旧版宿主自动回退 `ctx.sessions.retain` 内联实时对话），支持全页面可拖动左右分屏（含邮件、日历、知识库、模板、通讯录）、一键展开/收起、按邮箱账户独立 DSH 工作区、发消息前选模型与推理深度、切邮件 0ms 保活会话、悬浮快捷建议泡泡与 `ctx.fileUpload` 上传附件；Agent 按 8 类总结归档；**事件驱动自动总结**：通过 DSH 官方 `ctx.schedule.submit` 实现可选 Source（`lib/auto-triage.js`，默认关闭、≥60s 节流） |
| Phase 5 草稿与审批 | 草稿版本、审批哈希、SMTP 发送、删除/移动 | ✅ 完成 | `draft.*` / `approval.*` / `action.execute`；支持 SMTP（含 XOAUTH2）与 Microsoft Graph `/me/sendMail`（含 Bcc、CID 签名图与 RFC 6047 `.ics`）；Agent 发信（含 `.ics` 会议邀请/RSVP 草稿）必经 `mail_send_draft` + `ctx.approval.request`（带 `callId` 与会话级 `overrideOf`）+ 内容哈希（含 HTML 与 `calendarIcs`/`calendarMethod`）/过期/幂等/审计；人工在 `ComposeModal`、邮件会议邀请卡片与日程弹窗中可直接发送（经同源与 `X-DSH-Mail-UI: 1` 守门写入 `direct-user-send` 审计）；删除/恢复到回收站、批量移动（IMAP MOVE / Graph move） |
| Phase 6 插件适配层 | 工具注册、事件、权限、健康检查 | ✅ 完成 | **32 个底层 Agent 工具**（含 7 个日历与日程工具；支持 `exec.signal` 取消并全部通过严格递归 `output.schema` 校验），**默认启用 Compact 精简模式仅注册 4 个核心工具**（`mail_help` / `mail_call` / `mail_request_approval` / `mail_send_draft`，节省 ~80% 上下文 Schema Token），可在设置页随时切换 `full` 全量模式；**114 条 HTTP 路由**（全部 `auth: 'required'` + 同源守门，含 `/oauth/{start,status,cancel}` 与多源日历接口）；Schemastery `Config`、SSE 实时推送（含 `calendar` 与 `calendar.reminder`）、Core 健康状态；Host 模块化拆分为 `lib/host/{utils,sync,tools,routes}.js` 与 `lib/auto-triage.js` |
| Phase 7 邮箱 UI | 总览/收件箱/AI/草稿/审批/知识库/任务/设置/审计 | ✅ 主体完成 | **Workspace Redesign v2 × Modern Soft Workspace**：可一键折叠为 56px Icon Rail 的统一左侧栏 `LeftSidebar`（5 个默认文件夹 + 可折叠「其它文件夹」动态树 + **日历**/知识库/模板/通讯录 + 底部固定设置）、**完整日历四视图（月/周/日/日程列表）+ 自定义日历底色调色盘与日程 4px 强调竖条 + 四源日历导入向导 + 只读日历保护 + 邮件会议邀请卡片 + 一键转日程 + 应用内/桌面提醒浮窗**、Gmail/Microsoft 365 预设与 OAuth 登录/重授权、精简 `TopBar`、全页面可拖动左右分屏 AI 协作区、知识库文件资源管理器、模板 AI 分屏编辑器与导出、发件人/收件人联系卡片浮窗 `ContactCardPopover`、通讯录分组与双向黑名单、设置页 6 大分类导航、全局快捷键（`j`/`k`/`/`/`c`/`Esc`）、HTML 安全沙箱与按封外部图片开关；独立任务页与独立审计页未做 |
| Phase 8 安装升级发布 | PowerShell 脚本、开机启动、备份恢复 | ✅ 完成 | `install/uninstall/upgrade.ps1`、tgz 打包（`dsh plugin add file:`）、npm 正式通道（`dsh-email-plugin@latest`）、GitHub Actions 自动发布流水线（`.github/workflows/release.yml`，自动识别 `-beta.*` 与正式版）、备份恢复、用户手册、中英双语 README、统一 `CHANGELOG.md`、DSH Market（`awesome-dsh-plugin`）同步发布 |

测试现状：Python **318 项**（协议/存储/DPAPI/OAuth 2.0 PKCE 与 XOAUTH2/Microsoft Graph 邮件与日历/Google Calendar API v3/只读 `.ics` 订阅/IMAP/IDLE 重连与全文件夹同步/动态文件夹发现/POP3/SMTP/MIME 内嵌图片与魔数/搜索时间排序/联系人分组与黑名单/模板导出/草稿直接发送与审批发送/签名白名单清洗/附件/批量操作/知识库多级目录/iCalendar RFC 5545 & 6047 引擎/日历存储与调色盘改色/提醒状态机/会议邀请解析与 RSVP/CalDAV 客户端与 412 冲突解决/迁移 v1→v20/线程/回溯/备份/清理；Linux CI 通过测试专用加密桩跳过 Windows DPAPI 专项，其余全部通过），JS 两套（`verify-host` 假子进程测协议接线、114 条路由守门、243 条 RPC、Config、Compact 4 工具与 Full 32 工具全部严格递归 `output.schema` 校验、`kind: 'calendar'` 动态上下文、协作取消与 `ctx.schedule.submit` 自动总结；`verify-client` 真实 React 19.3.1 渲染 + shim 交互回归，覆盖面板、空态、Gmail/Microsoft 365 预设与重授权、动态文件夹树、日历四视图/双层色彩与调色盘/编辑弹窗/详情卡（含只读保护）/会议邀请卡/四源日历设置/提醒浮窗、内联与原生嵌入式 AI 协作、知识库/模板/通讯录/6 分类设置及中英文 i18n key 严格一致校验），外加 `scripts/e2e_sync.py` 与 `scripts/e2e_send.py`。

---

## 2. 计划书条款变更清单

| 条款 | 原文要求 | 现状 | 原因 |
|---|---|---|---|
| §1.3 / §11.2 | DSH 关闭后继续收信、任务计划程序开机启动 | **放弃**，只在 DSH 运行时同步与触发日程提醒 | 宿主 timer/subprocess 随 DSH 退出终止 |
| §4.1 | 账户字段含 `credential_reference` | 改为 `password_blob`（DPAPI 密文）+ `protocol` + `signature_html` | 实际加密与扩展不同 |
| §4.2 | IMAP IDLE + 指数退避重连 | IMAP 走 IDLE（阿里邮箱约 5 分钟断连，240 秒主动重发、断线重连立即补拉 INBOX）+ **定时全文件夹心跳同步** + 切入文件夹 30 秒节流静默增量同步；POP3 仍轮询；CalDAV 走节流心跳 + 写入即时推送 | 覆盖非 INBOX 文件夹、IDLE 静默断线与多端日历双向同步 |
| §4.4 | AI 自动流水线 | **原生嵌入/内联分屏对话 + 手动触发 + 可选事件驱动自动总结**：支持在邮件/日历/知识库/模板/通讯录右侧分屏直接与 Agent 协作，也支持开启 `autoTriageEnabled` 并绑定 DSH Schedule 任务通过 `ctx.schedule.submit` 触发 | 对齐 DSH 0.2.3 `conversation.content` / `sessions.retain` 与 Schedule Source 契约 |
| §5.1 | 13 个工具 | 实际 **32 个底层工具**（含 7 个日历工具），默认 **Compact 精简模式注册 4 个核心工具**（`mail_help`、`mail_call`、`mail_request_approval`、`mail_send_draft`，减少 ~80% 工具 Schema 上下文 Token）；可在「设置 → AI 模型」切换为 `full` 模式（32 个独立工具），全部通过严格递归 `output.schema` 校验 | 在扩展日历/联系人/模板/知识库/上下文工具的同时避免膨胀 Agent 上下文窗口 |
| §5.3 | 6 个 DSH 事件 | **不实现自定义总线事件**；新邮件、同步与日程提醒改为 SSE 推送前端（`mail` / `contacts` / `template` / `calendar` / `calendar.reminder`）+ 可选 `ctx.schedule.submit` 投递 | 按 DSH 0.2.3 公开接口收敛 |
| §6.1 | 9 个一级页面 | **精简可折叠左侧栏（支持 56px Icon Rail）**：邮箱文件夹（收件箱/发件箱/草稿箱/已删除/垃圾邮件 + **可折叠「其它文件夹」动态树**）、工作区（**日历**/知识库/模板/通讯录）、底部固定设置（内含 6 大分类导航）；AI 协作统一为各页面右侧可收起分屏，审批改为顶部可折叠右侧抽屉 | 移除冗余待跟进/AI 顶层页签，聚焦高频邮件与日程工作流并支持自定义邮箱目录 |
| §6.2 | 三栏阅读 | 可折叠左侧栏 + 高可读两栏阅读（列表｜详情）+ 右侧可拖动/收起 AI 协作分屏；**详情可切 HTML / 纯文本**，自动适配深浅主题 | Workspace Redesign v2 评审后的实际形态 |
| §7.1 | FastAPI + SQLAlchemy + Alembic | **纯标准库**：`sqlite3` 手写迁移 + stdio JSON-RPC + 纯标准库 RFC 5545/6047 与 CalDAV 客户端 | 决策 D6 |
| §7.2 | 18 张表 | schema v20 实际 **22 张**：`meta` `accounts` `folders` `messages` `sync_state` `contacts` `contact_groups` `blocked_senders` `templates` `drafts` `approvals` `mail_actions` `contact_sessions` `summaries` `attachments` `signature_images` `kb_folders` `kb_folder_items` `messages_fts` `calendar_sources` `calendar_events` `message_invites`（v20 新增 OAuth2 账户元信息与 Graph 远端锚点列） | 新增知识库目录、联系人分组与黑名单、日历与会议邀请表及 OAuth2/Graph 列 |
| §8 | 30 天缓存 + 历史回溯 | 回溯 ✅；**清理已实现**（v12 `admin.cleanup`）：只清「早于 N 天 + 已有摘要 + 不在待办」正文，保留回溯定位字段 | 守卫条件已具备 |
| §9.1 | Agent Adapter 抽象 | 由「DSH 原生嵌入式会话（`conversation.content`） / `sessions.retain` 内联订阅 + 工具」与可选 `ctx.schedule.submit` Source 实现，并按账户隔离 DSH 工作区 | 复用 DSH 宿主能力而非自建模型调用 |
| §10.3 | 本机 API 127.0.0.1 + 访问令牌 | 插件 HTTP 路由（DSH `webServer` `auth: 'required'` + 同源纵深守门）+ 到 Core 的 stdio 管道 | 决策 D5 & DSH 0.2.3 对齐 |
| §12 | REST 风格 `/api/v1/*` | Core 用 RPC 方法名；插件对外 `/api/dsh-mail/*`（114 条路由，Client 用文档相对路径 `api/dsh-mail`） | 实际实现 |
| §14 | 技术栈表 | 去掉 FastAPI/SQLAlchemy/Alembic | 同上 |
| §16 | 阶段顺序 | Phase 2 先于 3；期间插入大量计划外功能 | 见第 3 节 |
| §17 | 测试策略 | 318 Python + JS 双套；**未做故障注入与提示词注入端到端演练** | 按需补 |
| §19 | 首期交付清单 | 见第 4 节 | — |

---

## 3. 计划书未覆盖但已实现

| 功能 | 位置 |
|---|---|
| Gmail 双模式（App Password / OAuth 2.0 PKCE XOAUTH2）与 Microsoft 365 / Exchange Online（Microsoft Graph REST API v1.0 全链路） | schema v20 + `mail_core/oauth.py` + `mail_core/graph_client.py` + `AccountForm` / `AccountRow` |
| 完整日历与日程管理系统（月/周/日/日程列表 4 视图、自定义日历底色调色盘与日程 4px 强调竖条、RRULE 重复展开、实时冲突检测、空闲时段查询、`.ics` 导入导出、应用内与桌面提醒浮窗、右侧 DSH 原生 AI 分屏） | schema v19 + `mail_core/ical.py` + `CalendarView` / `CalendarColorPickerPopover` / `CalendarEventEditorModal` / `CalendarReminderToast` |
| 多源在线日历同步（Google Calendar API v3 双向、Microsoft Graph Calendar 双向、CalDAV 双向及通用只读 `.ics` / `webcal://` 订阅 + ETag/304 条件轮询） | `mail_core/google_calendar.py` + `mail_core/graph_calendar.py` + `mail_core/caldav_client.py` + `mail_core/calendar_sync.py` + `mail_core/ics_subscription.py` + `CalendarSettingsSection` |
| 邮件 ↔ 日历双向联动（自动解析内联 `text/calendar` 与 `.ics` 邀请、邮件详情会议邀请卡片一键 Accept/Tentative/Decline 直发 RSVP、新建日程发 `.ics` 邀请、任意邮件一键转日程与回跳来源邮件） | `mail_core/mime_parse.py` + `mail_core/sender.py` + `MeetingInviteCard` + `MessageDetail` |
| POP3 收信（ssl/starttls/none） | `mail_core/pop3_client.py` |
| SMTP 连通性测试（EHLO，不发信） | `mail_core/smtp_client.py` |
| IMAP 文件夹名 modified UTF-7 编解码与 RFC 6154 SPECIAL-USE 匹配 | `mail_core/imap_utf7.py` + `mail_core/sync.py` |
| 动态「其它文件夹」可折叠树（IMAP LIST 自动刷新、多级子目录、多账户分组、过滤 `\All` / `\Noselect`、分文件夹未读角标） | `folder.refresh` / `folder.listAll` + `counters.unreadByFolder` + `LeftSidebar` |
| IMAP 全文件夹心跳同步、IDLE 断线补拉与切入文件夹静默刷新 | `lib/host/sync.js` + `mail_core/idle.py` + `MailFolderView` |
| Agent Compact 精简工具模式（默认 4 核心工具节省 ~80% Token，可切 Full 32 工具） | `lib/host/tools.js` + `Config.toolMode` + 设置页「AI 模型」 |
| DSH 原生嵌入式对话分屏（`conversation.content` + 旧宿主自动回退内联对话 + 按账户独立 DSH 工作区 + 悬浮快捷泡泡） | `AgentSplitPane` / `EmbeddedDshConversation` / `AgentMailComposer` |
| 知识库文件资源管理器（无限级子文件夹移动/拖拽归类、DSH 原生预览弹窗、AI 协作自动附带文件） | schema v16 `kb_folders` / `kb_folder_items` + `kbFolder.*` RPC + `KnowledgeView` |
| 邮件模板 AI 分屏编辑器与 Markdown/JSON 导出 | `mail_templates` / `mail_template_*` + `TemplatesView` + `/templates/export` |
| 发件人/收件人联系卡片浮窗 + 联系人分组 + 双向黑名单（含 IMAP 移垃圾箱）+ 拖拽邮件/名片 AI 建档 | schema v17 `contact_groups` / `blocked_senders` + `ContactCardPopover` + `ContactsView` |
| 人工富文本撰写直接发送（与 Agent 强制审批路径严格隔离） | `ComposeModal` + `POST /api/dsh-mail/drafts/send` (`X-DSH-Mail-UI: 1`) + `draft.sendDirect` |
| 左侧栏可一键折叠为 56px Icon Rail + 设置页 6 大分类导航 | `LeftSidebar` + `SettingsView` |
| 默认 AI 模型与推理深度配置、发消息前切模型、跨邮件 0ms 会话保活池 | `DefaultModelField` + `remote.models` / `remote.session` + `createHostActions` |
| MIME `cid:` 内嵌光栅图片魔数解析（2 MB 单图、`<base href>`、`no-referrer` 防盗链、历史邮件按需自愈） | `mail_core/mime_parse.py` + `message.hydrateInline` + `MessageHtml` |
| Mail Core 并发性能优化（`ThreadPoolExecutor` 非阻塞 RPC、单暖连接多文件夹复用、10 封批量 FETCH、SQLite WAL 批量写 FLAGS） | `mail_core/__main__.py` + `service.py` + `sync.py` + `store.py` |
| 附件元数据、按需下载、sha256、删除本地副本与正文提取（PDF/xlsx/docx/txt，纯标准库） | `attachments` 表 + `attachment.*` RPC + `mail_core/attachment_text.py` |
| 数据库位置可配置（含 WAL、附件、备份迁移）、备份恢复、30 天正文清理（带守卫） | 设置页「同步与数据 / 维护与安全」+ `admin.rebasePaths` / `admin.cleanup` |
| 全文搜索（FTS5 最新优先排序 + 中文子串回退）、数据库级未读过滤与一键「全部已读」 | `store.search_messages` + `message.list(unreadOnly)` + `message.markAllRead` |
| 每账户 HTML 签名（CID 内嵌图片，白名单清洗）、移动邮件（真实服务器目录）、审批历史只读抽屉 | `accounts.signature_html` + `signature_images` + `useAccountFolders` + `ApprovalsRail` |
| GitHub Actions 自动测试、打包与 Release / Pre-release 发布 | `.github/workflows/release.yml` + `scripts/extract-release-notes.mjs` |

---

## 4. 首期交付清单（§19）状态

| # | 条目 | 状态 |
|---|---|---|
| 1 | DSH 插件兼容性调查文档 | ✅ |
| 2 | Mail Core Windows 后台服务 | ⚠️ 子进程形式，非独立服务（按 §1.3 决策） |
| 3 | 多邮箱账户配置和凭据保护 | ✅ DPAPI；左侧栏账户切换器 + 按账户独立 DSH 工作区 |
| 4 | IMAP IDLE 与增量同步 | ✅ IDLE 推送 + 断线补拉 + 全文件夹心跳同步 + 动态自定义文件夹同步（POP3 轮询） |
| 5 | 邮件解析、去重和线程关联 | ✅ 线程关联（引用链归并，跨账户不串）+ MIME 内嵌图魔数识别与按需自愈 |
| 6 | SQLite 知识库与 FTS5 搜索 | ⚠️ FTS5 ✅；知识库已升级为多级目录文件资源管理器，跨邮件实体索引未做 |
| 7 | AI 摘要、分类和结构化信息提取 | ✅ 支持原生嵌入/内联分屏协作与可选 Schedule 自动总结，按 8 类归档 |
| 8 | 自动生成回复草稿 | ⚠️ 可在右侧 AI 协作区让 Agent 起草并提交审批，无无人值守全自动生成 |
| 9 | 人工审批与受控 SMTP 执行 | ✅ Agent 发信必走宿主审批弹窗（Compact 模式下仍独立注册 `mail_send_draft`）；HTTP 无审批/执行入口 |
| 10 | DSH Agent 工具注册 | ✅ 32 个底层工具（含 7 个日历工具；默认 Compact 4 核心工具模式节省 ~80% Token，可切 Full 32 工具；全部通过严格 `output.schema` 校验） |
| 11 | DSH 邮箱管理 UI | ✅ Workspace Redesign v2（可折叠 Icon Rail、动态其它文件夹树、日历四视图与自定义调色盘、6 分类设置、原生 AI 分屏） |
| 12 | 30 天缓存和历史邮件回溯 | ✅ 回溯 + 清理（带守卫） |
| 13 | 日志、审计、备份和恢复 | ✅ 备份 + 恢复 + 审批与直接发信审计字段；Core 日志仍写 stderr |
| 14 | Windows 安装、启动、停止、升级脚本 | ✅ 安装/卸载/升级脚本 + tgz 打包 + 自动 Release + npm `dsh-email-plugin` |
| 15 | 完整部署、使用和故障排查文档 | ✅ `docs/USER_GUIDE.md` + 双语 README + `CHANGELOG.md` |
| 16 | 端到端验收测试报告 | ⚠️ 有 `e2e_sync.py` / `e2e_send.py` 与 318 Python + JS 双套自动化测试，无正式文档验收报告 |

---

## 5. 计划书需要新增或决策的空白

1. **草稿继续编辑**。草稿可保存（含 HTML），但草稿箱列表暂不支持点开回到富文本编辑器继续编辑；需要把草稿内容回填到 `ComposeModal`。
2. **知识库实体索引**（§7）。目前已有「总结 + 多级自定义文件夹资源管理器 + DSH 预览」，但尚无自动抽取的公司/项目/人物跨邮件实体聚合页。
3. **自动摘要一键建任务向导**（§9.1）。底层已基于 DSH 0.2.3 `ctx.schedule.submit` 实现可选事件驱动自动总结并在「设置 → 自动总结」提供完整配置与状态面板；后续可按需增加一键创建 Schedule 任务的向导。
4. **独立任务页与审计页**（§6.1）。审批历史已在右侧抽屉，但完整的操作审计与定时任务页面未做。
5. **受控操作范围**。删除/移动/拉黑移垃圾箱目前不需要审批（仅 Agent 发送需要）；计划书 §10 是否要求其它操作也走审批，未决策。
6. **提示词注入与故障注入测试**（§17）。邮件正文是不可信输入，目前没有针对性的端到端注入演练测试。

---

## 6. 建议的后续阶段顺序

1. **草稿回填编辑**（小而直接，补齐富文本撰写闭环）
2. **知识库实体索引**（公司/项目/联系人跨邮件聚合页）
3. **提示词注入与故障注入端到端测试**（安全相关，成本低）
4. **自动总结设置页向导**（基于已有 `autoTriage*` 配置与 `ctx.schedule.submit`）
5. 独立审计页 / 任务页（按需）

---

## 7. 发送安全模型（2026-11-04 制定，2026-12-08 更新）

**背景**：早期实现里 `/approvals/approve` 和 `/actions/execute` 都是本机 HTTP 路由，Agent 用命令行就能自己批准自己起草的邮件，门禁形同虚设。

**现行双路径规则（严格隔离 Agent 发信与人工 UI 发信）**：

1. **Agent 发信路径（强制人工审批）**：
   - 唯一发信入口是独立注册的 Agent 工具 `mail_send_draft`（即便在 Compact 精简模式下也独立注册为顶级工具，不经 `mail_call` 代理，完整保留 DSH 工具级审批语义）。
   - 工具内部先调 `ctx.approval.request`（附带 `callId`）→ **DSH 界面弹审批框**；只有真人点「允许」拿到 `allowed-once` 才继续，其余结局一律不发。
   - 拿到允许后再走 Core 的 `approval.approve` + `action.execute`，内容哈希（含 HTML）、过期、幂等键三道校验照旧。
   - HTTP 侧无批准/执行入口：`/approvals/approve` 已删除（404），`/actions/execute` 固定返回 `403 FORBIDDEN`。
   - **依赖条件**：审批策略是**会话级**的（优先读取 `ctx.approval.overrideOf`）。当前会话必须是 `ask` 才会弹框；`never` 时审批被自动拒绝，工具会直接拒绝发送并提示切回 `ask`。
2. **人工 UI 直接发送路径（Workspace v2 新增）**：
   - 用户自己在邮箱界面 `ComposeModal` 撰写并主动点击「发送」时，前端调用 `POST /api/dsh-mail/drafts/send`（严格受限于 DSH `webServer` `auth: 'required'` 准入 `peer` + 同源守门 + 必填浏览器自定义头 `X-DSH-Mail-UI: 1`）触发 Core 的 `draft.sendDirect` 立即走 SMTP 发送，并落库审计 `mail_actions`（`approval_id = 'direct-user-send'`）。
   - Agent 无法伪造未准入请求，也不具备绕过 `mail_send_draft` 的工具入口；右侧审批抽屉仍保持**只读历史**（状态角标 + 复制发送指令）。

**审计（schema v6+）**：`approvals` 记录 `decided_via`（`prompt` / `policy-never` / `api` / 空）与 `decided_by`（`user` / `agent` / 空）；`mail_actions` 记录每次发送结果与 `approval_id`（弹窗批准对应审批 ID，人工界面直接发送记 `direct-user-send`）。
