/**
 * dsh-mail-plugin — Host 入口编排
 *
 * 职责：
 *   1. 用 ctx.subprocess 拉起并托管 Python Mail Core（stdio JSON-RPC，见 docs/IPC_PROTOCOL.md）
 *   2. 注册 Agent 邮件工具（lib/host/tools.js）
 *   3. 注册本机 HTTP 通道 /api/dsh-mail/* 与 SSE 事件流（lib/host/routes.js）
 *   4. 可选挂载 DSH Schedule 新邮件自动总结 Source（lib/auto-triage.js）
 *
 * 账号与密码只经 HTTP 写入（用户操作），**不提供接收口令的 Agent 工具**；
 * 密码在 Core 侧用 Windows DPAPI 加密后落库，插件进程不保存。
 *
 * 发送安全模型（计划书 §10.1）：
 * 只有 Agent 工具 `mail_send_draft` 能真正发信，而且必须先经过宿主的用户审批
 * （`ctx.approval.request`，答复方是 DSH 界面的真人）。
 * 本机 HTTP 路由**不提供**批准/执行入口，否则 Agent 用命令行即可自我批准。
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createAutoTriageSource } from './auto-triage.js'
import { createCoreClient } from './core-client.js'
import { registerMailRoutes } from './host/routes.js'
import { createSyncHelpers } from './host/sync.js'
import { registerMailTools } from './host/tools.js'
import {
  DEFAULT_CORE_DIR,
  DEFAULT_DATA_DIR,
  PLUGIN_VERSION,
  REBASE_MARKER,
  decorateApprovals,
  pickConfigured,
  resolvePython,
  syncIntervalMs,
} from './host/utils.js'

export { Config } from './config.js'

export const name = 'dsh-email-plugin'

/** 硬依赖：缺任何一个就不会激活，避免半死状态。 */
export const inject = ['tools', 'webServer', 'timer', 'subprocess', 'configEditor', 'approval']

