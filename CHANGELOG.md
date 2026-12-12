# Release Notes / 更新日志

所有版本的发布说明统一维护于本文件，按版本号倒序排列。

---

## v1.0.0 — 首个正式里程碑版：Gmail & Microsoft 365 / Exchange 全栈接入、完整日历与多源双向同步、自定义日历调色盘

> **`v1.0.0` 正式版发布**（npm `latest` 通道、GitHub Release `latest` 与 DSH 插件市场全面切换至 `1.0.0`）。在 `v0.5.5` 基础上正式合入并完善 **日历与日程管理系统**、**Gmail 双模式（App Password / OAuth 2.0 XOAUTH2）**、**Microsoft 365 / Exchange Online / Outlook.com（Microsoft Graph REST API v1.0）**、**Google / Exchange / CalDAV 双向日历同步与只读 `.ics` 订阅**，以及**自定义日历底色调色盘与日程强调竖条**；全程保持 Python 零第三方依赖与 Windows DPAPI 凭据加密，数据库自动备份并幂等升级至 **Schema v20**。

### 核心新功能（相对 `v0.5.5`）

- **Gmail 双模式与 Microsoft 365 / Exchange Online 全链路接入（PR #38–#41）**：
  - 数据库自动备份并幂等迁移至 **Schema v20**（新增 `accounts.provider`、`auth_type`、`oauth_config` 及 `folders.remote_id`、`messages.remote_id`、`sync_state.delta_token`）。
  - 纯标准库实现 OAuth 2.0 PKCE 本机回环引擎（`mail_core/oauth.py`）：支持浏览器自动授权、Token 刷新锁隔离与 Windows DPAPI 加密存储（凭据绝不明文落盘或泄露至日志）。
  - **Gmail 双模式**：同时支持**应用专用密码**（自动预填 `imap.gmail.com:993` / `smtp.gmail.com:465` 并去除粘贴空格）与 **OAuth 2.0 XOAUTH2**（IMAP / SMTP / IDLE 全链路鉴权、`\Trash` 标志识别与 `\Noselect` 容器自动过滤）。
  - **Microsoft 365 / Exchange Online & Outlook.com**：纯标准库实现 **Microsoft Graph REST API v1.0**（`mail_core/graph_client.py`），无需企业开启 IMAP/SMTP AUTH，完整支持递归文件夹发现、`/messages/delta` 增量同步（含 `410 Gone` 自动重置）、历史回溯、`$batch` 批量已读、移动/软删/永删/恢复、附件 `/$value` 下载、内嵌 `cid:` 图片、HTML 签名及 JSON/iMIP MIME 发信。
- **完整日历四视图、邮件 ↔ 日历双向联动与提醒系统（PR #33–#37）**：
  - 纯标准库 RFC 5545 / RFC 6047 iCalendar 引擎（`mail_core/ical.py`），支持月 / 周 / 日 / 日程列表四视图、RRULE 重复规则展开（含 `EXDATE` 与 `RECURRENCE-ID`）、实时冲突检测、空闲时段查询、`.ics` 导入导出与右下角应用内/桌面提醒浮窗。
  - 邮件详情顶部自动渲染**会议邀请卡片（`MeetingInviteCard`）**，支持一键接受 / 暂定 / 拒绝并直发 RFC 6047 RSVP；任意邮件支持一键**「转为日程」**并可回跳来源邮件；新建/编辑日程支持发送 `.ics` 会议邀请。
  - 日历页右侧集成 **DSH 原生嵌入式 AI 分屏**（`kind: 'calendar'` 动态上下文与快捷建议泡泡），新增 **7 个日历 Agent 工具**（Compact 默认仍保持 4 顶级工具零膨胀，Full 模式共 32 个工具；对外发送会议邀请/RSVP 严格走 `mail_send_draft` 审批）。
- **多源在线日历双向同步与只读 `.ics` 订阅（PR #35、PR #43–#44）**：
  - **Google Calendar（API v3 双向同步）**：复用已授权 Gmail OAuth 账户发现日历列表，支持 `syncToken` 增量拉取（含 `410 Gone` 自动全量恢复）、本地增删改推送与 Google Meet 链接提取。
  - **Microsoft 365 / Exchange（Graph Calendar 双向同步）**：复用已授权 Microsoft 账户发现日历、双向增删改同步及 Graph `recurrence` ↔ `RRULE` 互转。
  - **CalDAV 双向同步**：内置阿里 / QQ / 163 / 126 / Apple iCloud / Fastmail / 自定义预设，支持 `.well-known/caldav` 发现与 HTTP 412 冲突解决。
  - **通用 `.ics` 订阅链接（只读）**：支持任意 `https://` / `webcal://` 日历地址（含 Google 日历私有 iCal 地址，兜底 App Password 用户），自动识别 `X-WR-CALNAME` 并支持 `ETag` / `Last-Modified`（`304 Not Modified`）条件轮询；只读日历日程在后端与详情 UI 双层防误改。
- **自定义日历底色调色盘 & 日程强调竖条（PR #42）**：
  - 分离**日历底色（`--dm-cal-bg`）**与**日程前方 `4px` 强调竖条（`--dm-ev-accent`）**，月/周/日/日程列表四视图同时清晰区分「所属日历」与「日程颜色标记」，深浅双主题均保持高可读性。
  - 日历顶部筛选条与设置页日历源列表均支持点击色点弹出**调色盘浮层**（16 色预设 + 原生自定义调色器 + `#RRGGBB` 输入 + 实时预览），即时乐观更新并持久化；新导入无色日历自动分配区分色，远端同步时保留用户手动设置的日程强调竖条色。

### 安装与升级

- **DSH 插件市场 / npm（推荐）**：`dsh plugin --profile desktop add dsh-email-plugin`（升级请使用 `dsh plugin --profile desktop update dsh-email-plugin`）
- **GitHub Release 离线包**：下载本页附件 `dsh-email-plugin-1.0.0.tgz` 后执行 `dsh plugin --profile desktop add file:<路径>/dsh-email-plugin-1.0.0.tgz`
- **既有用户提示**：升级启动后 SQLite 将自动备份并无损升级至 Schema v20；此前已登录的 Google / Microsoft OAuth 账户如需开启在线日历同步，在对应云平台开启日历权限后于「设置 → 邮箱账户」点击一次「重新授权」即可。

---

## v0.6.0-beta.1 — 日历与日程管理、CalDAV 双向同步、邮件会议邀请卡片与提醒系统（Pre-release）

> 面向抢先体验测试者的 `v0.6.0` 预览版（npm 仅发布至 `beta` dist-tag，正式通道 `latest` 与 DSH 插件市场均继续指向 `v0.5.5`）。完整引入本地日程管理、纯标准库 RFC 5545/6047 iCalendar 引擎与 CalDAV 双向同步、邮件 ↔ 日历双向联动、月/周/日/日程列表四视图、DSH 原生 AI 日程分屏及应用内/桌面提醒系统；数据库自动备份并幂等升级至 **Schema v19**。

### 新功能与核心能力

- **本地日程存储与纯标准库 iCalendar / RRULE 引擎（PR #33）**：
  - SQLite 升级至 **Schema v19**（新增 `calendar_sources`、`calendar_events`、`message_invites` 与 `drafts.calendar_ics` / `calendar_method`，启动时自动备份后幂等迁移）。
  - 纯 Python 标准库实现 RFC 5545 / RFC 6047 引擎（`mail_core/ical.py`）：支持折行编解码、Windows 时区名/`zoneinfo`/`VTIMEZONE` 兼容、RRULE 重复展开（含 `EXDATE` 与 `RECURRENCE-ID` 覆写）、时间冲突检测、空闲时段推荐、主流会议链接提取与 `.ics` 导入导出。
- **邮件 ↔ 日历深度双向联动（PR #34、PR #37）**：
  - 收信与同步时自动解析内联 `text/calendar` 与 `.ics` 附件并自动对账 `REPLY` / `CANCEL`；历史 IMAP 邮件支持按需解析补拉。
  - 邮件详情顶部新增**会议邀请卡片（`MeetingInviteCard`）**：一键接受 / 暂定 / 拒绝并直发 RFC 6047 RSVP 邮件（携带 `X-DSH-Mail-UI: 1` 守门与 `direct-user-send` 审计），或仅加入本地日历、跳转日历详情。
  - 任意邮件操作栏新增**「转为日程」**快捷按钮，自动预填主题/发件人/正文并支持从日程详情回跳来源邮件；新建/编辑日程弹窗可选向参会人发送标准 `.ics` 会议邀请邮件。
