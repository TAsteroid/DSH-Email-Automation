# 插件 ↔ Mail Core IPC 协议 v1

- 双方：`dsh-mail-plugin`（Node，父进程） ↔ `mail-core`（Python，子进程）
- 传输：**stdio**，UTF-8，**一行一个 JSON**（`\n` 分隔）
- 方向：父进程写子进程 stdin 发请求；子进程写 stdout 回响应；**stderr 只放日志，不参与协议**
- 决策依据：`DSH_PLUGIN_COMPATIBILITY.md` §5.1（D5 选 stdio，D6 选纯标准库）

## 信封

请求：

```json
{"id": "7", "method": "account.list", "params": {}}
```

成功响应：

```json
{"id": "7", "ok": true, "result": {"accounts": []}}
```

失败响应：

```json
{"id": "7", "ok": false, "error": {"code": "NOT_FOUND", "message": "account not found"}}
```

约定：

- `id` 由父进程生成，字符串，单调递增；响应必须原样带回。
- 一个请求对应且只对应一条响应；响应顺序不保证与请求顺序一致（v1 实现是串行的，但协议不假设）。
- 子进程**不得**在 stdout 输出任何非协议内容（`print()` 一律写 stderr）。
- 未知字段忽略；缺少必填字段返回 `BAD_REQUEST`。

## 事件行

除「一请求一响应」之外，子进程还会**主动**推送事件行（目前只有 IMAP IDLE 产生）。事件行与响应共用同一个 stdout 和同一把写锁，因此一条事件行绝不会和一条响应行交错：

```json
{"event": "mail.new", "accountId": "acc_xxx", "stored": 3}
```

- 事件行**没有** `id` / `ok` / `result`，用 `event` 字段与响应区分；父进程解析每一行后先看有没有 `event`。
- `mail.new`：IDLE 收到新邮件通知、且一次 INBOX 增量同步成功后才发一条；`stored` 是本次真正新增入库的邮件数（可能为 `0`，表示服务器有变化但本地没有新行）。
- 同步失败**不发**事件，只更新 `idle.status` 里对应 worker 的 `state`。
- 事件不是响应，不需要（也不能）回包。

## 错误码

| code | 含义 |
|---|---|
| `BAD_REQUEST` | 参数缺失 / 类型错误 / JSON 解析失败 |
| `UNKNOWN_METHOD` | 方法名不存在 |
| `NOT_FOUND` | 账号或资源不存在 |
| `CREDENTIAL_MISSING` | 该账号没有可用密码（未录入或 DPAPI 解密失败） |
| `IMAP_ERROR` | IMAP 连接或命令失败（message 带服务器原文） |
| `DPAPI_ERROR` | Windows DPAPI 调用失败 |
| `SMTP_ERROR` | 发信失败（未配置 SMTP、认证失败、服务器拒绝等；message 不含密码） |
| `APPROVAL_NOT_FOUND` | 审批记录不存在 |
| `APPROVAL_NOT_APPROVED` | 审批存在但不是 `approved`（含 pending / rejected / expired 状态） |
| `APPROVAL_EXPIRED` | 审批已过期（到达 `expiresAt` 即视为过期） |
| `HASH_MISMATCH` | 审批后草稿内容被修改，当前 `contentHash` 与审批绑定的不一致 |
| `ALREADY_EXECUTED` | 幂等键已有执行记录，本次绝不重发 |
| `CALDAV_ERROR` | CalDAV 远端发现/拉取/推送失败（认证失败、超时或服务器报错；message 绝不含密码） |
| `CALENDAR_CONFLICT` | CalDAV 同步冲突（HTTP 412 Precondition Failed，远端与本地均已修改） |
| `INTERNAL` | 未预期异常（message 带异常类型，不打印堆栈到 stdout） |

## 方法

### `core.handshake`

参数：`{}`

结果：

```json
{"protocol": 1, "version": "0.1.0", "dbPath": "...", "dataDir": "...", "schemaVersion": 19}
```

父进程启动后第一条请求必须是它；`protocol` 不等于 1 时插件应拒绝工作并在界面上报错。

`schemaVersion` 是本地 SQLite schema 版本：v1 账号 / v2 收信协议 / v3 邮件索引 / v4 通讯录、模板与全文检索 / v5 草稿、审批与发送记录 / v6 审批审计字段 / v7 邮件线程 / v8 附件元数据 / v9 待跟进与 Agent 总结 / v10 联系人 ↔ 会话映射 / v11 附件已处理状态 / v12 正文清理标记 / v13 账户 HTML 签名 / v14 签名内嵌图片 / v15 草稿富文本 HTML / v16 知识库自定义目录 / v17 联系人分组与黑名单 / v18 草稿附件关联 / v19 日历源、日程事件、邮件会议邀请与草稿 `.ics` 字段。**它和 `protocol` 无关**：后续版本只新增表和字段，协议版本仍是 1，旧插件遇到新 `schemaVersion` 不需要特殊处理（不认识的字段忽略即可）。

### `account.list`

参数：`{}`

结果：

```json
{"accounts": [{
  "id": "acc_xxx", "address": "a@b.com", "displayName": "工作邮箱",
  "protocol": "imap",
  "imapHost": "imap.b.com", "imapPort": 993, "imapSecurity": "ssl",
  "smtpHost": "smtp.b.com", "smtpPort": 465, "smtpSecurity": "ssl",
  "username": "a@b.com", "enabled": true, "hasCredential": true,
  "signatureHtml": "<div>签名</div>",
  "createdAt": "2026-11-04T12:00:00Z"
}]}
```

`protocol` 取值 `imap` | `pop3`（收信协议）。POP3 账号的 `imapHost/imapPort/imapSecurity` 表示 **POP3 服务器**——字段名沿用，避免两套结构。`signatureHtml` 是账户的 HTML 签名（空串表示未设置）。

**任何方法都不得返回密码或 DPAPI 密文**，只允许 `hasCredential` 布尔。

### `account.add`

参数：

```json
{"address": "a@b.com", "displayName": "工作邮箱",
 "protocol": "imap",
 "imapHost": "imap.b.com", "imapPort": 993, "imapSecurity": "ssl",
 "username": "a@b.com", "password": "<明文，仅此一次>",
 "smtpHost": "smtp.b.com", "smtpPort": 465, "smtpSecurity": "ssl"}
```

结果：`{"id": "acc_xxx"}`

- `protocol` 缺省 `imap`；只接受 `imap` / `pop3`，其它值返回 `BAD_REQUEST`。
- 密码必须立即 DPAPI 加密后入库；明文不得落盘、不得写日志。
- `imapSecurity` / `smtpSecurity` 取值：`ssl` | `starttls` | `none`。
- 端口缺省按协议与加密方式推断：IMAP `993/143/143`、POP3 `995/110/110`、SMTP `465/587/25`（依次对应 ssl/starttls/none）。

### `account.remove`

参数：`{"id": "acc_xxx"}` → 结果 `{"removed": true}`

### `account.test`

参数：`{"id": "acc_xxx"}`

IMAP 结果：

```json
{"ok": true, "protocol": "imap",
 "folders": [{"name": "INBOX", "delimiter": "/", "flags": ["\\HasNoChildren"]}],
 "smtp": {"ok": true, "detail": ""}}
```

POP3 结果：

```json
{"ok": true, "protocol": "pop3", "messages": 128, "smtp": {"ok": true, "detail": ""}}
```

- `smtp` 字段**只在账号配置了 `smtpHost` 时出现**；SMTP 测试失败不使整体失败（收信成功即 `ok: true`），失败原因放 `smtp.detail`。
- 收信失败返回 `IMAP_ERROR`（POP3 沿用同一个错误码，message 带协议前缀）或 `CREDENTIAL_MISSING`。
- `folders[].name` 是**解码后的 UTF-8 名字**：IMAP 服务器返回的 modified UTF-7（RFC 3501 §5.1.3，如 `&XfJT0ZAB-`）已在核心层解码成 `已发送`，可直接显示、可按名字匹配。

### `account.updateCredential`

参数：`{"id": "acc_xxx", "password": "<新明文密码，仅此一次>"}`

结果：`{"id": "acc_xxx", "updatedAt": "2026-11-04T12:00:00Z"}`