export function apply(ctx, config) {
  const log = (line) => ctx.logger?.info?.(`[${name}] ${line}`)
  const startedAt = new Date().toISOString()
  const coreDir = pickConfigured(config?.coreDir, DEFAULT_CORE_DIR)
  const dataDir = pickConfigured(config?.dataDir, DEFAULT_DATA_DIR)
  const python = resolvePython(config)

  // ctx.subprocess 要求显式 stdio；stdio 三个流都要 pipe，协议走 stdin/stdout
  // 注意：Windows 进程会长期锁住自身 cwd 目录（导致 DSH 装/更新插件时触发 os error 32），
  // 因此 cwd 必须设在 node_modules 之外的 dataDir，通过 PYTHONPATH 导入 coreDir 且禁用 .pyc 写入。
  const spawnCore = (spec) => {
    if (!existsSync(coreDir)) {
      throw new Error(`mail core directory does not exist: ${coreDir}`)
    }
    if (spec?.cwd && !existsSync(spec.cwd)) {
      mkdirSync(spec.cwd, { recursive: true })
    }
    return ctx.subprocess.spawn({
      ...spec,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 5000,
    })
  }

  /** Core 主动推送的事件（当前只有 IDLE 收到新邮件）。 */
  let lastCoreEvent = null
  let lastCoreEventAt = ''
  /** 已连接的前端 SSE 客户端。 */
  const sseClients = new Set()
  /** 可选自动总结 Source（在 callCore 就绪后初始化）。 */
  let autoTriage = null

  /** 向所有已连接界面广播一条 SSE 事件；写失败的连接直接摘掉。 */
  function broadcastSse(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload ?? {})}\n\n`
    for (const res of [...sseClients]) {
      try {
        res.write(frame)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  // 仅传入必需增量环境变量，保留 ctx.subprocess 的 scrubbedParentEnv 凭据清洗边界
  const coreOptions = () => ({
    spawn: spawnCore,
    argv: [python, '-B', '-m', 'mail_core', '--data-dir', dataDir],
    cwd: dataDir,
    env: {
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPATH: coreDir,
      MAIL_CORE_DATA_DIR: dataDir,
    },
    log,
    onEvent(event) {
      lastCoreEvent = event
      lastCoreEventAt = new Date().toISOString()
      if (event.event === 'mail.new') {
        log(`idle: new mail on ${event.accountId} (stored=${event.stored ?? 0})`)
        broadcastSse('mail', event)
        autoTriage?.onNewMail(event)
      }
    },
  })

  let core = createCoreClient(coreOptions())

  let ready = false
  let readyError = null

  /** 启动时如果发现切库标记，把附件路径前缀改到当前数据目录。 */
  async function applyPendingRebase() {
    try {
      const marker = join(dataDir, REBASE_MARKER)
      if (!existsSync(marker)) return
      const from = readFileSync(marker, 'utf8').trim()
      if (!from || from === dataDir) {
        unlinkSync(marker)
        return
      }
      const result = await core.request('admin.rebasePaths', { from, to: dataDir })
      unlinkSync(marker)
      log(`rebase: ${result?.updated ?? 0} attachment path(s) moved from ${from}`)
    } catch (error) {
      log(`rebase skipped: ${error?.message ?? error}`)
    }
  }

  async function ensureCore() {
    if (ready) return
    if (core.state === 'failed') {
      // 失败后允许一次重试：先停掉残留句柄再拉起
      await core.stop()
      core = createCoreClient(coreOptions())
    }
    await core.handshake()
    ready = true
    readyError = null
    // 切过数据库目录的话，把附件路径前缀改到新目录
    await applyPendingRebase()
    // IMAP 账号走 IDLE 实时推送；POP3 没有 IDLE，靠心跳轮询
    try {
      await core.request('idle.start', {})
    } catch (error) {
      log(`idle.start skipped: ${error?.message ?? error}`)
    }
  }

  /** 统一把 Core 调用包成 { available, value | reason }，工具和路由共用；AbortError 原样抛出供 DSH 记录 TOOL_ABORTED。 */
  async function callCore(method, params, options) {
    if (options?.signal?.aborted) {
      const abortError = new Error(typeof options.signal.reason === 'string' ? options.signal.reason : `${method} aborted`)
      abortError.name = 'AbortError'
      abortError.code = 'ABORTED'
      throw abortError
    }
    try {
      await ensureCore()
      return { available: true, value: await core.request(method, params, options) }
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'ABORTED') throw error
      ready = core.state === 'ready'
      readyError = { code: error?.code ?? 'INTERNAL', message: error?.message ?? String(error) }
      return { available: false, reason: readyError }
    }
  }

  /** 界面当前上下文（客户端上报），让 Agent 知道用户正在看哪封邮件。 */
  let uiState = { messageId: '', accountId: '', folder: '', tab: '', updatedAt: '' }
  const getUiState = () => uiState
  const setUiState = (next) => {
    uiState = next
    return { ...uiState }
  }

  /** 按 DSH Session 维护的当前邮件/联系人动态上下文（供原生嵌入式输入框自动注入 systemPrompt.context）。 */
  const MAX_SESSION_CONTEXTS = 100
  const sessionContexts = new Map()
  const clampText = (value, maxLen) => {
    if (typeof value !== 'string') return ''
    const trimmed = value.trim()
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed
  }
  const setSessionContext = (payload) => {
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (!sessionId) return { sessionId: '', active: false }
    if (payload?.clear === true) {
      sessionContexts.delete(sessionId)
      return { sessionId, active: false }
    }
    const rawKind = typeof payload?.kind === 'string' ? payload.kind.trim() : ''
    const kind = ['contact', 'knowledge', 'template', 'calendar'].includes(rawKind) ? rawKind : 'message'
    const rawFolderRole = typeof payload?.folderRole === 'string' ? payload.folderRole.trim().toLowerCase() : ''
    const folderRole = ['inbox', 'sent', 'drafts'].includes(rawFolderRole) ? rawFolderRole : ''
    const kbItems = Array.isArray(payload?.kbItems)
      ? payload.kbItems.slice(0, 30).map((item) => ({
          kind: item?.kind === 'summary' ? 'summary' : 'attachment',
          id: clampText(item?.id, 200),
          name: clampText(item?.name, 260),
          path: clampText(item?.path, 500),
          mime: clampText(item?.mime, 120),
          size: Number(item?.size) || 0,
          summary: clampText(item?.summary, 1200),
        }))
      : []
    const entry = {
      sessionId,
      kind,
      folderRole,
      messageId: clampText(payload?.messageId, 200),
      accountId: clampText(payload?.accountId, 200),
      subject: clampText(payload?.subject, 500),
      fromAddr: clampText(payload?.fromAddr, 300),
      toAddr: clampText(payload?.toAddr, 500),
      date: clampText(payload?.date, 100),
      contactEmail: clampText(payload?.contactEmail, 300),
      contactName: clampText(payload?.contactName, 200),
      contactGroup: clampText(payload?.contactGroup, 120),
      isNew: payload?.isNew === true,
      templateId: clampText(payload?.templateId, 200),
      templateName: clampText(payload?.templateName, 200),
      templateSubject: clampText(payload?.templateSubject, 500),
      templateBody: clampText(payload?.templateBody, 3000),
      calendarView: clampText(payload?.calendarView, 40),
      rangeStart: clampText(payload?.rangeStart, 60),
      rangeEnd: clampText(payload?.rangeEnd, 60),
      selectedEventId: clampText(payload?.selectedEventId, 200),
      selectedEventTitle: clampText(payload?.selectedEventTitle, 300),
      selectedEventTime: clampText(payload?.selectedEventTime, 120),
      selectedEventLocation: clampText(payload?.selectedEventLocation, 300),
      selectedEventAttendees: clampText(payload?.selectedEventAttendees, 800),
      todayAgenda: clampText(payload?.todayAgenda, 2400),
      kbItems,
      snippet: clampText(payload?.snippet, 3000),
      updatedAt: new Date().toISOString(),
    }
    sessionContexts.delete(sessionId)
    sessionContexts.set(sessionId, entry)
    while (sessionContexts.size > MAX_SESSION_CONTEXTS) {
      const oldest = sessionContexts.keys().next().value
      if (oldest === undefined) break
      sessionContexts.delete(oldest)
    }
    return { sessionId, active: true, kind, folderRole, updatedAt: entry.updatedAt }
  }
  const toolMode = config?.toolMode === 'full' ? 'full' : 'compact'
  const toolRef = (action) => (toolMode === 'full' ? `\`mail_${action}\`` : `\`mail_call({ action: "${action}", ... })\``)

  const formatSessionMailContext = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return ''
    const entry = sessionContexts.get(sessionId)
    if (!entry) return ''
    const compactTip = toolMode === 'compact' ? ' (call `mail_help` if you need exact parameter schemas)' : ''
    if (entry.kind === 'calendar') {
      const lines = [
        '[DSH Mail Active Calendar Context]',
        'The user is collaborating with you inside the DSH Mail Calendar workspace:',
      ]
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      if (entry.calendarView) lines.push(`- activeView: ${entry.calendarView}`)
      if (entry.rangeStart || entry.rangeEnd) lines.push(`- visibleRange: ${entry.rangeStart || '?'} .. ${entry.rangeEnd || '?'}`)
      if (entry.selectedEventId) {
        lines.push(`- selectedEventId: ${entry.selectedEventId}`)
        if (entry.selectedEventTitle) lines.push(`- selectedEventTitle: ${entry.selectedEventTitle}`)
        if (entry.selectedEventTime) lines.push(`- selectedEventTime: ${entry.selectedEventTime}`)
        if (entry.selectedEventLocation) lines.push(`- selectedEventLocation: ${entry.selectedEventLocation}`)
        if (entry.selectedEventAttendees) lines.push(`- selectedEventAttendees: ${entry.selectedEventAttendees}`)
      }
      if (entry.todayAgenda) lines.push('', 'Current / visible schedule summary:', entry.todayAgenda)
      if (entry.snippet) lines.push('', 'Selected event notes:', entry.snippet)
      lines.push(
        '',
        `Use ${toolRef('calendar_list')}, ${toolRef('calendar_get')}, ${toolRef('calendar_save')}, ${toolRef('calendar_delete')}, ${toolRef('calendar_freebusy')}, or ${toolRef('calendar_from_email')} to inspect schedules, check availability/conflicts, and manage events${compactTip}.`,
        `SECURITY RULE: Creating/editing local or personal CalDAV events does not require send approval, but sending an external .ics invitation or RSVP email to attendees MUST go through ${toolRef('calendar_prepare_invite_draft')} followed by standalone \`mail_send_draft\` (which always asks the user for approval).`,
      )
      return lines.join('\n')
    }
    if (entry.kind === 'knowledge') {
      const lines = [
        '[DSH Mail Active Knowledge Base Context]',
        'The user is collaborating with you inside the DSH Mail Knowledge Base on the following selected files / summaries:',
      ]
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      for (const item of entry.kbItems || []) {
        if (item.kind === 'summary') {
          lines.push(`- [AI Summary] ${item.name || item.id} (summaryId: ${item.id})`)
          if (item.summary) lines.push(`  summary: ${item.summary}`)
        } else {
          const meta = [item.mime, item.size ? `${item.size} bytes` : ''].filter(Boolean).join(', ')
          lines.push(
            `- [File] ${item.name || item.id} (attachmentId: ${item.id}${meta ? `; ${meta}` : ''}${item.path ? `; path: ${item.path}` : ''})`,
          )
        }
      }
      if (entry.snippet) lines.push('', 'Notes:', entry.snippet)
      lines.push(
        '',
        `Inspect the selected files directly (via their file paths or ${toolRef('attachment_text')} with \`attachmentId\`) and help the user summarize, compare, draft reports/emails, or recommend organization${compactTip}.`,
      )
      return lines.join('\n')
    }
    if (entry.kind === 'template') {
      const lines = [
        '[DSH Mail Active Template Context]',
        'The user is collaborating with you inside the DSH Mail Templates workspace:',
      ]
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      if (entry.templateId) lines.push(`- templateId: ${entry.templateId}`)
      if (entry.templateName) lines.push(`- templateName: ${entry.templateName}`)
      if (entry.templateSubject) lines.push(`- templateSubject: ${entry.templateSubject}`)
      if (entry.templateBody) lines.push('', 'Current template body:', entry.templateBody)
      lines.push(
        '',
        `You can inspect existing templates with ${toolRef('templates')}, create or update templates with ${toolRef('template_save')}, delete with ${toolRef('template_delete')}, export templates to the mail workspace with ${toolRef('template_export')}, or send an email from a template via ${toolRef('draft_save')} + \`mail_send_draft\` (which always asks the user for approval)${compactTip}.`,
      )
      return lines.join('\n')
    }
    if (entry.kind === 'contact') {
      if (entry.isNew) {
        const lines = [
          '[DSH Mail New Contact Creation Context]',
          'The user is on the "New Contact" page in DSH Mail and may drag/drop a business card image, screenshot, vCard, or paste text containing contact details.',
        ]
        if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
        lines.push(
          '',
          'When the user provides a business card, image, or contact text:',
          '1. Extract name, email, phone, company, title, and notes accurately.',
          `2. Call ${toolRef('contact_save')} to create the contact immediately${compactTip}.`,
          `3. CRITICAL CATEGORY RULE: Unless the user explicitly specifies a contact category in their request, you MUST omit \`groupId\` and \`groupName\` so the contact is fixedly saved to Uncategorized ("未分类"). Never guess a category. If the user explicitly names a category, call ${toolRef('contact_groups')} first to match it.`,
        )
        return lines.join('\n')
      }
      const lines = [
        '[DSH Mail Active Contact Context]',
        'The user is collaborating with you inside the DSH Mail workspace about the following contact:',
      ]
      if (entry.contactName) lines.push(`- name: ${entry.contactName}`)
      if (entry.contactEmail) lines.push(`- email: ${entry.contactEmail}`)
      if (entry.contactGroup) lines.push(`- group: ${entry.contactGroup}`)
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      if (entry.snippet) lines.push('', 'Details:', entry.snippet)
      lines.push(
        '',
        `When the user refers to "this contact" or asks about history, drafting an email, updating details, or follow-ups, use this contact directly and call ${toolRef('search')}, ${toolRef('messages')}, or ${toolRef('contact_save')} as needed${compactTip}.`,
      )
      return lines.join('\n')
    }
    if (entry.folderRole === 'sent') {
      const lines = [
        '[DSH Mail Active Sent Email Context]',
        'The user is viewing an email THEY ALREADY SENT (in the Sent folder) and collaborating with you in DSH Mail. Note that `to` is the recipient/counterparty and `from` is the user:',
      ]
      if (entry.messageId) lines.push(`- messageId: ${entry.messageId}`)
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      if (entry.subject) lines.push(`- subject: ${entry.subject}`)
      if (entry.fromAddr) lines.push(`- from (user): ${entry.fromAddr}`)
      if (entry.toAddr) lines.push(`- to (recipient): ${entry.toAddr}`)
      if (entry.date) lines.push(`- sentAt: ${entry.date}`)
      if (entry.snippet) lines.push('', 'Excerpt:', entry.snippet)
      lines.push(
        '',
        `Help the user check whether the recipient has replied (via ${toolRef('triage_context')} / ${toolRef('thread')} / ${toolRef('search')}), draft a polite follow-up, audit commitments & dates made in this sent message, review sent attachments, or save reusable patterns as a template via ${toolRef('template_save')}${compactTip}.`,
      )
      return lines.join('\n')
    }
    if (entry.folderRole === 'drafts') {
      const lines = [
        '[DSH Mail Active Draft Email Context]',
        'The user is reviewing an UNSENT DRAFT (in the Drafts folder) and collaborating with you in DSH Mail. Note that `to` is the intended recipient and this email has NOT been sent yet:',
      ]
      if (entry.messageId) lines.push(`- messageId: ${entry.messageId}`)
      if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
      if (entry.subject) lines.push(`- subject: ${entry.subject}`)
      if (entry.fromAddr) lines.push(`- from (user): ${entry.fromAddr}`)
      if (entry.toAddr) lines.push(`- to (intended recipient): ${entry.toAddr}`)
      if (entry.date) lines.push(`- savedAt: ${entry.date}`)
      if (entry.snippet) lines.push('', 'Draft excerpt:', entry.snippet)
      lines.push(
        '',
        `Help the user polish wording/tone, run a pre-send check against earlier messages in the thread (via ${toolRef('triage_context')} / ${toolRef('search')}), complete unfinished sections, translate, or check consistency with attachments. You can save an updated draft via ${toolRef('draft_save')} (and only send via \`mail_send_draft\`, which always asks the user for approval)${compactTip}.`,
      )
      return lines.join('\n')
    }
    const lines = [
      '[DSH Mail Active Email Context]',
      'The user is viewing and collaborating with you inside the DSH Mail workspace on the following email:',
    ]
    if (entry.messageId) lines.push(`- messageId: ${entry.messageId}`)
    if (entry.accountId) lines.push(`- accountId: ${entry.accountId}`)
    if (entry.subject) lines.push(`- subject: ${entry.subject}`)
    if (entry.fromAddr) lines.push(`- from: ${entry.fromAddr}`)
    if (entry.toAddr) lines.push(`- to: ${entry.toAddr}`)
    if (entry.date) lines.push(`- date: ${entry.date}`)
    if (entry.snippet) lines.push('', 'Excerpt:', entry.snippet)
    lines.push(
      '',
      `When the user refers to "this email" or asks to summarize, draft a reply, or extract action items, use this email directly. For full body, thread history, or attachments, call ${toolRef('triage_context')} or ${toolRef('message')} with the \`messageId\` above${compactTip}.`,
    )
    return lines.join('\n')
  }

  const syncHelpers = createSyncHelpers({
    getCore: () => core,
    ensureCore,
    isReady: () => ready,
    log,
  })

  autoTriage = createAutoTriageSource({ ctx, config, callCore, log })

  /** 邮件工作区根目录与各邮箱账户独立 DSH 工作区 ID 映射（内存即时同步，无需等待配置重载）。 */
  let activeMailWorkspace = typeof config?.mailWorkspace === 'string' ? config.mailWorkspace.trim() : ''
  let activeMailWorkspaceId = typeof config?.mailWorkspaceId === 'string' ? config.mailWorkspaceId.trim() : ''
  let activeAccountWorkspaces = {}
  if (config?.accountWorkspaces && typeof config.accountWorkspaces === 'object' && !Array.isArray(config.accountWorkspaces)) {
    for (const [accId, wsId] of Object.entries(config.accountWorkspaces)) {
      if (typeof accId === 'string' && accId.trim() && typeof wsId === 'string' && wsId.trim()) {
        activeAccountWorkspaces[accId.trim()] = wsId.trim()
      }
    }
  }

  /** 邮件专用工作区根目录（默认 <dataDir>/workspace）。 */
  function mailWorkspacePath() {
    return activeMailWorkspace || join(dataDir, 'workspace')
  }

  /** 已创建的邮件根工作区 id（兼容兜底）。 */
  function mailWorkspaceId() {
    return activeMailWorkspaceId
  }

  function accountWorkspacesConfig() {
    return { ...activeAccountWorkspaces }
  }

  function setMailWorkspaceConfig({ path, workspaceId, resetAccounts = false } = {}) {
    if (typeof path === 'string' && path.trim()) activeMailWorkspace = path.trim()
    if (typeof workspaceId === 'string') activeMailWorkspaceId = workspaceId.trim()
    if (resetAccounts) activeAccountWorkspaces = {}
    return {
      path: mailWorkspacePath(),
      workspaceId: activeMailWorkspaceId,
      accountWorkspaces: { ...activeAccountWorkspaces },
    }
  }

  function setAccountWorkspaceId(accountId, workspaceId) {
    const id = typeof accountId === 'string' ? accountId.trim() : ''
    const ws = typeof workspaceId === 'string' ? workspaceId.trim() : ''
    if (!id) return { ...activeAccountWorkspaces }
    if (ws) activeAccountWorkspaces[id] = ws
    else delete activeAccountWorkspaces[id]
    return { ...activeAccountWorkspaces }
  }

  const normalizeDefaultModel = (source) => {
    const provider = typeof source?.provider === 'string' ? source.provider.trim() : ''
    const model = typeof source?.model === 'string' ? source.model.trim() : ''
    const reasoningEffort = typeof source?.reasoningEffort === 'string' ? source.reasoningEffort.trim() : ''
    if (!provider || !model) {
      return { provider: '', model: '', reasoningEffort: '' }
    }
    return { provider, model, reasoningEffort }
  }

  /** 邮件 AI 协作默认模型（留空表示跟随 DSH 全局默认模型）；写入后立刻更新内存快照，无需等待重载。 */
  let activeDefaultModel = normalizeDefaultModel({
    provider: config?.defaultModelProvider,
    model: config?.defaultModelId,
    reasoningEffort: config?.defaultModelReasoningEffort,
  })
  const defaultModelConfig = () => ({ ...activeDefaultModel })
  const setDefaultModelConfig = (next) => {
    activeDefaultModel = normalizeDefaultModel(next)
    return { ...activeDefaultModel }
  }

  /** 找到本插件在 Loader 里的配置行（DSH 0.2.3 Entry.options.id / options.name），用于写回 profile 配置。 */
  function findConfigEntry() {
    try {
      const entries = ctx.configEditor.entries()
      return (
        entries.find((entry) => {
          const opts = entry?.options
          const label = `${opts?.id ?? ''} ${opts?.name ?? ''}`
          return label.includes('dsh-email-plugin') || label.includes('dsh-mail-plugin')
        }) || null
      )
    } catch {
      return null
    }
  }

  /**
   * 宿主审批策略（DSH 0.2.3）：
   * - 'ask'：委托 UI 应答者弹窗给真人；
   * - 'never'：DSH 确定性拒绝（返回 rejected），无人工确认。
   * 优先读取会话级覆盖（ctx.approval.overrideOf），否则读取 approval 插件行配置。
   */
  function approvalPolicy(agent) {
    try {
      if (agent?.session && typeof ctx.approval?.overrideOf === 'function') {
        const override = ctx.approval.overrideOf(agent.session)
        if (override === 'never' || override === 'ask') return override
      }
      const entry = ctx.configEditor.entries().find((candidate) => {
        const opts = candidate?.options
        const label = `${opts?.id ?? ''} ${opts?.name ?? ''}`
        return label.includes('dsh-user-approval') || /(^|\s)approval(\s|$)/.test(label)
      })
      if (!entry) return 'ask'
      const entryConfig = entry.options?.config ?? {}
      return entryConfig.policy === 'never' ? 'never' : 'ask'
    } catch {
      return 'ask'
    }
  }

  const normalizeCalendarConfig = (source) => {
    const rawMs = Number(source?.caldavSyncIntervalMs)
    const caldavSyncIntervalMs =
      Number.isFinite(rawMs) && rawMs === 0
        ? 0
        : Number.isFinite(rawMs) && rawMs > 0
          ? Math.max(60_000, Math.floor(rawMs))
          : 300_000
    return {
      caldavSyncIntervalMs,
      remindersEnabled: source?.calendarRemindersEnabled !== false && source?.remindersEnabled !== false,
      desktopNotifications: source?.calendarDesktopNotifications === true || source?.desktopNotifications === true,
    }
  }

  let activeCalendarConfig = normalizeCalendarConfig(config)
  const calendarConfig = () => ({ ...activeCalendarConfig })
  const setCalendarConfig = (next) => {
    activeCalendarConfig = normalizeCalendarConfig({ ...activeCalendarConfig, ...(next || {}) })
    return { ...activeCalendarConfig }
  }

  async function snapshot({ signal } = {}) {
    const opts = signal ? { signal } : undefined
    const coreStatus = core.status()
    const accounts = ready ? await callCore('account.list', undefined, opts) : { available: false, reason: readyError }
    const sync = ready ? await callCore('sync.status', undefined, opts) : { available: false, reason: readyError }
    const approvals = ready ? await callCore('approval.list', undefined, opts) : { available: false, reason: readyError }
    const drafts = ready ? await callCore('draft.list', {}, opts) : { available: false, reason: readyError }
    const attachments = ready ? await callCore('attachment.list', { pendingOnly: true }, opts) : { available: false, reason: readyError }
    const todos = ready ? await callCore('todo.list', { state: 'pending', limit: 100 }, opts) : { available: false, reason: readyError }
    const calSources = ready ? await callCore('calendar.sources', {}, opts) : { available: false, reason: readyError }
    const counters = (sync.available && sync.value?.counters) || {
      accounts: 0,
      messages: 0,
      unread: 0,
      drafts: 0,
      pendingApprovals: 0,
      pendingAi: 0,
    }
    if (approvals.available && approvals.value?.pending) {
      counters.pendingApprovals = approvals.value.pending.length
    }
    return {
      plugin: name,
      version: PLUGIN_VERSION,
      phase: PLUGIN_VERSION,
      startedAt,
      syncIntervalMs: syncIntervalMs(config),
      core: {
        state: coreStatus.state,
        python,
        coreDir,
        dataDir,
        version: coreStatus.info?.version ?? '',
        schemaVersion: coreStatus.info?.schemaVersion ?? 0,
        dbPath: coreStatus.info?.dbPath ?? '',
        error: coreStatus.lastError,
      },
      accounts: (accounts.available && accounts.value?.accounts) || [],
      accountsError: accounts.available ? null : accounts.reason,
      foldersByAccount: (sync.available && sync.value?.foldersByAccount) || {},
      approvals: {
        pending: decorateApprovals(approvals.available ? approvals.value?.pending : [], drafts),
        history: decorateApprovals(approvals.available ? approvals.value?.history : [], drafts),
      },
      counters,
      attachments: {
        pending: (attachments.available && attachments.value?.attachments) || [],
      },
      todos: {
        pending: (todos.available && todos.value?.todos) || [],
      },
      calendar: {
        sources: (calSources.available && calSources.value?.sources) || [],
        presets: (calSources.available && calSources.value?.presets) || [],
        pendingInvites: (calSources.available && Number(calSources.value?.pendingInvites)) || 0,
        config: calendarConfig(),
      },
      lastSyncAt: (sync.available && sync.value?.lastSyncAt) || '',
      idle: {
        lastEventAt: lastCoreEventAt,
        lastEvent: lastCoreEvent,
      },
      autoTriage: autoTriage.status(),
      defaultModel: defaultModelConfig(),
      toolMode,
    }
  }

  // 1) 启动 Core（失败不阻塞插件，状态会上报给界面）
  ctx.effect(() => {
    void ensureCore().catch((error) => {
      ready = false
      readyError = { code: error?.code ?? 'INTERNAL', message: error?.message ?? String(error) }
      log(`core unavailable at startup: ${readyError.message}`)
    })
    return () => {
      void core.stop()
    }
  }, 'mail: core process')

  // 2) Agent 工具
  registerMailTools({
    ctx,
    callCore,
    snapshot,
    syncSentFolders: syncHelpers.syncSentFolders,
    approvalPolicy,
    getUiState,
    broadcastSse,
    mailWorkspacePath,
    toolMode,
  })

  // 3) 本机 HTTP 通道
  registerMailRoutes({
    ctx,
    config,
    dataDir,
    getCore: () => core,
    ensureCore,
    callCore,
    snapshot,
    syncHelpers,
    sseClients,
    broadcastSse,
    findConfigEntry,
    mailWorkspacePath,
    mailWorkspaceId,
    accountWorkspacesConfig,
    setMailWorkspaceConfig,
    setAccountWorkspaceId,
    defaultModelConfig,
    setDefaultModelConfig,
    calendarConfig,
    setCalendarConfig,
    setUiState,
    setSessionContext,
    log,
    markNotReady: () => {
      ready = false
    },
  })

  // 3b) 可选挂载 DSH systemPrompt 动态上下文：仅为邮件工作区绑定的 Session 注入当前邮件/联系人/日历元数据，
  // 其它普通 DSH 会话返回空串（零 token 成本、零干扰），且 interpolate: false 避免主题中的 {{...}} 报错。
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['systemPrompt'], (scope) => {
        const sp = scope?.systemPrompt
        if (!sp || typeof sp.context !== 'function') return
        scope.effect(
          () =>
            sp.context({
              name: 'dsh-mail:active-context',
              order: 5000,
              required: true,
              interpolate: false,
              text: (assembleCtx) => formatSessionMailContext(assembleCtx?.session?.id),
            }),
          'mail: session dynamic context',
        )
      })
    } catch (error) {
      log(`systemPrompt dynamic context skipped: ${error?.message ?? error}`)
    }
  }

  // SSE 心跳：定期发注释行，保持连接并探测断线
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const res of [...sseClients]) {
        try {
          res.write(': ping\n\n')
        } catch {
          sseClients.delete(res)
        }
      }
    }, 25_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'mail: sse heartbeat')

  // 日程到期提醒轮询（每 30 秒检查一次，经 SSE 广播 calendar.reminder）
  let reminderPolling = false
  const pollCalendarReminders = async () => {
    if (!ready || !activeCalendarConfig.remindersEnabled || reminderPolling) return
    reminderPolling = true
    try {
      const res = await callCore('calendar.dueReminders', { markFired: true }, { timeoutMs: 15_000 })
      const reminders = res.available && Array.isArray(res.value?.reminders) ? res.value.reminders : []
      if (reminders.length > 0) {
        broadcastSse('calendar.reminder', {
          reminders,
          desktopNotifications: activeCalendarConfig.desktopNotifications,
        })
      }
    } catch {
      // ignore transient reminder poll failures
    } finally {
      reminderPolling = false
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      void pollCalendarReminders()
    }, 30_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'mail: calendar reminder timer')

  // 4) 心跳：刷新 Core 状态 + 同步所有账号核心文件夹 + 节流执行 CalDAV 双向同步
  let lastCaldavSyncAtMs = 0
  ctx.effect(() => {
    const tick = async () => {
      if (core.state === 'failed') {
        ready = false
        return
      }
      if (!ready) {
        try {
          await ensureCore()
        } catch {
          // 状态由 core 自己上报
        }
      }
      if (!ready) return
      const syncRes = await syncHelpers.syncAllAccounts({ auto: true })
      const entries = Array.isArray(syncRes?.accounts) ? syncRes.accounts : []
      const totalStored = entries.reduce((sum, item) => sum + (Number(item?.stored) || 0), 0)
      if (totalStored > 0 || syncRes?.foldersChanged) {
        broadcastSse('mail', {
          event: totalStored > 0 ? 'mail.synced' : 'folders.changed',
          stored: totalStored,
          foldersChanged: Boolean(syncRes?.foldersChanged),
        })
        for (const item of entries) {
          const stored = Number(item?.stored) || 0
          if (stored > 0 && /^INBOX$/i.test(String(item?.folder || ''))) {
            autoTriage?.onNewMail({ accountId: item.accountId, stored })
          }
        }
      }

      // 节流触发 CalDAV 日历自动双向同步（仅在已配置启用的 CalDAV 源时发起）
      const calInterval = activeCalendarConfig.caldavSyncIntervalMs
      const nowMs = Date.now()
      if (calInterval > 0 && (lastCaldavSyncAtMs === 0 || nowMs - lastCaldavSyncAtMs >= calInterval)) {
        lastCaldavSyncAtMs = nowMs
        try {
          const calSync = await callCore('calendar.sync', {}, { timeoutMs: 120_000 })
          const results = calSync.available && Array.isArray(calSync.value?.results) ? calSync.value.results : []
          const changed = results.some(
            (r) =>
              (Number(r?.pushed) || 0) > 0 ||
              (Number(r?.pulled) || 0) > 0 ||
              (Number(r?.deleted) || 0) > 0 ||
              (Number(r?.conflicts) || 0) > 0,
          )
          if (changed) {
            broadcastSse('calendar', { event: 'calendar.synced', results })
          }
        } catch (error) {
          log(`caldav auto-sync skipped: ${error?.message ?? error}`)
        }
      }
    }
    void tick()
    const interval = syncIntervalMs(config)
    if (interval <= 0) {
      log('auto sync disabled (interval = 0): 只做一次启动检查')
      return undefined
    }
    return ctx.timer.interval(() => {
      void tick()
    }, interval)
  }, 'mail: heartbeat timer')

  log(`ready v${PLUGIN_VERSION}; python=${python}; coreDir=${coreDir}; dataDir=${dataDir}`)
}
