# DSH 邮箱自动化插件

[English](README.en.md) | 中文

把邮箱接进 DeepSeek Harness：IMAP 实时推送与全文件夹同步、动态自定义文件夹树、DSH 原生嵌入式 AI 分屏协作、知识库文件资源管理器、精简 4 工具模式与受控发信审批。

插件由两部分组成：一个 DSH 宿主插件 + 内置纯标准库 Python Core（统一位于 `packages/dsh-mail-plugin/`，由插件自动拉起，无需单独运行）。数据全部落本地 SQLite，邮箱密码用 Windows DPAPI 加密。

当前版本：**v1.0.0**（npm 包名 `dsh-email-plugin`，数据库 schema v20，要求 DSH `>=0.2.3-alpha.4`）

![DSH 邮箱自动化插件工作区展示](https://raw.githubusercontent.com/TAsteroid/DSH-Email-Plugin/main/docs/assets/showcase.jpg)

![DSH 邮箱自动化插件日历与 AI 日程助手展示](https://raw.githubusercontent.com/TAsteroid/DSH-Email-Plugin/main/docs/assets/calendar-showcase.jpg)

## 能做什么

| 能力 | 说明 |
|---|---|
| 实时收信与动态目录 | 支持 **IMAP / POP3**、**Gmail（应用专用密码 & OAuth 2.0 XOAUTH2）** 与 **Microsoft 365 / Exchange Online / Outlook.com（OAuth 2.0 + Microsoft Graph API）**；IMAP 支持 IDLE 实时推送，Graph 支持 Delta 增量同步；自动发现并同步自定义文件夹，在左侧栏可折叠的**「其它文件夹」**树中列出（自动隐藏 `\All` / `\Noselect`） |
| 未读与批量操作 | 数据库级「全部 / 仅未读」过滤、一键「全部已读」、分账户与分文件夹精确未读角标；支持多选批量已读/未读、移动到真实服务器目录、删除、全选 |
| 阅读与内嵌图片 | 详情支持 **HTML / 纯文本** 切换，HTML 严格 CSP 沙箱渲染并自适应深浅主题，默认拦截远程图片（可按封开启）；支持 MIME `cid:` 光栅图片内联与历史邮件按需自愈 |
| 富文本撰写与直接发送 | 富文本格式栏、插入 HTML 签名（CID 内嵌图）、HTML 源码切换、存为草稿；用户在界面中可**直接发送**（写入 `direct-user-send` 审计） |
| 日历与多源在线同步 | 完整**月 / 周 / 日 / 日程列表**四视图、自定义日历底色调色盘与日程强调竖条、RRULE 重复规则展开、实时冲突检测、`.ics` 导入导出、应用内与桌面提醒浮窗；支持 **Google Calendar（API v3 双向同步）**、**Microsoft 365 / Exchange（Graph Calendar 双向同步）**、**CalDAV 双向同步**（阿里/QQ/163/126/iCloud/Fastmail/Nextcloud）及通用只读 **`.ics` 订阅链接**（含 `webcal://` 与 ETag 条件轮询） |
| 邮件 ↔ 日历联动 | 收信自动解析内联 `text/calendar` 与 `.ics` 邀请，邮件详情顶部展示会议邀请卡片（一键接受/暂定/拒绝直发 RSVP 或仅加入日历）；新建日程可选发 `.ics` 邀请，任意邮件一键「转为日程」并支持回跳来源邮件 |
| 原生嵌入式 AI 协作 | 收件箱、其他文件夹、**日历**、知识库、模板、通讯录均配备右侧可拖动/一键收起 AI 协作分屏；支持 DSH 原生嵌入会话、按账户独立工作区、模型与推理深度切换、切邮件 0ms 保活会话与悬浮快捷泡泡 |
| Compact 精简工具模式 | 32 个底层 Agent 工具（含 7 个日历与日程工具），默认启用 **Compact 模式仅注入 4 个核心工具**（`mail_help` / `mail_call` / `mail_request_approval` / `mail_send_draft`，节省 ~80% 上下文 Token），可在「设置 → AI 模型」切换为 Full 32 工具 |
| Agent 发信审批 | Agent 发信（含 `.ics` 会议邀请/RSVP 草稿）唯一入口为 `mail_send_draft`，必须由你在 DSH 审批弹窗点「允许」；Agent 无法自我批准，HTTP 侧不提供批准/执行接口 |
| 知识库资源管理器 | 双面板树状目录（支持无限级子文件夹、拖拽归类）、DSH 原生预览、右侧 AI 协作自动附带本地文件；支持 8 类总结与附件正文提取（PDF/xlsx/docx/txt） |
| 模板与通讯录 | 模板 AI 分屏协作与 Markdown/JSON 导出；邮件内点击地址弹出联系卡片浮窗，支持联系人分组、双向黑名单（同步移入 IMAP 垃圾箱）与拖拽名片 AI 建档 |
| 可折叠侧栏与 6 分类设置 | 左侧栏可一键折叠为 56px Icon Rail；设置页按「通用 / 账户 / 日历与同步 / AI 模型 / 数据与存储 / 系统状态」分类，支持备份恢复、迁库与 30 天正文清理 |

## 快速开始

### 从 npm 安装（推荐）

插件已发布到 npm（[`dsh-email-plugin`](https://www.npmjs.com/package/dsh-email-plugin)），可直接使用 DSH CLI 一键安装或升级（走 npm registry / 国内镜像，无需直连 GitHub）：

```powershell
# 桌面端（desktop profile）
dsh plugin --profile desktop add dsh-email-plugin

# Web 端（web profile）
dsh plugin --profile web add dsh-email-plugin
```

`dsh` 是 DSH 自带 CLI，会自动把包装进对应 profile 并在 `dependencies` 与 `dsh.profile.bundles` 登记；重启 DSH 即生效。

### 从 GitHub Release 离线安装

```powershell
# 下载 https://github.com/TAsteroid/DSH-Email-Plugin/releases/latest 里的 tgz
dsh plugin --profile desktop add file:<下载位置>/dsh-email-plugin-1.0.0.tgz
```

### 从源码打包安装

```powershell
node scripts/build-package.mjs     # 产出 dist\dsh-email-plugin-<version>.tgz
dsh plugin --profile desktop add file:./dist/dsh-email-plugin-1.0.0.tgz
```

> 换机器时把 `.tgz` 拷到目标机器，把上面的 `./dist/...` 换成它的实际路径即可。

### 从源码目录安装

```powershell
pwsh -File scripts/install.ps1 -Profile desktop
```

脚本建立目录联接、写入 profile 配置、创建数据目录；重启 DSH 生效。

### 首次配置

打开「设置 → 邮箱账户 → 添加账户」，支持三种服务商预设：

1. **自定义 IMAP / POP3**：填 IMAP/SMTP 主机端口、邮箱地址、密码（企业邮箱通常填**客户端授权码**），点「测试连接」确认文件夹数与 `smtp ok`。
2. **Gmail（双模式）**：
   - **应用专用密码（推荐 · 免配置）**：
     1. 在 Google 账号开启**两步验证（2-Step Verification）**；
     2. 进入 Google 账号「安全性 → 应用专用密码（App passwords）」生成 16 位密码；
     3. 在插件选择「Gmail → 应用专用密码」，填入邮箱地址并粘贴 16 位密码即可（自动预填 `imap.gmail.com:993 (SSL)` / `smtp.gmail.com:465 (SSL)`，并自动去除空格）。
   - **OAuth 2.0（浏览器 PKCE 授权 · XOAUTH2）**：
     1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择项目并配置 OAuth 同意屏幕（外部测试用户需添加自己的 Gmail）；如需同步 Google 日历，请在「API 和服务 → 库」中额外启用 **Google Calendar API**；
     2. 在「凭据 → 创建凭据 → OAuth 客户端 ID」选择应用类型为 **桌面应用（Desktop app）**，获取 `Client ID` 与 `Client Secret`（本机回环回调 `http://127.0.0.1` 自动处理，无需手填端口）；
     3. 在插件选择「Gmail → OAuth 2.0」，填入 `Client ID`（会自动记忆在本机浏览器中）与 `Client Secret`，点击「使用 Google 登录」完成浏览器授权即可。
3. **Microsoft 365 / Exchange Online & Outlook.com（OAuth 2.0 + Microsoft Graph API）**：
   - 无需企业开启 IMAP/SMTP AUTH，全程通过 Microsoft Graph REST API v1.0 收发与 Delta 增量同步；
   - 配置步骤：
     1. 打开 [Microsoft Entra 管理中心](https://entra.microsoft.com/) →「应用注册 → 新注册」，选择支持的账户类型（推荐「任何组织目录中的账户和个人 Microsoft 账户」以同时兼容 M365 与 Outlook.com）；
     2. 在「身份验证 → 添加平台 → **移动和桌面应用程序（Mobile and desktop applications）**」中添加自定义重定向 URI：`http://localhost`（无需填写 Client Secret）；
     3. 在「API 权限 → 添加权限 → Microsoft Graph → **委托的权限（Delegated permissions）**」中勾选：`Mail.ReadWrite`、`Mail.Send`、`User.Read`、`offline_access`，如需同步 Exchange / Outlook 日历一并勾选 `Calendars.ReadWrite`；
     4. 复制「概述」页的 **应用程序（客户端）ID（Client ID）**，在插件选择「Microsoft 365 / Exchange」，填入 `Entra ID Client ID` 与 `Tenant ID`（默认 `common`；仅企业租户可填 `organizations` 或租户 GUID/域名），点击「使用 Microsoft 账号登录」即可自动授权并触发首次同步。
4. **在线日历导入（设置 → 日历与同步）**：
   - **Google 日历 / Microsoft 365**：在对应页签选择已授权的 OAuth 账户，一键发现并勾选导入日历，自动开启双向同步（此前已登录的旧账号如遇 403 缺权限提示，在「邮箱账户」点一次「重新授权」即可补齐日历权限）；
   - **`.ics` 订阅链接（只读）**：支持任意 `https://` / `webcal://` 日历地址（如 Gmail 应用专用密码用户可在 Google 日历设置复制「iCal 格式的私密地址」直接订阅），支持自动识别日历名与 `304 Not Modified` 条件拉取；
   - **CalDAV**：内置阿里/QQ/163/126/iCloud/Fastmail 预设与自定义 CalDAV 双向同步。

> 所有敏感凭据（邮箱密码、应用专用密码、OAuth `accessToken` / `refreshToken` / 可选 `clientSecret`）均由 Mail Core 通过 Windows DPAPI 加密落盘，明文绝不写入配置文件或日志。

## 工作方式

```
DSH 宿主插件（Node，原生 ESM 模块化）
 ├── 32 个底层 Agent 工具（默认 Compact 4 工具模式节省 ~80% Token，可切 Full 32 工具；支持协作取消）
 ├── 114 条本机 HTTP 路由（DSH auth: 'required' + 同源守门）
 ├── SSE 实时事件推送（邮件/通讯录/模板/日历/日程提醒）& 可选 DSH Schedule 自动总结 Source
 └── 拉起并托管 Python Core（stdio JSON-RPC，ThreadPoolExecutor 非阻塞并发）
        └── SQLite（WAL，schema v20，22 张表）· DPAPI 凭据 · IMAP/POP3/SMTP/XOAUTH2 · Microsoft Graph v1.0 · Google Calendar v3 / Graph Calendar / CalDAV / .ics 订阅 · FTS5 · 附件 · 签名图片
```

**安全模型**：Agent 发信（含对外发送 `.ics` 会议邀请/RSVP 邮件）只能由独立注册的工具 `mail_send_draft` 发起，且必须经过宿主审批弹窗（真人点允许）；HTTP 侧没有批准/执行入口（`/actions/execute` 固定 403）。人工在富文本撰写弹窗、邮件会议邀请卡片或日程弹窗中主动点击发送走独立 UI 守门接口（校验同源与 `X-DSH-Mail-UI: 1`），与 Agent 路径严格隔离并落库审计。

## 项目状态

| 阶段 | 状态 |
|---|---|
| 插件勘察 / Core 并发架构 / IMAP IDLE 与全文件夹同步 | ✅ |
| 动态「其它文件夹」树 / 解析 / 内嵌图 / 缓存 / 备份 / 回溯 | ✅ |
| 富文本撰写 / 人工直发 / Agent 审批发送 / HTML 签名 | ✅ |
| 完整日历四视图 / 自定义调色盘与强调竖条 / Google·Exchange·CalDAV·.ics 多源同步 / 提醒 | ✅ |
| Gmail 双模式（App Password / OAuth 2.0 XOAUTH2）与 Microsoft 365 Graph API | ✅ |
| DSH 原生嵌入式 AI 分屏 / Compact 4 工具模式 / 模型切换 | ✅ |
| 知识库文件资源管理器 / 模板 AI 协作与导出 / 通讯录分组与黑名单 | ✅ |
| 可折叠 Icon Rail / 6 分类设置 / 自动总结（DSH Schedule） | ✅ |
| 安装 / 升级 / 文档 / GitHub 自动 Release / DSH Market | ✅ |
| 草稿箱点开续写 / 知识库跨邮件实体索引 | ⏳ 规划中 |

数据库 schema v20（要求 DSH `>=0.2.3-alpha.4`）；Python 测试 **318 项**，另有 JS 双套（宿主假子进程 + 真实 React 19.3.1 渲染）。

## 文档

| 文档 | 内容 |
|---|---|
| [更新日志](CHANGELOG.md) | 全部版本的 Release Notes（统一维护） |
| [用户手册](docs/USER_GUIDE.md) | 安装、配账号、界面导览、故障排查、升级卸载 |
| [计划对照与偏差](docs/PLAN_DELTA.md) | 实际实现与原计划的差异（唯一准绳） |
| [Core 协议](docs/IPC_PROTOCOL.md) | stdio JSON-RPC 方法、字段、错误码、迁移策略 |
| [脚本说明](scripts/README.md) | 安装/卸载/升级脚本参数与打包 |

原始需求计划书为本地私有文档（`docs/PLAN.md`，未入库），实际状态以 `docs/PLAN_DELTA.md` 为准。

## 已知限制

- 只有 DSH 运行时才同步，关掉 DSH 即停止收信（不使用独立后台服务）
- 自动总结默认关闭：如需新邮件自动触发，需启用 DSH `schedule` 插件并在「设置 → 自动总结」绑定活动 Schedule 任务 ID
- 纯文本邮件客户端看不到 HTML 签名与格式
- HTML 阅读在深色模式下会自适应调整画布与前景色，默认拦截远程图片（可按封开启）
- 富文本基于 `contenteditable`，复杂 HTML 粘贴后的清理能力有限
- 草稿箱暂不支持点开继续编辑（草稿会保存，重新编辑需从撰写窗口）
- 移动邮件会删掉本地记录，目标文件夹同步后重新入库（该邮件的总结状态会丢失）
- PDF 文本提取只覆盖文本层，扫描件请把文件直接交给 Agent
- POP3 不支持按需取附件与自定义文件夹发现，删除只删本地副本

## 开发

```powershell
# Python Core 测试
python -m unittest discover -s packages/dsh-mail-plugin/mail-core/tests -t packages/dsh-mail-plugin/mail-core

# 宿主/客户端静态验证
node scripts/verify-host.mjs
node scripts/verify-client.mjs

# 打包
node scripts/build-package.mjs
```