- 用 DPAPI 重新加密后覆盖 `password_blob` 并刷新 `updatedAt`；明文**不写日志、不落盘、不在响应里返回**。
- 空密码 / 全空白 / 非字符串 → `BAD_REQUEST`；`id` 不存在 → `NOT_FOUND`。
- 密码已失效的 IDLE worker 会停在 `auth-failed`；更新凭据后再调 [`idle.start`](#idlestart) 即可为该账号拉起新的 worker。

### `account.setSignature`

参数：`{"accountId": "acc_xxx", "html": "<div>签名<br>张三</div>"}`

结果：`{"accountId": "acc_xxx", "signatureHtml": "<div>签名<br>张三</div>"}`

- 保存该账户的 HTML 签名；`html` 允许空串（= 清除签名），非字符串 → `BAD_REQUEST`。
- **上限 20000 字符**（按传入的原始 `html` 长度），超过 → `BAD_REQUEST`；`accountId` 不存在 → `NOT_FOUND`。
- 保存前做保守清理：移除 `<script>` / `<iframe>` / `<object>` / `<embed>`（含其内容/标签）、`on*=` 事件属性、`javascript:` 链接；其它标签与样式原样保留。返回值是**清理后**实际保存的内容，`account.list` 里的 `signatureHtml` 与之一致。
- 发送时由核心层自动追加到 HTML 部分（见 [`action.execute`](#actionexecute) 的「发送与结果」）。

### `account.addSignatureImage`

参数：`{"accountId": "acc_xxx", "filename": "logo.png", "contentBase64": "iVBORw0…"}`

结果：`{"id": "3f2c…", "cid": "sig_3f2c…", "filename": "logo.png", "mime": "image/png", "size": 4812}`

- 图片只允许 **png / jpeg / gif / webp**，按**文件魔数**判断真实类型（不信任扩展名），不符 → `BAD_REQUEST`。
- 解码后大小上限 **512 KB**，超过 → `BAD_REQUEST`；base64 非法 → `BAD_REQUEST`；`accountId` 不存在 → `NOT_FOUND`。
- 文件存到 `<data-dir>/signature-images/<id>.<ext>`，记录写入 `signature_images`。
- 返回的 `cid` 就是签名 HTML 里 `<img src="cid:sig_xxx">` 要用的值。
- **幂等去重**：同一账户上传相同内容（sha256 相同）时复用已有记录，不重复写文件；返回原记录的 id/cid/filename/mime/size。

### `account.listSignatureImages`

参数：`{"accountId": "acc_xxx"}`

结果：

```json
{"images": [{"id": "3f2c…", "cid": "sig_3f2c…", "filename": "logo.png",
            "mime": "image/png", "size": 4812}]}
```

- 按创建时间升序；账号不存在 → `NOT_FOUND`。
- 只返回元数据，不含图片内容（预览用 [`account.getSignatureImage`](#accountgetsignatureimage)）。

### `account.getSignatureImage`

参数：`{"id": "3f2c…"}`

结果：

```json
{"id": "3f2c…", "filename": "logo.png", "mime": "image/png",
 "contentBase64": "iVBORw0…"}
```

- 返回图片原始内容（base64）与 MIME，供设置页预览；插件可转成 HTTP 图片地址。
- 记录不存在或本地文件已丢失 → `NOT_FOUND`。

### `account.deleteSignatureImage`

参数：`{"id": "3f2c…"}`

结果：`{"deleted": true, "id": "3f2c…"}`

- 删除记录与本地文件；不检查签名 HTML 是否仍引用该 cid。
- 未知 id（含重复删除）→ `NOT_FOUND`；文件删除失败不阻断记录删除。

### `folder.list`

参数：`{"accountId": "acc_xxx"}`

结果：

```json
{"folders": [{"name": "已发送", "delimiter": "/", "flags": ["\\HasNoChildren"]}]}
```

- 只读本地 `folders` 表（`account.test` 成功时会落库），**不联网**。
- `name` 是解码后的 UTF-8 名字，与 `account.test` 返回的一致；`delimiter` 可能是空串（服务器回 `NIL` 时）。
- 账号不存在返回 `NOT_FOUND`；账号存在但还没有文件夹记录（从没成功跑过 `account.test`）返回空数组 `{"folders": []}`。

### `sync.status`

参数：`{}`

结果：

```json
{"counters": {"accounts": 1, "messages": 42, "unread": 3, "drafts": 2, "pendingApprovals": 1, "pendingAi": 0},
 "lastSyncAt": "2026-11-04T12:30:00Z"}
```

- `drafts`：还在草稿箱里的草稿数（`status != sent`；已发送的草稿不计入）。
- `pendingApprovals`：`status = pending` 的审批数（过期但未处理的仍计入，与 `approval.list.pending` 一致）。
- `pendingAi` 目前恒为 0：AI 任务表属于后续阶段。

### `sync.run`

参数：

```json
{"accountId": "acc_xxx", "folder": "INBOX", "limit": 50}
```

- `folder` 缺省 `INBOX`；`limit` 缺省 50，上限 200（一次同步最多拉多少封）。
- `folder` 用**解码后的 UTF-8 名字**（例如 `已发送`），核心层在发 `SELECT` / `STATUS` 前再编码成 modified UTF-7。
- POP3 账号忽略 `folder`，`uidValidity` 固定 0。
- 可选 `mode: "backfill"` + `before`：等价于直接调用 [`history.backfill`](#historybackfill)，只拉比 `before` 更早、本地还没有的邮件，返回结构也换成 backfill 的结果（不改动前向游标）。`before` 必填，ISO-8601（`2026-11-03` / `2026-11-03T00:00:00Z` 均可）。

结果：

```json
{"accountId": "acc_xxx", "folder": "INBOX", "uidValidity": 12345,
 "fetched": 12, "stored": 10, "skipped": 2, "lastUid": 4567,
 "startedAt": "2026-11-04T12:00:00Z", "finishedAt": "2026-11-04T12:00:04Z"}
```

**幂等要求**：同一封邮件（account + folder + uidValidity + uid）重复同步不得产生第二条记录；`stored` 只统计真正新增的数量。

**待跟进自动登记**：普通模式（非 `mode="backfill"`）只对 **INBOX** 生效。每个账号的第一次普通 INBOX 同步是**基线**：这批邮件 `todo_state` 保持空串（不登记），同步成功后把账号的 `todoBaselineDone` 置 1；之后新插入的 INBOX 邮件一律 `todo_state="pending"`。其它文件夹的普通同步、`history.backfill`、`sync.run mode="backfill"` 和 `attachment.backfill` 都**不登记**。重复同步已存在的邮件不会改变它已有的待跟进状态。

**已读状态**：IMAP 的 `FETCH` 同时取 `FLAGS`，把 `\Seen` 写入本地 `seen`（没有 FLAGS 时按未读处理，不报错）；**每次同步还会对本文件夹已入库的 UID 批量重拉一次 `(UID FLAGS)` 并刷新 `seen`**（`UID FETCH <uid-set> (UID FLAGS)`，按 200 个一批，用响应里的 `UID` 字段匹配本地行——行首数字是序号不是 UID；只更新已存在的行、值没变不写；服务器拒绝/解析失败只记日志、不影响本次同步，整批匹配到 0 个 UID 时会额外打日志）。`BODY.PEEK[]` 不会改变服务器上的未读状态。POP3 没有 flag，`seen` 保持 `false`、不做刷新。用户主动标记已读用 [`message.markRead`](#messagemarkread)。

**UIDVALIDITY 变化**：重置该文件夹游标、按新值重建记录，不得因为旧 uid 冲突而报错。

### `sync.reset`

参数：`{"accountId": "acc_xxx", "folder": "INBOX"}`

结果：`{"accountId": "acc_xxx", "folder": "INBOX", "removed": 42}`

删除该文件夹的本地副本并把同步游标清零，下一次 `sync.run` 从头重拉。用于「本地索引和服务器对不上」的场景（例如改了同步窗口之后）。

### `idle.start`

参数：`{"accountId": "acc_xxx"}`（可省略 = 所有账号）

结果：

```json
{"started": ["acc_xxx"], "skipped": ["acc_pop3"]}
```

- 为每个**启用的 IMAP 账号**启动一个后台 IDLE 线程（POP3 不启动；没有可用密码的账号也不会启动）。
- `accountId` 省略时为全部账号启动；`started` 是本次真正启动的账号，`skipped` 是 POP3 / 已禁用 / 已在运行 / 没有凭据而跳过的账号。已因认证失败退出的 worker 不在运行，再次 `idle.start` 会为它创建新线程（配合 [`account.updateCredential`](#accountupdatecredential) 用于密码失效后的恢复）。
- 显式指定不存在的账号 → `NOT_FOUND`。
- IDLE 线程：`LOGIN` → `SELECT INBOX` → `IDLE`；socket 超时 **240 秒**（短于服务器约 5 分钟的断连时间），超时后主动发 `DONE` 并重新 `IDLE`；断连/网络类异常按 1s→60s 指数退避重连，线程不退出。
- **认证失败立即停**：登录返回 `AUTHENTICATIONFAILED` / `LOGIN failed` / `INVALID CREDENTIALS` 这类认证错误时，worker 进入 `auth-failed`，记录 `lastError`，**不再退避重试**（避免反复登录触发服务商风控）；密码更新后需再调 `idle.start`。
- 收到 `* n EXISTS` → 用 Service 锁跑一次 **INBOX 增量同步**，成功后推送 [`mail.new`](#事件行) 事件并继续 IDLE；失败只更新状态、不推事件。

### `idle.stop`

参数：`{"accountId": "acc_xxx"}`（可省略 = 全部）

结果：`{"stopped": ["acc_xxx"]}`

- 向选中的 worker 发 `DONE`、关闭连接并让线程退出；未在运行的账号不出现在 `stopped` 里（不报错）。
- `shutdown` 会停止所有 IDLE 线程。

### `idle.status`

参数：`{}`

结果：

```json
{"workers": [
  {"accountId": "acc_xxx", "state": "idling",
   "lastEventAt": "2026-11-04T12:00:00Z", "reconnects": 0,
   "lastError": ""}
]}
```

- `state`：`connecting` | `connected` | `idling` | `error` | `auth-failed` | `stopped`。
- `lastError`：最近一次错误（已脱敏，不含密码）；`auth-failed` 时说明认证失败原因，`connected` 成功后会清空。认证失败后线程停止，`reconnects` 不再增长，状态保持 `auth-failed` 供界面提示。
- `lastEventAt`：最近一次收到 `* n EXISTS` 的时间（UTC，空串表示还没有收到过）；`reconnects`：断线重连次数。
- 只返回当前由 `idle.start` 创建的 worker（认证失败后仍保留记录，直到 `idle.stop` 或重新 `idle.start` 替换）；`idle.stop` 之后数组为空。

### `message.list`

参数：

```json
{"accountId": "acc_xxx", "folder": "INBOX", "limit": 50, "offset": 0}
```

全部可省略：省略 `accountId` 表示所有账户，省略 `folder` 表示所有文件夹。

结果：

```json
{"total": 42, "messages": [{
  "id": "msg_xxx", "accountId": "acc_xxx", "folder": "INBOX", "uid": 4567,
  "subject": "合同确认", "fromAddr": "a@b.com", "toAddr": "me@b.com",
  "date": "2026-11-04T09:12:00Z", "snippet": "正文前 200 字…", "seen": false,
  "threadId": "acc_xxx:<root@b.com>"
}]}
```

按 `date` 倒序。`threadId` 的取值与归并规则见 [`thread.list`](#threadlist)。

### `message.get`

参数：`{"id": "msg_xxx"}`

结果：

```json
{"id": "msg_xxx", "accountId": "acc_xxx", "folder": "INBOX", "uid": 4567,
 "subject": "合同确认", "fromAddr": "a@b.com", "toAddr": "me@b.com", "ccAddr": "",
 "date": "2026-11-04T09:12:00Z", "snippet": "…", "text": "完整纯文本正文",
 "html": "<p>…</p>", "size": 4812, "seen": false,
 "threadId": "acc_xxx:<root@b.com>"}
```

`html` 可能为空串；返回值**不包含**附件内容，也不包含原始 MIME。

### `message.search`

参数：`{"query": "季度报告", "limit": 50, "offset": 0}`

结果：

```json
{"total": 3, "messages": [{
  "id": "msg_xxx", "accountId": "acc_xxx", "folder": "INBOX", "uid": 4567,
  "subject": "季度报告", "fromAddr": "a@b.com", "toAddr": "me@b.com",
  "date": "2026-11-04T09:12:00Z", "snippet": "…«季度报告»…", "seen": false,
  "threadId": "acc_xxx:<root@b.com>"
}]}
```

- 检索**本地已同步的邮件**（`messages` 表），不联网：本地没有的邮件搜不到，先 `sync.run` 再搜。
- 检索字段：`subject`、`body_text`（纯文本正文）、`from_addr`、`to_addr`。命中 HTML 里的文字不算命中——`body_text` 才是索引源。
- `query` 必填，空串 / 全空白 → `BAD_REQUEST`。`limit` 缺省 50、上限 200（超过按 200 处理，小于 1 → `BAD_REQUEST`）；`offset` 缺省 0，负数 → `BAD_REQUEST`。
- 字段与 `message.list` **完全一致**；`snippet` 换成命中的高亮片段（命中词用 `«` `»` 包住，最长约 12 个词，**不返回整篇正文**）。`total` 是命中的总数，与分页无关。
- 按相关度（FTS5 `rank`）排序，不是按日期。
- 查询按**空白切词、逐词加引号转义后 AND**：`合同 报表` = 同时含两个词。`*`、`-`、`OR`、`NEAR(...)`、引号、括号等 FTS5 语法字符都当普通文本处理，**不会**报语法错误；只由标点组成的词没有可检索的字，直接忽略（全都忽略时返回空数组而不是报错）。
- 分词器是 FTS5 默认的 `unicode61`：**连续汉字算一个词**，所以 `季度报告` 能命中「季度报告」，但 `合同` 命中不了「合同确认书」（两个不同的词）。调用方要按用户输入原样传，别自己加通配符。
- 索引由触发器维护，`sync.run` / `sync.reset` 增删的邮件自动进/出索引；v3 老库升级到 v4 时会重建一次索引，不需要重新同步。

### `message.markRead`

参数：`{"id": "msg_xxx"}`

结果：`{"seen": true, "remote": false}`

- 先把本地 `seen` 置 1（已为 1 时不重复写，幂等）；`id` 不存在 → `NOT_FOUND`。
- IMAP 账号会再尝试 `UID STORE <uid> +FLAGS (\Seen)` 把服务器状态也改成已读；成功时 `remote: true`。
- 服务器操作失败（掉线、认证失效、服务器拒绝等）**不使调用失败**：只记日志，本地仍是已读，返回 `remote: false`。
- POP3 账号只改本地，`remote` 恒为 `false`。
- `seen` 的初始来源是同步时 IMAP `FLAGS` 里的 `\Seen`；`message.markRead` 是用户主动标记已读的入口。

### `message.markSeen`

参数：`{"ids": ["msg_xxx", "msg_yyy"], "seen": true}`

结果：`{"updated": 2, "skipped": 1, "remote": true}`

- 批量设置已读 / 未读：`seen: true` → 本地 `seen=1`，`false` → `seen=0`；值没变不写库。
- `ids` 必须是**非空字符串数组**，单次上限 **500**；空数组 / 非数组 / 非字符串元素 / 超过 500 → `BAD_REQUEST`。`seen` 必须是布尔值。
- 未知 id 计入 `skipped`，不报错；重复 id 只算一次。
- 服务器：IMAP 消息按 `(accountId, folder)` 分组，每组一条 `UID STORE <uid-set> +FLAGS/-FLAGS (\Seen)`（尽力而为，失败只记日志）；POP3 消息只改本地。
- `remote`：是否**至少有一个** IMAP 组成功通知了服务器；全 POP3 或全部失败时 `false`。
- `updated` 是本地找到并处理的邮件数（即使值本来就相同也算），`skipped` 是未知 id 数。

### `message.move`

参数：`{"ids": ["msg_xxx"], "folder": "Archive"}`

结果：

```json
{"moved": 1, "skipped": 0, "failed": 0, "errors": []}
```

- `folder` 是**服务器上的目标文件夹名**（如 `INBOX`、`已发送`），空串 / 非字符串 → `BAD_REQUEST`；`ids` 规则同 `message.markSeen`（非空数组、上限 500）。
- **仅 IMAP**：POP3 账号的邮件计入 `skipped`，不报错；未知 id 也计入 `skipped`。
- 按 `(accountId, 当前 folder)` 分组，每组先 `SELECT` 目标文件夹：不存在 → 该组全部计入 `failed`，`errors` 追加一条（不含密码）。
- 移动优先 `UID MOVE <uid-set> <target>`；服务器 CAPABILITY 不含 `MOVE` 或命令返回 NO 时退回 `UID COPY <uid-set> <target>` + `UID STORE <uid-set> +FLAGS (\Deleted)` + `UID EXPUNGE <uid-set>`。
- **服务器成功后才删本地行**（附件记录随邮件级联删除），目标文件夹下次同步会重新拉取该邮件；服务器失败时本地行保留。
- `errors` 每项形如 `{"folder": "INBOX", "target": "Archive", "error": "ImapError"}`：只含文件夹名与异常类型，绝不包含密码。

### `message.delete`

参数：

```json
{"id": "msg_xxx", "permanent": false}
```

结果：

```json
{"deleted": true, "trashed": true, "localOnly": false}
```

- `permanent` 必须由调用方**显式**给出、核心层不根据文件夹名猜测：`false`（缺省）表示移动到「已删除」，`true` 表示彻底删除；非布尔值 → `BAD_REQUEST`。
- IMAP 移动到「已删除」：从本地缓存的 `folder.list`（`account.test` 落库）里按 `/deleted|trash|已删除|废纸/i` 找 Trash 文件夹，依次执行 `UID COPY <uid> <Trash>` → `UID STORE <uid> +FLAGS (\Deleted)` → `EXPUNGE`，返回 `trashed: true`。按规格用的是 `EXPUNGE` 而不是 `UID EXPUNGE`：它会把该文件夹里**所有**已标记 `\Deleted` 的邮件一起清掉（通常只有本次这一封）；服务器支持 UIDPLUS 时以后可以收紧成 `UID EXPUNGE`。
- **删除必须可验证（fail closed）**：`OK` 回复不算成功。COPY 前后各用只读 `SELECT` + `UID SEARCH ALL` 数一次 Trash 数量，数量没有增加 → `IMAP_ERROR`「COPY 未落地」；`STORE`/`EXPUNGE` 之后重新只读 `SELECT` 源文件夹并 `UID SEARCH UID <uid>`，仍能查到 → `IMAP_ERROR`「邮件仍在服务器」。两项校验都通过才删本地行；任一失败都**保留本地行**，避免「本地删了、服务器还在、下次同步又回来」。
- 找不到 Trash 文件夹（或文件夹缓存为空——从没成功跑过 `account.test`）→ **退化为彻底删除**，返回 `trashed: false`；永久删除路径不检查 Trash 数量。
- IMAP 彻底删除（`permanent: true`）→ `UID STORE +FLAGS (\Deleted)` + `EXPUNGE`，不 `COPY`；若邮件本来就在 Trash 里，再按「移动」删也走这条路径（避免 COPY 到自身产生副本），返回 `trashed: false`。
- 服务器操作成功（且校验通过）后删除本地 `messages` 行（移动到 Trash 的情况也删；下一次同步 Trash 会重新入库）。此后 `message.get` 对该 id 返回 `NOT_FOUND`。
- 服务器操作失败（连接 / SELECT / COPY / STORE / EXPUNGE / 权限 / 上述校验不通过）→ `IMAP_ERROR`，**本地行保留**可重试；message 带服务器原文或校验结论，绝不包含密码。
- POP3 服务端没有单封删除语义：**只删本地副本、不连服务器**，返回 `{"deleted": true, "trashed": false, "localOnly": true}`，界面应提示「仅从本机删除，服务器上仍保留」。`permanent` 对 POP3 无意义。
- 同一 `id` 重复删除（本地行已不存在）→ `NOT_FOUND`。
- 字段含义：`trashed` = 这次操作把邮件放进了「已删除」文件夹；`localOnly` = 只动了本地副本（服务器上还在）。两者不会同时为 `true`。

### `message.restore`

参数：

```json
{"id": "msg_xxx", "folder": "INBOX"}
```

结果：

```json
{"restored": true, "folder": "INBOX"}
```

- 把「已删除」里的邮件恢复到普通文件夹，仅支持 **IMAP**；POP3 账号 → `BAD_REQUEST`（message 说明只支持 IMAP）。
- 只允许恢复**位于 Trash 类文件夹**的邮件：`folder`（邮件本地记录所在的文件夹）按 `/deleted|trash|已删除|废纸/i` 判断，不是 Trash → `BAD_REQUEST`。
- `folder` 省略时用 `INBOX`；显式给出时必须存在于本地缓存的 `folder.list`（`account.test` 落库），否则 → `BAD_REQUEST`。
- 执行顺序：只读 `SELECT` 目标文件夹并 `UID SEARCH ALL` 记下数量 → `SELECT` 源 Trash 文件夹 → `UID COPY <uid> <目标>` → 重新只读 `SELECT` 目标文件夹再数一次，**数量没有增加 → `IMAP_ERROR`「COPY 未落地」** → `SELECT` 源 Trash 文件夹 → `UID STORE +FLAGS (\Deleted)` + `EXPUNGE` → 重新只读 `SELECT` 源文件夹并 `UID SEARCH UID <uid>`，**仍能查到 → `IMAP_ERROR`「邮件仍在服务器」**。
- 任一步校验失败 → `IMAP_ERROR`，**本地行保留**（同 `message.delete` 的 fail-closed 规则）；响应 message 不含密码。
- 成功 → 删除本地行（下一次同步目标文件夹会重新入库），返回 `{"restored": true, "folder": "<目标>"}`。
- `id` 不存在 → `NOT_FOUND`。

### `todo.list`

参数（全部可省略）：

```json
{"accountId": "acc_xxx", "state": "pending", "limit": 50}
```

结果：

```json
{"todos": [{
  "messageId": "msg_xxx", "subject": "季度报告", "fromAddr": "a@b.com",
  "date": "2026-11-04T09:12:00Z", "folder": "INBOX", "todoState": "pending",
  "hasSummary": true, "attachmentCount": 1,
  "snippet": "正文前 200 字…", "bodyExcerpt": "正文前 1500 字…"
}]}
```

- `state` 缺省 `pending`；只接受 `""` | `"pending"` | `"done"`（空串是「从未登记」的独立状态，不是「全部」），非法值 → `BAD_REQUEST`。
- 按邮件 `date` **倒序**；`limit` 缺省 50、上限 200（小于 1 → `BAD_REQUEST`）。
- `accountId` 可省略（所有账户）；账号不存在返回空数组。
- `hasSummary`：这封邮件是否已有 Agent 总结；`attachmentCount`：非 inline 附件数量（与 `attachment.list` 默认口径一致）。
- `snippet`：同步时存的正文摘要；`bodyExcerpt`：`body_text` 的前 1500 个字符（没有正文时为空串）。两者都为了卡片直接显示正文，不返回完整邮件。
- 数据来源是本地 `messages` 表，不联网。

### `todo.set`

参数：`{"messageId": "msg_xxx", "state": "done"}`

结果：`{"messageId": "msg_xxx", "state": "done"}`

- `state` 必填，只接受 `""` | `"pending"` | `"done"`，非法值 → `BAD_REQUEST`。
- `messageId` 不存在 → `NOT_FOUND`；设置同时刷新 `todoUpdatedAt`。
- 普通同步只负责「新邮件自动登记为 pending」，从不覆盖用户手动设置的状态。

### `summary.save`

参数：

```json
{"messageId": "msg_xxx", "category": "会议安排",
 "summary": "会议确认了交付时间。", "keyPoints": ["周五交付"],
 "entities": {"company": "示例公司"}, "model": "deepseek-chat",
 "sessionId": "sess_xxx"}
```

结果：`{"id": "sum_xxx", "createdAt": "2026-11-04T12:00:00Z"}`

- `messageId` / `category` / `summary` 必填；`messageId` 不存在 → `NOT_FOUND`。
- `category` 必须是固定 8 类之一：`报价询价` `合同协议` `会议安排` `项目进展` `发票付款` `人事招聘` `通知公告` `其他`；其它值 → `BAD_REQUEST`。
- `summary` 必须是非空字符串；`keyPoints` 可省略（字符串数组，缺省 `[]`）；`entities` 可省略（JSON 对象，缺省 `{}`）；`model` / `sessionId` 可省略（空串）。
- `threadId` 由核心层按邮件当前所属线程自动写入，调用方无需传。
- 总结是**追加**的：同一封邮件可以保存多次（保留历史），删除邮件时其总结级联删除。

### `summary.list`

参数（全部可省略）：

```json
{"messageId": "msg_xxx", "threadId": "acc_xxx:<root@b.com>",
 "category": "会议安排", "limit": 50}
```

结果：

```json
{"summaries": [{
  "id": "sum_xxx", "messageId": "msg_xxx", "threadId": "acc_xxx:<root@b.com>",
  "category": "会议安排", "summary": "…", "keyPoints": ["…"],
  "entities": {"company": "示例公司"}, "model": "deepseek-chat",
  "sessionId": "sess_xxx", "subject": "季度报告",
  "createdAt": "2026-11-04T12:00:00Z"
}]}
```

- 三个过滤条件可任意组合；按 `createdAt` **倒序**，`limit` 缺省 50、上限 200。
- `category` 非法值 → `BAD_REQUEST`。
- 只读本地 `summaries` 表，不同步到服务器。

### `summary.delete`

参数：`{"id": "sum_xxx"}`

结果：`{"deleted": true, "id": "sum_xxx"}`

- 只删除这一条总结记录；**不删邮件、不改待办状态、不删附件**。
- `id` 不存在（含重复删除）→ `NOT_FOUND`。
- 删除后 `summary.list` / `summary.context` 不再包含它；邮件本身仍可重新总结。

### `summary.context`

参数：`{"messageId": "msg_xxx"}`

结果：

```json
{"message": { ...与 message.get 相同... },
 "thread": [ ...同 threadId 的其它邮件（message.list 形状）... ],
 "related": [ ...message.list 形状 + "reason": "同一对话" ... ],
 "summaries": [{"messageId": "msg_xxx", "subject": "季度报告",
   "category": "会议安排", "summary": "…", "keyPoints": ["…"],
   "createdAt": "2026-11-04T12:00:00Z"}],
 "attachments": [{"id": "att_xxx", "filename": "报告.pdf", "size": 2048,
   "fetchedAt": ""}]}
```

- 这是 Agent **写总结前的上下文包**：`message` 是完整正文；`thread` 是同一 `threadId` 的其它邮件（按日期升序）；`related` 是关联邮件（已去重、排除自己），`reason` 取值按优先级为 `同一对话` → `主题相关` → `同一发件人` → `同一公司`，最多 20 条。
- `related` 的搜索口径：主题核心（去掉 `Re:` / `Fwd:` / `回复:` / `转发:` 等前缀后）包含匹配、发件人地址匹配、通讯录里该发件人的公司匹配（公司为空则不搜）。
- `summaries` 是**本封 + 同线程 + related 邮件**已有的历史总结，按 `createdAt` 升序（先看历史）；字段固定为 `messageId` / `subject` / `category` / `summary` / `keyPoints` / `createdAt`。
- `attachments` 只列非 inline 附件的元数据（`attachment.list` 默认口径）；`fetchedAt` 为空串表示还没下载。
- `messageId` 不存在 → `NOT_FOUND`；全程只读本地库，不联网。

### `thread.list`

参数（全部可省略）：

```json
{"accountId": "acc_xxx", "folder": "INBOX", "limit": 50}
```

结果：

```json
{"threads": [{
  "threadId": "acc_xxx:<root@b.com>",
  "subject": "合同确认",
  "messageCount": 3,
  "lastDate": "2026-11-04T09:12:00Z",
  "unreadCount": 2,
  "participants": ["a@b.com", "me@b.com"]
}]}
```

只读本地已同步的邮件，不联网。按 `lastDate` 倒序（同一时间按 `threadId`）；`limit` 缺省 50、上限 200。

**线程归并规则**（v7，入库时计算；v6 及更老的库在启动迁移时回填一次）：

1. `threadId` 的格式是 `<accountId>:<rootMessageId>`。**账户前缀是身份的一部分**：两个账户即使收到同一个 `Message-ID`，线程也互不相串。
2. 邮件的 `References` / `In-Reply-To` 能在**同账户**本地已索引邮件里命中一条 → 直接归入那条邮件的线程。
3. 有引用但一条都命中不了 → 以**最早引用**为根：有 `References` 时取第一个 id，否则取 `In-Reply-To`；`threadId = <accountId>:<最早引用>`。
4. 完全没有引用 → `threadId = <accountId>:<本条 Message-ID>`，孤立成线程。邮件缺 `Message-ID` 时核心层会生成稳定的 `<sha1>@mail-core>`（同步场景按 account/folder/UIDVALIDITY/UID 派生，重复同步与 reset 后都不变）。
5. 迟到的父邮件不会拆散子线程：子邮件当初以“最早引用”为根，父邮件入库时按同一规则算出的根与它一致。`history.backfill` 拉回旧父邮件后线程会自动合并（已验证）。

字段说明：

- `subject`：线程内**最早**一封邮件的主题（通常是根邮件；不自动去掉 `Re:`）。
- `messageCount` / `unreadCount` / `lastDate`：只统计 `accountId` / `folder` 过滤范围内的邮件；`lastDate` 是该范围内最新一封的 `date`。
- `participants`：线程内出现过的 `From` / `To` / `Cc` 地址去重后的列表，按首次出现顺序，比较时忽略大小写。
- 没有 `thread_id` 的空行不会出现（迁移会先回填；新邮件入库即算好）。

### `thread.get`

参数：`{"threadId": "acc_xxx:<root@b.com>"}`

结果：

```json
{"threadId": "acc_xxx:<root@b.com>", "subject": "合同确认",
 "messages": [{
   "id": "msg_xxx", "accountId": "acc_xxx", "folder": "INBOX", "uid": 4567,
   "subject": "合同确认", "fromAddr": "a@b.com", "toAddr": "me@b.com",
   "date": "2026-11-04T09:12:00Z", "snippet": "…", "seen": false,
   "threadId": "acc_xxx:<root@b.com>"
 }]}
```

- `messages` 按 `date` **升序**（最早的在前），每项字段与 `message.list` 完全一致；不含正文，正文用 `message.get`。
- 主题同 `thread.list`：最早一封的主题。
- `threadId` 不存在 → `NOT_FOUND`。

### `history.backfill`

参数：

```json
{"accountId": "acc_xxx", "folder": "INBOX",
 "before": "2026-11-03T00:00:00Z", "limit": 50}
```

结果：

```json
{"accountId": "acc_xxx", "folder": "INBOX", "before": "2026-11-03T00:00:00Z",
 "fetched": 12, "stored": 10, "oldestDate": "2026-10-01T08:00:00Z"}
```

- 回溯比 `before` **更早**、且本地还没有的邮件：IMAP 发 `UID SEARCH BEFORE <date>`，并用邮件头 `Date` 再校验一次；POP3 从最老的邮件开始按 UIDL 派生的 uid 去重。`before` 必填，ISO-8601，可写成日期或带时区的时间，核心层统一成 UTC `...Z`。
- `limit` 缺省 50、上限 200（本次最多取多少封候选）；`fetched` 是本次真正取回并保存的旧邮件数，`stored` 是新增行数——重复调用时 `stored = 0`。
- **幂等**：本地已有的 UID 直接跳过，同一封邮件不会第二次入库。
- **不动前向游标**：不修改 `sync_state.last_uid`，`sync.run` / `sync.status` 的增量同步不受影响。
- `oldestDate`：该 folder 本地当前最老的非空 `date`（没有邮件时为空串），用于展示回溯进度。
- 账号不存在 → `NOT_FOUND`；没有可用密码 → `CREDENTIAL_MISSING`；网络失败 → `IMAP_ERROR`（POP3 同样沿用）。

### 附件（schema v8）

附件**元数据在同步时入库**（表 `attachments`，按 MIME part 一行，随所属邮件级联删除），文件本体默认不下载：收到带附件的邮件后，附件以「待办」形式出现在 `attachment.list`。用户确认后才调 `attachment.fetch` 把该 part 下载到本地数据目录。

解析规则：

- 遍历 MIME parts，跳过正文部分（无 filename、非 attachment disposition 的 `text/plain` / `text/html`）。
- 其余**有 filename 或有 `attachment` disposition** 的 part 记为附件；`filename` 走 RFC 2231（`filename*=utf-8''…`）和 RFC 2047 解码，中文文件名按 UTF-8 保存。
- `inline` 资源（HTML 内嵌图、带 `Content-ID` 或 `inline` disposition 的 part）会记录元数据并置 `inline = 1`，但 `attachment.list` **默认不返回**——它们不是待用户分析的文件。
- `part_id` 是 IMAP body section（`2`、`1.3`…），`attachment.fetch` 直接用它取该 part；`size` 是解码后的字节数。
- v8 之前同步的旧邮件没有附件行，由 [`attachment.backfill`](#attachmentbackfill) 重新解析补上；新同步的邮件在入库的同一事务里写入。

### `attachment.list`

参数（全部可省略）：

```json
{"messageId": "msg_xxx", "accountId": "acc_xxx", "pendingOnly": false}
```

结果：

```json
{"attachments": [{
  "id": "att_xxx", "messageId": "msg_xxx", "subject": "合同确认",
  "fromAddr": "a@b.com", "filename": "合同.pdf",
  "contentType": "application/pdf", "size": 48123, "fetchedAt": "",
  "dismissedAt": ""
}]}
```

- 只读本地元数据，**不联网、不下载**；按所属邮件的 `date` 倒序（同一天新的在前）。
- `pendingOnly: true` 表示「还在等待处理」：只返回**未 dismiss**（`dismissedAt == ""`）且**所属邮件位于 INBOX** 的附件。**下载不影响待办状态**——`attachment.fetch` 完成后该附件仍留在列表里，只有 [`attachment.dismiss`](#attachmentdismiss) 才让它消失。发件箱 / 已发送等其它文件夹的附件不会出现在待办里。
- 非 `pendingOnly` 时行为不变：按 `messageId` / `accountId` 返回所有附件（含已下载、已 dismiss、非 INBOX 的）。
- `fetchedAt` 非空表示文件已经下载到本地；`dismissedAt` 非空表示用户已把它标记为处理过（见 [`attachment.dismiss`](#attachmentdismiss)）。
- `inline` 附件默认不出现，需要时用 `attachment.get` 按 id 查。
- 字段固定为上面 9 个，不含本地路径（路径在 `attachment.get` / `attachment.fetch` 里给）。

### `attachment.dismiss`

参数：`{"id": "att_xxx"}`

结果：`{"dismissed": true, "dismissedAt": "2026-11-05T01:30:00Z"}`

- 把附件标记为「已处理」，只写本地 `dismissed_at`，**不联网、不删除文件**。
- **幂等**：重复调用成功，返回第一次写入的 `dismissedAt`（不会被刷新）。
- `id` 不存在 → `NOT_FOUND`。
- 标记后该附件不再出现在 `pendingOnly: true` 的列表里；非 `pendingOnly` 列表照常返回并带 `dismissedAt`。

### `attachment.text`

参数：`{"id": "att_xxx", "maxChars": 20000}`

结果：

```json
{"id": "att_xxx", "filename": "报价.xlsx",
 "contentType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
 "kind": "xlsx", "text": "客户\t金额\n…", "chars": 120, "truncated": false}
```

- 把**已下载**的附件内容提取成 Agent 可读的纯文本，全部用 Python 标准库实现，不需要网络。
- 必须先 `attachment.fetch`：`fetchedAt` 为空（或本地文件已丢失）→ `BAD_REQUEST`，message 提示先下载；附件 / 邮件不存在 → `NOT_FOUND`。
- `maxChars` 缺省 20000、上限 100000（小于 1 → `BAD_REQUEST`）。超出按 `maxChars` 截断并置 `truncated: true`；`chars` 是**实际返回文本**的字符数。
- `kind` 是实际使用的解析器，取值：`text` | `xlsx` | `docx` | `pdf`。
- 支持的格式（按扩展名优先，其次按 `Content-Type` 归类）：
  - `kind: "text"` — `.txt` / `.md` / `.csv` / `.json` / `.ics` / `.log`：按 UTF-8（容忍 BOM）读取，失败退回 GBK。
  - `kind: "xlsx"` — `.xlsx`：ZIP 里读 `xl/sharedStrings.xml` 与 `xl/worksheets/*.xml`，输出 TSV——单元格用 `\t` 分隔、行用 `\n` 分隔；支持共享字符串、inlineStr、数字/布尔值。
  - `kind: "docx"` — `.docx`：读 `word/document.xml`，每个段落一行。
  - `kind: "pdf"` — `.pdf`：标准库小解析器，解 FlateDecode 流并提取 `Tj` / `TJ` 文本，只适用于**有文本层**的简单 PDF；提取不到（扫描件/纯图片）→ `BAD_REQUEST`，message 为「PDF 无可提取文本（可能是扫描件）」。
- 其它扩展名/类型 → `BAD_REQUEST`，message 列出支持的扩展名。
- 解析失败（损坏的 ZIP/XML/PDF、无法解码等）统一转成 `BAD_REQUEST`，message 只含错误类别，不返回文件路径或正文内容。

### `attachment.deleteLocal`

参数：`{"id": "att_xxx"}`

结果：`{"deleted": true, "id": "att_xxx", "freedBytes": 48123}`

- 删除该附件已下载到本地的**文件**，并清空 `local_path` / `sha256` / `fetched_at`；**附件元数据行和邮件关联保留**，之后可重新 `attachment.fetch` 下载。
- `freedBytes` 是实际删掉的文件字节数；文件本来就不存在时为 `0`（同样成功）。
- **幂等**：重复调用返回 `deleted: true`、`freedBytes: 0`。
- `id` 不存在 → `NOT_FOUND`。
- 安全限制：只允许删除解析后位于 `<data-dir>/attachments/` 内的文件；`local_path` 越界（被手工改坏、指向别处）→ `BAD_REQUEST` 且不删文件、不改记录。
- 只动本地文件与这三列，不联网、不碰 `dismissed_at`、不影响 `attachment.list` 的其它字段。

### `attachment.get`

参数：`{"id": "att_xxx"}`

结果：

```json
{"id": "att_xxx", "messageId": "msg_xxx", "subject": "合同确认",
 "fromAddr": "a@b.com", "filename": "合同.pdf",
 "contentType": "application/pdf", "size": 48123, "partId": "2",
 "inline": false, "sha256": "9f2c…", "path": "C:\\...\\attachments\\msg_xxx\\合同.pdf",
 "fetchedAt": "2026-11-05T01:20:00Z", "downloaded": true}
```

- `downloaded` 是「有一次成功下载」的布尔值（同时看 `fetchedAt` 和 `path`）；没下载时 `path` / `sha256` 为空串。
- `id` 不存在 → `NOT_FOUND`。

### `attachment.fetch`

参数：`{"id": "att_xxx", "maxBytes": 26214400}`

结果：

```json
{"id": "att_xxx", "path": "C:\\...\\attachments\\msg_xxx\\合同.pdf",
 "size": 48123, "sha256": "9f2c…", "fetchedAt": "2026-11-05T01:20:00Z"}
```

- **仅 IMAP**：POP3 账号返回 `BAD_REQUEST`（错误 message 带 `pop3`）。
- IMAP 用 `UID FETCH <uid> BODY.PEEK[<part_id>.MIME] BODY.PEEK[<part_id>]` 只取该 part，再用其 MIME 头解开 base64 / quoted-printable；**不拉整封邮件**。
- `maxBytes` 缺省 25 MiB，上限 100 MiB（超过按 100 MiB 处理；小于 1 → `BAD_REQUEST`）。元数据里的 `size` 或实际解码后的字节数超过 `maxBytes` → `BAD_REQUEST`，不落盘、不改记录。
- 落盘路径：`<data-dir>/attachments/<messageId>/<安全文件名>`。文件名先去掉路径分隔符和控制字符、清理 `.` / `..`、限制长度（保留扩展名），空名用 `attachment`；同名文件自动加 `-2` / `-3` 后缀；任何情况下路径都不能逃出 `attachments` 目录。
- 保存后计算 SHA-256 并写回 `local_path` / `sha256` / `fetched_at`；**重复 fetch 同一附件**直接返回已有文件（不重新联网、不改 `fetchedAt`）。
- 下载成功后可用 [`attachment.text`](#attachmenttext) 把内容读成纯文本交给 Agent。
- 失败：附件 / 邮件不存在 → `NOT_FOUND`；没有可用密码 → `CREDENTIAL_MISSING`；服务器拒绝、UIDVALIDITY 已变化、网络失败 → `IMAP_ERROR`。错误 message 不含密码。

### `attachment.backfill`

参数：`{"accountId": "acc_xxx", "folder": "INBOX", "limit": 50}`

结果：

```json
{"accountId": "acc_xxx", "folder": "INBOX",
 "scanned": 12, "updated": 10, "skipped": 2,
 "errors": [{"messageId": "msg_xxx", "reason": "FETCH 2812 returned no message body"}]}
```

- 找出 `attachments_synced = 0` 的邮件（v8 之前同步的旧邮件），重新拉**原始邮件**（不是附件本体）、解析 MIME 并写入附件元数据；成功的邮件置 `attachments_synced = 1`，所以重复调用时 `scanned = 0`（幂等）。
- `scanned = updated + skipped`：`scanned` 是本批考虑的邮件数，`updated` 是成功写入元数据的邮件数，`skipped` 是失败/跳过数。
- **逐封容错**：单封邮件失败（服务器上 UID 已不存在导致 `FETCH ... returned no message body`、POP3 已无此邮件、单封解析异常等）只计入 `skipped` 并继续处理其余邮件，**不中断整批**；失败邮件保持 `attachments_synced = 0`，下次 backfill 会自动重试。
- `errors` 最多返回 5 条，每条形如 `{"messageId": "msg_xxx", "reason": "..."}`；`reason` 不含密码。整批级别的连接 / 登录 / SELECT / UIDL 失败仍然返回 `IMAP_ERROR`。
- `folder` 可省略（该账号所有文件夹）；`limit` 缺省 50、上限 200（本次最多考虑多少封邮件）。
- IMAP / POP3 账号都支持；账号不存在 → `NOT_FOUND`；没有可用密码 → `CREDENTIAL_MISSING`。

### `contact.list`

参数：`{}`

结果：

```json
{"contacts": [{
  "id": "con_xxx", "name": "张三", "email": "zhang@example.com",
  "phone": "13800000000", "company": "示例公司", "title": "经理",
  "notes": "老客户", "createdAt": "2026-11-04T12:00:00Z",
  "updatedAt": "2026-11-04T12:00:00Z"
}]}
```

按 `name` 升序（同名的按 `id`）。通讯录**只存本地**，不同步到邮箱服务器。

### `contact.add`

参数：

```json
{"name": "张三", "email": "zhang@example.com", "phone": "13800000000",
 "company": "示例公司", "title": "经理", "notes": "老客户"}
```

结果：`{"id": "con_xxx"}`

- `name` 必填且不能是空串 / 全空白，否则 `BAD_REQUEST`；其余字段可省略，缺省是空串。
- 不校验邮箱格式（`email` 可以是空串或多个地址），也不去重。

### `contact.update`

参数：`{"id": "con_xxx", "email": "new@example.com", "title": "总监"}`

结果：`{"updated": true}`

- 只改传了的字段，其余保持原值；`updatedAt` 每次都会刷新。
- `id` 不存在 → `NOT_FOUND`；`name` 传了但为空 → `BAD_REQUEST`；字段类型不是字符串 → `BAD_REQUEST`。
- 未知字段忽略。

### `contact.remove`

参数：`{"id": "con_xxx"}` → 结果 `{"removed": true}`；`id` 不存在 → `NOT_FOUND`。

### `contactSession.get`

参数：`{"accountId": "acc_xxx", "email": "alice@example.com"}`（`accountId` 可省略）

结果（存在时）：

```json
{"sessionId": "sess_xxx", "workspaceId": "ws_xxx", "title": "Alice",
 "updatedAt": "2026-11-04T12:00:00Z"}
```

不存在时：`{"sessionId": ""}`（**不报错**）。

- `email` 统一 `strip().lower()` 后查询；空串 / 非字符串 → `BAD_REQUEST`。
- 省略 `accountId` 时按 email 跨账号查询，取 `updatedAt` 最新的那条；显式给 `accountId` 时只查该账号。
- 这是「邮箱地址 → DSH 会话」的持久化映射，DSH 重启后仍可复用同一会话；映射**只存本地**。

### `contactSession.set`

参数：

```json
{"accountId": "acc_xxx", "email": "Alice@Example.COM",
 "sessionId": "sess_xxx", "workspaceId": "ws_xxx", "title": "Alice"}
```

结果：`{"sessionId": "sess_xxx", "workspaceId": "ws_xxx", "title": "Alice",
"updatedAt": "2026-11-04T12:00:00Z"}`

- `accountId` / `email` / `sessionId` 必填；`email` 统一 `strip().lower()` 后存；空 email / 空 sessionId → `BAD_REQUEST`；账号不存在 → `NOT_FOUND`。
- 按 `(accountId, email)` **upsert**：同一组合永远只有一条记录，重复 set 会覆盖 `sessionId` 并刷新 `updatedAt`。
- `workspaceId` / `title` 可省略：**省略时保留旧值**，显式传空串则清空；类型不是字符串 → `BAD_REQUEST`。

### `contactSession.remove`

参数：`{"accountId": "acc_xxx", "email": "alice@example.com"}` → 结果 `{"removed": true}`

- 映射不存在也返回 `{"removed": true}`（幂等清理，不报错）。
- 删除账号时该账号的所有映射级联删除。

### `contactSession.list`

参数：`{"accountId": "acc_xxx"}`（可省略 = 所有账户）

结果：

```json
{"sessions": [{"email": "alice@example.com", "sessionId": "sess_xxx",
  "workspaceId": "ws_xxx", "title": "Alice",
  "updatedAt": "2026-11-04T12:00:00Z"}]}
```

按 `updatedAt` 倒序（同一时间按 email 升序）。只读本地表，不联网。

### `template.list`

参数：`{}`

结果：

```json
{"templates": [{
  "id": "tpl_xxx", "name": "报价", "subject": "报价单 - {{客户}}",
  "body": "您好，报价见附件。",
  "createdAt": "2026-11-04T12:00:00Z", "updatedAt": "2026-11-04T12:00:00Z"
}]}
```

按 `createdAt` 升序。模板是**纯本地数据**，不和任何邮箱同步；`{{客户}}` 之类的占位符原样保存，替换由调用方完成。

### `template.add`

参数：`{"name": "报价", "subject": "报价单 - {{客户}}", "body": "您好，报价见附件。"}`

结果：`{"id": "tpl_xxx"}`

- `name` 必填且不能为空串 / 全空白，否则 `BAD_REQUEST`；`subject` / `body` 可省略，缺省空串。

### `template.remove`

参数：`{"id": "tpl_xxx"}` → 结果 `{"removed": true}`；`id` 不存在 → `NOT_FOUND`（与 `account.remove` 一致）。

### `draft.save`

参数：

```json
{"draftId": "dft_xxx", "accountId": "acc_xxx", "to": "you@example.com",
 "cc": "", "subject": "季度报告", "body": "您好，附件是报告。",
 "bodyHtml": "<p>您好，附件是报告。</p>"}
```

结果：`{"id": "dft_xxx", "contentHash": "9f2c…", "status": "draft"}`

- 不带 `draftId` 新建（id 由核心层生成，`dft_` 前缀）；带 `draftId` 就地替换该草稿的 `accountId` / `to` / `cc` / `subject` / `body` / `bodyHtml`，`id` 不存在 → `NOT_FOUND`。
- `accountId` / `to` 必填；`accountId` 必须存在，否则 `NOT_FOUND`；`cc` / `subject` / `body` / `bodyHtml` 可省略，缺省空串；`bodyHtml` 非字符串 → `BAD_REQUEST`。
- 每次保存都重算 `contentHash` 和 `updatedAt`；`createdAt` 只在新建时写入。
- 已批准 / 已驳回 / 已发送的草稿被再次保存时，状态退回 `draft`。旧审批记录保持原状态，但绑定的是旧哈希，执行时必然 `HASH_MISMATCH`。
- `contentHash = sha256(to + "\n" + cc + "\n" + subject + "\n" + body + "\n" + bodyHtml)` 的小写十六进制；五个字段先统一换行（`\r\n`、`\r` → `\n`）再拼接，按 UTF-8 编码。除 `to` 在校验时去掉首尾空格外，字段内容不做 trim。**`bodyHtml` 参与哈希**，所以只改 HTML、不改纯文本时审批也会失效。

### `draft.get`

参数：`{"id": "dft_xxx"}`

结果：

```json
{"id": "dft_xxx", "accountId": "acc_xxx", "to": "you@example.com", "cc": "",
 "subject": "季度报告", "body": "您好，附件是报告。",
 "bodyHtml": "<p>您好，附件是报告。</p>", "contentHash": "9f2c…",
 "status": "draft", "createdAt": "2026-11-04T12:00:00Z", "updatedAt": "2026-11-04T12:00:00Z"}
```

`status` 取值 `draft` | `approved` | `rejected` | `sent`。不存在 → `NOT_FOUND`。

### `draft.list`

参数：`{"accountId": "acc_xxx"}`（可省略 = 全部账户）

结果：

```json
{"drafts": [{"id": "dft_xxx", "accountId": "acc_xxx", "to": "you@example.com",
  "subject": "季度报告", "bodyHtml": "<p>您好，附件是报告。</p>",
  "contentHash": "9f2c…", "status": "draft",
  "updatedAt": "2026-11-04T12:00:00Z"}]}
```

按 `updatedAt` 倒序（最近修改的在前）。列表**不含** `body`，但包含 `bodyHtml`；要完整纯文本正文请调 `draft.get`。

### `draft.remove`

参数：`{"id": "dft_xxx"}` → 结果 `{"removed": true}`；`id` 不存在 → `NOT_FOUND`。

草稿的审批记录随草稿级联删除；已经发生的发送记录（`mail_actions`）保留，作为审计日志。

### `approval.request`

参数：`{"draftId": "dft_xxx", "ttlMinutes": 1440}`

结果：

```json
{"id": "apr_xxx", "draftId": "dft_xxx", "contentHash": "9f2c…",
 "expiresAt": "2026-11-05T12:00:00Z"}
```

- 绑定草稿**当前**的 `contentHash`；`action` 固定 `send`，初始状态 `pending`。
- `ttlMinutes` 缺省 1440（一天），上限 525600（一年）；`0` 表示立即过期（`expiresAt == createdAt`）。
- 草稿不存在 → `NOT_FOUND`。同一草稿可以有多个待审批记录，核心层不去重。

### `approval.list`

参数：`{}`

结果：

```json
{"pending": [{"id": "apr_xxx", "draftId": "dft_xxx", "action": "send",
  "contentHash": "9f2c…", "status": "pending",
  "createdAt": "2026-11-04T12:00:00Z", "expiresAt": "2026-11-05T12:00:00Z",
  "decidedAt": "", "decidedVia": "", "decidedBy": ""}],
 "history": [ ...同样结构，status 为 approved / rejected... ]}
```

- `pending`：所有 `status = pending` 的记录，按 `createdAt` **升序**（队列顺序）。过期但未处理的仍是 `pending`，`expiresAt` 已过；对它们 `approve` / `reject` / `execute` 返回 `APPROVAL_EXPIRED`。
- `history`：已决定的记录（`approved` / `rejected`），按 `createdAt` **倒序**，最多 50 条。
- `decidedVia` / `decidedBy` 是 v6 审计字段：**pending 项为空串**；已决定项取 `approve` / `reject` 传入的值（未传也是空串，v5 老记录迁移后同样为空串）。
- 审批卡片要显示主题 / 收件人时，用 `draftId` 再调 `draft.get`（草稿已删则 `NOT_FOUND`）。

### `approval.approve` / `approval.reject`

参数：

```json
{"id": "apr_xxx", "decidedVia": "prompt", "decidedBy": "user"}
```

结果：`{"approved": true}` / `{"rejected": true}`

- `decidedVia` / `decidedBy` 可省略，缺省存空串（= 未记录来源）。
- `decidedVia` 仅允许 `""` | `"prompt"` | `"policy-never"` | `"api"`：用户弹窗批准、宿主策略（`policy=never`）自动放行、API 直接调用。
- `decidedBy` 仅允许 `""` | `"user"` | `"agent"`。
- 非法值（大小写不符、带空格、非字符串）→ `BAD_REQUEST`，**审批保持 pending**，不会消耗这次决定。
- 只接受 `status = pending` 的审批：不存在 → `APPROVAL_NOT_FOUND`；已过期（`now >= expiresAt`）→ `APPROVAL_EXPIRED`；已决定 → `BAD_REQUEST`（message 带当前状态，如 `approval is already approved`）。
- 通过 / 驳回后写 `decidedAt` 和两个审计字段，并把草稿状态改为 `approved` / `rejected`。审批自身状态此后保持 `approved`（发送成功后也不变）。

### `action.execute`

参数：`{"approvalId": "apr_xxx", "idempotencyKey": "apr_xxx"}`（`idempotencyKey` 可省略，缺省 = `approvalId`）

结果：

```json
{"sent": true, "messageId": "<20261104120005.123@b.com>", "executedAt": "2026-11-04T12:00:05Z"}
```

校验顺序（每一步对应一个错误码）：

1. 审批存在 → 否则 `APPROVAL_NOT_FOUND`
2. `status = approved` → 否则 `APPROVAL_NOT_APPROVED`（pending 未批准 / rejected 被驳回）
3. 未过期（`now < expiresAt`）→ 否则 `APPROVAL_EXPIRED`
4. 草稿当前 `contentHash` 等于审批绑定的哈希 → 否则 `HASH_MISMATCH`
5. 幂等键没有执行记录 → 否则 `ALREADY_EXECUTED`
6. 真正发信

发送与结果：

- 用草稿所属账号的 `smtpHost` / `smtpPort` / `smtpSecurity`（`ssl` → `SMTP_SSL`；`starttls` → `SMTP` + `STARTTLS`；`none` → `SMTP`），用 DPAPI 解出的密码 `login`，超时 20 秒，证书用 `ssl.create_default_context()`。
- `From` = 账号地址，`To` / `Cc` 取草稿，`Subject` 取草稿；`Message-ID` 由核心层生成并原样返回。
- **正文与签名（MIME）**：
  - **草稿带 `bodyHtml`（非空）时 HTML 优先**：直接用它作为 `text/html` part（不再从纯文本转义生成），`body` 作为 `text/plain` part（为空时用去标签后的 HTML 文本兜底）；**不再追加账户 `signature_html`**（客户端已把签名 HTML 放进 `bodyHtml`），也不做引用分隔行处理。此时仍解析 `bodyHtml` 里的 `src="cid:XXX"` 附加内嵌图片（规则同下）。
  - 草稿 `bodyHtml` 为空 → 按下面的签名逻辑发送。
  - 账户 `signatureHtml` 为空 → 与以前完全一致：单个 `text/plain`。正文原样。
  - 账户有签名 → `multipart/alternative`：`text/plain` + `text/html`。HTML 部分 = 纯文本正文按行转义、换行变 `<br>`，再接 `<br><br>` + 签名 HTML。
  - **纯文本部分**：客户端 composer 会在正文末尾显示签名的纯文本版。若正文末尾确实含有该文本（去标签后的签名文本匹配，忽略首尾空白/多余空行），先把这段从纯文本正文中去掉再发送；若正文里没有，纯文本保持原样。这样签名只以格式化 HTML 出现一次，不会既重复又丢格式。
  - **内嵌图片**：解析签名 HTML（草稿 `bodyHtml` 非空时解析 `bodyHtml`）里所有 `src="cid:XXX"`（大小写不敏感、单双引号均可），在本账户 `signature_images` 中按 cid 查图片。找到的图片作为内嵌 part（`Content-ID: <cid>`、`Content-Disposition: inline`）附加，MIME 结构变为根 `multipart/related`、**第一个子 part 是 `multipart/alternative`**（text + html），其后是各图片 part；HTML 里的 `cid:` 引用原样保留。找不到的 cid 忽略、不报错；无图片时仍按上面的 alternative / 纯文本结构发送。
  - **回复/转发（引用分隔行）**：正文中存在精确匹配的 `------------------ 原邮件 ------------------` 行（允许前后空白）时，HTML 部分改为「引用前正文（先去掉客户端插入的签名纯文本块）→ `<br><br>` → 签名 HTML → `<br><br>` → 引用正文」，即签名插在引用原文**之前**；`text/plain` 部分保持客户端原文不变（含分隔行与签名纯文本）。没有该分隔行时仍按上面的末尾追加逻辑。
- 成功：草稿 `status = sent`、审批保持 `approved`、写一条 `mail_actions(result = sent)`，返回上面三个字段。
- 失败（未配置 `smtpHost`、没有可用密码、DPAPI 解密失败、连接 / 认证 / 发信出错）：写一条 `mail_actions(result = failed, error = 原因)`，**草稿状态不变**，返回 `SMTP_ERROR`。`error` 和响应 message **绝不包含密码**。
- **幂等**：`idempotency_key` 在 `mail_actions` 里是 UNIQUE。首次执行记录写入后（无论 `sent` 还是 `failed`），同一个键再次 `execute` 一律返回 `ALREADY_EXECUTED`，绝不重发。发送失败后要重试，调用方需要提供**新的** `idempotencyKey`，并在界面上明确这是另一次发送尝试。

### `admin.backup`

参数：`{}`

结果：

```json
{"path": "C:\\...\\backups\\mail-20261105-001500.db", "size": 45056,
 "createdAt": "2026-11-05T00:15:00Z"}
```

- 用 SQLite 在线备份 API 把当前 `mail.db` 完整快照到 `<data-dir>/backups/`，文件名 `mail-YYYYMMDD-HHMMSS.db`（UTC，与 `createdAt` 一致）；同一秒内的第二次备份加 `-2` / `-3` 后缀，不覆盖已有文件。
- 先写临时文件、成功后原子重命名；失败不会留下半成品文件。
- 成功后按文件名时间只保留最近 10 个备份，更老的自动删除。
- 备份是完整可打开的 SQLite 库（含当时所有表和数据），可直接用于回滚。
- 失败返回 `INTERNAL`，message 说明原因（如磁盘只读、数据库被占用）；不包含密码或凭据内容。

### `admin.backups`

参数：`{}`

结果：

```json
{"backups": [{"path": "C:\\...\\backups\\mail-20261105-001500.db",
  "size": 45056, "createdAt": "2026-11-05T00:15:00Z"}]}
```

- 按 `createdAt` 倒序（新的在前）；没有备份目录或没有备份时返回空数组（不报错）。
- 只列出 `mail-*.db`，目录里的其它文件忽略。

### `admin.rebasePaths`

参数：`{"from": "C:\\old\\attachments", "to": "D:\\new\\attachments"}`

结果：`{"updated": 2}`

- 切换数据目录后，`attachments.local_path` 里仍保存旧绝对路径；本方法把这些记录重定位到新前缀，文件本身不做移动。
- 匹配规则：路径**等于** `from`，或以 `from` 加上路径分隔符（`\` 或 `/`）开头；因此 `C:\old` 不会误改 `C:\older\x`。`from` / `to` 末尾的分隔符会被容忍（去掉后再拼接）。
- `from` / `to` 必须是非空字符串，否则 `BAD_REQUEST`。
- 幂等：没有匹配记录时返回 `updated: 0`，重复调用不会再次改动。
- 只改 `local_path` 文本，不校验目标文件是否存在、不改数据库其它字段。

### `admin.cleanup`

参数：`{"olderThanDays": 30, "dryRun": false, "limit": 200}`

结果：

```json
{"candidates": 12, "cleaned": 7, "skippedNoSummary": 4, "skippedTodo": 1}
```

- **只清本地正文，绝不删唯一副本**：满足条件的历史邮件把 `body_text` / `body_html` 置空并写 `body_purged_at`；保留 `subject` / `from` / `date` / `snippet` / `thread_id` / `message_id` / `uid` / `uidvalidity`，附件文件与元数据完全不动。
- 候选条件：邮件 `date` **早于** `olderThanDays` 天前（默认 30，`<=` 不含当天）且尚未清理（`body_purged_at == ''`）。
- **必须有总结**：`summaries` 里没有该邮件的记录 → 计入 `skippedNoSummary`，不清理。
- **未处理完的不清**：`todo_state == 'pending'` → 计入 `skippedTodo`，不清理（同时无总结时按 `skippedNoSummary` 计）。
- `dryRun: true` 只统计、不写库，返回的计数与真实执行一致（`cleaned` 表示「会清多少」）。
- `limit` 缺省 200、上限 1000（小于 1 → `BAD_REQUEST`），按 `date` 升序处理最老的候选。
- 计数关系：`candidates = cleaned + skippedNoSummary + skippedTodo`。已清理过的邮件不再是候选，所以重复调用最终 `cleaned: 0`。
- 清理后正文不可从本地恢复（服务器上仍有原件；需要时重新同步会重新入库）。

### `calendar.*`（日历、CalDAV 双向同步与会议邀请，共 21 个方法）

所有日历密码均经 DPAPI 加密落库（或复用已有邮箱账户凭据），响应中**绝不**返回明文密码或密文，仅返回 `hasCredential` 布尔值。以下 6 个网络/阻塞方法归入 `CONCURRENT_METHODS` 线程池派发，不阻塞本地读取：`calendar.discover`、`calendar.sync`、`calendar.resolveConflict`、`calendar.invitesForMessage`、`calendar.rsvpDirect`、`calendar.sendInviteDirect`。

| 方法 | 参数要点 | 返回要点 / 说明 |
|---|---|---|
| `calendar.sources` | `{}` | `{sources, presets, pendingInvites}`；含内置 `local_default` 源、服务商预设与待处理会议邀请计数 |
| `calendar.sourceSave` | `name, kind(local\|caldav), caldavUrl, calendarHomeUrl, calendarUrl, username, password?, reuseAccountCredential?, accountId?, color, readOnly, enabled, id?, clearPassword?` | `{source}`；新增或更新日历源 |
| `calendar.sourceDelete` | `id` | `{deleted: true, id}`；内置 `local_default` 不可删 |
| `calendar.discover` | `caldavUrl, username?, password?, reuseAccountCredential?, accountId?, sourceId?` | `{ok: true, calendars: [{calendarUrl, calendarHomeUrl, name, color, ctag, readOnly}]}`；支持 `.well-known/caldav` 自动发现与 Basic/Digest 认证 |
| `calendar.sync` | `sourceId?, force?` | `{results: [...]}`；每个 CalDAV 源独立互斥锁，无锁 Push→Pull，遇 HTTP 412 落库 `conflict_remote_ical` 与 `sync_state='conflict'` |
| `calendar.resolveConflict` | `eventId, strategy(keep_local\|keep_remote)` | `{event, strategy}`；解决 CalDAV 412 同步冲突 |
| `calendar.list` | `start?, end?, sourceIds?, accountId?, query?, expandRecurring?, includeCancelled?` | `{events, count}`；默认按范围展开 `RRULE` 并应用 `EXDATE` / `RECURRENCE-ID` |
| `calendar.get` | `id` | `{event, sourceMessage}`；附带关联来源邮件摘要 |
| `calendar.save` | `title, startAt, endAt?, sourceId?, accountId?, id?, uid?, description?, location?, meetingUrl?, timezone?, allDay?, rrule?, exdates?, recurrenceId?, status?, busyStatus?, color?, organizerEmail?, organizerName?, attendees?, reminderMinutes?, sourceMessageId?` | `{event, conflicts}`；保存后自动计算冲突并标记 CalDAV `sync_state='dirty'` |
| `calendar.delete` | `id, scope(series\|occurrence)?, occurrenceStartAt?` | `{deleted, id, mode}`；重复日程支持仅删单次（追加 `EXDATE`）或整组删除；CalDAV 源软删除为 `pending_delete` 等待推送 |
| `calendar.conflicts` | `startAt, endAt, excludeEventId?, excludeUid?` | `{conflicts}`；检测与已有忙碌日程的时间重叠 |
| `calendar.freeBusy` | `start, end, durationMinutes?, workStartHour?, workEndHour?, timezone?, includeWeekends?, accountId?` | `{busy, freeSlots, timezone, durationMinutes}`；计算忙闲块与推荐空闲时段 |
| `calendar.importIcs` | `ics, sourceId?, accountId?` | `{imported, events}`；解析标准 `.ics` 批量导入 |
| `calendar.exportIcs` | `eventId? \| (sourceId?, start?, end?)` | `{filename, ics, count}`；导出单个日程或时间范围为 RFC 5545 `.ics` |
| `calendar.invitesForMessage` | `messageId, hydrate?` | `{invites}`；返回该邮件已解析的会议邀请，`hydrate=true` 时可对历史 IMAP 邮件按需补拉解析 |
| `calendar.importInvite` | `inviteId, sourceId?` | `{event, invite}`；仅将会议邀请导入本地日历（不发外信） |
| `calendar.prepareInviteDraft` | `eventId?, inviteId?, accountId?, method(REQUEST\|CANCEL\|REPLY), rsvpStatus?, comment?` | `{draft}`；**Agent 安全路径**：生成含 `calendarIcs`/`calendarMethod` 且纳入 `contentHash` 的待审批草稿，必须再经 `mail_send_draft` 审批发送 |
| `calendar.rsvpDirect` | `inviteId, status(accepted\|tentative\|declined), sendReply?, comment?, sourceId?` | `{event, invite, sent}`；**仅限人类 UI 直发**（路由校验 `X-DSH-Mail-UI: 1`），写 `direct-user-send` 审计 |
| `calendar.sendInviteDirect` | `eventId, accountId?, method(REQUEST\|CANCEL)?` | `{event, sent, recipients}`；**仅限人类 UI 直发**（路由校验 `X-DSH-Mail-UI: 1`），发 RFC 6047 `multipart/alternative` + `invite.ics` 并写 `direct-user-send` 审计 |
| `calendar.dueReminders` | `windowSeconds?, markFired?` | `{reminders}`；查询到达提醒窗口的日程并原子更新 `reminder_fired_for` 防重 |
| `calendar.snoozeReminder` | `eventId, minutes?` | `{eventId, snoozedUntil}`；推迟提醒指定分钟（默认 5 分钟） |

### `shutdown`

参数：`{}` → 结果 `{"ok": true}`，随后进程自行退出。

## 启动约定

- 父进程调用：`<python> -m mail_core --data-dir <绝对路径>`
- 工作目录：`mail-core/`（包所在目录的父目录）
- 环境变量：`MAIL_CORE_DATA_DIR` 可作为 `--data-dir` 的替代；两者都缺则用 `./data/mail`
- 子进程启动后**不主动输出**任何内容，等父进程发 `core.handshake`
- 数据库文件：`<data-dir>/mail.db`，首次启动自动建表
- **升级前自动备份**：启动时若 `mail.db` 已存在、非 0 字节，且 `PRAGMA user_version` 小于当前 `schemaVersion`，核心层会先把整库备份到 `<data-dir>/backups/`（命名与 `admin.backup` 相同），再执行迁移。备份失败时**拒绝启动**（退出码 1，stderr 写明原因），绝不带着未备份的库跑迁移。新建库（文件不存在或 0 字节）和已是最新 schema 的库不需要备份。

## 版本策略

- `protocol` 变化才需要双方同时升级；`version` 仅用于展示。
- 新增方法不做破坏性变更；删除或改签名的旧方法必须提升 `protocol`。
- 数据库 `schemaVersion` 独立于 `protocol`：v4 只**新增** `contacts`、`templates` 和 `messages_fts`（FTS5 external content 表 + 三个同步触发器），不改旧表；老库（v1~v3）启动时自动逐级迁移，v4 迁移会把已有 `messages` 全量重建进索引，不需要重新同步。
- v5 只**新增** `drafts`、`approvals`、`mail_actions` 三张表及其索引，不改旧表；老库（v1~v4）启动时自动迁移，账号 / 邮件 / 通讯录 / 模板全部保留。`drafts.account_id` 与 `approvals.draft_id` 带 `ON DELETE CASCADE`（删账号连带草稿、删草稿连带审批），`mail_actions` 故意不设外键，发送审计记录不随草稿删除而消失。
- v6 只给 `approvals` **新增** `decided_via`、`decided_by` 两列，默认空串，不改旧表结构、不丢旧数据；已有决定迁移后审计字段为空（v5 记录本来就没有来源信息，不回填猜测值）。迁移幂等，老库（v1~v5）启动时自动升级。
- v7 只给 `messages` **新增** `thread_id`、`in_reply_to`、`refs` 三列（`refs` 是 `References` 头；`references` 是 SQL 关键字，故列名缩短）以及两个线程索引，不改旧表结构、不删旧邮件；迁移后对 `thread_id = ''` 的旧行按线程规则回填一次（幂等，重复迁移不再改动已回填的行）。老库（v1~v6）启动时先自动备份再逐级升级。新增字段都可空串，旧插件忽略 `threadId` 即可继续工作。
- v8 只**新增** `attachments` 表（`message_id` 外键指向 `messages.id`，`ON DELETE CASCADE`）和 `messages.attachments_synced` 标记列（旧邮件默认 0，表示附件元数据尚未提取），不改旧表结构、不删旧邮件、不在库里存附件内容。旧邮件用 `attachment.backfill` 补；新同步邮件在同一事务内写入附件行。老库（v1~v7）启动时先自动备份再升级；附件文件只落在 `<data-dir>/attachments/`。
- v9 只**新增**：`messages.todo_state` / `messages.todo_updated_at` 两列、`accounts.todo_baseline_done` 标记列、`summaries` 表及其三个索引（另加 `messages(todo_state, date)` 列表索引）。旧数据 `todo_state` 为空串（不会被当成待办），`todo_baseline_done=0`（下一轮普通 INBOX 同步成为基线）；`summaries.message_id` 外键指向 `messages.id`，邮件删除时总结级联删除。老库（v1~v8）启动时先自动备份再升级；迁移幂等。
- v10 只**新增** `contact_sessions` 表（邮箱地址 ↔ DSH 会话映射）与 `idx_contact_sessions_email` 索引：`(account_id, email)` 唯一，`account_id` 外键 `ON DELETE CASCADE`（删账号连带清映射），`email` 由核心层统一小写；不改旧表、不丢旧数据。老库（v1~v9）启动时先自动备份再升级；迁移幂等。
- v11 只给 `attachments` **新增** `dismissed_at` 一列（默认空串，表示尚未标记为已处理），不改旧表结构、不丢旧数据、不删附件文件；`attachment.list` 的 `pendingOnly` 语义随之变为「未 dismiss + 属于 INBOX」（下载状态不影响待办，下载完仍需用户 dismiss 才消失）。老库（v1~v10）启动时先自动备份再升级；迁移用列检查保证幂等。
- v12 只给 `messages` **新增** `body_purged_at` 一列（默认空串），记录 `admin.cleanup` 清理本地正文的时间；不改旧表结构、不删旧数据、不动附件行。老库（v1~v11）启动时先自动备份再升级；迁移用列检查保证幂等。
- v13 只给 `accounts` **新增** `signature_html` 一列（默认空串，表示没有签名），不改旧表结构、不丢旧数据；空串时发送保持原来的纯文本行为。老库（v1~v12）启动时先自动备份再升级；迁移用列检查保证幂等。
- v14 **新增** `signature_images` 表（签名内嵌图片的本地元数据；`account_id` 外键 `ON DELETE CASCADE`，`(account_id, sha256)` 唯一用于去重）与账号索引；图片文件只落在 `<data-dir>/signature-images/`，库里不存二进制。不改旧表结构、不丢旧数据。老库（v1~v13）启动时先自动备份再升级；建表用 `IF NOT EXISTS`，迁移幂等。
- v15 只给 `drafts` **新增** `body_html` 一列（默认空串，表示没有富文本 HTML，发送按旧逻辑）；不改旧表结构、不丢旧数据。`contentHash` 从此包含 `bodyHtml`，旧审批绑定的哈希仍按旧值比较（内容未变则不受影响；改了 HTML 会正确地 `HASH_MISMATCH`）。老库（v1~v14）启动时先自动备份再升级；迁移用列检查保证幂等。
- v16–v18 依次新增知识库自定义目录（`kb_folders` / `kb_folder_items`）、联系人分组与黑名单（`contact_groups` / `blocked_senders`）、草稿附件元数据支持；均向后兼容、迁移幂等。
- v19 **新增** `calendar_sources`（自动种子默认 `local_default` 源）、`calendar_events`（含 RRULE / EXDATE / ETag / 412 冲突暂存 / 提醒状态机 / `source_message_id`）、`message_invites`（邮件 `.ics` 邀请与 RSVP 状态）三张表，并为 `drafts` 新增 `calendar_ics` 与 `calendar_method` 两列（为空时 `contentHash` 与旧版完全一致，非空时纳入审批哈希绑定）。老库（v1~v18）启动时先自动备份再逐级迁移，幂等无损。