- **纯标准库 CalDAV 双向同步与服务商预设（PR #35、PR #37）**：
  - 内置 `caldav_client.py` + `calendar_sync.py`（零第三方 Python 依赖），支持 `.well-known/caldav` 自动发现、Basic / Digest 认证、ETag / CTag 增量同步、无锁 Push→Pull 以及 HTTP 412 双向冲突保留与一键解决（保留本地 / 采纳远端）。
  - 设置页新增**「日历与同步」**分类，内置阿里邮箱 / QQ 邮箱 / 网易 163 / 126 / Apple iCloud / Fastmail / 自定义 CalDAV 预设，支持复用已有邮箱账户授权码/密码并自动发现远端日历集合。
- **月 / 周 / 日 / 日程列表四视图与 DSH 原生 AI 分屏（PR #36、PR #37）**：
  - 左侧栏工作区新增「日历」入口（展开态与 56px 折叠态均显示待处理邀请角标）；完整支持月视图、周视图、日视图（24 小时时间轴 + 当前时间红线 + 重叠分栏）与日程列表视图，支持日历源按颜色筛选、实时冲突检测、参会人通讯录联想与 `.ics` 导入导出。
  - 日历页右侧集成 **DSH 原生嵌入式 AI 分屏**（`kind: 'calendar'` 动态上下文 + 4 个日程快捷建议泡泡），新增 **7 个 Agent 日历工具**（Compact 默认 4 工具通过 `mail_call` / `mail_help({ topic: 'calendar' })` 零膨胀调用；Full 模式注册 32 个独立工具）。
  - **安全边界**：Agent 创建/编辑本地与个人 CalDAV 日程无需发送审批；对外发送 `.ics` 会议邀请或 RSVP 邮件必须经 `calendar_prepare_invite_draft` 生成绑定 `contentHash` 的草稿，再由顶级 `mail_send_draft` 弹窗由真人审批。
- **应用内提醒浮窗与可选桌面通知（PR #36、PR #37）**：
  - DSH 运行期间每 30 秒轮询到期提醒并通过 SSE `calendar.reminder` 推送右下角浮窗，支持一键「稍后 5 分钟」、直达会议链接、跳转日程详情及可选系统桌面 `Notification`。

### 安装测试方式

- **GitHub Pre-release 离线包**：下载本页附件 `dsh-email-plugin-0.6.0-beta.1.tgz` 后执行 `dsh plugin --profile desktop add file:<路径>/dsh-email-plugin-0.6.0-beta.1.tgz`
- **npm beta 通道**：`dsh plugin --profile desktop add dsh-email-plugin@beta`（稳定用户执行 `dsh plugin add dsh-email-plugin` 仍安装正式版 `v0.5.5`）

---

## v0.5.5 — 写信与回复弹窗全面升级：收件人芯片、通讯录直选与联想、密送/分别发送及引用折叠

> 全面重塑写信 / 回复弹窗体验：收件人与抄送升级为上下全宽紧凑芯片栏，新增行末通讯录直选与通讯录/往来历史实时联想，完整打通密送（Bcc）与分别发送（群发单显），并将引用原邮件从上方回复编辑框剥离为默认折叠的独立预览区。

### 新功能与体验优化

- **收件人 / 抄送芯片化与全宽多行布局（PR #29）**：
  - 将收件人与抄送重构为全宽上下多行布局，每输入完一个地址（回车 / 逗号 / 分号 / 失焦 / 粘贴多人）立即收缩为紧凑芯片，超出一行自动换行并限高滚动，一次群发多人也不挤压正文区。
  - 支持点击芯片 `✎` 或双击原地回改、空输入框 `Backspace` 删前一项；格式有误的地址自动高亮红标 `!` 提示并在发前拦截。
- **通讯录多选直填与实时联想补全（PR #30）**：
  - 在收件人、抄送、密送行末尾增加「从通讯录选择」图标按钮，弹窗支持按关键词搜索与分组筛选（全部 / 自定义分组 / 未分类）多选批量填入，并自动排除黑名单。
  - 新增 `contact.suggest` RPC 与 `/api/dsh-mail/contacts/suggest` 路由，输入时防抖实时联想**本地通讯录 + 邮件历史往来地址**，下拉项高亮匹配关键词并标注来源（通讯录 / 往来记录），支持键盘 `↑↓` / `Enter` / `Esc` 快速操作。
- **端到端密送（Bcc）与分别发送（PR #31）**：
  - 数据库升级至 Schema v18（幂等新增 `drafts.bcc_addr`）；SMTP 发信通过信封 `to_addrs` 投递 `to + cc + bcc` 且严格不写入 `Bcc:` 邮件头，符合 RFC 5322 防止密送名单泄露，同时支持纯密送草稿保存与发送。
  - 抄送行支持「添加密送 / 删除密送」按需展开或清空密送行；收件人行支持「分别发送 / 取消分别发送」切换（开启后自动隐藏抄送/密送并逐人独立发信，实时显示进度）。
  - 分别发送若中途部分收件人失败，继续完成其余收件人发送，最终汇总成功数并**仅将失败收件人保留在收件栏**方便一键重发。
- **上方清爽回复写作区与底部默认折叠引用面板（PR #32）**：
  - 将引用原邮件（`------------------ 原邮件 ------------------`）彻底剥离出上方富文本编辑框：编辑框仅保留用户回复内容与可选签名，增加空态占位提示并在回复/回复全部时自动聚焦光标至首行（异步加载签名不覆盖已输入内容）。
  - 底部新增独立引用区，默认折叠显示「`··· 显示引用 / 隐藏引用`」开关与原发件人·时间一行摘要，附轻量「移除引用 / 恢复引用」切换；展开后在限高滚动框内只读预览，发送、分别发送、保存草稿与复制均自动合成完整纯文本与富文本并保持 `splitQuoted` 往返闭环。

---

## v0.5.4 — 纯文本气泡语义拆分重构、发件箱/草稿箱 AI 协作区与 Windows 目录锁根治

> 重构纯文本邮件气泡拆分解析器以兼容主流客户端引用格式并自动提取归因发件人/时间，为发件箱与草稿箱接入带分区专属悬浮泡泡的 AI 协作区，同时从根源修复 Windows 下 `mail_core` 占用插件目录导致 DSH 安装/更新插件报 `os error 32` 的问题。

### 新功能与体验优化

- **发件箱 & 草稿箱 AI 协作区与专属悬浮泡泡（PR #28）**：
  - 为发件箱（`SentView`）和草稿箱（`DraftsMailView`）启用与收件箱一致的可折叠 AI 协作区（各自独立记忆分屏宽度）。
  - 提供贴合分区场景的中英双语悬浮快捷泡泡（含附件自动追加核对项）：
    - **发件箱**：查进展与回复 / 写跟进·催复 / 核对承诺与节点 / 沉淀为模板（+ 核对附件要点）；
    - **草稿箱**：润色与调语气 / 发前体检 / 补全正文 / 商务翻译·改写（+ 核对正文与附件）。
  - 发件箱与草稿箱优先以收件人首地址（`toAddr`）作为对手方绑定会话，并在宿主 `systemPrompt.context` 中明确注明「用户已发送」或「尚未发送的草稿」，避免 AI 混淆收发角色。
- **纯文本对话气泡两阶段语义拆分重构（PR #27）**：
  - 支持 Outlook 下划线分隔（`____`）、无分隔线裸邮件头块、`> ` 多层嵌套引用与 `*From:*` 粗体抬头、中文全角空格对齐头（`日　期` / `抄　送` / `主　题` / `时间:`）、客户端标签横线（如 `阿里邮箱------`）及 Samsung Mail 单行扁平化抬头。
  - 支持单行及折行 `On ... wrote:`（含英式带逗号、美式无逗号 + `\u202f` 窄空格）与 `在 ... 写道：`，直接提取发件人与时间，消除无名「较早邮件」气泡；彻底移除裸 `^-{5,}$` 规则，避免正文/签名装饰横线误切。
  - 第 0 行即引用块的纯转发邮件默认展开首段并显示 `转发自 <原发件人>`（英文 `Forwarded from`），嵌套更早历史保持折叠。
  - 兼容本插件 `buildCompose` 生成的 `原邮件` 与 `时间:` 引用往返拆分。

