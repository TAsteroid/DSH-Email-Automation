# 计划书进度对照与条款变更

> **本文是唯一准绳。** `docs/PLAN.md` 定格为 v1.0 历史文档，不再修改；
> 两者冲突时以本文为准。计划书里没被本文列出的条款仍然有效。

对照对象：`docs/PLAN.md`（v1.0，不再更新）
更新时间：2026-12-04
代码：`mail-core/`（Python）+ `packages/dsh-mail-plugin/`（Cordis 插件，Host 已按 ESM 模块化拆分为 `lib/host/*.js`），**schema v16**，插件版本 **v0.5.0-beta.2**（Pre-release，要求 DSH `>=0.2.3-alpha.2`），真实账号已接入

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
| Phase 0 插件勘察 | 兼容性文档 + 最小插件 + 三项验收 | ✅ 完成 | `DSH_PLUGIN_COMPATIBILITY.md` 与 `docs/compat/{host-runtime,ui}.md`（已按 DSH `>=0.2.3-alpha.2` 官方仓库复核）；`mail_status`、`main` 面板、`sidebar.panellist` + `trailing` 角标实测 |
| Phase 1 Mail Core 基础 | 服务可启停、库可迁移、API 认证、任务队列可恢复 | ✅ 主体 | Core 由插件 `ctx.subprocess` 拉起（仅传必需增量 env）；schema 自动迁移 v1→v16（迁移前自动备份）；**持久化任务队列未做**（同步为同步调用） |
| Phase 2 连接与同步 | IMAP/IDLE/增量、UIDVALIDITY、去重、线程关联 | ✅ 完成 | IMAP + POP3 增量、UIDVALIDITY 重置、幂等去重、多账户隔离、线程关联；**IMAP IDLE 实时推送**；每次同步按服务器 FLAGS 刷新已读状态 |
| Phase 3 解析/缓存/知识库 | MIME 解析、FTS5、30 天缓存、备份 | ✅ 完成 | MIME 解析、FTS5（含中文子串回退）、历史回溯、备份（迁移前自动 + 手动，保留 10 份）、**从备份恢复**、**30 天正文清理（带守卫，schema v12）**；知识库支持**按类型分类 + 自定义文件夹并行双视图（schema v16 `kb_folders` / `kb_folder_items`）** |
| Phase 4 AI 工作流 | Agent Adapter、摘要/分类/提取/待办 | ✅ 内联对话 + 可选自动触发 | **内联实时 Agent 协作对话**：收件箱与待跟进详情页底部的 `AgentMailComposer` 基于 DSH 0.2.3 `ctx.sessions.retain(..., { connection: true })` 直接进行多轮实时流式对话（工具状态药丸、中止生成、快捷芯片、一键打开完整会话、旧宿主自动降级）；按发件人复用会话且不丢弃追问 prompt；`ctx.fileUpload` 上传附件；Agent 总结并按 8 类归档；**事件驱动自动总结**：通过 DSH 官方 `ctx.schedule.submit` 实现可选 Source（`lib/auto-triage.js`，默认关闭、≥60s 节流） |
| Phase 5 草稿与审批 | 草稿版本、审批哈希、SMTP 发送、删除/移动 | ✅ 完成 | `draft.*` / `approval.*` / `action.execute`；哈希（含 HTML）、过期、幂等、审计；`mail_send_draft` 传 `callId` 并优先读 `ctx.approval.overrideOf`；删除/恢复到回收站、批量移动（IMAP MOVE，回退 COPY+EXPUNGE） |
| Phase 6 插件适配层 | 工具注册、事件、权限、健康检查 | ✅ 完成 | **19 个工具**（支持 `exec.signal` 取消，全部通过严格递归 `output.schema` 校验，补全 4 个上下文工具 `render()` 输出）、**75 条路由**（`auth: 'required'`，含 6 条知识库文件夹路由）、Schemastery `Config`、SSE 事件、Core 健康状态；Host 已拆分为 `lib/host/{utils,sync,tools,routes}.js` 与 `lib/auto-triage.js` |
| Phase 7 邮箱 UI | 总览/收件箱/AI/草稿/审批/知识库/任务/设置/审计 | ✅ 主体完成 | **Modern Soft Workspace × DSH 0.2.3 全量 UI 重设计**：统一左侧分组导航 `LeftSidebar` + 精简 `TopBar` + 作用域样式表 `DSH_MAIL_CSS`（零界面硬编码十六进制色值，完整对齐 `web-styling.zh.md`）；React 19 兼容、优先读取 `active.colorScheme` 深浅自适应、20+ 内联 SVG 图标、发件人头像圆标、相对时间、未读过滤、设置页 4 格 Bento 运行状态卡、`role="switch"` 开关、全局快捷键（`j`/`k`/`/`/`c`/`Esc`）、HTML 预览严格 CSP + 按封外部图片开关；任务页与独立审计页未做 |
| Phase 8 安装升级发布 | PowerShell 脚本、开机启动、备份恢复 | ✅ 完成 | `install/uninstall/upgrade.ps1`、tgz 打包（`dsh plugin add file:`）、GitHub Actions 自动发布流水线（`.github/workflows/release.yml`，自动识别 `-beta.*` 标记 `--prerelease`）、备份恢复、用户手册、中英双语 README、统一 `CHANGELOG.md`、DSH Market（`awesome-dsh-plugin`）接入 |

