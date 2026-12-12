/**
 * dsh-mail-plugin 本机 HTTP 通道（/api/dsh-mail/* 与 SSE 事件流）。
 */

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import {
  API_PREFIX,
  GMAIL_DEFAULTS,
  MIN_INTERVAL_MS,
  PORT_DEFAULTS,
  REBASE_MARKER,
  SYNC_TIMEOUT_MS,
  normalizeAuthType,
  normalizeOAuthProvider,
  normalizeProtocol,
  normalizeProvider,
  normalizeSecurity,
  readJsonBody,
  rejectReason,
  requirePort,
  requireText,
  syncIntervalMs,
  writeJson,
} from './utils.js'

export function registerMailRoutes({
  ctx,
  config,
  dataDir,
  getCore,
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
  markNotReady,
}) {
  const { syncTrashFolders, syncSentFolders, syncFolderByName, syncAllAccounts } = syncHelpers
  const finalizedOAuthFlows = new Set()

  /** 将邮箱地址清洗为合法目录名（保留 @ 与 .，仅替换跨平台非法路径字符）。 */
  const sanitizeWorkspaceFolderName = (address, fallbackId = '') => {
    const raw = typeof address === 'string' && address.trim() ? address.trim() : String(fallbackId || '').trim()
    const cleaned = raw
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim()
    if (!cleaned || cleaned === '.' || cleaned === '..') {
      const safeFallback = String(fallbackId || 'default').replace(/[^A-Za-z0-9._@-]/g, '_')
      return safeFallback && safeFallback !== '.' && safeFallback !== '..' ? safeFallback : 'default'
    }
    return cleaned
  }

  const ensureDirSafe = (dirPath) => {
    if (!dirPath) return
    try {
      mkdirSync(dirPath, { recursive: true })
    } catch (error) {
      log(`mkdir workspace skipped (${dirPath}): ${error?.message ?? error}`)
    }
  }

  const sanitizeFilename = (raw, fallback = 'mail-templates') => {
    const base = String(raw || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim()
    if (!base || base === '.' || base === '..') return fallback
    return base.slice(0, 120)
  }

  const formatTemplatesExport = (templates, format) => {
    if (format === 'json') {
      return JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          count: templates.length,
          templates: templates.map((item) => ({
            id: item.id,
            name: item.name,
            subject: item.subject || '',
            body: item.body || '',
            createdAt: item.createdAt || '',
            updatedAt: item.updatedAt || '',
          })),
        },
        null,
        2,
      )
    }
    return templates
      .map((item) => {
        const lines = [`# ${item.name || 'Untitled Template'}`]
        if (item.subject) lines.push('', `**Subject:** ${item.subject}`)
        lines.push('', item.body || '')
        return lines.join('\n')
      })
      .join('\n\n---\n\n')
  }

  const resolveWorkspaceExportPath = async ({ accountId, filename }) => {
    const rootPath = resolve(mailWorkspacePath())
    ensureDirSafe(rootPath)
    let baseDir = join(rootPath, 'templates')
    if (accountId) {
      let account = null
      try {
        const listed = await callCore('account.list')
        const accounts = (listed.available && listed.value?.accounts) || []
        account = accounts.find((item) => item && item.id === accountId) || null
      } catch {
        account = null
      }
      const folderName = sanitizeWorkspaceFolderName(account?.address || '', accountId)
      baseDir = join(rootPath, folderName, 'templates')
    }
    const target = resolve(baseDir, filename)
    const rootPrefix = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`
    if (!target.startsWith(rootPrefix)) {
      throw Object.assign(new Error('export path escapes mail workspace'), { code: 'BAD_REQUEST' })
    }
    ensureDirSafe(baseDir)
    return target
  }

  // 3) 本机 HTTP 通道（DSH 0.2.3 webServer 默认 auth: 'required'，由宿主 Connection 统一做 Host/Origin 与凭据准入）
  ctx.effect(() => {
    const disposers = []

    const route = (path, handle, { allowGet = false } = {}) => {
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${API_PREFIX}${path}`,
          auth: 'required',
          handler: async (req, res, peer) => {
            if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
            const denied = rejectReason(req)
            if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
            if (req.method !== 'POST' && !(allowGet && req.method === 'GET')) {
              return writeJson(res, 405, {
                ok: false,
                code: 'METHOD',
                message: allowGet ? 'GET or POST only' : 'POST only',
              })
            }
            let body = {}
            if (req.method === 'POST') {
              try {
                body = await readJsonBody(req)
              } catch (error) {
                return writeJson(res, 400, {
                  ok: false,
                  code: 'BAD_BODY',
                  message: error instanceof Error ? error.message : String(error),
                })
              }
            }
            try {
              const value = await handle(body)
              return writeJson(res, 200, { ok: true, value })
            } catch (error) {
              const code = error?.code ?? 'BAD_REQUEST'
              const status =
                code === 'NOT_FOUND'
                  ? 404
                  : code === 'BAD_REQUEST'
                    ? 400
                    : code === 'CREDENTIAL_MISSING' || code === 'AUTH_EXPIRED'
                      ? 409
                      : code === 'FORBIDDEN'
                        ? 403
                        : 502
              return writeJson(res, status, { ok: false, code, message: error?.message ?? String(error) })
            }
          },
        }),
      )
    }

    // ---- 附件原始字节（供界面转交给 DSH 会话）------------------------------
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}/attachments/raw`,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
          const denied = rejectReason(req)
          if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
          if (req.method !== 'GET') return writeJson(res, 405, { ok: false, code: 'METHOD', message: 'GET only' })
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const id = url.searchParams.get('id') ?? ''
          if (!id) return writeJson(res, 400, { ok: false, code: 'BAD_REQUEST', message: 'id is required' })
          const result = await callCore('attachment.get', { id })
          if (!result.available) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: result.reason.message })
          const path = result.value?.path ?? ''
          if (!path || !existsSync(path)) {
            return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'attachment file is missing locally' })
          }
          const data = readFileSync(path)
          res.writeHead(200, {
            'content-type': result.value?.contentType || 'application/octet-stream',
            'content-length': data.length,
            'cache-control': 'no-store',
          })
          res.end(data)
          return undefined
        },
      }),
    )

    // ---- 实时事件（SSE）----------------------------------------------------
    // 已验证 webServer 支持长连接流式响应：新邮件等事件直接推给界面。
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}/events`,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
          const denied = rejectReason(req)
          if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
          if (req.method !== 'GET') return writeJson(res, 405, { ok: false, code: 'METHOD', message: 'GET only' })
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          try {
            res.write(': connected\n\n')
          } catch {
            return undefined
          }
          sseClients.add(res)
          const drop = () => {
            sseClients.delete(res)
          }
          res.on?.('close', drop)
          res.on?.('error', drop)
          return new Promise((resolve) => {
            res.on?.('close', resolve)
            res.on?.('error', resolve)
          })
        },
      }),
    )

    // Core 明明活着、只是这个调用失败时，保留它自己的错误码（别一律说成 CORE_DOWN）
    const requireCoreResult = (result) => {
      if (result.available) return result.value
      const error = new Error(result.reason?.message ?? 'mail core unavailable')
      error.code = result.reason?.code ?? 'CORE_DOWN'
      throw error
    }

    route('/ping', async () => ({ pong: true, at: new Date().toISOString() }), { allowGet: true })
    route('/status', async () => snapshot())

    // ---- 插件配置（自动同步间隔）------------------------------------------
    route('/config', async () => {
      const ms = syncIntervalMs(config)
      return { syncIntervalMs: ms, syncIntervalMinutes: Math.round(ms / 60_000) }
    })

    route('/config/sync-interval', async (body) => {
      const minutes = Number(body.minutes)
      if (!Number.isInteger(minutes) || minutes < 0) {
        throw Object.assign(new Error('minutes must be a non-negative integer'), { code: 'BAD_REQUEST' })
      }
      const ms = minutes === 0 ? 0 : Math.max(MIN_INTERVAL_MS, minutes * 60_000)
      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found; edit cordis.patch.yml manually')
      await ctx.configEditor.edit(entry, (current) => ({ ...current, syncIntervalMs: ms }))
      return { syncIntervalMs: ms, syncIntervalMinutes: Math.round(ms / 60_000) }
    })

    route('/config/auto-triage', async (body) => {
      const enabled = body.enabled === true
      const scheduleId = typeof body.scheduleId === 'string' ? body.scheduleId.trim() : ''
      if (enabled && !scheduleId) {
        throw Object.assign(new Error('scheduleId is required when auto-triage is enabled'), { code: 'BAD_REQUEST' })
      }
      let minIntervalMs = MIN_INTERVAL_MS
      if (body.minIntervalSeconds !== undefined && body.minIntervalSeconds !== '') {
        const seconds = Number(body.minIntervalSeconds)
        if (!Number.isInteger(seconds) || seconds < 60) {
          throw Object.assign(new Error('minIntervalSeconds must be an integer >= 60'), { code: 'BAD_REQUEST' })
        }
        minIntervalMs = seconds * 1000
      } else if (body.minIntervalMs !== undefined && body.minIntervalMs !== '') {
        const ms = Number(body.minIntervalMs)
        if (!Number.isInteger(ms) || ms < MIN_INTERVAL_MS) {
          throw Object.assign(new Error(`minIntervalMs must be an integer >= ${MIN_INTERVAL_MS}`), { code: 'BAD_REQUEST' })
        }
        minIntervalMs = ms
      }
      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found; edit cordis.patch.yml manually')
      await ctx.configEditor.edit(entry, (current) => ({
        ...current,
        autoTriageEnabled: enabled,
        autoTriageScheduleId: scheduleId,
        autoTriageMinIntervalMs: minIntervalMs,
      }))
      return {
        enabled,
        scheduleId,
        minIntervalMs,
        minIntervalSeconds: Math.round(minIntervalMs / 1000),
      }
    })

    // ---- 邮件 AI 协作默认模型（留空表示跟随 DSH 全局默认模型）--------------
    route('/config/model', async () => (typeof defaultModelConfig === 'function' ? defaultModelConfig() : { provider: '', model: '', reasoningEffort: '' }))

    route('/config/model/set', async (body) => {
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      let reasoningEffort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
      if ((provider && !model) || (!provider && model)) {
        throw Object.assign(new Error('provider and model must both be set or both be empty'), { code: 'BAD_REQUEST' })
      }
      if (!provider && !model) {
        reasoningEffort = ''
      }
      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found; edit cordis.patch.yml manually')
      await ctx.configEditor.edit(entry, (current) => ({
        ...current,
        defaultModelProvider: provider,
        defaultModelId: model,
        defaultModelReasoningEffort: reasoningEffort,
      }))
      const saved =
        typeof setDefaultModelConfig === 'function'
          ? setDefaultModelConfig({ provider, model, reasoningEffort })
          : { provider, model, reasoningEffort }
      return saved
    })

    // ---- Agent 工具注入模式（compact: 4 工具 / full: 25 工具）----------------
    route('/config/tool-mode', async (body) => {
      const nextMode = typeof body.toolMode === 'string' ? body.toolMode.trim() : ''
      if (nextMode !== 'compact' && nextMode !== 'full') {
        throw Object.assign(new Error('toolMode must be "compact" or "full"'), { code: 'BAD_REQUEST' })
      }
      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found; edit cordis.patch.yml manually')
      await ctx.configEditor.edit(entry, (current) => ({
        ...current,
        toolMode: nextMode,
      }))
      return { toolMode: nextMode }
    })

    route('/accounts', async () => ({ accounts: requireCoreResult(await callCore('account.list'))?.accounts ?? [] }))

    route('/accounts/add', async (body) => {
      const provider = normalizeProvider(body.provider, 'custom')
      const authType = normalizeAuthType(body.authType, 'password')
      let password = requireText(body.password, 'password')
      if (provider === 'gmail' && authType === 'password') {
        password = password.replace(/\s+/g, '')
        if (!password) throw new Error('password is required')
      }
      const address = requireText(body.address, 'address')
      // 用户名默认与邮箱地址相同；服务器要求别的登录名时才单独给
      const username =
        typeof body.username === 'string' && body.username.trim().length > 0 ? body.username.trim() : address
      const protocol = normalizeProtocol(body.protocol)
      const imapSecurity = normalizeSecurity(body.imapSecurity, provider === 'gmail' ? GMAIL_DEFAULTS.imapSecurity : 'ssl')
      const smtpSecurity = normalizeSecurity(body.smtpSecurity, provider === 'gmail' ? GMAIL_DEFAULTS.smtpSecurity : 'ssl')
      const rawImapHost = typeof body.imapHost === 'string' ? body.imapHost.trim() : ''
      const imapHost = rawImapHost || (provider === 'gmail' ? GMAIL_DEFAULTS.imapHost : requireText(body.imapHost, 'imapHost'))
      const rawSmtpHost = typeof body.smtpHost === 'string' ? body.smtpHost.trim() : ''
      const smtpHost = rawSmtpHost || (provider === 'gmail' ? GMAIL_DEFAULTS.smtpHost : '')
      const params = {
        address,
        displayName: typeof body.displayName === 'string' ? body.displayName.trim() : '',
        protocol,
        provider,
        authType,
        imapHost,
        imapPort: requirePort(body.imapPort, 'imapPort', PORT_DEFAULTS[protocol][imapSecurity]),
        imapSecurity,
        username,
        password,
        smtpHost,
        smtpPort: requirePort(body.smtpPort, 'smtpPort', PORT_DEFAULTS.smtp[smtpSecurity]),
        smtpSecurity,
      }
      if (body.oauthConfig !== undefined && body.oauthConfig !== null) {
        if (typeof body.oauthConfig !== 'object' || Array.isArray(body.oauthConfig)) {
          throw new Error('oauthConfig must be an object')
        }
        params.oauthConfig = body.oauthConfig
      }
      const result = await callCore('account.add', params)
      const created = requireCoreResult(result)
      const folderName = sanitizeWorkspaceFolderName(address, created?.id || '')
      ensureDirSafe(join(mailWorkspacePath(), folderName))
      return created
    })

    // ---- OAuth 2.0 浏览器 PKCE 授权（Gmail / Microsoft）--------------------
    route('/oauth/start', async (body) => {
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      const rawProvider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : ''
      if (!accountId && !rawProvider) throw new Error('provider is required')
      if (!accountId && !clientId) throw new Error('clientId is required')
      const params = {}
      if (rawProvider) params.provider = normalizeOAuthProvider(rawProvider)
      if (clientId) params.clientId = clientId
      if (typeof body.clientSecret === 'string' && body.clientSecret.trim()) params.clientSecret = body.clientSecret.trim()
      if (typeof body.tenantId === 'string' && body.tenantId.trim()) params.tenantId = body.tenantId.trim()
      if (accountId) params.accountId = accountId
      if (typeof body.loginHint === 'string' && body.loginHint.trim()) params.loginHint = body.loginHint.trim()
      if (typeof body.displayName === 'string' && body.displayName.trim()) params.displayName = body.displayName.trim()
      if (body.timeoutSeconds !== undefined && body.timeoutSeconds !== null && body.timeoutSeconds !== '') {
        const timeoutSeconds = Number(body.timeoutSeconds)
        if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 900) {
          throw new Error('timeoutSeconds must be an integer between 10 and 900')
        }
        params.timeoutSeconds = timeoutSeconds
      }
      return requireCoreResult(await callCore('oauth.start', params))
    })

    route('/oauth/status', async (body) => {
      const flowId = requireText(body.flowId, 'flowId')
      const status = requireCoreResult(await callCore('oauth.status', { flowId }))
      if (status?.status === 'completed' && status?.result?.accountId && !finalizedOAuthFlows.has(flowId)) {
        finalizedOAuthFlows.add(flowId)
        const folderName = sanitizeWorkspaceFolderName(status.result.address || '', status.result.accountId)
        ensureDirSafe(join(mailWorkspacePath(), folderName))
        if (!status.result.protocol || status.result.protocol === 'imap') {
          try {
            await callCore('idle.start', { accountId: status.result.accountId })
          } catch (error) {
            log(`oauth idle start skipped: ${error?.message ?? error}`)
          }
        }
        broadcastSse?.('mail', {
          event: 'account.oauth.completed',
          accountId: status.result.accountId,
          reauthorized: Boolean(status.result.reauthorized),
        })
      }
      return status
    })

    route('/oauth/cancel', async (body) => {
      const flowId = requireText(body.flowId, 'flowId')
      return requireCoreResult(await callCore('oauth.cancel', { flowId }))
    })

    route('/accounts/remove', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('account.remove', { id }))
    })

    route('/accounts/test', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('account.test', { id }))
    })

    // 更新密码（不删账号，保数据）；成功后重启 IDLE
    // 签名内嵌图片：上传 / 列表 / 删除 / 读取
    route('/accounts/signature/image', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      const filename = typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : 'signature.png'
      const contentBase64 = requireText(body.contentBase64, 'contentBase64')
      return requireCoreResult(await callCore('account.addSignatureImage', { accountId, filename, contentBase64 }, { timeoutMs: 60_000 }))
    })

    route('/accounts/signature/images', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      return requireCoreResult(await callCore('account.listSignatureImages', { accountId }))
    })

    route('/accounts/signature/image/remove', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('account.deleteSignatureImage', { id }))
    })

    // 账户签名（HTML）：保存前由 Core 清理脚本/事件属性
    route('/accounts/signature', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      const html = typeof body.html === 'string' ? body.html : ''
      return requireCoreResult(await callCore('account.setSignature', { accountId, html }))
    })
    route('/accounts/password', async (body) => {
      const id = requireText(body.id, 'id')
      const password = requireText(body.password, 'password')
      const value = requireCoreResult(await callCore('account.updateCredential', { id, password }))
      try {
        await callCore('idle.stop', {})
        await callCore('idle.start', {})
      } catch (error) {
        log(`idle restart skipped: ${error?.message ?? error}`)
      }
      return value
    })

    route('/folders', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      if (body.refresh === true) {
        const refreshed = await callCore('folder.refresh', { accountId })
        if (refreshed.available) {
          broadcastSse?.('mail', { event: 'folders.refreshed', accountId })
          return refreshed.value
        }
        if (refreshed.reason?.code !== 'UNKNOWN_METHOD') {
          return requireCoreResult(refreshed)
        }
      }
      return requireCoreResult(await callCore('folder.list', { accountId }))
    })

    route('/search', async (body) => {
      const query = requireText(body.query, 'query')
      const limit = body.limit === undefined ? 50 : Number(body.limit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be 1..200')
      return requireCoreResult(await callCore('message.search', { query, limit }))
    })

    route('/contacts', async () => requireCoreResult(await callCore('contact.list', {})))

    route('/contacts/suggest', async (body) => {
      const params = {
        query: typeof body.query === 'string' ? body.query.trim() : '',
      }
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (body.limit !== undefined) {
        const limit = Number(body.limit)
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('limit must be 1..50')
        params.limit = limit
      }
      return requireCoreResult(await callCore('contact.suggest', params))
    })

    route('/contacts/add', async (body) => {
      const name = requireText(body.name, 'name')
      const params = {
        name,
        email: typeof body.email === 'string' ? body.email.trim() : '',
        phone: typeof body.phone === 'string' ? body.phone.trim() : '',
        company: typeof body.company === 'string' ? body.company.trim() : '',
        title: typeof body.title === 'string' ? body.title.trim() : '',
        notes: typeof body.notes === 'string' ? body.notes.trim() : '',
        groupId: typeof body.groupId === 'string' ? body.groupId.trim() : '',
      }
      if (typeof body.id === 'string' && body.id.trim()) params.id = body.id.trim()
      const res = requireCoreResult(await callCore('contact.add', params))
      broadcastSse?.('contacts', { action: params.id ? 'updated' : 'created', contactId: res?.id || params.id || '' })
      return res
    })

    route('/contacts/update', async (body) => {
      const id = requireText(body.id, 'id')
      const params = { id }
      for (const field of ['name', 'email', 'phone', 'company', 'title', 'notes', 'groupId']) {
        if (typeof body[field] === 'string') params[field] = body[field].trim()
      }
      const res = requireCoreResult(await callCore('contact.update', params))
      broadcastSse?.('contacts', { action: 'updated', contactId: id })
      return res
    })

    route('/contacts/remove', async (body) => {
      const id = requireText(body.id, 'id')
      const res = requireCoreResult(await callCore('contact.remove', { id }))
      broadcastSse?.('contacts', { action: 'deleted', contactId: id })
      return res
    })

    route('/contacts/groups', async () => requireCoreResult(await callCore('contactGroup.list', {})))

    route('/contacts/groups/create', async (body) => {
      const name = requireText(body.name, 'name')
      const res = requireCoreResult(await callCore('contactGroup.create', { name }))
      broadcastSse?.('contacts', { action: 'group_created', groupId: res?.group?.id || '' })
      return res
    })

    route('/contacts/groups/delete', async (body) => {
      const id = requireText(body.id, 'id')
      const res = requireCoreResult(await callCore('contactGroup.delete', { id }))
      broadcastSse?.('contacts', { action: 'group_deleted', groupId: id })
      return res
    })

    route('/blocklist', async () => requireCoreResult(await callCore('blocklist.list', {})))

    route('/blocklist/add', async (body) => {
      const email = requireText(body.email, 'email')
      const params = {
        email,
        name: typeof body.name === 'string' ? body.name.trim() : '',
        reason: typeof body.reason === 'string' ? body.reason.trim() : '',
        moveExisting: body.moveExisting !== false,
      }
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      const res = requireCoreResult(await callCore('blocklist.add', params, { timeoutMs: 60_000 }))
      broadcastSse?.('contacts', { action: 'blocked', email: res?.email || email, contactId: res?.contactId || '' })
      if ((res?.movedMessages || 0) > 0) {
        broadcastSse?.('mail', { event: 'mail.blocked', email: res?.email || email })
      }
      return res
    })

    route('/blocklist/remove', async (body) => {
      const email = requireText(body.email, 'email')
      const res = requireCoreResult(await callCore('blocklist.remove', { email }))
      broadcastSse?.('contacts', { action: 'unblocked', email: res?.email || email })
      return res
    })

    route('/templates', async () => requireCoreResult(await callCore('template.list', {})))

    route('/templates/add', async (body) => {
      const name = requireText(body.name, 'name')
      const params = {
        name,
        subject: typeof body.subject === 'string' ? body.subject.trim() : '',
        body: typeof body.body === 'string' ? body.body : '',
      }
      if (typeof body.id === 'string' && body.id.trim()) params.id = body.id.trim()
      const res = requireCoreResult(await callCore('template.add', params))
      broadcastSse?.('template', { action: params.id ? 'updated' : 'created', id: res?.id || params.id || '' })
      return res
    })

    route('/templates/remove', async (body) => {
      const id = requireText(body.id, 'id')
      const res = requireCoreResult(await callCore('template.remove', { id }))
      broadcastSse?.('template', { action: 'deleted', id })
      return res
    })

    route('/templates/export', async (body) => {
      const format = body.format === 'json' ? 'json' : 'md'
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      let templates = []
      if (id) {
        const res = requireCoreResult(await callCore('template.get', { id }))
        templates = res?.template ? [res.template] : []
      } else {
        const res = requireCoreResult(await callCore('template.list', {}))
        templates = Array.isArray(res?.templates) ? res.templates : []
      }
      const ext = format === 'json' ? 'json' : 'md'
      const defaultStem = templates.length === 1 ? sanitizeFilename(templates[0].name, 'template') : 'mail-templates'
      const rawName = typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : `${defaultStem}.${ext}`
      const safeBase = sanitizeFilename(rawName, defaultStem)
      const filename = safeBase.toLowerCase().endsWith(`.${ext}`) ? safeBase : `${safeBase}.${ext}`
      const content = formatTemplatesExport(templates, format)
      if (body.saveToWorkspace === true) {
        const filePath = await resolveWorkspaceExportPath({ accountId, filename })
        writeFileSync(filePath, content, 'utf8')
        return { filename, format, count: templates.length, content, path: filePath }
      }
      return { filename, format, count: templates.length, content, path: '' }
    })

    // ---- 草稿 / 审批 / 发送（人工 UI 直发走 /drafts/send，Agent 发信必须走 mail_send_draft 审批）----
    route('/drafts', async (body) => {
      const params = {}
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      return requireCoreResult(await callCore('draft.list', params))
    })

    route('/drafts/save', async (body) => {
      const params = {
        accountId: requireText(body.accountId, 'accountId'),
        to: typeof body.to === 'string' ? body.to.trim() : '',
        cc: typeof body.cc === 'string' ? body.cc.trim() : '',
        bcc: typeof body.bcc === 'string' ? body.bcc.trim() : '',
        subject: typeof body.subject === 'string' ? body.subject : '',
        body: typeof body.body === 'string' ? body.body : '',
        bodyHtml: typeof body.bodyHtml === 'string' ? body.bodyHtml : '',
      }
      if (typeof body.draftId === 'string' && body.draftId.trim()) params.draftId = body.draftId.trim()
      return requireCoreResult(await callCore('draft.save', params))
    })

    route('/drafts/remove', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('draft.remove', { id }))
    })

    // 仅限人类在邮箱界面点击「发送」直接发信（要求 DSH peer 认证 + 同源守门 + 显式 UI 请求头；绝不注册为 Agent 工具）
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}/drafts/send`,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
          const denied = rejectReason(req)
          if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
          if (req.method !== 'POST') return writeJson(res, 405, { ok: false, code: 'METHOD', message: 'POST only' })
          if (String(req.headers['x-dsh-mail-ui'] || '').trim() !== '1') {
            return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'direct send requires UI header' })
          }
          let body = {}
          try {
            body = await readJsonBody(req)
          } catch (error) {
            return writeJson(res, 400, {
              ok: false,
              code: 'BAD_BODY',
              message: error instanceof Error ? error.message : String(error),
            })
          }
          try {
            const draftId = requireText(body.draftId, 'draftId')
            const params = { draftId }
            if (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) {
              params.idempotencyKey = body.idempotencyKey.trim()
            }
            const value = requireCoreResult(await callCore('draft.sendDirect', params, { timeoutMs: 60_000 }))
            const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
            if (typeof syncSentFolders === 'function') {
              void syncSentFolders(accountId).catch((err) => log(`syncSentFolders skipped: ${err?.message ?? err}`))
            }
            broadcastSse?.('mail', { event: 'mail.sent', accountId })
            return writeJson(res, 200, { ok: true, value })
          } catch (error) {
            const code = error?.code ?? 'BAD_REQUEST'
            const status =
              code === 'NOT_FOUND'
                ? 404
                : code === 'BAD_REQUEST'
                  ? 400
                  : code === 'FORBIDDEN'
                    ? 403
                    : 502
            return writeJson(res, status, { ok: false, code, message: error?.message ?? String(error) })
          }
        },
      }),
    )

    route('/approvals', async () => requireCoreResult(await callCore('approval.list', {})))

    route('/approvals/request', async (body) => {
      const draftId = requireText(body.draftId, 'draftId')
      const params = { draftId }
      if (body.ttlMinutes !== undefined) params.ttlMinutes = Number(body.ttlMinutes)
      return requireCoreResult(await callCore('approval.request', params))
    })

    route('/approvals/reject', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('approval.reject', { id }))
    })

    // 批准与执行没有 HTTP 入口：见文件头的发送安全模型。
    route('/actions/execute', async () => {
      throw Object.assign(new Error('sending requires the agent approval prompt (mail_send_draft); there is no HTTP send endpoint'), {
        code: 'FORBIDDEN',
      })
    })

    // 批量标记已读/未读
    route('/messages/seen', async (body) => {
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id.trim()) : []
      if (ids.length === 0) throw Object.assign(new Error('ids is required'), { code: 'BAD_REQUEST' })
      return requireCoreResult(await callCore('message.markSeen', { ids, seen: body.seen === true }, { timeoutMs: 120_000 }))
    })

    // 一键将某文件夹（默认 INBOX）及可选账户下的全部未读邮件标为已读
    route('/messages/mark-all-read', async (body) => {
      const params = {
        folder: typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : 'INBOX',
      }
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      return requireCoreResult(await callCore('message.markAllRead', params, { timeoutMs: 120_000 }))
    })

    // 批量移动邮件到指定文件夹（仅 IMAP）
    route('/messages/move', async (body) => {
      const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string' && id.trim()) : []
      const folder = requireText(body.folder, 'folder')
      if (ids.length === 0) throw Object.assign(new Error('ids is required'), { code: 'BAD_REQUEST' })
      return requireCoreResult(await callCore('message.move', { ids, folder }, { timeoutMs: 180_000 }))
    })
    // 打开邮件后标记已读（IMAP 账户会顺带通知服务器）
    route('/messages/read', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('message.markRead', { id }))
    })
    route('/messages', async (body) => {
      const params = {}
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.folder === 'string' && body.folder.trim()) params.folder = body.folder.trim()
      if (body.unreadOnly === true) params.unreadOnly = true
      if (body.limit !== undefined) params.limit = Number(body.limit) || undefined
      if (body.offset !== undefined) params.offset = Number(body.offset) || undefined
      return requireCoreResult(await callCore('message.list', params))
    })

    route('/message', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('message.get', { id }))
    })

    // 按需补拉历史已同步邮件中尚未内联的 cid: 签名/正文图片，并回写本地缓存
    route('/message/inline', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('message.hydrateInline', { id }, { timeoutMs: 60_000 }))
    })

    route('/messages/delete', async (body) => {
      const id = requireText(body.id, 'id')
      const params = { id, permanent: body.permanent === true }
      const value = requireCoreResult(await callCore('message.delete', params, { timeoutMs: 60_000 }))
      // 移到已删除后立刻补同步一次，否则「已删除」页签要等下次心跳才看到
      if (value && value.trashed) await syncTrashFolders()
      return value
    })

    // ---- 恢复已删除邮件 -----------------------------------------------------
    route('/messages/restore', async (body) => {
      const id = requireText(body.id, 'id')
      const params = { id }
      if (typeof body.folder === 'string' && body.folder.trim()) params.folder = body.folder.trim()
      const value = requireCoreResult(await callCore('message.restore', params, { timeoutMs: 60_000 }))
      // 恢复后立刻同步目标文件夹，界面当场能看到
      if (value && value.folder) await syncFolderByName(value.folder)
      return value
    })

    // ---- 附件 --------------------------------------------------------------
    route('/attachments', async (body) => {
      const params = {}
      if (typeof body.messageId === 'string' && body.messageId.trim()) params.messageId = body.messageId.trim()
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (body.pendingOnly === true) params.pendingOnly = true
      return requireCoreResult(await callCore('attachment.list', params))
    })

    route('/attachments/fetch', async (body) => {
      const id = requireText(body.id, 'id')
      const params = { id }
      if (body.maxBytes !== undefined) params.maxBytes = Number(body.maxBytes)
      return requireCoreResult(await callCore('attachment.fetch', params, { timeoutMs: 120_000 }))
    })

    route('/attachments/dismiss', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('attachment.dismiss', { id }))
    })

    // 删除本地文件副本（保留元数据，之后可重新下载）
    route('/attachments/delete', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('attachment.deleteLocal', { id }))
    })

    // 提取附件文本，供 Agent 阅读
    route('/attachments/text', async (body) => {
      const id = requireText(body.id, 'id')
      const params = { id }
      if (body.maxChars !== undefined) params.maxChars = Number(body.maxChars)
      return requireCoreResult(await callCore('attachment.text', params, { timeoutMs: 60_000 }))
    })

    // 老邮件补附件元数据（v8 之前同步的邮件没有附件记录）
    route('/attachments/backfill', async (body) => {
      const params = {}
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.folder === 'string' && body.folder.trim()) params.folder = body.folder.trim()
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('attachment.backfill', params, { timeoutMs: SYNC_TIMEOUT_MS }))
    })

    // ---- 待办 / 总结 --------------------------------------------------------
    route('/todo', async (body) => {
      const params = {}
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.state === 'string') params.state = body.state
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('todo.list', params))
    })

    route('/todo/set', async (body) => {
      const messageId = requireText(body.messageId, 'messageId')
      const state = typeof body.state === 'string' ? body.state : ''
      return requireCoreResult(await callCore('todo.set', { messageId, state }))
    })

    route('/summary', async (body) => {
      const params = {}
      if (typeof body.messageId === 'string' && body.messageId.trim()) params.messageId = body.messageId.trim()
      if (typeof body.threadId === 'string' && body.threadId.trim()) params.threadId = body.threadId.trim()
      if (typeof body.category === 'string' && body.category.trim()) params.category = body.category.trim()
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('summary.list', params))
    })

    route('/summary/delete', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('summary.delete', { id }))
    })

    route('/summary/context', async (body) => {
      const messageId = requireText(body.messageId, 'messageId')
      return requireCoreResult(await callCore('summary.context', { messageId }, { timeoutMs: 60_000 }))
    })

    // ---- 知识库自定义文件夹（与按类型分类并行）-----------------------------
    route('/kb/folders', async () => {
      return requireCoreResult(await callCore('kbFolder.list', {}))
    })

    route('/kb/folders/create', async (body) => {
      const name = requireText(body.name, 'name')
      const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : ''
      return requireCoreResult(await callCore('kbFolder.create', { name, parentId }))
    })

    route('/kb/folders/rename', async (body) => {
      const id = requireText(body.id, 'id')
      const name = requireText(body.name, 'name')
      return requireCoreResult(await callCore('kbFolder.rename', { id, name }))
    })

    route('/kb/folders/move', async (body) => {
      const id = requireText(body.id, 'id')
      const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : ''
      return requireCoreResult(await callCore('kbFolder.move', { id, parentId }))
    })

    route('/kb/folders/delete', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('kbFolder.delete', { id }))
    })

    route('/kb/folders/assign', async (body) => {
      const rawFolderId = typeof body.folderId === 'string' ? body.folderId.trim() : ''
      const clearMode = body.folderId === '' || body.folderId === '__unfiled__'
      const folderId = clearMode ? '' : requireText(body.folderId, 'folderId')
      const replace = body.replace === true
      if (Array.isArray(body.items)) {
        const items = body.items
          .filter((entry) => entry && typeof entry === 'object')
          .map((entry) => ({
            itemKind: requireText(entry.itemKind, 'itemKind'),
            itemId: requireText(entry.itemId, 'itemId'),
          }))
        if (items.length === 0) {
          throw Object.assign(new Error('items must not be empty'), { code: 'BAD_REQUEST' })
        }
        if (clearMode) {
          return requireCoreResult(await callCore('kbFolder.clearItems', { items }))
        }
        return requireCoreResult(await callCore('kbFolder.assign', { folderId, items, replace }))
      }
      const itemKind = requireText(body.itemKind, 'itemKind')
      const itemId = requireText(body.itemId, 'itemId')
      if (clearMode) {
        return requireCoreResult(await callCore('kbFolder.clearItems', { itemKind, itemId }))
      }
      return requireCoreResult(await callCore('kbFolder.assign', { folderId: rawFolderId || folderId, itemKind, itemId, replace }))
    })

    route('/kb/folders/unassign', async (body) => {
      const folderId = requireText(body.folderId, 'folderId')
      const itemKind = requireText(body.itemKind, 'itemKind')
      const itemId = requireText(body.itemId, 'itemId')
      return requireCoreResult(await callCore('kbFolder.unassign', { folderId, itemKind, itemId }))
    })

    // ---- 数据目录（数据库位置）--------------------------------------------
    route('/config/data-dir', async () => ({ path: dataDir, dbPath: join(dataDir, 'mail.db') }))

    route('/config/data-dir/set', async (body) => {
      const target = requireText(body.path, 'path')
      if (!isAbsolute(target)) throw Object.assign(new Error('path must be absolute'), { code: 'BAD_REQUEST' })
      if (target === dataDir) return { path: dataDir, dbPath: join(dataDir, 'mail.db'), moved: false }

      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found')

      const targetDb = join(target, 'mail.db')
      const sourceDb = join(dataDir, 'mail.db')
      const overwrite = body.overwrite === true
      if (existsSync(targetDb) && !overwrite) {
        throw Object.assign(new Error(`database already exists at ${targetDb}`), { code: 'BAD_REQUEST' })
      }

      mkdirSync(target, { recursive: true })
      let copied = false
      if (existsSync(sourceDb)) {
        // 先停 Core 并等待退出，避免复制到写了一半的 SQLite
        try {
          await getCore().stop()
        } catch {
          // 已经停了就无所谓
        }
        copyFileSync(sourceDb, targetDb)
        // SQLite 是 WAL 模式：最近的写入可能还在 -wal 里，必须一起复制
        for (const suffix of ['-wal', '-shm']) {
          const from = `${sourceDb}${suffix}`
          if (existsSync(from)) copyFileSync(from, `${targetDb}${suffix}`)
        }
        for (const extra of ['attachments', 'backups']) {
          const from = join(dataDir, extra)
          const to = join(target, extra)
          if (existsSync(from)) cpSync(from, to, { recursive: true })
        }
        copied = true
      }

      // 改配置会触发插件重载，Core 随之用新目录重启
      // 先留标记：新 Core 起来后把附件 local_path 从旧目录改到新目录
      try {
        writeFileSync(join(target, REBASE_MARKER), dataDir, 'utf8')
      } catch (error) {
        log(`rebase marker not written: ${error?.message ?? error}`)
      }
      await ctx.configEditor.edit(entry, (current) => ({ ...current, dataDir: target }))
      return { path: target, dbPath: targetDb, moved: copied }
    })

    // ---- 邮件工作区（按邮箱账户独立子目录，默认名称为邮箱地址）& 联系人会话 ----
    route('/config/workspace', async (body) => {
      const rootPath = mailWorkspacePath()
      ensureDirSafe(rootPath)
      const reqAccountId = typeof body?.accountId === 'string' ? body.accountId.trim() : ''
      const map = typeof accountWorkspacesConfig === 'function' ? accountWorkspacesConfig() : {}
      if (!reqAccountId) {
        return { path: rootPath, rootPath, workspaceId: mailWorkspaceId(), accountWorkspaces: map }
      }
      let account = null
      try {
        const listed = await callCore('account.list')
        const accounts = (listed.available && listed.value?.accounts) || []
        account = accounts.find((item) => item && item.id === reqAccountId) || null
      } catch {
        account = null
      }
      const address = (account && typeof account.address === 'string' && account.address.trim()) || ''
      const folderName = sanitizeWorkspaceFolderName(address, reqAccountId)
      const accountPath = join(rootPath, folderName)
      ensureDirSafe(accountPath)
      return {
        path: accountPath,
        rootPath,
        accountId: reqAccountId,
        address,
        title: address || reqAccountId,
        workspaceId: map[reqAccountId] || '',
      }
    })

    route('/config/workspace/set', async (body) => {
      const entry = findConfigEntry()
      if (!entry) throw new Error('mail plugin config entry not found')
      const reqAccountId = typeof body.accountId === 'string' ? body.accountId.trim() : ''
      if (reqAccountId) {
        if (typeof body.workspaceId !== 'string') {
          throw Object.assign(new Error('workspaceId must be a string'), { code: 'BAD_REQUEST' })
        }
        const wsId = body.workspaceId.trim()
        const nextMap =
          typeof setAccountWorkspaceId === 'function'
            ? setAccountWorkspaceId(reqAccountId, wsId)
            : { [reqAccountId]: wsId }
        await ctx.configEditor.edit(entry, (current) => {
          const prev =
            current?.accountWorkspaces && typeof current.accountWorkspaces === 'object' && !Array.isArray(current.accountWorkspaces)
              ? { ...current.accountWorkspaces }
              : {}
          if (wsId) prev[reqAccountId] = wsId
          else delete prev[reqAccountId]
          return { ...current, accountWorkspaces: prev }
        })
        return { accountId: reqAccountId, workspaceId: wsId, accountWorkspaces: nextMap }
      }

      const next = {}
      const pathChanged = typeof body.path === 'string' && body.path.trim().length > 0
      if (pathChanged) {
        next.mailWorkspace = body.path.trim()
        ensureDirSafe(next.mailWorkspace)
        // 切换根工作区路径后清空各账户旧工作区映射，使下次自动在新根目录下重建对应子工作区
        next.accountWorkspaces = {}
      }
      if (typeof body.workspaceId === 'string') next.mailWorkspaceId = body.workspaceId.trim()
      if (Object.keys(next).length === 0) throw Object.assign(new Error('nothing to update'), { code: 'BAD_REQUEST' })
      // 先在写配置前算好返回值：配置重载是异步的，这时读 config 还是旧值
      const updated =
        typeof setMailWorkspaceConfig === 'function'
          ? setMailWorkspaceConfig({
              path: next.mailWorkspace,
              workspaceId: next.mailWorkspaceId,
              resetAccounts: pathChanged,
            })
          : {
              path: typeof next.mailWorkspace === 'string' ? next.mailWorkspace : mailWorkspacePath(),
              workspaceId: typeof next.mailWorkspaceId === 'string' ? next.mailWorkspaceId : mailWorkspaceId(),
            }
      await ctx.configEditor.edit(entry, (current) => ({ ...current, ...next }))
      return { path: updated.path, workspaceId: updated.workspaceId }
    })

    route('/sessions/lookup', async (body) => {
      const email = requireText(body.email, 'email')
      const params = { email }
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      return requireCoreResult(await callCore('contactSession.get', params))
    })

    route('/sessions/bind', async (body) => {
      const email = requireText(body.email, 'email')
      const sessionId = requireText(body.sessionId, 'sessionId')
      const accountId = requireText(body.accountId, 'accountId')
      const params = { accountId, email, sessionId }
      if (typeof body.workspaceId === 'string') params.workspaceId = body.workspaceId
      if (typeof body.title === 'string') params.title = body.title
      return requireCoreResult(await callCore('contactSession.set', params))
    })

    // ---- 按 DSH Session 同步当前邮件/联系人上下文（供宿主 systemPrompt.context 动态注入）----
    route('/sessions/context', async (body) => {
      const sessionId = requireText(body.sessionId, 'sessionId')
      if (typeof setSessionContext !== 'function') {
        return { sessionId, active: false }
      }
      return setSessionContext({ ...body, sessionId })
    })

    // ---- 维护：附件路径重定位（切库后修复历史记录）--------------------------
    route('/admin/rebase', async (body) => {
      const from = requireText(body.from, 'from')
      const to = requireText(body.to, 'to')
      return requireCoreResult(await callCore('admin.rebasePaths', { from, to }, { timeoutMs: 120_000 }))
    })

    // ---- 30 天清理 ----------------------------------------------------------
    route('/admin/cleanup', async (body) => {
      const params = {}
      if (body.olderThanDays !== undefined) params.olderThanDays = Number(body.olderThanDays)
      if (body.dryRun === true) params.dryRun = true
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('admin.cleanup', params, { timeoutMs: 300_000 }))
    })

    // ---- 签名图片字节（设置页预览用）--------------------------------------
    disposers.push(
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_PREFIX}/accounts/signature/image/raw`,
        auth: 'required',
        handler: async (req, res, peer) => {
          if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
          const denied = rejectReason(req)
          if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
          if (req.method !== 'GET') return writeJson(res, 405, { ok: false, code: 'METHOD', message: 'GET only' })
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const id = url.searchParams.get('id') ?? ''
          if (!id) return writeJson(res, 400, { ok: false, code: 'BAD_REQUEST', message: 'id is required' })
          const result = await callCore('account.getSignatureImage', { id })
          if (!result.available) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: result.reason.message })
          const data = Buffer.from(result.value?.contentBase64 || '', 'base64')
          if (data.length === 0) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'image is missing' })
          res.writeHead(200, {
            'content-type': result.value?.mime || 'image/png',
            'content-length': data.length,
            'cache-control': 'no-store',
          })
          res.end(data)
          return undefined
        },
      }),
    )
    // ---- 界面上下文（读取用户当前操作位置，不需审批）------------------------
    route('/ui/state', async (body) => {
      return setUiState({
        messageId: typeof body.messageId === 'string' ? body.messageId.trim() : '',
        accountId: typeof body.accountId === 'string' ? body.accountId.trim() : '',
        folder: typeof body.folder === 'string' ? body.folder.trim() : '',
        tab: typeof body.tab === 'string' ? body.tab.trim() : '',
        updatedAt: new Date().toISOString(),
      })
    })

    route('/sync', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      const folder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : 'INBOX'
      const limit = body.limit === undefined ? 50 : Number(body.limit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be 1..200')
      if (body.reset === true) {
        const cleared = await callCore('sync.reset', { accountId, folder }, { timeoutMs: SYNC_TIMEOUT_MS })
        requireCoreResult(cleared)
      }
      return requireCoreResult(
        await callCore('sync.run', { accountId, folder, limit }, { timeoutMs: SYNC_TIMEOUT_MS }),
      )
    })

    route('/sync/all', async () => syncAllAccounts())

    // 诊断用：IDLE 工作线程状态
    route('/idle/status', async () => requireCoreResult(await callCore('idle.status', {})))

    // ---- 线程 / 历史回溯 ---------------------------------------------------
    route('/threads', async (body) => {
      const params = {}
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.folder === 'string' && body.folder.trim()) params.folder = body.folder.trim()
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('thread.list', params))
    })

    route('/thread', async (body) => {
      const threadId = requireText(body.threadId, 'threadId')
      return requireCoreResult(await callCore('thread.get', { threadId }))
    })

    route('/history/backfill', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      const folder = requireText(body.folder, 'folder')
      const params = { accountId, folder }
      if (typeof body.before === 'string' && body.before.trim()) params.before = body.before.trim()
      if (body.limit !== undefined) params.limit = Number(body.limit)
      return requireCoreResult(await callCore('history.backfill', params, { timeoutMs: SYNC_TIMEOUT_MS }))
    })

    // ---- 备份 --------------------------------------------------------------
    route('/backup', async () => requireCoreResult(await callCore('admin.backup', {}, { timeoutMs: 120_000 })))

    route('/backups', async () => requireCoreResult(await callCore('admin.backups', {})))

    // 从备份恢复：只允许 backups 目录内的文件；先把当前库另存，再替换并重启 Core
    route('/backups/restore', async (body) => {
      const source = requireText(body.path, 'path')
      const backupsDir = join(dataDir, 'backups')
      const resolved = resolve(source)
      const root = resolve(backupsDir)
      if (!resolved.startsWith(`${root}${sep}`)) {
        throw Object.assign(new Error('backup must live inside the backups directory'), { code: 'BAD_REQUEST' })
      }
      if (!existsSync(resolved)) throw Object.assign(new Error('backup file not found'), { code: 'NOT_FOUND' })

      try {
        await getCore().stop()
      } catch {
        // 已经停了也无所谓
      }
      markNotReady()

      mkdirSync(backupsDir, { recursive: true })
      const currentDb = join(dataDir, 'mail.db')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      let saved = ''
      if (existsSync(currentDb)) {
        saved = join(backupsDir, `pre-restore-${stamp}.db`)
        copyFileSync(currentDb, saved)
      }
      copyFileSync(resolved, currentDb)
      for (const suffix of ['-wal', '-shm']) {
        const stale = `${currentDb}${suffix}`
        if (existsSync(stale)) unlinkSync(stale)
      }

      await ensureCore()
      return { restored: resolved, savedCurrent: saved }
    })

    route('/sync/reset', async (body) => {
      const accountId = requireText(body.accountId, 'accountId')
      const folder = typeof body.folder === 'string' && body.folder.trim() ? body.folder.trim() : 'INBOX'
      return requireCoreResult(await callCore('sync.reset', { accountId, folder }, { timeoutMs: SYNC_TIMEOUT_MS }))
    })

    // ---- 日历与 CalDAV 双向同步 -------------------------------------------
    const registerUiDirectPost = (subpath, handle) => {
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: `${API_PREFIX}${subpath}`,
          auth: 'required',
          handler: async (req, res, peer) => {
            if (!peer) return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'authentication required' })
            const denied = rejectReason(req)
            if (denied) return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: denied })
            if (req.method !== 'POST') return writeJson(res, 405, { ok: false, code: 'METHOD', message: 'POST only' })
            if (String(req.headers['x-dsh-mail-ui'] || '').trim() !== '1') {
              return writeJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'direct send requires UI header' })
            }
            let body = {}
            try {
              body = await readJsonBody(req)
            } catch (error) {
              return writeJson(res, 400, {
                ok: false,
                code: 'BAD_BODY',
                message: error instanceof Error ? error.message : String(error),
              })
            }
            try {
              const value = await handle(body)
              return writeJson(res, 200, { ok: true, value })
            } catch (error) {
              const code = error?.code ?? 'BAD_REQUEST'
              const status =
                code === 'NOT_FOUND'
                  ? 404
                  : code === 'BAD_REQUEST'
                    ? 400
                    : code === 'FORBIDDEN'
                      ? 403
                      : code === 'CREDENTIAL_MISSING' || code === 'CALENDAR_CONFLICT'
                        ? 409
                        : 502
              return writeJson(res, status, { ok: false, code, message: error?.message ?? String(error) })
            }
          },
        }),
      )
    }

    const triggerCaldavPushSoon = (sourceId) => {
      if (!sourceId || sourceId === 'local_default') return
      void callCore('calendar.sync', { sourceId }, { timeoutMs: 60_000 })
        .then((res) => {
          if (res?.available) {
            broadcastSse?.('calendar', { event: 'calendar.synced', results: res.value?.results || [] })
          }
        })
        .catch((err) => log(`caldav push skipped (${sourceId}): ${err?.message ?? err}`))
    }

    route('/calendar/sources', async () => requireCoreResult(await callCore('calendar.sources', {})))

    route('/calendar/sources/save', async (body) => {
      const hasId = typeof body.id === 'string' && body.id.trim().length > 0
      const hasName = typeof body.name === 'string' && body.name.trim().length > 0
      if (hasId && !hasName && typeof body.color === 'string' && body.color.trim()) {
        const value = requireCoreResult(
          await callCore('calendar.sourceSave', { id: body.id.trim(), color: body.color.trim() }),
        )
        broadcastSse?.('calendar', { event: 'calendar.source.saved', sourceId: value?.source?.id || body.id.trim() })
        return value
      }
      const name = requireText(body.name, 'name')
      const params = {
        name,
        kind: typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'local',
        accountId: typeof body.accountId === 'string' ? body.accountId.trim() : '',
        caldavUrl: typeof body.caldavUrl === 'string' ? body.caldavUrl.trim() : '',
        calendarHomeUrl: typeof body.calendarHomeUrl === 'string' ? body.calendarHomeUrl.trim() : '',
        calendarUrl: typeof body.calendarUrl === 'string' ? body.calendarUrl.trim() : '',
        username: typeof body.username === 'string' ? body.username.trim() : '',
        reuseAccountCredential: body.reuseAccountCredential === true,
        color: typeof body.color === 'string' && body.color.trim() ? body.color.trim() : '#3b82f6',
        readOnly: body.readOnly === true,
        enabled: body.enabled !== false,
      }
      if (typeof body.id === 'string' && body.id.trim()) params.id = body.id.trim()
      if (typeof body.password === 'string' && body.password.length > 0) params.password = body.password
      if (body.clearPassword === true) {
        params.password = ''
        params.clearPassword = true
      }
      const value = requireCoreResult(await callCore('calendar.sourceSave', params))
      broadcastSse?.('calendar', { event: 'calendar.source.saved', sourceId: value?.source?.id || '' })
      return value
    })

    route('/calendar/sources/delete', async (body) => {
      const id = requireText(body.id, 'id')
      const value = requireCoreResult(await callCore('calendar.sourceDelete', { id }))
      broadcastSse?.('calendar', { event: 'calendar.source.deleted', sourceId: id })
      return value
    })

    route('/calendar/sources/discover', async (body) => {
      const params = {
        kind: typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim().toLowerCase() : 'caldav',
        caldavUrl: typeof body.caldavUrl === 'string' ? body.caldavUrl.trim() : '',
        calendarUrl: typeof body.calendarUrl === 'string' ? body.calendarUrl.trim() : '',
        username: typeof body.username === 'string' ? body.username.trim() : '',
        accountId: typeof body.accountId === 'string' ? body.accountId.trim() : '',
        reuseAccountCredential: body.reuseAccountCredential === true,
      }
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      if (typeof body.password === 'string' && body.password.length > 0) params.password = body.password
      return requireCoreResult(await callCore('calendar.discover', params, { timeoutMs: 45_000 }))
    })

    route('/calendar/sync', async (body) => {
      const params = { force: body.force === true }
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      const value = requireCoreResult(await callCore('calendar.sync', params, { timeoutMs: 120_000 }))
      broadcastSse?.('calendar', { event: 'calendar.synced', results: value?.results || [] })
      return value
    })

    route('/calendar/conflicts/resolve', async (body) => {
      const eventId = requireText(body.eventId, 'eventId')
      const strategy = requireText(body.strategy, 'strategy')
      const value = requireCoreResult(await callCore('calendar.resolveConflict', { eventId, strategy }, { timeoutMs: 45_000 }))
      broadcastSse?.('calendar', { event: 'calendar.conflict.resolved', eventId, strategy })
      return value
    })

    route('/calendar/events', async (body) => {
      const params = {}
      if (typeof body.start === 'string' && body.start.trim()) params.start = body.start.trim()
      if (typeof body.end === 'string' && body.end.trim()) params.end = body.end.trim()
      if (Array.isArray(body.sourceIds)) params.sourceIds = body.sourceIds.filter((s) => typeof s === 'string' && s.trim())
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.query === 'string' && body.query.trim()) params.query = body.query.trim()
      if (typeof body.expandRecurring === 'boolean') params.expandRecurring = body.expandRecurring
      if (typeof body.includeCancelled === 'boolean') params.includeCancelled = body.includeCancelled
      return requireCoreResult(await callCore('calendar.list', params))
    })

    route('/calendar/event', async (body) => {
      const id = requireText(body.id, 'id')
      return requireCoreResult(await callCore('calendar.get', { id }))
    })

    route('/calendar/events/save', async (body) => {
      const title = requireText(body.title, 'title')
      const startAt = requireText(body.startAt, 'startAt')
      const params = {
        title,
        startAt,
        endAt: typeof body.endAt === 'string' ? body.endAt.trim() : '',
        description: typeof body.description === 'string' ? body.description : '',
        location: typeof body.location === 'string' ? body.location : '',
        meetingUrl: typeof body.meetingUrl === 'string' ? body.meetingUrl.trim() : '',
        timezone: typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'Asia/Shanghai',
        allDay: body.allDay === true,
        rrule: typeof body.rrule === 'string' ? body.rrule.trim() : '',
        status: typeof body.status === 'string' && body.status.trim() ? body.status.trim() : 'confirmed',
        busyStatus: typeof body.busyStatus === 'string' && body.busyStatus.trim() ? body.busyStatus.trim() : 'busy',
        color: typeof body.color === 'string' ? body.color.trim() : '',
        organizerEmail: typeof body.organizerEmail === 'string' ? body.organizerEmail.trim() : '',
        organizerName: typeof body.organizerName === 'string' ? body.organizerName.trim() : '',
        attendees: Array.isArray(body.attendees) ? body.attendees : [],
        sourceMessageId: typeof body.sourceMessageId === 'string' ? body.sourceMessageId.trim() : '',
      }
      if (typeof body.id === 'string' && body.id.trim()) params.id = body.id.trim()
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      if (typeof body.uid === 'string' && body.uid.trim()) params.uid = body.uid.trim()
      if (Array.isArray(body.exdates)) params.exdates = body.exdates
      if (typeof body.recurrenceId === 'string' && body.recurrenceId.trim()) params.recurrenceId = body.recurrenceId.trim()
      if (body.reminderMinutes !== undefined && body.reminderMinutes !== null && body.reminderMinutes !== '') {
        params.reminderMinutes = Number(body.reminderMinutes)
      }
      const value = requireCoreResult(await callCore('calendar.save', params))
      broadcastSse?.('calendar', { event: 'calendar.event.saved', eventId: value?.event?.id || '' })
      if (value?.event?.syncState === 'dirty' && value?.event?.sourceId) {
        triggerCaldavPushSoon(value.event.sourceId)
      }
      return value
    })

    route('/calendar/events/delete', async (body) => {
      const id = requireText(body.id, 'id')
      const params = {
        id,
        scope: typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'series',
        occurrenceStartAt: typeof body.occurrenceStartAt === 'string' ? body.occurrenceStartAt.trim() : '',
      }
      const before = await callCore('calendar.get', { id })
      const sourceId = before.available ? before.value?.event?.sourceId : ''
      const value = requireCoreResult(await callCore('calendar.delete', params))
      broadcastSse?.('calendar', { event: 'calendar.event.deleted', eventId: id })
      if (sourceId && value?.mode && value.mode !== 'hard_delete') {
        triggerCaldavPushSoon(sourceId)
      }
      return value
    })

    route('/calendar/conflicts', async (body) => {
      const startAt = requireText(body.startAt, 'startAt')
      const endAt = requireText(body.endAt, 'endAt')
      const params = { startAt, endAt }
      if (typeof body.excludeEventId === 'string' && body.excludeEventId.trim()) params.excludeEventId = body.excludeEventId.trim()
      if (typeof body.excludeUid === 'string' && body.excludeUid.trim()) params.excludeUid = body.excludeUid.trim()
      return requireCoreResult(await callCore('calendar.conflicts', params))
    })

    route('/calendar/freebusy', async (body) => {
      const start = requireText(body.start, 'start')
      const end = requireText(body.end, 'end')
      const params = { start, end }
      if (body.durationMinutes !== undefined) params.durationMinutes = Number(body.durationMinutes)
      if (body.workStartHour !== undefined) params.workStartHour = Number(body.workStartHour)
      if (body.workEndHour !== undefined) params.workEndHour = Number(body.workEndHour)
      if (typeof body.timezone === 'string' && body.timezone.trim()) params.timezone = body.timezone.trim()
      if (typeof body.includeWeekends === 'boolean') params.includeWeekends = body.includeWeekends
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      return requireCoreResult(await callCore('calendar.freeBusy', params))
    })

    route('/calendar/import-ics', async (body) => {
      const ics = requireText(body.ics, 'ics')
      const params = { ics }
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      const value = requireCoreResult(await callCore('calendar.importIcs', params))
      broadcastSse?.('calendar', { event: 'calendar.imported', imported: value?.imported || 0 })
      return value
    })

    route('/calendar/export-ics', async (body) => {
      const params = {}
      if (typeof body.eventId === 'string' && body.eventId.trim()) params.eventId = body.eventId.trim()
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      if (typeof body.start === 'string' && body.start.trim()) params.start = body.start.trim()
      if (typeof body.end === 'string' && body.end.trim()) params.end = body.end.trim()
      return requireCoreResult(await callCore('calendar.exportIcs', params))
    })

    route('/calendar/invites', async (body) => {
      const messageId = requireText(body.messageId, 'messageId')
      return requireCoreResult(
        await callCore('calendar.invitesForMessage', { messageId, hydrate: body.hydrate === true }, { timeoutMs: 45_000 }),
      )
    })

    route('/calendar/invites/import', async (body) => {
      const inviteId = requireText(body.inviteId, 'inviteId')
      const params = { inviteId }
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      const value = requireCoreResult(await callCore('calendar.importInvite', params))
      broadcastSse?.('calendar', { event: 'calendar.invite.imported', eventId: value?.event?.id || '' })
      return value
    })

    // 仅限人类在邮件会议邀请卡片点击接受/暂定/拒绝直接发送 RSVP（需 X-DSH-Mail-UI: 1）
    registerUiDirectPost('/calendar/invites/rsvp', async (body) => {
      const inviteId = requireText(body.inviteId, 'inviteId')
      const status = requireText(body.status, 'status')
      const params = {
        inviteId,
        status,
        sendReply: body.sendReply !== false,
        comment: typeof body.comment === 'string' ? body.comment : '',
      }
      if (typeof body.sourceId === 'string' && body.sourceId.trim()) params.sourceId = body.sourceId.trim()
      const value = requireCoreResult(await callCore('calendar.rsvpDirect', params, { timeoutMs: 60_000 }))
      broadcastSse?.('calendar', { event: 'calendar.invite.rsvp', inviteId, status, eventId: value?.event?.id || '' })
      if (value?.sent) broadcastSse?.('mail', { event: 'mail.sent' })
      return value
    })

    // 仅限人类在新建/编辑日程弹窗主动勾选「发送会议邀请」直发（需 X-DSH-Mail-UI: 1）
    registerUiDirectPost('/calendar/events/send-invite', async (body) => {
      const eventId = requireText(body.eventId, 'eventId')
      const params = {
        eventId,
        method: typeof body.method === 'string' && body.method.trim() ? body.method.trim().toUpperCase() : 'REQUEST',
      }
      if (typeof body.accountId === 'string' && body.accountId.trim()) params.accountId = body.accountId.trim()
      const value = requireCoreResult(await callCore('calendar.sendInviteDirect', params, { timeoutMs: 60_000 }))
      if (value?.sent) broadcastSse?.('mail', { event: 'mail.sent', accountId: params.accountId || '' })
      return value
    })

    route('/calendar/reminders/snooze', async (body) => {
      const eventId = requireText(body.eventId, 'eventId')
      const minutes = body.minutes !== undefined ? Number(body.minutes) : 5
      return requireCoreResult(await callCore('calendar.snoozeReminder', { eventId, minutes }))
    })

    route('/calendar/config', async (body) => {
      const hasWrite =
        body.caldavSyncIntervalMinutes !== undefined ||
        body.caldavSyncIntervalMs !== undefined ||
        typeof body.remindersEnabled === 'boolean' ||
        typeof body.desktopNotifications === 'boolean'
      if (!hasWrite) {
        const cur = typeof calendarConfig === 'function' ? calendarConfig() : {}
        return {
          ...cur,
          caldavSyncIntervalMinutes: Math.round((Number(cur.caldavSyncIntervalMs) || 0) / 60_000),
        }
      }
      const cur = typeof calendarConfig === 'function' ? calendarConfig() : {}
      let caldavSyncIntervalMs = Number(cur.caldavSyncIntervalMs ?? 300_000)
      if (body.caldavSyncIntervalMinutes !== undefined && body.caldavSyncIntervalMinutes !== '') {
        const mins = Number(body.caldavSyncIntervalMinutes)
        if (!Number.isInteger(mins) || mins < 0) {
          throw Object.assign(new Error('caldavSyncIntervalMinutes must be a non-negative integer'), { code: 'BAD_REQUEST' })
        }
        caldavSyncIntervalMs = mins === 0 ? 0 : Math.max(MIN_INTERVAL_MS, mins * 60_000)
      } else if (body.caldavSyncIntervalMs !== undefined && body.caldavSyncIntervalMs !== '') {
        const ms = Number(body.caldavSyncIntervalMs)
        if (!Number.isInteger(ms) || ms < 0) {
          throw Object.assign(new Error('caldavSyncIntervalMs must be a non-negative integer'), { code: 'BAD_REQUEST' })
        }
        caldavSyncIntervalMs = ms === 0 ? 0 : Math.max(MIN_INTERVAL_MS, ms)
      }
      const remindersEnabled = typeof body.remindersEnabled === 'boolean' ? body.remindersEnabled : cur.remindersEnabled !== false
      const desktopNotifications = typeof body.desktopNotifications === 'boolean' ? body.desktopNotifications : cur.desktopNotifications === true

      const entry = findConfigEntry()
      if (entry) {
        await ctx.configEditor.edit(entry, (current) => ({
          ...current,
          caldavSyncIntervalMs,
          calendarRemindersEnabled: remindersEnabled,
          calendarDesktopNotifications: desktopNotifications,
        }))
      }
      const saved =
        typeof setCalendarConfig === 'function'
          ? setCalendarConfig({ caldavSyncIntervalMs, remindersEnabled, desktopNotifications })
          : { caldavSyncIntervalMs, remindersEnabled, desktopNotifications }
      return {
        ...saved,
        caldavSyncIntervalMinutes: Math.round((Number(saved.caldavSyncIntervalMs) || 0) / 60_000),
      }
    })

    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'mail: http bridge')
}