### 问题修复

- **根治 Windows 下 `os error 32` 锁插件目录（PR #28）**：
  - 将 `python -m mail_core` 的子进程工作目录 `cwd` 从 `node_modules/dsh-email-plugin/mail-core` 迁移至插件数据目录 `dataDir`，改用 `PYTHONPATH` 导入 `coreDir` 并启用 `-B` / `PYTHONDONTWRITEBYTECODE=1` 禁用 `.pyc` 写入，彻底解决 DSH 运行期间安装其他插件或原地更新 `dsh-email-plugin` 触发 `os error 32` 的问题。
- **精简测试夹具与冗余静态断言**：清理重复检查并缓存旧版 schema 测试库，进一步缩短全量测试耗时。

---

## v0.5.3 — 内置 `mail-core` 修复 GitHub 子路径安装、兼容旧配置 ID 与全量测试提速 10×

> 彻底修复通过 GitHub `#path:/packages/dsh-mail-plugin` 安装时缺失 `mail-core` 目录的问题，恢复 `cordis.patch.yml` 的 `id: dsh-mail-plugin` 以无缝继承老用户配置，并修复测试套件中的 TCP Nagle 延迟、假子进程 5 秒退出超时与 `test_idle` 偶发竞态。

### 问题修复与改进

- **将 `mail-core/` 迁入插件包目录 `packages/dsh-mail-plugin/mail-core/`**：
  - 在 `packages/dsh-mail-plugin/package.json` 的 `files` 中直接声明 `mail-core/mail_core`（仅打包运行时代码，自动排除 `tests/` 与 `__pycache__`）。
  - 无论用户通过 **npm（`dsh-email-plugin`）**、**GitHub Release `.tgz`**、**GitHub 子路径（`github:TAsteroid/DSH-Email-Automation#path:/packages/dsh-mail-plugin`）** 还是 **本地源码安装**，安装产物均天然自带完整 Python Mail Core，彻底消除 `mail core directory does not exist` 报错。
- **修复改名后老用户配置失配（`cordis.patch.yml`）**：
  - 保留 `cordis.patch.yml` 的逻辑条目 ID 为 `id: dsh-mail-plugin`、包名为 `name: dsh-email-plugin`（并同步调整 Windows 安装/升级/卸载脚本分离 `PluginId` 与 `PackageName`），老用户 profile 中原有的 `defaultModelProvider` / `defaultModelId` / `accountWorkspaces` / `dataDir` 等配置无缝恢复生效。
- **测试基础设施性能与稳定性优化**：
  - `fake_servers.py` 为回环测试连接启用 `TCP_NODELAY` 并在 `stop()` 时主动唤醒监听套接字（消除每次 IMAP/POP3 多行响应 40ms Nagle 延迟与 200ms 停机等待）；
  - 修复 `test_idle.py` 中 `test_stop_ends_the_thread_and_clears_status` 对服务端记录 `DONE` 的竞态断言；
  - 修复 `packages/dsh-mail-plugin/lib/core-client.js` 的 `stop()` 未清理 5 秒回退定时器导致进程/测试尾延迟的问题，全量验证总耗时由 ~71s 降至 ~19s（`verify-host.mjs` 5.4s → 0.4s，Python 262 项 65s → 18s）。

---

## v0.5.2 — 最低宿主版本升级至 DSH `>=0.2.3-alpha.4` 与 README 展示图

> 将 `engines.dsh` 统一提升至 `>=0.2.3-alpha.4`（完整支持原生嵌入式会话渲染与新版模型目录 API），同步补充工作区界面展示图、DSH Market `screenshots.json` 自动发现配置与 npm 安装指南。

### 更新内容

- **宿主最低版本升级至 `>=0.2.3-alpha.4`**：更新 `packages/dsh-mail-plugin/package.json` 的 `engines.dsh` 及全部文档版本要求。
- **文档与插件市场展示升级**：新增脱敏工作区展示图 `docs/assets/showcase.jpg`、声明 `packages/dsh-mail-plugin/screenshots.json` 供 DSH Market 自动收录预览图，并在中英 README 与用户手册中将 npm 一键安装（`dsh plugin add dsh-email-plugin`）置为推荐方式。

---

## v0.5.1 — 发布 npm 包 `dsh-email-plugin` 与 OIDC 自动发布流水线

> 面向 DeepSeek Harness `>=0.2.3-alpha.2` 的包分发升级版：将插件正式以 **`dsh-email-plugin`** 发布到 npm（解决原 `dsh-mail-plugin` 包名在 npm 被占用及国内用户直连 GitHub Release 下载超时的问题），同时完整保留现有数据与配置兼容。

### 发布与安装改进

- **正式接入 npm 官方源（包名 `dsh-email-plugin`）**：
  - 更新 `packages/dsh-mail-plugin/package.json` 包名为 `dsh-email-plugin`，补齐 `repository`（指向 `TAsteroid/DSH-Email-Automation` 供 DSH Market 自动识别）、`license: "MIT"`、`homepage`、`bugs` 与 `publishConfig.access: "public"`。
  - 同步更新 `cordis.patch.yml`、`lib/client.js` 模块加载 ID、`lib/index.js`（`findConfigEntry` 同时兼容新旧配置 ID `dsh-email-plugin` / `dsh-mail-plugin`）与 Windows 安装脚本。
  - `scripts/build-package.mjs` 自动随包打包 `README.md`、`LICENSE` 与完整 `mail-core/`，产出 `dist/dsh-email-plugin-0.5.1.tgz`。
- **GitHub Actions 支持 npm OIDC Trusted Publishing**：
  - `.github/workflows/release.yml` 升级至 Node 24（内置 npm 11+）并授予 `id-token: write`，推送 `v*` 标签后在发布 GitHub Release 的同时自动通过免密钥 OIDC Trusted Publishing 发布到 npm（已发版本自动幂等跳过）。

---

## v0.5.0 — 工作区全面升级、DSH 原生嵌入式 AI 协作、动态邮箱文件夹与精简工具模式

> 面向 DeepSeek Harness `>=0.2.3-alpha.2` 的正式版本（在 DSH `>=0.2.3-alpha.4` 上自动激活原生嵌入式会话渲染与新版模型目录）。合并了 `v0.5.0-beta.1` ~ `v0.5.0-beta.5` 全部改进以及最新工作区重做、Compact 工具模式、IMAP 全文件夹同步修复与动态自定义文件夹树，SQLite 升级至 **schema v17**（升级后启动自动备份并幂等迁移）。

### 核心新功能（相比 `v0.5.0-beta.5` 新增）

- **Workspace Redesign v2 全面重做**：
  - **知识库文件资源管理器**：双面板树状目录（支持无限级子文件夹创建/重命名/移动/删除与拖拽归类）、调用 DSH 原生文件预览弹窗，右侧接入可收起 AI 协作区并在讨论资料时自动附加已下载文件。
  - **邮件模板 AI 分屏协作与导出**：左侧模板列表 + 中部编辑器 + 右侧 AI 协作分屏，新增 `mail_templates` / `mail_template_save` / `mail_template_delete` / `mail_template_export` 工具，支持一键导出为 Markdown / JSON。
  - **富文本撰写直接发送**：`ComposeModal` 新增人工直接发送（经同源与 `X-DSH-Mail-UI: 1` 头部校验走 `POST /api/dsh-mail/drafts/send` → `draft.sendDirect`，写入 `direct-user-send` 审计记录），保留「存为草稿」；**Agent 发信**仍严格限定仅通过 `mail_send_draft` 触发 DSH 审批弹窗，无法绕过人工审批。
  - **收发件人联系卡片浮窗（`ContactCardPopover`）与通讯录升级**：邮件详情点击发件人/收件人即可弹出联系卡片（查看备注、加入分组、一键拉黑/解除拉黑、新建/编辑联系人）；通讯录新增自定义分组（`contact_groups`）、双向黑名单管理（`blocked_senders`，支持 IMAP 同步移入垃圾箱）以及拖拽邮件/名片让 AI 协助建档，SQLite 升级至 **schema v17**（19 张表）。
  - **设置页 5 大分类导航与可折叠侧栏 Icon Rail**：设置页拆分为「邮箱账户 / 同步与数据 / AI 模型 / 自动总结 / 维护与安全」5 个独立分类；左侧导航栏支持一键折叠为 56px 紧凑图标栏（Icon Rail）并持久化状态。