测试现状：Python **242 项**（协议/存储/DPAPI/IMAP/POP3/SMTP/同步/搜索/联系人/模板/草稿/审批/发送/签名白名单清洗/附件/批量操作/知识库自定义文件夹/迁移/线程/回溯/备份/清理；Linux CI 可通过测试专用加密桩全量运行），JS 两套（`verify-host` 假子进程测协议接线、守门、Config、协作取消、`ctx.schedule.submit` 自动总结及全部 19 个工具严格 `output.schema` 校验；`verify-client` 真实 React 19.3.1 渲染 + shim 交互回归，覆盖内联 Agent 对话、知识库文件夹视图、设计系统样式约束、中英文 i18n key 严格一致校验与待跟进多选批量已处理回归），外加 `scripts/e2e_sync.py` 与 `scripts/e2e_send.py`。

---

## 2. 计划书条款变更清单

| 条款 | 原文要求 | 现状 | 原因 |
|---|---|---|---|
| §1.3 / §11.2 | DSH 关闭后继续收信、任务计划程序开机启动 | **放弃**，只在 DSH 运行时同步 | 宿主 timer/subprocess 随 DSH 退出终止 |
| §4.1 | 账户字段含 `credential_reference` | 改为 `password_blob`（DPAPI 密文）+ `protocol` + `signature_html` | 实际加密与扩展不同 |
| §4.2 | IMAP IDLE + 指数退避重连 | IMAP 走 IDLE（阿里邮箱约 5 分钟断连，240 秒主动重发）；POP3 仍轮询 | 按阿里云官方示例实现 |
| §4.4 | AI 自动流水线 | **内联对话 + 手动触发 + 可选事件驱动自动总结**：支持在邮件/待办页底部的 AI 协作栏内联实时对话，也支持开启 `autoTriageEnabled` 并绑定 DSH Schedule 任务通过 `ctx.schedule.submit` 触发 | 对齐 DSH 0.2.3 `sessions.retain` 与 Schedule Source 契约 |
| §5.1 | 13 个工具 | 实际 **19 个**：新增 `mail_attachments` `mail_attachment_text` `mail_triage_context` `mail_current` `mail_thread` `mail_related` `mail_summary_save` `mail_mark_done` 等，全部通过严格递归 `output.schema` 校验 | 会话与总结阶段扩展 |
| §5.3 | 6 个 DSH 事件 | **不实现自定义总线事件**；新邮件事件改为 SSE 推送前端 + 可选 `ctx.schedule.submit` 投递 | 按 DSH 0.2.3 公开接口收敛 |
| §6.1 | 9 个一级页面 | **统一左侧分组导航（10 个视图）**：AI 协作（待跟进/知识库）、邮箱文件夹（收件箱/发件箱/草稿箱/已删除/垃圾邮件）、工作区（模板/通讯录）、底部固定设置 | AI 工作台并入待跟进；审批改为顶部可折叠右侧抽屉 |
| §6.2 | 三栏阅读 | 统一左侧栏 + 高可读两栏阅读（列表｜详情）+ 对话气泡；**详情可切 HTML / 纯文本**，底部内嵌可拖拽高度的实时 AI 协作栏 | Modern Soft Workspace UI 评审后的实际形态 |
| §7.1 | FastAPI + SQLAlchemy + Alembic | **纯标准库**：`sqlite3` 手写迁移 + stdio JSON-RPC | 决策 D6 |
| §7.2 | 18 张表 | schema v16 实际 **17 张**：`meta` `accounts` `folders` `messages` `sync_state` `contacts` `templates` `drafts` `approvals` `mail_actions` `contact_sessions` `summaries` `attachments` `signature_images` `kb_folders` `kb_folder_items` `messages_fts` | 按阶段演进 |
| §8 | 30 天缓存 + 历史回溯 | 回溯 ✅；**清理已实现**（v12 `admin.cleanup`）：只清「早于 N 天 + 已有摘要 + 不在待办」正文，保留回溯定位字段 | 守卫条件已具备 |
| §9.1 | Agent Adapter 抽象 | 由「DSH 会话（`sessions.retain` 内联订阅）+ 工具」与可选 `ctx.schedule.submit` Source 实现 | 复用 DSH 宿主能力而非自建模型调用 |
| §10.3 | 本机 API 127.0.0.1 + 访问令牌 | 插件 HTTP 路由（DSH `webServer` `auth: 'required'` + 同源纵深守门）+ 到 Core 的 stdio 管道 | 决策 D5 & DSH 0.2.3 对齐 |
| §12 | REST 风格 `/api/v1/*` | Core 用 RPC 方法名；插件对外 `/api/dsh-mail/*`（Client 用文档相对路径 `api/dsh-mail`） | 实际实现 |
| §14 | 技术栈表 | 去掉 FastAPI/SQLAlchemy/Alembic | 同上 |
| §16 | 阶段顺序 | Phase 2 先于 3；期间插入大量计划外功能 | 见第 3 节 |
| §17 | 测试策略 | 242 Python + JS 双套；**未做故障注入与提示词注入端到端演练** | 按需补 |
| §19 | 首期交付清单 | 见第 4 节 | — |