- **DSH 原生嵌入式 AI 协作与按账户独立工作区**：
  - 在 DSH `>=0.2.3-alpha.4` 中通过可复用空白槽位嵌入原生 `conversation.content`（旧版宿主自动回退为内联实时聊天），按邮箱账户自动维护独立 DSH 工作区目录；移除冗余「待跟进 / AI 协作」顶层侧栏，统一在各邮件/模板/知识库/通讯录页面右侧可拖动分屏协作。
  - AI 协作区输入栏升级为类 DSH 一体式卡片布局，模型与推理深度（`reasoningEffort`）移入底栏，快捷指令升级为悬浮泡泡并在首条消息发出后自动隐藏。
- **Agent Compact 精简工具模式（默认启用，节省 ~80% 上下文 Token）**：
  - 新增 `toolMode` 配置（`'compact'` / `'full'`，默认 `'compact'`，可在「设置 → AI 模型」随时切换）。
  - `compact` 模式仅向 Agent 暴露 4 个核心工具（`mail_help`、`mail_call`、`mail_request_approval`、`mail_send_draft`），将 25 个底层工具的 Schema 注入体量从 ~3,001 Token 降至 ~606 Token（-80%），同时保持 `mail_send_draft` 独立注册以完整保留 DSH 工具级审批体验；`full` 模式完整注册全部 25 个独立工具。
- **动态邮箱文件夹树（可折叠「其它文件夹」分类）**：
  - `LeftSidebar` 在 5 个默认文件夹（收件箱 / 发件箱 / 草稿箱 / 已删除 / 垃圾邮件）下方新增可折叠的**「其它文件夹」**分类，自动列出服务器上的所有自定义文件夹与嵌套子文件夹（多账户模式下按账户分组，Icon Rail 模式聚合未读角标，并支持一键刷新目录）。
  - 自动过滤 `\All` / All Mail（如 `[Gmail]/All Mail`、所有邮件）与 `\Noselect` 容器目录；IMAP 同步自动刷新服务器 `LIST` 目录并同步最多 10 个自定义文件夹及各文件夹未读数（`counters.unreadByFolder`）。
- **IMAP 全文件夹心跳同步、IDLE 断线补拉与静默前台刷新**：
  - 修复 IMAP 账户此前被定时轮询跳过导致非 INBOX 文件夹（及 IDLE 静默断线期间的 INBOX）长期不同步的问题：IMAP 账户现定期执行全文件夹心跳同步并通过 SSE 推送前端实时刷新；补齐基于 RFC 6154 SPECIAL-USE 标志（`\Sent` / `\Drafts` / `\Trash` / `\Junk`）的文件夹精准匹配；IDLE 重连时立即补拉 `INBOX`；切入任意文件夹视图时自动触发 30 秒节流的静默后台增量同步。
- **修复「移动到」文件夹下拉列表为空与双「取消」按钮冲突**：
  - 自动按当前账户/选中邮件拉取真实服务器文件夹并过滤 `\Noselect`，点击「移动到…」后整排工具栏切换为清晰的 `文件夹下拉选择框 + 移动 + 取消` 单一操作条。

### v0.5.0 周期累计里程碑（来自 `beta.1` ~ `beta.5`）

- **Modern Soft Workspace UI**：完全对齐 DSH 0.2.3 `web-styling.zh.md` 规范，零硬编码色值、深浅主题自适应、全局快捷键（`j`/`k`/`/`/`c`/`Esc`）、HTML 邮件安全沙箱与按封外部图片开关。
- **MIME `cid:` 内嵌图片与远程图片全面加固**：支持光栅魔数识别（修复阿里企业邮等 `application/octet-stream` 签名裂图）、2 MB 单图内联、`<base href>` 与 `no-referrer` 防盗链加载及历史邮件按需自愈。
- **Mail Core 并发与性能大幅优化**：网络 RPC 并发派发不阻塞界面读取、单暖连接多文件夹复用、IMAP 10 封批量拉取、SQLite WAL 批量写 FLAGS、搜索结果按时间倒序排列、数据库级未读过滤与一键「全部已读」。
- **默认 AI 模型设置与会话持久化保活**：支持设置默认模型/推理深度、发消息前即切换模型以及跨邮件切换 0ms 无闪烁保留当前 AI 对话。

---


## v0.5.0-beta.5 — AI 协作区可展开/收起左右分屏与企业邮箱内嵌图片彻底修复（Pre-release）

> 基于 `v0.5.0-beta.4` 的预发布更新版，将收件箱、待跟进与联系人页面的 AI 协作区全面升级为可拖动宽度、可一键展开/收起的左右分屏布局，并彻底修复阿里企业邮等客户端以 `application/octet-stream` 封装 `cid:` 内嵌图导致的裂图问题。

### 交互与界面改进

- **深度加固邮件内嵌图片解析与远程图片拦截检测（彻底修复部分邮件裂图且无「显示外部图片」提示的问题）**：
  - **MIME 内嵌图片全面兼容**（`mail_core/mime_parse.py`、`sync.py`）：
    - 支持通过安全光栅魔数（PNG / JPEG / GIF / WEBP / BMP / ICO，严格拦截 SVG）识别企业邮箱/客户端常标成 `application/octet-stream` 或 `image/x-png` / `image/pjpeg` 的签名与正文图片；
    - 单图内联上限由 256 KB 提升至 2 MB（单封合计 4 MB），且在 `parse_message` 中先截断原始 HTML 再展开内联 `data:` URI，彻底避免 > 1 MB 带附件邮件把 base64 图片截断致裂图；
    - 增强 `Content-ID` 归一化（解码 HTML 实体如 `&#64;`、去引号/折行空白/多余 `cid:` 前缀、支持 `@` 前缀匹配与网关改写 `Content-ID` 后的唯一未匹配兜底），并新增 RFC 2557 `Content-Location` 相对路径与同名图片内联及历史邮件 `/message/inline` 按需自愈。
  - **远程图片检测、防盗链与内嵌图加载反馈**（`client.js`）：`sanitizeEmailHtml` 支持按 `<base href>` 补全相对图片链接并兼容实体编码与无引号属性；`emailHtmlDocument` 增加 `<meta name="referrer" content="no-referrer">` 避免点击「显示外部图片」后因 `localhost` Referer 触发防盗链 403；`MessageHtml` 新增 iframe 真实 DOM 远程图兜底检测、按邮件 ID 缓存 `resolved=0` 避免重复拉取整封 IMAP 原文，并在内嵌图确实无法加载时显示明确提示与「重试加载」按钮。
- **AI 协作区升级为可展开/收起的左右分屏布局（全页面统一应用）**：
  - 新增通用左右分屏容器 `AgentSplitPane` 与统一的「AI 协作」展开/收起按钮（`AgentPaneToggleButton`），统一应用到 **收件箱（`MessageDetail`）**、**待跟进（`MailTodoCard` 与 `AiCard`）** 及 **联系人（`ContactsView`）** 等全部带 AI 协作区的页面。
  - **左右分屏 + 可拖动宽度**：邮件正文 / 待跟进事项 / 联系人表单位于左侧，AI 协作区独立分屏位于右侧并撑满整列高度（顶部保留标题、模型切换与侧栏收起按钮，中部为全高对话流，底部固定快捷指令、输入框与发送按钮），中间分隔条支持左右拖动调整宽度并双击复位；窄屏（`<= 768px`）自动回退为上下排列。
  - **一键展开 / 收起且保留状态**：点击详情区右上角的「AI 协作」按钮（或侧栏顶部的收起按钮）可随时展开/收起 AI 协作区（展开状态跨页面同步并持久化记忆）；收起后正文区自动扩宽至 100%，同时保持草稿输入、所选模型与实时对话状态不丢失，并在「AI 协作」按钮上以语义状态点提示已有会话或正在思考。

---

## v0.5.0-beta.4 — DSH v0.2.3-alpha.4 适配、AI 协作区会话保留、未读角标修复与搜索按时间排序（Pre-release）

> 基于 `v0.5.0-beta.3` 的预发布更新版，适配 DSH `v0.2.3-alpha.4` 新版模型目录接口并修复模型选择报错、支持 AI 协作区未发消息前直接切换模型与切换邮件保留协作对话、彻底修复收件箱未读角标与一键全部已读，并将搜索结果统一改为最新优先的时间倒序排列。

### 问题修复与体验改进

- **适配 DSH `v0.2.3-alpha.4` 模型目录接口，修复模型选择报错并支持切换邮件保留 AI 协作区**：
  - **修复设置页 `cannot get property "remote.session" without inject` 报错与 `v0.2.3-alpha.4` 兼容**：`createHostActions` 改为优先直接通过 `ctx.get('remote.models')` / `ctx.get('remote.session')` 读取服务（避免在 Cordis 代理对象上访问子属性触发 inject 校验异常），优先调用 DSH `v0.2.3-alpha.4` 新接口 `remote.models.catalog()` 并向下兼容旧版 `remote.session.modelCatalog()`；同时通过可选 `ctx.inject(['remote.models'] / ['remote.session'])` 与 `connection/reset` / `credentials/reference-updated` 监听在服务就绪后自动刷新模型目录。
  - **AI 协作区未开始对话前即可切换模型**：修复目录加载失败导致下拉框被隐藏的问题；只要宿主支持模型目录 API，进入邮件/待跟进/联系人详情页后无需先发消息即可直接选择模型与推理深度。
  - **切换邮件再切回原邮件保留当前 AI 协作对话**：在 `createHostActions` 中新增邮件/联系人会话记忆（内存 + `localStorage` + 建会话后立即落库 `/sessions/bind`）与热会话留存池（`keepWarm`，最多保活 6 条会话并在插件卸载时 `dispose` 释放），修复 `sessions.list` 在 `phase === 'pending'` 时误判绑定会话已销毁及 `InboxView` 切换邮件时 `setDetail(null)` 卸载协作区的问题；切换其他邮件后再切回原邮件可 0ms 无闪烁恢复原对话、后台流式进度与已选模型并直接续聊。
- **搜索结果改为按时间倒序排列（最新邮件在最上方）**：将 `mail_core/store.py` 中 FTS5 全文搜索（`search_messages`）由 `ORDER BY rank` 改为 `ORDER BY messages.date DESC, messages.uid DESC, messages.rowid DESC`，与中文子串搜索（`_search_substring`）及邮件列表（`list_messages`）保持完全一致的最新优先排序。
- **彻底修复收件箱「看起来已全部已读，但左侧栏收件箱角标仍有数字」**：
  - **根因**：此前 `InboxView` 写死只拉取最新 100 封邮件（`limit: 100`），且列表顶部的「仅未读」页签仅在内存中过滤这 100 封；同时点击「加载更早邮件」把更早邮件写入本地库后仍只展示前 100 封。当超过第 100 封的较早收件箱邮件仍为未读（或服务器文件夹名为小写 `inbox`）时，它们在「全部 100」与「仅未读」里均不可见，导致左侧栏角标持续显示未读数却无法查看或清除。
  - **数据库级「仅未读」与统一计数**：`mail-core` 的 `message.list` 新增 `unreadOnly` 过滤与对 `INBOX` 的大小写无关匹配，并返回文件夹/账户维度权威 `total` 与 `unread` 计数；`sync.status` 新增 `counters.unreadByAccount` 支持按选中账户精确展示左侧栏角标。
  - **收件箱「全部 / 仅未读 / 全部已读 / 加载更早邮件」全链路对齐**：`InboxView` 切换「仅未读」直接查询数据库全部未读邮件，「全部」与「仅未读」页签数字及左侧栏角标与数据库实时同步；新增一键「全部已读」（`POST /api/dsh-mail/messages/mark-all-read` / `message.markAllRead`）可一步清空含历史页在内的所有收件箱未读并回写 IMAP `\Seen`；「加载更早邮件」优先展开本地已同步的更早邮件，再向服务器回溯。

---

## v0.5.0-beta.3 — 模型切换、内嵌图片修复、Mail Core 性能优化与角标即时同步（Pre-release）

> 基于 `v0.5.0-beta.2` 的预发布更新版，包含设置页默认 AI 模型与协作区模型切换、MIME `cid:` 内嵌图片与远程图片检测修复、Mail Core 并发性能优化（消除同步期间白屏）、通讯录内联实时 Agent 协作以及已读/未读角标即时同步。

### 功能改进与问题修复

- **新增设置页默认 AI 模型选择与 AI 协作区实时模型切换**：
  - **设置页默认模型配置**：在 `SettingsView` 新增 `DefaultModelField`（通过 `@deepseek-ai/dsh-api-remotes` 的 `remote.session.modelCatalog()` 拉取 DSH 已配置模型目录并按提供方分组），支持选择「跟随 DSH 全局默认」或指定默认模型与推理深度（`reasoningEffort`），持久化到插件 Cordis 配置（`defaultModelProvider` / `defaultModelId` / `defaultModelReasoningEffort`，经 `POST /api/dsh-mail/config/model` 与 `/config/model/set` 读写，并同步展示在 `status.defaultModel` 与设置状态概览中），同时订阅 DSH 模型/凭据变更事件自动刷新目录。
  - **AI 协作区模型切换下拉框**：在收件箱、待跟进与联系人共用的 `AgentMailComposer` 工具栏中新增紧凑型模型切换下拉框（支持推理模型时附带推理深度下拉框），实时读取并订阅已绑定会话的 `modelSelection` 投影；切换模型后对已绑定会话立即调用 `remote.session.selectModel` 生效，对新建会话或未绑定会话在派发消息前自动切换至所选模型或插件默认模型，并在待跟进「交给 Agent 总结」时同样遵循默认模型配置；在不支持模型目录 API 的旧版宿主上自动优雅降级。
- **修复部分邮件不弹远程图片提示且图片裂图**：
  - **支持解析 MIME `cid:` 内嵌图片（如企业签名 Logo）**：`mail_core/mime_parse.py` 新增 `inline_cid_images`，在同步解析邮件时将安全光栅图片（PNG/JPEG/GIF/WebP/BMP/ICO，严格排除 SVG 并限制体积）内联为 `data:` URI，受 CSP `img-src data:` 直接放行且零外网请求；同时新增非阻塞 RPC `message.hydrateInline` 与路由 `POST /api/dsh-mail/message/inline`，`MessageHtml` 打开历史已同步的 `cid:` 邮件时自动按需补拉一次并回写 SQLite 缓存。
  - **修复外部远程图片检测遗漏与协议相对链接加载失败**：升级 `hasRemoteImages` 支持协议相对 `//`、属性内含 `>`（如 `title="Name <a@b.com>"`）、`srcset`、`background`、`poster` 与 Outlook VML `<v:imagedata>`；`sanitizeEmailHtml` 自动将 `src="//..."` 补全为 `https://` 以解决 `<iframe srcDoc>`（`about:srcdoc` 基准）点击「显示外部图片」仍无法加载的问题；并在图片加载完成后自动重算 iframe 高度。
- **修复点击「同步所有账户并刷新」导致邮件暂时消失与刷新过慢，全面优化 Mail Core 并发与性能**：
  - **消除 Mail Core 队头阻塞**：`mail-core` 的 `__main__.serve` 对网络耗时 RPC（`sync.run` / `sync.runAccount` / `history.backfill` / `message.markRead` / `message.markSeen`）启用 `ThreadPoolExecutor` 并发派发，并在 `Service` 中将全局 `self._lock` 严格收敛为仅保护毫秒级 SQLite 读写（网络 I/O 与 MIME 解析全程不持锁，改用按账号隔离的同步锁），同步期间界面读取邮件、搜索、查看状态均保持毫秒级响应，彻底消除 20s 超时导致的白屏/清空。
  - **单连接多文件夹复用 + 多账号并发 + 批量拉取**：新增 `sync.runAccount` RPC 在单条暖 IMAP 连接上连续同步账号的 5 个文件夹（减少 4× TCP/TLS/LOGIN 握手），Host `syncAllAccounts` 改为多账号并发执行；IMAP `UID FETCH` 改为 10 封批量拉取（异常自动回退单封），POP3 同步按本地 UID 去重跳过已下载邮件；`Store` 启用 WAL `synchronous=NORMAL`、`busy_timeout=10000`、16MB 缓存与 `batch_set_message_seen_flags` 单事务批量写 FLAGS。
  - **客户端防清空与平滑刷新**：`InboxView.loadMessages` 在瞬时超时/异常时保留现有列表不再 `setMessages([])`；`MailPanel` 在已有 `status` 时不再因后台刷新失败卸载整个工作区（改为顶部非阻塞错误条），并在 `syncAll` 与 SSE 推送完成后通过 `syncTick` 无闪烁原位刷新列表。