---

## 3. 计划书未覆盖但已实现

| 功能 | 位置 |
|---|---|
| POP3 收信（ssl/starttls/none） | `mail_core/pop3_client.py` |
| SMTP 连通性测试（EHLO，不发信） | `mail_core/smtp_client.py` |
| IMAP 文件夹名 modified UTF-7 编解码 | `mail_core/imap_utf7.py` |
| 附件元数据、按需下载、sha256、删除本地副本 | `attachments` 表 + `attachment.*` RPC |
| 附件正文提取（PDF/xlsx/docx/txt，纯标准库） | `mail_core/attachment_text.py` |
| 知识库自定义文件夹视图（与类型分类并行、多对多归类、拖拽与批量操作、非破坏性删除） | schema v16 `kb_folders` / `kb_folder_items` + `kbFolder.*` RPC + `KnowledgeView` |
| 内联实时 Agent 协作对话（流式回复、工具状态药丸、中止、快捷芯片、一键跳完整会话） | `createHostActions` + `AgentMailComposer`（`ctx.sessions.retain`） |
| Modern Soft Workspace UI（统一左侧栏、精简顶栏、作用域 `.dm-*` 样式、内联 SVG 图标、头像圆标、相对时间、4 格 Bento 状态卡、快捷键） | `packages/dsh-mail-plugin/lib/client.js` |
| 数据库位置可配置（含 WAL、附件、备份迁移） | 设置页「数据库位置」+ `admin.rebasePaths` |
| 备份恢复（列表恢复 + 指定文件恢复） | `/backups/restore` + 设置页 |
| 30 天正文清理（守卫） | `admin.cleanup` + 设置页 |
| 邮件专用工作区 + 联系人会话复用 | `contact_sessions` 表 + `sessions.create/bind` |
| Agent 上下文工具（完整文本渲染含 ID） | `mail_current` / `mail_thread` / `mail_related` / `mail_triage_context` |
| 邮件模板、通讯录 | schema v4 + UI |
| 全文搜索（FTS5 + 中文子串回退） | `store.search_messages` |
| 未读状态（服务器 FLAGS 同步 + 打开即已读 + 列表「全部/仅未读」过滤） | `seen` 列 + `message.markRead/markSeen` + `MessageList` |
| 多选批量：已读/未读、移动、删除、待跟进已处理（含附件待办清理）、全选 | 各列表标题行 + `TodoView.bulkDone` + `message.markSeen/move` |
| 移动邮件（IMAP MOVE，回退 COPY+EXPUNGE） | `message.move` |
| 审批历史抽屉（状态角标、只读、复制发送指令） | `ApprovalsRail` |
| 每账户 HTML 签名（CID 内嵌图片，Outlook 可见） | `accounts.signature_html` + `signature_images` |
| 富文本撰写（格式工具栏、插入签名、HTML 源码、存为草稿、内联链接面板） | `ComposeModal` + schema v15 `drafts.body_html` |
| HTML 邮件阅读（严格 CSP sandbox iframe、深浅主题适配、按封外部图片开关、纯文本回退） | `MessageHtml` / `ThreadBubbles` |
| 签名位置：新邮件末尾、回复/转发在引用之前 | 客户端 `withSignature` + `sender._compose_bodies` |
| 列宽拖动与记忆、Agent 区高度拖动（按视图隔离键） | `localStorage: dsh-mail:layouts` |
| 本机 HTTP 同源守门 + `auth: 'required'` 鉴权 | `rejectReason()` + `routes.js` |
| GitHub Actions 自动测试、打包与 Release / Pre-release 发布 | `.github/workflows/release.yml` + `scripts/extract-release-notes.mjs` |