- **通讯录升级为内联实时 Agent 协作栏**：`ContactsView` 右侧底部接入与收件箱/待跟进一致的 `AgentMailComposer`（基于 `ctx.sessions.retain` 实时流式对话、工具调用状态药丸、按联系人邮箱自动复用历史会话、可拖拽高度、一键打开完整会话、复制提示词与 3 个联系人快捷指令芯片「梳理往来邮件 / 起草跟进邮件 / 整理待办事项」），并移除旧版「DSH 无公开接口」过时提示文案。
- **修复收件箱标记已读/未读后角标未即时更新**：
  - `InboxView` 打开未读邮件（`selectMessage`）以及多选「标为已读 / 标为未读」（`bulkMark`）现会**立即乐观更新** `status.counters.unread` 并在请求完成后调用 `onRefresh()` 与后端对账，同步更新插件左侧栏「收件箱」角标与 DSH 左侧栏邮箱角标（所有未读变已读后立刻消失，标为未读后立刻出现）；同时补齐 `InboxView` / `FolderView` / `SearchView` 在阅读、删除、移动、同步与历史回溯后的状态刷新。
  - 修复 `FolderView` 的 `bulkDelete` / `bulkMove` 中误调用 `loadMessages()`（应为 `load(folder)`）的问题。
  - `mail_core/store.py` 的 `count_unread_messages()` 默认限定统计 `INBOX` 未读邮件（避免已删除/垃圾邮件中的未读邮件导致收件箱已全部已读时仍残留幽灵角标）。

---

## v0.5.0-beta.2 — 待跟进多选已处理修复与文案补全（Pre-release）

> 基于 `v0.5.0-beta.1` 的预发布修复版，修复待跟进多选「已处理」对附件待办无效、左侧栏「草稿箱」标签错显示为 `draftsMail`、5 条缺失中文文案及待跟进计数角标问题。

### 问题修复

- **修复待跟进多选「已处理」对附件待办项无效**：`TodoView` 的 `bulkDone` 此前仅调用 `/todo/set`，未同步清理挂在邮件下的待处理附件（`attachments.pending`），导致仅由附件带入待办列表的事项刷新后立即复现；现已与单条 `markDone` 保持一致，批量标记完成时会同步调用 `/attachments/dismiss` 清理所有关联待处理附件，并在选中项被处理后清除右侧选中态。
- **修复左侧栏「草稿箱」标签误显示为 `draftsMail`**：修正 `NAV_GROUPS` 中草稿箱的 i18n key（`draftsMail` → `drafts`）。
- **补齐 5 条缺失的中文文案**：补充 `messages.zh` 中缺失的 `todoSummary`（「交给 Agent 总结」，修复中文界面下按钮显示英文 `Summarize`）、`workspaceTitle`、`attachmentHint`、`restoreMail`、`polls`，并在 `scripts/verify-client.mjs` 新增中英文 i18n key 严格一致与 `NAV_GROUPS` 校验。
- **修复待跟进红标/角标漏计附件待办**：新增 `countPendingTodoItems` 按 `messageId` 合并去重 `todos.pending` 与 `attachments.pending`，同步到 `LeftSidebar`、`TopBar` 与宿主侧栏角标。

---

## v0.5.0-beta.1 — 内联实时 Agent 对话、知识库文件夹视图与 Modern Soft Workspace UI（Pre-release）

> 面向 DSH `>=0.2.3-alpha.2` 的预发布测试版，包含内联实时 Agent 协作对话、知识库自定义文件夹视图（SQLite Schema v16）、Modern Soft Workspace 全量 UI 重设计以及工具 Schema 严格校验修复。

### 新功能与体验升级

- **Modern Soft Workspace × DSH 0.2.3 全量 UI 重设计**：
  - **统一左侧分组导航与精简顶栏**：新增 `LeftSidebar` 将原顶部 10 个平铺页签与各视图重复的 `AccountRail` 合并为账户切换器 +「撰写新邮件」主色按钮 + 3 组导航（AI 协作 / 邮箱文件夹 / 工作区）+ 底部固定「设置」与 Mail Core 状态胶囊，窄屏（`<768px`）自动切换为抽屉；精简 `TopBar` 为视图标题 + 居中搜索框（带 `/` 快捷键提示）+ 旋转同步按钮 + 右侧可折叠审批抽屉开关，收件箱/待跟进/发件箱/知识库/模板/通讯录统一释放为高可读两栏阅读布局。
  - **严格对齐 DSH 0.2.3 `web-styling.zh.md` 规范**：以作用域样式表 `DSH_MAIL_CSS`（`.dm-*`）取代 `SELECT_CSS`，彻底移除已弃用的 `body[data-ds-dark-theme]` 与界面中全部硬编码十六进制色值（审批徽章、角标、头像均改用 `--dsw-alias-*` + `color-mix()`）；平面边框统一 `0.5px` 发丝边，弹窗浮层改用 `border: 0` + `--dsw-elevation-prominent`，圆形/胶囊配对 `corner-shape: round`，补全 `@media (hover: hover)`、`:focus-visible` 与 `@media (prefers-reduced-motion: reduce)`；修复 `useTheme` 优先读取 `active.colorScheme ?? resolved`。
  - **视觉工艺与交互细节**：新增 20+ 统一 16px 内联 SVG 图标集（`SvgIcon`）、发件人哈希语义色标头像（`AvatarBadge`）、中英双语相对时间（`formatRelativeDate`）、邮件列表「全部 / 仅未读」分段过滤与 3px 选中指示条、设置页 4 格 Bento 运行状态卡、`AutoTriageField` `role="switch"` 现代开关，以及全局快捷键（`j`/`k` 切邮件、`/` 聚焦搜索、`c` 撰写、`Esc` 关闭弹窗或抽屉）。
- **知识库新增自定义文件夹视图（与按类型分类并行）**：
  - **SQLite Schema v15 → v16**：`mail-core/mail_core/store.py` 幂等迁移新增 `kb_folders` 与 `kb_folder_items` 表；支持新建、重命名、删除自定义文件夹，以及将任意总结或已下载附件归入单个或多个文件夹（支持追加归类与独占移动）。删除文件夹仅级联清理归类关系并上移子文件夹，绝不删除底层总结或本地文件。
  - **Core RPC 与 Host 路由**：新增 `kbFolder.list` / `create` / `rename` / `delete` / `assign` / `unassign` 6 个 JSON-RPC 方法及对应的 6 条 `POST`-only `auth: 'required'` HTTP 路由（`/api/dsh-mail/kb/folders*`）。
  - **并行双视图 UI**：`KnowledgeView` 顶部新增「按类型分类 | 文件夹视图」并行切换器；文件夹视图支持新建/内联重命名/二次确认删除文件夹、全部资料/未归类筛选、HTML5 拖拽归类、多选批量加入/移动与非破坏性移出；右侧详情页在两种视图下均提供「所属文件夹」标签与快捷归类控件。
- **AI 协作栏升级为内联实时对话**：
  - `createHostActions` 新增 `sendInlineAgentMessage`、`lookupContactSession`、`retainSession` 与 `openSessionInDsh`，基于 DSH 0.2.3 `ctx.sessions.retain(..., { connection: true })` 实时订阅 `binding.eventSource` 与 `binding.session` 快照流，支持在收件箱与待跟进详情页底部的 `AgentMailComposer` 内直接开展多轮实时对话、展示流式输出与工具调用状态药丸、随时中止生成，并保留「打开完整会话」一键跳转按钮；若宿主不支持 `sessions.retain` 则自动降级为打开完整会话。
  - 同一封邮件的后续追问自动省略重复上下文前缀，保持对话气泡简洁；新增 3 个快捷指令芯片（总结核心要点 / 起草委婉回复 / 提取行动项）与 `Enter` 直接发送、`Shift+Enter` 换行。
  - **修复复用联系人旧会话丢弃新提示词的 Bug**：此前 `openAgentSession` 命中已绑定联系人会话后会直接跳走而漏派发新 `prompt` 与附件；现已改为统一调用 `dispatchPromptToSession` 派发。
  - 修复 `AgentMailComposer` 忽略 `storageKey` 与 `dockSpec` 导致待跟进协作栏高度持久化串键的问题。
- **修复 `mail_status` 严格 Schema 校验失败**：在 `mail_status` 的 `output.schema.properties.core` 中补充声明 `schemaVersion: { type: 'number' }`，并将 `execute()` 改为显式构造白名单字段（避免后续新增 `snapshot()` 字段再次触发 `additionalProperties: false` 拦截）；同时将输出文本优化为 `mail v<version> (schema v15)`。
- **修复 `mail_related` 错误路径 Schema 不一致**：在缺少选中邮件或查询失败时返回合法空对象 `source`，不再返回违反 `type: 'object'` 约束的 `null`。
- **补全 4 个 Agent 上下文工具的 `render()` 输出**：
  - `mail_triage_context` 输出邮件正文、已有历史摘要、同线程邮件列表（含 `id`）、相关邮件列表（含匹配原因与 `id`）以及附件列表（含 `attachmentId` 与下载状态），单次调用即可提供完整上下文。
  - `mail_thread`、`mail_related` 与 `mail_attachments` 补全逐条邮件 `id` 与附件 `id=` 输出，消除 Agent 多余工具调用与猜测附件 ID 导致的 `attachment not found`。
- **防回归测试**：`scripts/verify-host.mjs` 新增与 DSH `dsh-tools` 等价的严格递归 `output.schema` 校验器，对全部 19 个工具执行返回值全量校验。

---

## v0.4.0 — DSH 0.2.3+ 对齐、安全加固、自动总结与模块化重构

本次版本将最低宿主版本要求升级至 DSH `>=0.2.3-alpha.2`，全面对齐官方插件契约、补齐安全边界、新增基于 DSH Schedule 的可选自动总结能力（含设置页可视化配置），并将 Host 拆分为零构建原生 ESM 模块。

### 兼容性与安全加固（DSH 0.2.3+ 对齐）

- **DSH 最低版本要求升级至 `>=0.2.3-alpha.2`**：修正 `package.json` 中 `engines.dsh` 层级（移至顶层），并声明 `dsh.manifestVersion: 1`、`dsh.bundle.platforms: ["win32"]` 与完整 `dsh.client.inject` 依赖列表。
- **修复 `ConfigEditor` 与审批契约**：
  - `findConfigEntry()` 与 `approvalPolicy()` 改为读取 DSH 0.2.3 `Entry.options.id` / `Entry.options.name` / `Entry.options.config`，并优先读取会话级 `ctx.approval.overrideOf(agent.session)`。
  - `mail_send_draft` 调用 `ctx.approval.request()` 时补传 `callId: exec.callId`，使宿主审批弹窗正确绑定到对应工具调用卡片。
- **对齐 DSH 0.2.3 `webServer` 鉴权并加固 HTTP 边界**：
  - 所有 `/api/dsh-mail/*` 路由显式声明 `auth: 'required'` 并校验准入 `peer`（未认证返回 `401`），移除硬编码的 `LOOPBACK_HOST` 拦截以支持 DSH 局域网与远程连接。
  - 除 `/ping`、`/events` 与原始字节读取端点外，所有操作/查询路由收紧为仅接受 `POST`（阻断跨标签/同源 `GET` 触发）。
- **子进程凭据隔离与优雅退出**：
  - `ctx.subprocess.spawn` 不再展开 `...process.env`，仅传入 `PYTHONUNBUFFERED` 与 `MAIL_CORE_DATA_DIR`，避免绕过 DSH `scrubbedParentEnv` 泄露宿主环境变量密钥。
  - `core.stop()` 改为异步等待子进程退出（`waitForExit` / `done`），取代切库与恢复备份前的固定 `setTimeout` 盲等。
- **HTML 邮件预览与签名清洗加固**：
  - 邮件 HTML 预览 iframe 注入严格 CSP（默认拦截远程图片与外部资源，提供支持中英双语的单封「显示外部图片」开关）。
  - 签名预览预先由父窗口拉取并转成 `data:` URL，修复 `sandbox=""` 隔离 iframe 在 `auth: 'required'` 下的图片 `401` 问题。
  - `mail_core/signature.py` 由正则黑名单升级为基于标准库 `html.parser` 的白名单标签/属性/协议清洗器。
- **跨平台测试贯通**：为非 Windows 测试环境补充测试专用加密桩（生产代码 `crypto.py` 仍保持非 Windows 拒绝），并修正 `scripts/verify-host.mjs` 跨平台路径断言，Linux / CI 可全量跑通单测与验证脚本。

### Client 运行时与 Config Schema 对齐（DSH 0.2.3+）

- **导出 Schemastery `Config` Schema**：新增 `lib/config.js` 并声明 `peerDependencies`（`@deepseek-ai/schemastery`、`react@^19.3.1`、`react-dom@^19.3.1`），支持 DSH 加载期配置校验与设置页集成。
- **工具协作取消**：全部 19 个 Agent 工具透传 `exec.signal` 并在中止时原样抛出 `AbortError`，对齐 DSH 工具流水线 `TOOL_ABORTED` 契约。
- **Client 规范化与 React 19 升级**：
  - 消除模块级 `hostCtx` 变量，改在 `apply(ctx)` 闭包构造宿主动作集经 Slot `inject` + React Context 传递，兼容 HMR。
  - HTTP / SSE 路径改为文档相对路径 `api/dsh-mail`，附件上传优先调用 DSH `ctx.fileUpload.upload`。
  - 接入 DSH `useTheme`（`theme` 服务），邮件 HTML 预览随宿主深浅主题自适应切换。
  - 注册 `sidebar.panellist.trailing` Slot，在 DSH 左侧导航栏直接展示未读/待办数字角标。
  - 客户端渲染测试依赖升级至 **React 19.3.1**。

### 新邮件自动总结与 Host 模块化重构

- **事件驱动自动总结（可选，基于 DSH `ctx.schedule.submit`）**：
  - 新增 `lib/auto-triage.js`，通过 `ctx.inject(['schedule'], ...)` 可选挂载 DSH 官方 Schedule Source，收到 `mail.new` 事件后经短窗防抖与最小间隔节流（≥60s）投递待总结邮件列表，并显式注入不可信外部数据安全边界。
  - 在 `Config` 中新增 `autoTriageEnabled`（默认 `false`）、`autoTriageScheduleId` 与 `autoTriageMinIntervalMs`（最低 60000ms），妥善处理 `SOURCE_TASK_BUSY` 等官方拒绝码并在卸载时排空在途请求。
  - 新增 `POST /api/dsh-mail/config/auto-triage` 路由并在邮箱「设置」页提供自动总结可视化配置表单与运行状态展示（挂载状态、累计投递次数、最近错误）。
- **Host 原生 ESM 模块化拆分（零构建）**：
  - 将原 2,500+ 行单文件 `lib/index.js` 拆分为 `lib/host/utils.js`、`lib/host/sync.js`、`lib/host/tools.js`、`lib/host/routes.js` 与 `lib/auto-triage.js`，`lib/index.js` 收敛为约 310 行的轻量编排入口。
- **文档与测试同步更新**：更新 `DSH_PLUGIN_COMPATIBILITY.md`、`docs/PLAN_DELTA.md`、`docs/USER_GUIDE.md`、双语 `README`，并扩展 `scripts/verify-host.mjs` 与 `scripts/verify-client.mjs` 测试覆盖。

---

## v0.3.0 — 富文本编辑与 HTML 邮件阅读

本次为功能版本，新增富文本撰写与 HTML 邮件渲染，并修复签名位置。

### 撰写邮件：富文本编辑器