---

## 4. 首期交付清单（§19）状态

| # | 条目 | 状态 |
|---|---|---|
| 1 | DSH 插件兼容性调查文档 | ✅ |
| 2 | Mail Core Windows 后台服务 | ⚠️ 子进程形式，非独立服务（按 §1.3 决策） |
| 3 | 多邮箱账户配置和凭据保护 | ✅ DPAPI；左侧栏账户切换器可切换账户 |
| 4 | IMAP IDLE 与增量同步 | ✅ IDLE + 增量（POP3 轮询） |
| 5 | 邮件解析、去重和线程关联 | ✅ 线程关联（引用链归并，跨账户不串） |
| 6 | SQLite 知识库与 FTS5 搜索 | ⚠️ FTS5 ✅；知识库已支持按类型分类与自定义文件夹并行视图，跨邮件实体索引未做 |
| 7 | AI 摘要、分类和结构化信息提取 | ✅ 支持内联对话、手动触发与可选 Schedule 自动总结，按 8 类归档 |
| 8 | 自动生成回复草稿 | ⚠️ 可在内联对话或会话里让 Agent 起草，无全自动生成 |
| 9 | 人工审批与受控 SMTP 执行 | ✅ 必走宿主审批弹窗；HTTP 无批准/执行入口 |
| 10 | DSH Agent 工具注册 | ✅ 19 个（全部通过严格 `output.schema` 校验） |
| 11 | DSH 邮箱管理 UI | ✅ Modern Soft Workspace 全部视图可用 |
| 12 | 30 天缓存和历史邮件回溯 | ✅ 回溯 + 清理（带守卫） |
| 13 | 日志、审计、备份和恢复 | ✅ 备份 + 恢复 + 审批审计字段；Core 日志仍写 stderr |
| 14 | Windows 安装、启动、停止、升级脚本 | ✅ 安装/卸载/升级脚本 + tgz 打包 + 自动 Release |
| 15 | 完整部署、使用和故障排查文档 | ✅ `docs/USER_GUIDE.md` + 双语 README + `CHANGELOG.md` |
| 16 | 端到端验收测试报告 | ⚠️ 有 `e2e_sync.py` / `e2e_send.py` 与自动化测试套件，无正式验收报告 |

---

## 5. 计划书需要新增或决策的空白

1. **自动摘要一键建任务向导**（§9.1）。底层已基于 DSH 0.2.3 `ctx.schedule.submit` 实现可选事件驱动自动总结（`lib/auto-triage.js`），且已在设置页提供开关、Schedule 任务 ID、节流间隔与运行状态面板；后续可按需增加一键创建 Schedule 任务的向导。
2. **草稿继续编辑**。草稿可保存（含 HTML），但草稿箱列表暂不支持点开回到富文本编辑器；需要把草稿内容回填到 `ComposeModal`。
3. **知识库实体索引**（§7）。目前已有「总结 + 按文件类型分类 + 用户自定义文件夹并行视图」，但尚无自动抽取的公司/项目/人物跨邮件实体聚合页。
4. **独立任务页与审计页**（§6.1）。审批历史已在右侧抽屉，但完整的操作审计与定时任务页面未做。
5. **多账户收件箱**。账户切换器支持切换单账户或全部账户，但文件夹发现/同步仍以单账户为主，未做深度跨账户统一收件箱体验优化。
6. **受控操作范围**。删除/移动目前不需要审批（仅发送需要）；计划书 §10 是否要求其它操作也走审批，未决策。
7. **提示词注入与故障注入测试**（§17）。邮件正文是不可信输入，目前没有针对性的端到端注入演练测试。

---

## 6. 建议的后续阶段顺序

1. **正式发布 `v0.5.0`**（待 `v0.5.0-beta.2` 实测稳定后切正式版并同步 DSH Market）
2. **草稿回填编辑**（小而直接，补齐富文本闭环）
3. **知识库实体索引**（公司/项目/联系人聚合页）
4. **自动总结设置页向导**（基于已有 `autoTriage*` 配置与 `ctx.schedule.submit`）
5. **提示词注入测试**（安全相关，成本低）
6. 独立审计页 / 任务页（按需）

---

## 7. 发送安全模型（2026-11-04 制定，2026-11-07 更新）

**问题**：早期实现里 `/approvals/approve` 和 `/actions/execute` 都是本机 HTTP 路由，Agent 用命令行就能自己批准自己起草的邮件，门禁形同虚设。

**现行规则**：

1. 唯一发信入口是 Agent 工具 `mail_send_draft`（不是 HTTP）。
2. 工具内部先调 `ctx.approval.request` → **DSH 界面弹审批框**；只有真人点「允许」拿到 `allowed-once` 才继续，其余结局一律不发。
3. 拿到允许后再走 Core 的 `approval.approve` + `action.execute`，内容哈希（含 HTML）、过期、幂等键三道校验照旧。
4. HTTP 侧无批准/执行入口：`/approvals/approve` 已删除（404），`/actions/execute` 固定返回 `403 FORBIDDEN`。
5. 右侧审批抽屉是**只读历史**：不再展示待审批项、不再提供「拒绝」按钮、不显示待审批数量气泡；选中条目可「复制发送指令」粘到对话里让 Agent 发起。待审批由 DSH 弹窗处理，过期后自动落到历史并显示「已过期」角标。

**依赖条件**：审批策略是**会话级**的。当前会话必须是 `ask` 才会弹框；`never` 时审批被自动拒绝，工具会直接拒绝发送并提示切回 `ask`。

**审计（schema v6）**：`approvals` 有 `decided_via`（`prompt` / `policy-never` / `api` / 空）与 `decided_by`（`user` / `agent` / 空）。弹窗批准写 `prompt` + `user`；审批历史显示状态角标（已批准/已拒绝/已过期）与批准方式。