- 编辑窗口改为所见即所得编辑器，工具栏：加粗 / 斜体 / 下划线 / 无序列表 / 有序列表 / 链接 / 清除格式
- **插入签名**：把账户签名（含 logo 图片）插到光标处
- **HTML 源码**：切换成源码视图直接改 HTML，再切回可视化编辑
- **链接**：内联面板填「显示文字 + 地址」，不依赖 `window.prompt`（Electron 下不可用的那种）
- **存为草稿**：保存当前内容到草稿箱（含 HTML 格式），窗口不关闭可继续编辑；重复保存更新同一条
- 预载签名上方留三行空行，打开即可直接写信

### 阅读邮件：HTML 渲染

- 邮件详情支持 **HTML / 纯文本** 切换，默认 HTML（记忆选择）
- HTML 在 sandbox iframe 中渲染：剥掉脚本、事件属性、`javascript:` 链接
- **深色主题适配**：强制深色画布并剥离邮件自带的背景声明，避免白底刺眼；图片保持原色
- 高度随内容自适应；无 HTML 的邮件自动回退纯文本

### 签名

- **回复/转发时签名位于引用原文之前**（不再挂在整条线程末尾），纯文本与 HTML 部分位置一致
- 富文本编辑器里签名可见（含 logo），发送时按 cid 内嵌

### 后端（Mail Core）

- schema 升至 **v15**：`drafts.body_html`
- `draft.save` 接受 `bodyHtml`，`draft.get` / `draft.list` 返回；内容哈希纳入 `bodyHtml`，改 HTML 也会让旧审批失效
- 发送时草稿带 `bodyHtml` 则以它作为 HTML 部分（不再重复追加签名），纯文本用 `body`，并按其中的 `cid:` 附加内嵌图片

### 安装

```powershell
dsh plugin --profile desktop add file:<下载位置>/dsh-mail-plugin-0.3.0.tgz
```

升级时数据库会自动从 v14 迁移到 v15（迁移前自动备份）。

### 已知限制

- 富文本使用浏览器原生 `contenteditable`，复杂 HTML 粘贴后的清理能力有限
- HTML 视图为了深色可读性会抹平邮件里的彩色块背景，品牌色文字变浅灰
- 纯文本客户端仍看不到 HTML 签名与格式
- 草稿箱暂不支持点开继续编辑（草稿会保存，但重新编辑需要从编辑窗口）

---

## v0.2.1 — 审批历史栏调整

小更新，只涉及审批历史栏的交互与文档。

### 审批历史栏

- **只显示历史记录**：待审批的邮件不再混进这一栏——发信审批统一由 DSH 的审批弹窗处理
- **移除「拒绝」按钮**：既然不再需要在这里拒绝，按钮已删除
- **移除待审批数量气泡**：标题旁的红点数字在收起/展开状态下都不再显示
- **新增状态角标**：已批准（绿）/ 已拒绝（红）/ 已过期（灰）/ 待审批（琥珀），状态不再混在文字里
- **复制发送指令改为按需展开**：只有点击选中的条目才显示「复制发送指令」，再点一次取消选中

### 文档

- README 中英双语更新到 v0.2.0 的能力清单与状态（含 Release 安装方式、schema v14、248 项测试）
- 名片模板中的示例个人信息替换为通用占位符

### 安装

```powershell
dsh plugin --profile desktop add file:<下载位置>/dsh-mail-plugin-0.2.1.tgz
```

升级时数据库 schema 不变（仍为 v14），无需迁移。

---

## v0.2.0 — 批量操作、HTML 签名与知识库分类

相对 v0.1.0 的主要更新。

### 邮件列表

- **未读状态**：收件箱未读邮件加粗并带圆点；打开即标记已读（IMAP 同步给服务器）
- **多选批量操作**（除知识库、设置外的所有页签）：
  - 全选 / 已选数量
  - 收件箱：批量标为已读 / 未读
  - 收件箱、发件箱、草稿箱、已删除、垃圾邮件、待跟进：批量「移动到…」文件夹
  - 上述页签 + 模板 + 通讯录：批量删除
  - 待跟进另有批量「已处理」
- 批量按钮并入列表标题行，分两排显示；列表最小宽度提高到 380px

### 待跟进

- 卡片直接显示邮件正文（超过 600 字可展开）
- 正文下方新增与收件箱一致的 **Agent 对话框**：可自定义提问，留空按「处理这封邮件」
- 内容区可滚动，对话框固定在底部，高度可拖动并双击复位

### 知识库

- 分类改为：总结 / 文档 / 表格 / 图片 / 日程 / 压缩文件 / 视频 / 其他（按附件扩展名归类）
- 分类可折叠；总结与文件均可删除（文件只删本地副本，可重新下载）
- 顶栏搜索在知识库页只过滤本页内容

### 签名

- **每个账户单独设置签名**，支持 HTML
- **支持内嵌图片**：图片以 CID 内嵌附件发送，Outlook / 企业邮箱可正常显示
- 设置页提供「插入图片」「名片模板」「预览」
- 新邮件 / 回复 / 转发以及 Agent 发信都会自动附加签名

### 设置页

- 拆分为「运行状态 / 收信与同步 / 账户 / 添加账户」四块
- **备份恢复**：列表直接恢复，另支持按文件路径恢复
- 改密码改为独立一行，不再挤压在按钮行里
- 新增 30 天正文清理（只清已有摘要且不在待办的正文）

### 后端（Mail Core）

- schema 升至 **v14**（签名、签名图片、已读状态、正文清理标记）
- 新增：`message.markSeen`（批量）、`message.move`（IMAP MOVE，回退 COPY+EXPUNGE）、`summary.delete`、`attachment.deleteLocal`、`account.setSignature` 与签名图片系列、`admin.cleanup`、`admin.rebasePaths`
- 同步时读取服务器 FLAGS 并批量刷新已入库邮件的已读状态（200 UID 一批）

### 安装

```powershell
# 从 release 附件
dsh plugin --profile desktop add file:<下载位置>/dsh-mail-plugin-0.2.0.tgz

# 或从源码
node scripts/build-package.mjs
dsh plugin --profile desktop add file:./dist/dsh-mail-plugin-0.2.0.tgz
```

### 已知限制

- 纯文本邮件客户端看不到 HTML 签名（签名只写入 HTML 部分）
- 移动邮件会删除本地记录，目标文件夹同步后重新入库（该邮件的总结与待办状态会丢失）
- 自动总结仍需要手动点击「总结」
- 知识库暂无跨邮件的实体索引

---

## v0.1.0 — 首个可安装版本

把邮箱接进 DeepSeek Harness：实时收信、待跟进、Agent 总结归档、人工审批发信。

### 安装

```powershell
# 方式一：release 附件里的 tgz（推荐）
dsh plugin --profile desktop add file:./dsh-mail-plugin-0.1.0.tgz

# 方式二：脚本
pwsh -File scripts/install.ps1 -Profile desktop

# 方式三：从源码打包
node scripts/build-package.mjs
dsh plugin --profile desktop add file:./dist/dsh-mail-plugin-0.1.0.tgz
```

### 本次包含

- **收信**：IMAP IDLE 实时推送（约 30 秒）；POP3 按间隔轮询
- **待跟进**：新邮件自动登记；附件、总结、已处理一处处理
- **Agent 总结**：一键开会话，附件作为文件传给 Agent，按 8 类归档
- **发信审批**：必须宿主弹窗由真人允许；无 HTTP 批准入口；审计记录批准来源
- **附件**：元数据入库、按需下载（sha256 校验）、上传给会话
- **检索**：FTS5 全文（中文子串回退）、线程归并、历史回溯
- **数据管理**：备份/恢复、切换数据目录（含 WAL 一起复制）、30 天正文清理（有守卫）
- **知识库**：总结 / 文档 / 表格 / 图片 / 日程 / 压缩文件 / 视频 / 其他，可搜索、折叠、删除
- **安装**：tgz 打包安装、安装/卸载/升级脚本、中英双语 README

### 已知限制

- 只有 DSH 运行时才同步，没有独立后台服务
- 摘要需要手动点「总结」；自动触发需要宿主开放 Agent 调用接口
- PDF 文本提取只覆盖文本层，扫描件请把文件直接交给 Agent
- POP3 不能按需取附件，删除只删本地副本
- 知识库暂无跨邮件的实体索引

### 数据库

schema v12，升级时会自动备份数据库。
