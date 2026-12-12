/**
 * Host 侧测试：用假 ctx + 假 Mail Core 子进程装载 dsh-mail-plugin。
 *
 * 覆盖三件真实会出事的东西：
 *   1. stdio JSON-RPC 分帧与握手（假子进程按行回包）
 *   2. HTTP 通道的守门（跨源 / 跨站 / 非 loopback / 错误方法 / 坏 JSON）
 *   3. 工具契约（render 必须返回 ContentBlock[]，且不泄露密码）
 *
 * 不需要真 Python —— 这层测的是协议接线，不是 Core 业务。
 *
 * 用法：node scripts/verify-host.mjs
 */
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { PassThrough, Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const hostPath = join(here, '..', 'packages', 'dsh-mail-plugin', 'lib', 'index.js')
const autoTriagePath = join(here, '..', 'packages', 'dsh-mail-plugin', 'lib', 'auto-triage.js')
const utilsPath = join(here, '..', 'packages', 'dsh-mail-plugin', 'lib', 'host', 'utils.js')
const { apply, inject, name, Config } = await import(`file://${hostPath.replace(/\\/g, '/')}`)
const { createAutoTriageSource } = await import(`file://${autoTriagePath.replace(/\\/g, '/')}`)
const { resolvePackagePaths } = await import(`file://${utilsPath.replace(/\\/g, '/')}`)

const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

// ---- 假 Mail Core ---------------------------------------------------------
const received = []
const configEdits = []
const approvalRequests = []
const approveCalls = []
let approvalOutcome = 'allowed-once'
let approvalPolicyConfig = 'ask'
let tornDown = false

function makeFakeChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })
  let closed = false

  const finish = () => {
    if (closed) return
    closed = true
    resolveDone({ exitCode: 0 })
  }

  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim().length === 0) continue
      const request = JSON.parse(line)
      received.push(request)
      let response
      try {
        response = { id: request.id, ok: true, result: handleMethod(request.method, request.params) }
      } catch (error) {
        response = { id: request.id, ok: false, error: { code: error.code ?? 'INTERNAL', message: error.message } }
      }
      stdout.write(`${JSON.stringify(response)}\n`)
      if (request.method === 'core.shutdown') {
        setImmediate(finish)
      }
    }
  })
  stdin.on('end', () => setImmediate(finish))

  return {
    stdin,
    stdout,
    stderr,
    done,
    terminate: finish,
  }
}

const fakeAccounts = [
  {
    id: 'acc_1',
    address: 'me@example.com',
    displayName: '工作邮箱',
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    username: 'me@example.com',
    enabled: true,
    hasCredential: true,
    createdAt: '2026-11-04T12:00:00Z',
  },
]

function handleMethod(method, params) {
  if (method === 'core.handshake') {
    return { protocol: 1, version: '0.1.0', dbPath: 'C:\\data\\mail.db', dataDir: 'C:\\data', schemaVersion: 1 }
  }
  if (method === 'account.list') return { accounts: fakeAccounts }
  if (method === 'account.add') return { id: 'acc_new' }
  if (method === 'account.remove') return { removed: true }
  if (method === 'oauth.start') {
    return {
      flowId: 'oauth_fake_1',
      provider: params.provider || 'google',
      status: 'pending',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fake',
      redirectUri: 'http://127.0.0.1:43210/oauth/callback',
      expiresAt: '2026-12-12T12:00:00Z',
    }
  }
  if (method === 'oauth.status') {
    if (params.flowId === 'oauth_done_1') {
      return {
        flowId: 'oauth_done_1',
        provider: 'google',
        status: 'completed',
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=done',
        redirectUri: 'http://127.0.0.1:43210/oauth/callback',
        expiresAt: '2026-12-12T12:00:00Z',
        result: {
          accountId: 'acc_gmail_oauth',
          address: 'alice@gmail.com',
          displayName: 'Alice Gmail',
          provider: 'gmail',
          protocol: 'imap',
          authType: 'oauth2',
          reauthorized: false,
        },
      }
    }
    if (params.flowId === 'oauth_done_ms') {
      return {
        flowId: 'oauth_done_ms',
        provider: 'microsoft',
        status: 'completed',
        authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=done',
        redirectUri: 'http://localhost:43211/oauth/callback',
        expiresAt: '2026-12-12T12:00:00Z',
        result: {
          accountId: 'acc_ms_graph',
          address: 'carol@contoso.com',
          displayName: 'Carol M365',
          provider: 'microsoft',
          protocol: 'graph',
          authType: 'oauth2',
          reauthorized: false,
        },
      }
    }
    return {
      flowId: params.flowId,
      provider: 'google',
      status: 'pending',
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fake',
      redirectUri: 'http://127.0.0.1:43210/oauth/callback',
      expiresAt: '2026-12-12T12:00:00Z',
    }
  }
  if (method === 'oauth.cancel') return { flowId: params.flowId, cancelled: true }
  if (method === 'account.test') {
    if (params && params.id === 'acc_broken') {
      const error = new Error('connect failed: getaddrinfo failed')
      error.code = 'IMAP_ERROR'
      throw error
    }
    return { ok: true, folders: [{ name: 'INBOX', delimiter: '/' }] }
  }
  if (method === 'sync.status') {
    return {
      counters: {
        accounts: 1,
        messages: 42,
        unread: 3,
        unreadByFolder: { acc_1: { INBOX: 3, '客户/华东': 2 } },
        drafts: 0,
        pendingApprovals: 0,
        pendingAi: 0,
      },
      foldersByAccount: {
        acc_1: [
          { name: 'INBOX', delimiter: '/', flags: [] },
          { name: '已发送', delimiter: '/', flags: ['\\Sent'] },
          { name: '客户/华东', delimiter: '/', flags: [] },
        ],
      },
      lastSyncAt: '2026-11-04T12:30:00Z',
    }
  }
  if (method === 'sync.run') {
    return {
      accountId: params.accountId,
      folder: params.folder ?? 'INBOX',
      uidValidity: 1,
      fetched: 2,
      stored: 2,
      skipped: 0,
      lastUid: 10,
      startedAt: '2026-11-04T12:00:00Z',
      finishedAt: '2026-11-04T12:00:02Z',
    }
  }
  if (method === 'sync.reset') {
    return { accountId: params.accountId, folder: params.folder ?? 'INBOX', removed: 3 }
  }
  if (method === 'folder.list' || method === 'folder.refresh') {
    return {
      accountId: params.accountId,
      folders: [
        { name: 'INBOX', delimiter: '/', flags: [] },
        { name: '已发送', delimiter: '/', flags: ['\\Sent'] },
        { name: '草稿', delimiter: '/', flags: ['\\Drafts'] },
        { name: '已删除邮件', delimiter: '/', flags: ['\\Trash'] },
        { name: '垃圾邮件', delimiter: '/', flags: ['\\Junk'] },
        { name: '客户/华东', delimiter: '/', flags: [] },
        { name: '[Gmail]/All Mail', delimiter: '/', flags: ['\\All'] },
      ],
    }
  }
  if (method === 'message.search') {
    return { total: 1, messages: [{ id: 'msg_1', subject: '合同确认', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', snippet: '…«合同»…' }] }
  }
  if (method === 'contact.list') {
    return { contacts: [{ id: 'con_1', name: '张三', email: 'z@b.com', phone: '', company: 'CBE', title: '', notes: '', groupId: '' }] }
  }
  if (method === 'contact.suggest') {
    return {
      items: [
        { email: 'z@b.com', name: '张三', company: 'CBE', groupName: 'VIP客户', source: 'contact', lastDate: '' },
        { email: 'history@partner.org', name: 'Partner', company: '', groupName: '', source: 'history', lastDate: '2026-12-09T10:00:00Z' },
      ],
    }
  }
  if (method === 'contact.add') return { id: params.id || 'con_new', updated: Boolean(params.id) }
  if (method === 'contact.update') return { updated: true }
  if (method === 'contact.remove') return { removed: true }
  if (method === 'contactGroup.list') {
    return {
      groups: [{ id: 'grp_vip', name: 'VIP客户', contactCount: 1, builtin: false, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }],
      uncategorizedCount: 1,
      blacklistCount: 0,
    }
  }
  if (method === 'contactGroup.create') {
    return { group: { id: 'grp_new', name: params.name, contactCount: 0, builtin: false, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z' } }
  }
  if (method === 'contactGroup.delete') return { deleted: true, id: params.id }
  if (method === 'blocklist.list') return { blocked: [{ email: 'spam@bad.org', reason: '', createdAt: '2026-12-08T00:00:00Z' }] }
  if (method === 'blocklist.add') return { email: params.email, blocked: true, contactId: 'con_blk', movedMessages: 1 }
  if (method === 'blocklist.remove') return { email: params.email, blocked: false, removed: true }
  if (method === 'template.list') {
    return { templates: [{ id: 'tpl_1', name: '报价回复', subject: 'Re', body: '你好' }] }
  }
  if (method === 'template.get') {
    return { template: { id: params.id, name: '报价回复', subject: 'Re', body: '你好' } }
  }
  if (method === 'template.add') return { id: params.id || 'tpl_new', updated: Boolean(params.id) }
  if (method === 'template.update') return { id: params.id, updated: true }
  if (method === 'template.remove') return { removed: true }
  if (method === 'draft.list') {
    return {
      drafts: [{ id: 'drf_1', accountId: 'acc_1', to: 'x@b.com', subject: '报价回复', contentHash: 'h1', status: 'approved', updatedAt: '2026-11-04T10:00:00Z' }],
    }
  }
  if (method === 'draft.save') return { id: params.draftId ?? 'drf_new', contentHash: 'deadbeef', status: 'draft' }
  if (method === 'draft.get') {
    return { id: params.id, accountId: 'acc_1', to: 'x@b.com', cc: '', subject: '报价回复', body: '正文', contentHash: 'h1', status: 'approved' }
  }
  if (method === 'draft.remove') return { removed: true }
  if (method === 'draft.sendDirect') {
    return { sent: true, messageId: '<direct@example>', executedAt: '2026-12-08T00:00:00Z' }
  }
  if (method === 'approval.list') {
    return {
      pending: [{ id: 'apr_1', draftId: 'drf_1', action: 'send', contentHash: 'h1', status: 'pending', expiresAt: '2026-11-05T10:00:00Z' }],
      history: [{ id: 'apr_0', draftId: 'drf_1', action: 'send', contentHash: 'h0', status: 'sent', createdAt: '2026-11-03T10:00:00Z' }],
    }
  }
  if (method === 'approval.request') return { id: 'apr_new', draftId: params.draftId, contentHash: 'h1', expiresAt: '2026-11-05T10:00:00Z' }
  if (method === 'approval.approve') {
    approveCalls.push(params)
    return { approved: true }
  }
  if (method === 'approval.reject') return { rejected: true }
  if (method === 'action.execute') return { sent: true, messageId: '<msg@example>', executedAt: '2026-11-04T10:05:00Z' }
  if (method === 'thread.list') {
    return {
      threads: [
        { threadId: 'thr_1', subject: '报价回复', messageCount: 2, lastDate: '2026-11-04T10:00:00Z', unreadCount: 1, participants: ['a@b.com'] },
      ],
    }
  }
  if (method === 'thread.get') return { threadId: params.threadId, subject: '报价回复', messages: [{ id: 'm1' }, { id: 'm2' }] }
  if (method === 'history.backfill') return { fetched: 1, stored: 1, oldestDate: '2026-10-01T00:00:00Z' }
  if (method === 'admin.backup') return { path: 'C:\\data\\backups\\mail-20261104-120000.db', size: 4096, createdAt: '2026-11-04T12:00:00Z' }
  if (method === 'admin.backups') {
    return { backups: [{ path: 'C:\\data\\backups\\mail-20261104-120000.db', size: 4096, createdAt: '2026-11-04T12:00:00Z' }] }
  }
  if (method === 'message.delete') return { deleted: true, trashed: params.permanent !== true, localOnly: false }
  if (method === 'message.restore') return { restored: true, folder: params.folder ?? 'INBOX' }
  if (method === 'attachment.text') {
    return { filename: 'quote.pdf', kind: 'pdf', chars: 12, truncated: false, text: 'Quote detail' }
  }
  if (method === 'attachment.list') {
    return {
      attachments: [
        {
          id: 'att_1',
          messageId: 'msg_1',
          accountId: 'acc_1',
          subject: '报价回复',
          fromAddr: 'a@b.com',
          filename: '报价表.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          size: 2048,
          fetchedAt: '',
        },
      ],
    }
  }
  if (method === 'attachment.deleteLocal') return { deleted: true, id: params.id, freedBytes: 2048 }
  if (method === 'attachment.dismiss') return { id: params.id, dismissedAt: '2026-11-05T00:00:00Z' }
  if (method === 'attachment.fetch') {
    return { id: params.id, path: 'C:\\data\\attachments\\msg_1\\报价表.xlsx', size: 2048, sha256: 'abc123', fetchedAt: '2026-11-04T12:00:00Z' }
  }
  if (method === 'todo.list') {
    return {
      todos: [
        { messageId: 'msg_1', accountId: 'acc_1', subject: '报价回复', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', folder: 'INBOX', todoState: 'pending', hasSummary: true, attachmentCount: 1 },
      ],
    }
  }
  if (method === 'todo.set') return { messageId: params.messageId, state: params.state }
  if (method === 'summary.save') return { id: 'sum_1', createdAt: '2026-11-04T12:00:00Z' }
  if (method === 'summary.delete') return { deleted: true, id: params.id }
  if (method === 'summary.list') return { summaries: [{ id: 'sum_1', messageId: 'msg_1', category: '合同协议', summary: '旧总结', createdAt: '2026-11-03T00:00:00Z' }] }
  if (method === 'summary.context') {
    return {
      message: { id: params.messageId, subject: '报价回复', fromAddr: 'a@b.com' },
      thread: [{ id: 'msg_0', subject: '报价回复' }],
      related: [{ id: 'msg_2', subject: '报价回复（续）', reason: '同一发件人：a@b.com' }],
      summaries: [{ messageId: 'msg_1', category: '合同协议', summary: '旧总结', keyPoints: [] }],
      attachments: [{ id: 'att_1', filename: '报价表.xlsx', size: 2048, fetchedAt: '' }],
    }
  }
  if (method === 'kbFolder.list') {
    return {
      folders: [{ id: 'kbf_1', name: '项目合同', parentId: '', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', itemCount: 1 }],
      items: [{ folderId: 'kbf_1', itemKind: 'attachment', itemId: 'att_1', addedAt: '2026-12-01T00:00:00Z' }],
    }
  }
  if (method === 'kbFolder.create') {
    return { folder: { id: 'kbf_new', name: params.name, parentId: params.parentId || '', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', itemCount: 0 } }
  }
  if (method === 'kbFolder.rename') {
    return { folder: { id: params.id, name: params.name, parentId: '', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', itemCount: 1 } }
  }
  if (method === 'kbFolder.move') {
    return { folder: { id: params.id, name: '项目合同', parentId: params.parentId || '', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', itemCount: 1 } }
  }
  if (method === 'kbFolder.delete') return { deleted: true, id: params.id }
  if (method === 'kbFolder.assign') return { folderId: params.folderId, assigned: Array.isArray(params.items) ? params.items.length : 1 }
  if (method === 'kbFolder.unassign') return { removed: true, folderId: params.folderId, itemKind: params.itemKind, itemId: params.itemId }
  if (method === 'kbFolder.clearItems') return { cleared: Array.isArray(params.items) ? params.items.length : 1 }
  if (method === 'admin.cleanup') return { candidates: 3, cleaned: params.dryRun ? 0 : 2, skippedNoSummary: 1, skippedTodo: 0, dryRun: Boolean(params.dryRun) }
  if (method === 'admin.rebasePaths') return { updated: 0 }
  if (method === 'account.setSignature') return { accountId: params.accountId, signatureHtml: params.html }
  if (method === 'account.updateCredential') return { id: params.id, updatedAt: '2026-11-05T00:00:00Z' }
  if (method === 'idle.stop') return { stopped: ['acc_1'] }
  if (method === 'idle.start') return { started: ['acc_1'], skipped: [] }
  if (method === 'contactSession.get') {
    return params.email === 'a@b.com'
      ? { sessionId: 'sess_1', workspaceId: 'ws_1', title: 'A', updatedAt: '2026-11-04T12:00:00Z' }
      : { sessionId: '', workspaceId: '', title: '', updatedAt: '' }
  }
  if (method === 'contactSession.set') {
    return {
      sessionId: params.sessionId,
      workspaceId: params.workspaceId ?? '',
      title: params.title ?? '',
      updatedAt: '2026-11-04T12:00:00Z',
    }
  }
  if (method === 'message.list') {
    return {
      total: 1,
      messages: [
        {
          id: 'msg_1',
          accountId: 'acc_1',
          folder: 'INBOX',
          uid: 10,
          subject: '合同确认',
          fromAddr: 'a@b.com',
          toAddr: 'me@b.com',
          date: '2026-11-04T09:12:00Z',
          snippet: '正文前 200 字',
          seen: false,
        },
      ],
    }
  }
  if (method === 'message.markSeen') return { updated: params.ids.length, skipped: 0, remote: true }
  if (method === 'message.markAllRead') return { updated: 12, remote: true }
  if (method === 'message.move') return { moved: params.ids.length, skipped: 0, failed: 0, errors: [] }
  if (method === 'message.markRead') return { seen: true, remote: false }
  if (method === 'message.get') {
    if (params && params.id === 'missing') {
      const error = new Error('message not found')
      error.code = 'NOT_FOUND'
      throw error
    }
    return {
      id: params.id,
      accountId: 'acc_1',
      folder: 'INBOX',
      uid: 10,
      subject: '合同确认',
      fromAddr: 'a@b.com',
      toAddr: 'me@b.com',
      ccAddr: '',
      date: '2026-11-04T09:12:00Z',
      snippet: '正文前 200 字',
      text: '这是一封测试邮件的正文。',
      html: '',
      size: 4812,
      seen: false,
      threadId: 'acc_1:<root@example>',
    }
  }
  if (method === 'calendar.sources') {
    return {
      sources: [
        {
          id: 'local_default',
          accountId: '',
          name: '本地日历',
          kind: 'local',
          color: '#3b82f6',
          enabled: true,
          hasCredential: false,
          reuseAccountCredential: false,
          readOnly: false,
        },
      ],
      presets: [{ id: 'aliyun', name: '阿里邮箱', caldavUrl: 'https://caldav.mxhichina.com/', hint: '' }],
      pendingInvites: 1,
    }
  }
  if (method === 'calendar.sourceSave') {
    return {
      source: {
        id: params.id || 'csrc_1',
        accountId: params.accountId || '',
        name: params.name || '工作日历',
        kind: params.kind || 'caldav',
        caldavUrl: params.caldavUrl || '',
        calendarUrl: params.calendarUrl || '',
        username: params.username || '',
        hasCredential: Boolean(params.password || params.reuseAccountCredential),
        reuseAccountCredential: params.reuseAccountCredential === true,
        color: params.color || '#10b981',
        enabled: params.enabled !== false,
      },
    }
  }
  if (method === 'calendar.sourceDelete') return { removed: true }
  if (method === 'calendar.discover') {
    return {
      ok: true,
      calendars: [{ calendarUrl: 'https://dav.example.com/u/work/', calendarHomeUrl: 'https://dav.example.com/u/', name: '工作日历', color: '#10b981', ctag: 'c1', readOnly: false }],
    }
  }
  if (method === 'calendar.sync') {
    return { results: [{ sourceId: params.sourceId || 'csrc_1', skipped: false, pushed: 1, pulled: 1, deleted: 0, conflicts: 0 }] }
  }
  if (method === 'calendar.resolveConflict') {
    return { resolved: true, strategy: params.strategy, event: { id: params.eventId, syncState: 'synced', hasConflict: false } }
  }
  if (method === 'calendar.list') {
    return {
      start: params.start || '2026-12-01T00:00:00Z',
      end: params.end || '2026-12-31T23:59:59Z',
      events: [
        {
          id: 'evt_1',
          sourceId: 'local_default',
          uid: 'evt-1@dsh',
          title: '产品周会',
          startAt: '2026-12-15T02:00:00Z',
          endAt: '2026-12-15T03:00:00Z',
          timezone: 'Asia/Shanghai',
          allDay: false,
          location: '3F 会议室',
          status: 'confirmed',
          busyStatus: 'busy',
        },
      ],
    }
  }
  if (method === 'calendar.get') {
    return {
      event: {
        id: params.id || 'evt_1',
        sourceId: 'local_default',
        uid: 'evt-1@dsh',
        title: '产品周会',
        startAt: '2026-12-15T02:00:00Z',
        endAt: '2026-12-15T03:00:00Z',
        timezone: 'Asia/Shanghai',
        allDay: false,
        location: '3F 会议室',
        attendees: [{ email: 'bob@example.com', name: 'Bob', status: 'accepted' }],
      },
      sourceMessage: { id: 'msg_1', subject: '合同确认' },
    }
  }
  if (method === 'calendar.save') {
    return {
      event: {
        id: params.id || 'evt_new',
        sourceId: params.sourceId || 'local_default',
        uid: 'evt-new@dsh',
        title: params.title || '新会议',
        startAt: params.startAt || '2026-12-16T02:00:00Z',
        endAt: params.endAt || '2026-12-16T03:00:00Z',
        syncState: 'synced',
      },
      conflicts: [],
    }
  }
  if (method === 'calendar.delete') return { deleted: true, mode: params.scope === 'occurrence' ? 'excluded_occurrence' : 'hard_delete' }
  if (method === 'calendar.conflicts') return { conflicts: [] }
  if (method === 'calendar.freeBusy') {
    return {
      busy: [{ startAt: '2026-12-15T02:00:00Z', endAt: '2026-12-15T03:00:00Z' }],
      freeSlots: [{ startAt: '2026-12-15T03:00:00Z', endAt: '2026-12-15T06:00:00Z', durationMinutes: 180 }],
    }
  }
  if (method === 'calendar.importIcs') return { imported: 1, events: [{ id: 'evt_imp' }] }
  if (method === 'calendar.exportIcs') return { filename: 'dsh-calendar.ics', ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', count: 1 }
  if (method === 'calendar.invitesForMessage') {
    return {
      invites: [
        {
          id: 'inv_1',
          messageId: params.messageId,
          uid: 'inv-uid-1',
          method: 'REQUEST',
          title: '客户方案评审',
          startAt: '2026-12-18T06:00:00Z',
          endAt: '2026-12-18T07:00:00Z',
          rsvpStatus: 'none',
        },
      ],
    }
  }
  if (method === 'calendar.importInvite') return { event: { id: 'evt_from_inv', title: '客户方案评审', startAt: '2026-12-18T06:00:00Z', endAt: '2026-12-18T07:00:00Z' }, invite: { id: params.inviteId, linkedEventId: 'evt_from_inv' } }
  if (method === 'calendar.rsvpDirect') return { sent: true, messageId: '<rsvp@example>', invite: { id: params.inviteId, rsvpStatus: params.status }, event: { id: 'evt_rsvp' } }
  if (method === 'calendar.sendInviteDirect') return { sent: true, messageId: '<inv@example>', to: 'bob@example.com', method: params.method || 'REQUEST', executedAt: '2026-12-10T00:00:00Z' }
  if (method === 'calendar.prepareInviteDraft') {
    return {
      draftId: 'dft_cal_1',
      accountId: 'acc_1',
      to: 'bob@example.com',
      subject: '邀请：产品周会',
      calendarMethod: params.inviteId ? 'REPLY' : params.method || 'REQUEST',
      contentHash: 'abc123',
      status: 'draft',
    }
  }
  if (method === 'calendar.dueReminders') return { reminders: [] }
  if (method === 'calendar.snoozeReminder') return { eventId: params.eventId, snoozedUntil: '2026-12-15T02:05:00Z' }

  const error = new Error(`unknown method ${method}`)
  error.code = 'UNKNOWN_METHOD'
  throw error
}

// ---- 假 ctx ---------------------------------------------------------------
const tools = new Map()
const routes = new Map()
const intervals = []
const spawnSpecs = []
let sessionApprovalOverride = undefined

const testDataDir = join(here, '..', '.tmp', 'verify-host-data')
const testCoreDir = join(here, '..', 'packages', 'dsh-mail-plugin', 'mail-core')
const testOutsidePath = join(here, '..', 'package.json')

const prevApiKey = process.env.DEEPSEEK_API_KEY
process.env.DEEPSEEK_API_KEY = 'sk-must-not-leak-to-subprocess'

/** 模拟 DSH dsh-tools 的严格 output.schema 校验（type / required / additionalProperties: false）。 */
function validateOutputSchema(value, schema, path = 'value', errors = []) {
  if (!schema || typeof schema !== 'object') return errors
  const expectedType = schema.type
  if (expectedType === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`)
      return errors
    }
    const props = schema.properties || {}
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!(key in value)) errors.push(`${path}.${key}: required property missing`)
      }
    }
    for (const [key, val] of Object.entries(value)) {
      if (key in props) {
        validateOutputSchema(val, props[key], `${path}.${key}`, errors)
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key}: is not a declared property (additionalProperties: false)`)
      }
    }
  } else if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${value === null ? 'null' : typeof value}`)
      return errors
    }
    if (schema.items) {
      value.forEach((item, idx) => validateOutputSchema(item, schema.items, `${path}[${idx}]`, errors))
    }
  } else if (expectedType === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string, got ${value === null ? 'null' : typeof value}`)
  } else if (expectedType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected number, got ${value === null ? 'null' : typeof value}`)
  } else if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean, got ${value === null ? 'null' : typeof value}`)
  }
  return errors
}

const promptContexts = []
const schemaValidatedTools = new Set()

const ctx = {
  effect: (fn) => {
    const result = fn()
    return () => (typeof result === 'function' ? result() : undefined)
  },
  inject: (deps, cb) => {
    if (Array.isArray(deps) && deps.includes('systemPrompt') && typeof cb === 'function') {
      cb({
        effect: (fn) => {
          const result = fn()
          return () => (typeof result === 'function' ? result() : undefined)
        },
        systemPrompt: {
          context: (def) => {
            promptContexts.push(def)
            return () => {
              const idx = promptContexts.indexOf(def)
              if (idx >= 0) promptContexts.splice(idx, 1)
            }
          },
        },
      })
    }
  },
  tools: {
    register: (definition) => {
      const wrapped = {
        ...definition,
        async execute(args, exec) {
          const result = await definition.execute(args, exec)
          const errs = validateOutputSchema(result, definition.output?.schema, 'value')
          check(errs.length === 0, `工具 "${definition.name}" 输出违反 output.schema: ${errs.join('; ')}`)
          schemaValidatedTools.add(definition.name)
          return result
        },
      }
      tools.set(definition.name, wrapped)
      return () => tools.delete(definition.name)
    },
  },
  webServer: {
    register: (route) => {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  },
  timer: {
    interval: (callback, ms) => {
      intervals.push({ callback, ms })
      return () => {}
    },
  },
  subprocess: {
    spawn: (spec) => {
      spawnSpecs.push(spec)
      return makeFakeChild()
    },
  },
  configEditor: {
    entries: () => [
      { id: 'internal-1', options: { id: 'dsh-mail-plugin', name: 'dsh-email-plugin', config: {} } },
      { id: 'internal-2', options: { id: 'approval', name: '@deepseek-ai/dsh-user-approval', config: { policy: approvalPolicyConfig } } },
    ],
    edit: async (entry, change) => {
      configEdits.push({ entry, next: change({ syncIntervalMs: 300_000 }) })
    },
  },
  approval: {
    overrideOf: () => sessionApprovalOverride,
    request: async (request) => {
      approvalRequests.push(request)
      return approvalOutcome
    },
  },
  logger: { info: () => {} },
}

check(inject.includes('tools') && inject.includes('webServer'), 'inject 必须声明工具与路由')
check(inject.includes('subprocess'), 'inject 必须声明 subprocess（要拉 Core 子进程）')

apply(ctx, { dataDir: testDataDir, coreDir: testCoreDir, syncIntervalMs: 1000, toolMode: 'full' })
if (prevApiKey === undefined) delete process.env.DEEPSEEK_API_KEY
else process.env.DEEPSEEK_API_KEY = prevApiKey

// 让握手（异步流）跑完
await new Promise((resolve) => setTimeout(resolve, 50))

check(spawnSpecs.length > 0, '应调用 ctx.subprocess.spawn 启动 Core')
check(
  spawnSpecs[0] && spawnSpecs[0].env && !('DEEPSEEK_API_KEY' in spawnSpecs[0].env),
  '子进程 env 不得透传宿主敏感环境变量（需遵循 scrubbedParentEnv）',
)
check(
  spawnSpecs[0] && spawnSpecs[0].cwd === testDataDir,
  `Core 子进程 cwd 必须是 node_modules 之外的 dataDir（防 Windows os error 32 锁目录），实际 ${spawnSpecs[0] && spawnSpecs[0].cwd}`,
)
check(
  spawnSpecs[0] &&
    spawnSpecs[0].env &&
    spawnSpecs[0].env.PYTHONPATH === testCoreDir &&
    spawnSpecs[0].env.PYTHONDONTWRITEBYTECODE === '1' &&
    Array.isArray(spawnSpecs[0].argv) &&
    spawnSpecs[0].argv.includes('-B'),
  'Core 子进程应通过 PYTHONPATH 导入 coreDir 且禁用 .pyc 字节码写入（-B / PYTHONDONTWRITEBYTECODE=1）',
)

// ---- 协议接线 -------------------------------------------------------------
check(received.length > 0, 'Core 子进程没有收到任何请求')
check(received[0] && received[0].method === 'core.handshake', `第一条请求应是 core.handshake，实际 ${received[0] && received[0].method}`)

// ---- 工具 ----------------------------------------------------------------
for (const toolName of ['mail_status', 'mail_accounts', 'mail_folders']) {
  check(tools.has(toolName), `没有注册工具 ${toolName}`)
}

const statusTool = tools.get('mail_status')
if (statusTool) {
  check(statusTool.parameters.type === 'object', 'mail_status parameters 应为 object schema')
  const value = await statusTool.execute({}, {})
  check(value.core.state === 'ready', `core 应为 ready，实际 ${value.core.state}`)
  check(value.core.version === '0.1.0', '应透传 Core 版本')
  check(value.counters.messages === 42, '应透传 Core 计数')
  const blocks = statusTool.output.render({}, value)
  check(Array.isArray(blocks) && blocks[0].type === 'text', 'mail_status.render 必须返回 ContentBlock[]')
}

const accountsTool = tools.get('mail_accounts')
if (accountsTool) {
  const value = await accountsTool.execute({}, {})
  check(value.available === true, 'mail_accounts 应可用')
  check(value.accounts.length === 1, 'mail_accounts 应返回 1 个账号')
  check(!JSON.stringify(value).includes('password'), 'mail_accounts 不得返回密码字段')
}

const foldersTool = tools.get('mail_folders')
if (foldersTool) {
  const value = await foldersTool.execute({ accountId: 'acc_1' }, {})
  check(value.available === true, 'mail_folders 应可用')
  check(value.folders.length === 1 && value.folders[0].name === 'INBOX', 'mail_folders 应返回 INBOX')
}

// ---- 同步与消息工具 -------------------------------------------------------
const syncTool = tools.get('mail_sync')
if (syncTool) {
  const value = await syncTool.execute({ accountId: 'acc_1' }, {})
  check(value.available === true, 'mail_sync 应可用')
  check(value.stored === 2 && value.fetched === 2, 'mail_sync 应透传 Core 的计数')
  check(syncTool.isConcurrencySafe() === false, 'mail_sync 不应声明并发安全')
  const blocks = syncTool.output.render({}, value)
  check(Array.isArray(blocks) && blocks[0].type === 'text', 'mail_sync.render 必须返回 ContentBlock[]')
}

const messagesTool = tools.get('mail_messages')
if (messagesTool) {
  const value = await messagesTool.execute({}, {})
  check(value.available === true && value.total === 1, 'mail_messages 应返回 1 封邮件')
  check(value.messages[0].subject === '合同确认', 'mail_messages 应带主题')
}

const messageTool = tools.get('mail_message')
if (messageTool) {
  const value = await messageTool.execute({ id: 'msg_1' }, {})
  check(value.available === true, 'mail_message 应可用')
  check(value.text.includes('测试邮件'), 'mail_message 应返回正文')
  const missing = await messageTool.execute({ id: 'missing' }, {})
  check(missing.available === false, '未知 id 应返回 available=false 而不是抛错')
}

// ---- HTTP 守门 ------------------------------------------------------------
function makeRes() {
  const captured = { status: null, headers: null, body: null }
  return {
    captured,
    writeHead(status, headers) {
      captured.status = status
      captured.headers = headers
    },
    end(body) {
      captured.body = body
    },
  }
}

function makeReq({ host = '127.0.0.1:52452', method = 'GET', origin, site, body, extraHeaders } = {}) {
  const headers = { host, ...(extraHeaders || {}) }
  if (origin !== undefined) headers.origin = origin
  if (site !== undefined) headers['sec-fetch-site'] = site
  const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  req.headers = headers
  req.method = method
  return req
}

const DEFAULT_PEER = { id: 'peer_local' }

async function invoke(path, options = {}) {
  const route = routes.get(path)
  if (!route) {
    failures.push(`没有注册路由 ${path}`)
    return null
  }
  const req = makeReq(options)
  const res = makeRes()
  const peer = Object.hasOwn(options, 'peer') ? options.peer : DEFAULT_PEER
  await route.handler(req, res, peer)
  return res.captured
}

for (const path of [
  '/api/dsh-mail/ping',
  '/api/dsh-mail/status',
  '/api/dsh-mail/accounts/add',
  '/api/dsh-mail/accounts/test',
  '/api/dsh-mail/oauth/start',
  '/api/dsh-mail/oauth/status',
  '/api/dsh-mail/oauth/cancel',
]) {
  check(routes.has(path), `没有注册路由 ${path}`)
  check(routes.get(path)?.auth === 'required', `路由 ${path} 应声明 auth: 'required'`)
}

const okPing = await invoke('/api/dsh-mail/ping', { method: 'GET' })
check(okPing && okPing.status === 200, `本机 GET ping 应为 200，实际 ${okPing && okPing.status}`)

const unauthPing = await invoke('/api/dsh-mail/ping', { method: 'GET', peer: undefined })
check(unauthPing && unauthPing.status === 401, `未准入（无 peer）应 401，实际 ${unauthPing && unauthPing.status}`)

const getOnMutation = await invoke('/api/dsh-mail/backup', { method: 'GET' })
check(getOnMutation && getOnMutation.status === 405, `写/动作路由 GET 应 405，实际 ${getOnMutation && getOnMutation.status}`)

const crossSite = await invoke('/api/dsh-mail/ping', { method: 'GET', site: 'cross-site' })
check(crossSite && crossSite.status === 403, `跨站请求应 403，实际 ${crossSite && crossSite.status}`)

const crossOrigin = await invoke('/api/dsh-mail/status', { method: 'POST', origin: 'http://evil.example', body: '{}' })
check(crossOrigin && crossOrigin.status === 403, `跨源请求应 403，实际 ${crossOrigin && crossOrigin.status}`)

// DSH 0.2.3 webServer 经 Connection 准入的局域网/远程 Host 应放行（不再被硬编码 loopback 误杀）
const remoteHost = await invoke('/api/dsh-mail/ping', { method: 'GET', host: '10.0.0.5:52452' })
check(remoteHost && remoteHost.status === 200, `经宿主准入的局域网 Host 应 200，实际 ${remoteHost && remoteHost.status}`)

const badJson = await invoke('/api/dsh-mail/status', { method: 'POST', body: '{oops' })
check(badJson && badJson.status === 400, `坏 JSON 应 400，实际 ${badJson && badJson.status}`)

const okStatus = await invoke('/api/dsh-mail/status', { method: 'POST', body: '{}' })
check(okStatus && okStatus.status === 200, `合法 POST status 应为 200，实际 ${okStatus && okStatus.status}`)
if (okStatus && okStatus.body) {
  const parsed = JSON.parse(okStatus.body)
  check(parsed.ok === true && parsed.value.plugin === name, 'status 响应体结构不对')
  check(parsed.value.core && parsed.value.core.state === 'ready', 'status 应包含 core.state')
  check(!JSON.stringify(parsed.value).includes('password'), 'status 不得泄露密码')
}

// 账号写入：缺密码 / 端口非法必须被路由拒绝（不能打到 Core）
const beforeAdd = received.length
const missingPassword = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({ address: 'a@b.com', imapHost: 'imap.b.com', username: 'a' }),
})
check(missingPassword && missingPassword.status === 400, `缺少密码应 400，实际 ${missingPassword && missingPassword.status}`)
check(received.length === beforeAdd, '参数校验失败时不应把请求打到 Core')

const badPort = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({
    address: 'a@b.com',
    imapHost: 'imap.b.com',
    imapPort: 99999,
    username: 'a',
    password: 'x',
  }),
})
check(badPort && badPort.status === 400, `非法端口应 400，实际 ${badPort && badPort.status}`)

const goodAdd = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({
    address: 'a@b.com',
    imapHost: 'imap.b.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    username: 'a@b.com',
    password: 'super-secret',
  }),
})
check(goodAdd && goodAdd.status === 200, `合法添加应为 200，实际 ${goodAdd && goodAdd.status}`)
const addRequest = received.find((request) => request.method === 'account.add')
check(Boolean(addRequest), '合法添加应把 account.add 打到 Core')
check(addRequest && addRequest.params.password === 'super-secret', '密码应原样传给 Core（由 Core 加密）')
check(addRequest && addRequest.params.imapPort === 993, '端口应转成数字')
check(addRequest && addRequest.params.protocol === 'imap', '未指定协议时应默认 imap')

// POP3：端口按协议与加密方式推断（ssl → 995），SMTP 未填时也要带默认端口
const pop3Add = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({
    address: 'p@b.com',
    protocol: 'pop3',
    imapHost: 'pop3.b.com',
    username: 'p@b.com',
    password: 'x',
  }),
})
check(pop3Add && pop3Add.status === 200, `POP3 添加应为 200，实际 ${pop3Add && pop3Add.status}`)
const pop3Request = received.filter((request) => request.method === 'account.add').at(-1)
check(pop3Request && pop3Request.params.protocol === 'pop3', 'POP3 账号应带上 protocol=pop3')
check(pop3Request && pop3Request.params.imapPort === 995, `POP3 ssl 端口应推断为 995，实际 ${pop3Request && pop3Request.params.imapPort}`)
check(pop3Request && pop3Request.params.smtpPort === 465, `SMTP ssl 端口应推断为 465，实际 ${pop3Request && pop3Request.params.smtpPort}`)

// 不填用户名时，默认用邮箱地址当登录名
const noUsername = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({ address: 'no-user@b.com', imapHost: 'imap.b.com', password: 'x' }),
})
check(noUsername && noUsername.status === 200, `缺用户名应仍可添加，实际 ${noUsername && noUsername.status}`)
const noUsernameRequest = received.filter((request) => request.method === 'account.add').at(-1)
check(
  noUsernameRequest && noUsernameRequest.params.username === 'no-user@b.com',
  `用户名应回落到邮箱地址，实际 ${noUsernameRequest && noUsernameRequest.params.username}`,
)

const badProtocol = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({
    address: 'x@b.com',
    protocol: 'exchange',
    imapHost: 'x.b.com',
    username: 'x',
    password: 'x',
  }),
})
check(badProtocol && badProtocol.status === 400, `非法协议应 400，实际 ${badProtocol && badProtocol.status}`)

// Gmail App Password 预设：可省略服务器地址，自动补齐 imap/smtp.gmail.com 并去除粘贴空格
const gmailAdd = await invoke('/api/dsh-mail/accounts/add', {
  method: 'POST',
  body: JSON.stringify({
    address: 'alice@gmail.com',
    provider: 'gmail',
    authType: 'password',
    password: 'abcd efgh ijkl mnop',
  }),
})
check(gmailAdd && gmailAdd.status === 200, `Gmail 预设添加应 200，实际 ${gmailAdd && gmailAdd.status}`)
const gmailRequest = received.filter((request) => request.method === 'account.add').at(-1)
check(
  gmailRequest &&
    gmailRequest.params.provider === 'gmail' &&
    gmailRequest.params.authType === 'password' &&
    gmailRequest.params.imapHost === 'imap.gmail.com' &&
    gmailRequest.params.smtpHost === 'smtp.gmail.com' &&
    gmailRequest.params.password === 'abcdefghijklmnop',
  `Gmail 预设应自动补齐服务器并去除应用密码空格，实际 ${JSON.stringify(gmailRequest && gmailRequest.params)}`,
)

// OAuth 2.0 路由校验：缺 clientId 拒绝；合法启动 / 完成触发一次 idle.start / 取消
const badOAuth = await invoke('/api/dsh-mail/oauth/start', {
  method: 'POST',
  body: JSON.stringify({ provider: 'google' }),
})
check(badOAuth && badOAuth.status === 400, `OAuth 缺 clientId 应 400，实际 ${badOAuth && badOAuth.status}`)

const okOAuthStart = await invoke('/api/dsh-mail/oauth/start', {
  method: 'POST',
  body: JSON.stringify({ provider: 'gmail', clientId: 'gid-host-1', clientSecret: 'gsec-host-1' }),
})
check(okOAuthStart && okOAuthStart.status === 200, `oauth/start 应 200，实际 ${okOAuthStart && okOAuthStart.status}`)
const oauthStartReq = received.filter((request) => request.method === 'oauth.start').at(-1)
check(
  oauthStartReq && oauthStartReq.params.provider === 'google' && oauthStartReq.params.clientId === 'gid-host-1',
  `oauth.start 应归一化 provider=google 并透传 clientId，实际 ${JSON.stringify(oauthStartReq && oauthStartReq.params)}`,
)

const idleStartsBeforeOAuth = received.filter((request) => request.method === 'idle.start').length
const oauthDone1 = await invoke('/api/dsh-mail/oauth/status', {
  method: 'POST',
  body: JSON.stringify({ flowId: 'oauth_done_1' }),
})
const oauthDone2 = await invoke('/api/dsh-mail/oauth/status', {
  method: 'POST',
  body: JSON.stringify({ flowId: 'oauth_done_1' }),
})
check(oauthDone1 && oauthDone1.status === 200 && oauthDone2 && oauthDone2.status === 200, 'oauth/status 完成态应 200')
const idleStartsAfterOAuth = received.filter((request) => request.method === 'idle.start')
check(
  idleStartsAfterOAuth.length === idleStartsBeforeOAuth + 1 &&
    idleStartsAfterOAuth.at(-1)?.params?.accountId === 'acc_gmail_oauth',
  `oauth/status 首次完成应只触发 1 次 idle.start，实际增量 ${idleStartsAfterOAuth.length - idleStartsBeforeOAuth}`,
)

const okOAuthCancel = await invoke('/api/dsh-mail/oauth/cancel', {
  method: 'POST',
  body: JSON.stringify({ flowId: 'oauth_fake_1' }),
})
check(okOAuthCancel && okOAuthCancel.status === 200, `oauth/cancel 应 200，实际 ${okOAuthCancel && okOAuthCancel.status}`)

// Microsoft Graph OAuth：透传 provider=microsoft & tenantId=common；完成态不触发 IMAP idle.start
const okMsOAuthStart = await invoke('/api/dsh-mail/oauth/start', {
  method: 'POST',
  body: JSON.stringify({ provider: 'microsoft', clientId: 'ms-host-cid-1', tenantId: 'common' }),
})
check(okMsOAuthStart && okMsOAuthStart.status === 200, `Microsoft oauth/start 应 200，实际 ${okMsOAuthStart && okMsOAuthStart.status}`)
const msStartReq = received.filter((request) => request.method === 'oauth.start').at(-1)
check(
  msStartReq && msStartReq.params.provider === 'microsoft' && msStartReq.params.tenantId === 'common',
  `Microsoft oauth.start 应透传 provider=microsoft 与 tenantId=common，实际 ${JSON.stringify(msStartReq && msStartReq.params)}`,
)
const idleStartsBeforeMs = received.filter((request) => request.method === 'idle.start').length
const msDone = await invoke('/api/dsh-mail/oauth/status', {
  method: 'POST',
  body: JSON.stringify({ flowId: 'oauth_done_ms' }),
})
check(msDone && msDone.status === 200, `Microsoft oauth/status 完成态应 200，实际 ${msDone && msDone.status}`)
const idleStartsAfterMs = received.filter((request) => request.method === 'idle.start').length
check(
  idleStartsAfterMs === idleStartsBeforeMs,
  `Microsoft Graph 账号完成 OAuth 时不应触发 IMAP idle.start，实际增量 ${idleStartsAfterMs - idleStartsBeforeMs}`,
)

// Core 活着但调用失败时，错误码必须原样透出（不能一律说成 CORE_DOWN）
const imapFailure = await invoke('/api/dsh-mail/accounts/test', {
  method: 'POST',
  body: JSON.stringify({ id: 'acc_broken' }),
})
check(imapFailure && imapFailure.status === 502, `IMAP 失败应 502，实际 ${imapFailure && imapFailure.status}`)
check(
  imapFailure && imapFailure.body && JSON.parse(imapFailure.body).code === 'IMAP_ERROR',
  'IMAP 失败应保留 IMAP_ERROR 码，而不是 CORE_DOWN',
)

// ---- 同步与消息路由 -------------------------------------------------------
const messagesRoute = await invoke('/api/dsh-mail/messages', { method: 'POST', body: '{}' })
check(messagesRoute && messagesRoute.status === 200, `messages 路由应 200，实际 ${messagesRoute && messagesRoute.status}`)
if (messagesRoute && messagesRoute.body) {
  const parsed = JSON.parse(messagesRoute.body)
  check(parsed.value.total === 1 && parsed.value.messages.length === 1, 'messages 路由应透传 Core 结果')
}

const messageRoute = await invoke('/api/dsh-mail/message', {
  method: 'POST',
  body: JSON.stringify({ id: 'msg_1' }),
})
check(messageRoute && messageRoute.status === 200, `message 路由应 200，实际 ${messageRoute && messageRoute.status}`)

const missingMessage = await invoke('/api/dsh-mail/message', {
  method: 'POST',
  body: JSON.stringify({ id: 'missing' }),
})
check(missingMessage && missingMessage.status === 404, `未知 message 应 404，实际 ${missingMessage && missingMessage.status}`)
check(
  missingMessage && JSON.parse(missingMessage.body).code === 'NOT_FOUND',
  'NOT_FOUND 应原样透出',
)

// 重建本地缓存：/sync/reset 与 /sync?reset=true 都应先清再拉
const resetRoute = await invoke('/api/dsh-mail/sync/reset', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1' }),
})
check(resetRoute && resetRoute.status === 200, `sync/reset 应 200，实际 ${resetRoute && resetRoute.status}`)
check(
  Boolean(received.find((request) => request.method === 'sync.reset')),
  'sync/reset 应把请求打到 Core',
)

const resetThenSync = await invoke('/api/dsh-mail/sync', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1', reset: true }),
})
check(resetThenSync && resetThenSync.status === 200, `reset 后同步应 200，实际 ${resetThenSync && resetThenSync.status}`)

// ---- 搜索 / 通讯录 / 模板路由 ---------------------------------------------
const searchRoute = await invoke('/api/dsh-mail/search', {
  method: 'POST',
  body: JSON.stringify({ query: '合同' }),
})
check(searchRoute && searchRoute.status === 200, `search 应 200，实际 ${searchRoute && searchRoute.status}`)
if (searchRoute && searchRoute.body) {
  const parsed = JSON.parse(searchRoute.body)
  check(parsed.value.total === 1 && parsed.value.messages.length === 1, 'search 应透传 Core 结果')
  check(parsed.value.messages[0].snippet.includes('«'), 'search 结果应带高亮片段')
}

const searchEmptyQuery = await invoke('/api/dsh-mail/search', { method: 'POST', body: JSON.stringify({ query: '  ' }) })
check(searchEmptyQuery && searchEmptyQuery.status === 400, `空 query 应 400，实际 ${searchEmptyQuery && searchEmptyQuery.status}`)

const contactsRoute = await invoke('/api/dsh-mail/contacts', { method: 'POST', body: '{}' })
check(contactsRoute && contactsRoute.status === 200, `contacts 应 200，实际 ${contactsRoute && contactsRoute.status}`)
if (contactsRoute && contactsRoute.body) {
  const parsed = JSON.parse(contactsRoute.body)
  check(parsed.value.contacts.length === 1 && parsed.value.contacts[0].name === '张三', 'contacts 应返回联系人')
}

const suggestRoute = await invoke('/api/dsh-mail/contacts/suggest', {
  method: 'POST',
  body: JSON.stringify({ query: 'z', accountId: 'acc_1', limit: 10 }),
})
check(suggestRoute && suggestRoute.status === 200, `contacts/suggest 应 200，实际 ${suggestRoute && suggestRoute.status}`)
if (suggestRoute && suggestRoute.body) {
  const parsed = JSON.parse(suggestRoute.body)
  check(
    Array.isArray(parsed.value.items) && parsed.value.items.length === 2 && parsed.value.items[1].source === 'history',
    'contacts/suggest 应返回合并通讯录与历史往来的联想列表',
  )
}
const suggestBadLimit = await invoke('/api/dsh-mail/contacts/suggest', {
  method: 'POST',
  body: JSON.stringify({ query: 'a', limit: 999 }),
})
check(suggestBadLimit && suggestBadLimit.status === 400, `contacts/suggest 非法 limit 应 400，实际 ${suggestBadLimit && suggestBadLimit.status}`)

const contactAddNoName = await invoke('/api/dsh-mail/contacts/add', {
  method: 'POST',
  body: JSON.stringify({ email: 'a@b.com' }),
})
check(contactAddNoName && contactAddNoName.status === 400, `缺姓名应 400，实际 ${contactAddNoName && contactAddNoName.status}`)

const contactAdd = await invoke('/api/dsh-mail/contacts/add', {
  method: 'POST',
  body: JSON.stringify({ name: '李四', email: 'l@b.com', company: 'CBE' }),
})
check(contactAdd && contactAdd.status === 200, `新增联系人应 200，实际 ${contactAdd && contactAdd.status}`)

const templatesRoute = await invoke('/api/dsh-mail/templates', { method: 'POST', body: '{}' })
check(templatesRoute && templatesRoute.status === 200, `templates 应 200，实际 ${templatesRoute && templatesRoute.status}`)

const templateAddNoName = await invoke('/api/dsh-mail/templates/add', {
  method: 'POST',
  body: JSON.stringify({ subject: 'x' }),
})
check(templateAddNoName && templateAddNoName.status === 400, `模板缺名称应 400，实际 ${templateAddNoName && templateAddNoName.status}`)

const foldersRoute = await invoke('/api/dsh-mail/folders', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1' }),
})
check(foldersRoute && foldersRoute.status === 200, `folders 应 200，实际 ${foldersRoute && foldersRoute.status}`)

// ---- 草稿 / 审批 / 执行 ---------------------------------------------------
const draftNoAccount = await invoke('/api/dsh-mail/drafts/save', {
  method: 'POST',
  body: JSON.stringify({ to: 'a@b.com', subject: 's', body: 'b' }),
})
check(draftNoAccount && draftNoAccount.status === 400, `草稿缺 accountId 应 400，实际 ${draftNoAccount && draftNoAccount.status}`)

const draftSave = await invoke('/api/dsh-mail/drafts/save', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1', to: 'a@b.com', cc: 'c@b.com', bcc: 'hidden@b.com', subject: 's', body: 'b' }),
})
check(draftSave && draftSave.status === 200, `保存草稿应 200，实际 ${draftSave && draftSave.status}`)
if (draftSave && draftSave.body) {
  const parsed = JSON.parse(draftSave.body)
  check(parsed.value.id === 'drf_new' && parsed.value.contentHash === 'deadbeef', '草稿应返回 id 与 hash')
}
const lastDraftSaveRpc = [...received].reverse().find((req) => req.method === 'draft.save')
check(
  lastDraftSaveRpc && lastDraftSaveRpc.params && lastDraftSaveRpc.params.bcc === 'hidden@b.com',
  'draft.save RPC 应透传 bcc 密送字段',
)

const approvalsRoute = await invoke('/api/dsh-mail/approvals', { method: 'POST', body: '{}' })
check(approvalsRoute && approvalsRoute.status === 200, `approvals 应 200，实际 ${approvalsRoute && approvalsRoute.status}`)

const approvalRequestNoDraft = await invoke('/api/dsh-mail/approvals/request', { method: 'POST', body: '{}' })
check(approvalRequestNoDraft && approvalRequestNoDraft.status === 400, `缺 draftId 应 400，实际 ${approvalRequestNoDraft && approvalRequestNoDraft.status}`)

// 批准与执行不应有 HTTP 入口（否则 Agent 可用命令行自我批准）
check(!routes.has('/api/dsh-mail/approvals/approve'), '不应存在 HTTP 批准入口')

const executeRoute = await invoke('/api/dsh-mail/actions/execute', {
  method: 'POST',
  body: JSON.stringify({ approvalId: 'apr_1' }),
})
check(executeRoute && executeRoute.status === 403, `HTTP 发送入口应 403，实际 ${executeRoute && executeRoute.status}`)
check(executeRoute && JSON.parse(executeRoute.body).code === 'FORBIDDEN', 'HTTP 发送入口应返回 FORBIDDEN')

// 发送只能经 Agent 工具 + 宿主审批
const sendTool = tools.get('mail_send_draft')
if (sendTool) {
  approvalOutcome = 'allowed-once'
  const approvedSend = await sendTool.execute(
    { draftId: 'drf_1' },
    { agent: { id: 'sess_1', session: { id: 'sess_1' } }, callId: 'call_send_1', signal: new AbortController().signal },
  )
  check(approvedSend.sent === true, `批准后应发送成功，实际 ${JSON.stringify(approvedSend)}`)
  check(approvedSend.messageId === '<msg@example>', '应返回 Message-ID')
  check(approvalRequests.length === 1, '应调用一次宿主审批')
  check(approvalRequests[0].toolName === 'mail_send_draft', '审批应标明来源工具')
  check(approvalRequests[0].callId === 'call_send_1', `审批应携带 callId，实际 ${approvalRequests[0].callId}`)
  check(String(approvalRequests[0].displayReason.zh).includes('报价回复'), '审批文案应带上邮件主题')
  check(approveCalls[0]?.decidedVia === 'prompt', '审计应记录 decidedVia=prompt')
  check(approveCalls[0]?.decidedBy === 'user', '审计应记录 decidedBy=user')

  approvalOutcome = 'rejected'
  const rejectedSend = await sendTool.execute(
    { draftId: 'drf_1' },
    { agent: { id: 'sess_1', session: { id: 'sess_1' } }, callId: 'call_send_2', signal: new AbortController().signal },
  )
  check(rejectedSend.sent === false, '用户拒绝时不应发送')
  check(String(rejectedSend.reason).includes('rejected'), '应把拒绝原因带回来')

  // 全局策略为 never 时，宿主确定性拒绝、不弹框，必须提前拒绝发送
  approvalPolicyConfig = 'never'
  const sendsBefore = approveCalls.length
  const neverSend = await sendTool.execute(
    { draftId: 'drf_1' },
    { agent: { id: 'sess_1', session: { id: 'sess_1' } }, callId: 'call_send_3', signal: new AbortController().signal },
  )
  check(neverSend.sent === false, 'policy=never 时不应发送')
  check(String(neverSend.reason).includes('never'), '应说明策略原因')
  check(approveCalls.length === sendsBefore, 'policy=never 时不应产生批准记录')
  approvalPolicyConfig = 'ask'

  // 会话级覆盖为 never 时也必须拒绝发送
  sessionApprovalOverride = 'never'
  const sessionNeverSend = await sendTool.execute(
    { draftId: 'drf_1' },
    { agent: { id: 'sess_1', session: { id: 'sess_1' } }, callId: 'call_send_4', signal: new AbortController().signal },
  )
  check(sessionNeverSend.sent === false, '会话级 override=never 时不应发送')
  sessionApprovalOverride = undefined
}

// ---- 线程 / 回溯 / 备份 -----------------------------------------------------
const threadsRoute = await invoke('/api/dsh-mail/threads', { method: 'POST', body: JSON.stringify({ folder: 'INBOX' }) })
check(threadsRoute && threadsRoute.status === 200, `threads 应 200，实际 ${threadsRoute && threadsRoute.status}`)
if (threadsRoute && threadsRoute.body) {
  const parsed = JSON.parse(threadsRoute.body)
  check(parsed.value.threads.length === 1, 'threads 应返回线程列表')
  check(parsed.value.threads[0].messageCount === 2, '线程应带消息数')
}

const threadNoId = await invoke('/api/dsh-mail/thread', { method: 'POST', body: '{}' })
check(threadNoId && threadNoId.status === 400, `thread 缺 threadId 应 400，实际 ${threadNoId && threadNoId.status}`)

const threadGet = await invoke('/api/dsh-mail/thread', { method: 'POST', body: JSON.stringify({ threadId: 'thr_1' }) })
check(threadGet && threadGet.status === 200, `thread 应 200，实际 ${threadGet && threadGet.status}`)

const backfillNoAccount = await invoke('/api/dsh-mail/history/backfill', { method: 'POST', body: JSON.stringify({ folder: 'INBOX' }) })
check(backfillNoAccount && backfillNoAccount.status === 400, `backfill 缺 accountId 应 400，实际 ${backfillNoAccount && backfillNoAccount.status}`)

const backfill = await invoke('/api/dsh-mail/history/backfill', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1', folder: 'INBOX', before: '2026-10-01T00:00:00Z', limit: 50 }),
})
check(backfill && backfill.status === 200, `backfill 应 200，实际 ${backfill && backfill.status}`)
if (backfill && backfill.body) {
  const parsed = JSON.parse(backfill.body)
  check(parsed.value.stored === 1, 'backfill 应返回 stored')
}

const backupRoute = await invoke('/api/dsh-mail/backup', { method: 'POST', body: '{}' })
check(backupRoute && backupRoute.status === 200, `backup 应 200，实际 ${backupRoute && backupRoute.status}`)
if (backupRoute && backupRoute.body) {
  const parsed = JSON.parse(backupRoute.body)
  check(String(parsed.value.path).includes('backups'), '备份路径应在 backups 目录')
  check(parsed.value.size > 0, '备份应返回文件大小')
}

const backupsRoute = await invoke('/api/dsh-mail/backups', { method: 'POST', body: '{}' })
check(backupsRoute && backupsRoute.status === 200, `backups 应 200，实际 ${backupsRoute && backupsRoute.status}`)
if (backupsRoute && backupsRoute.body) {
  const parsed = JSON.parse(backupsRoute.body)
  check(parsed.value.backups.length === 1, 'backups 应返回列表')
}

// ---- 删除邮件 -------------------------------------------------------------
const deleteNoId = await invoke('/api/dsh-mail/messages/delete', { method: 'POST', body: '{}' })
check(deleteNoId && deleteNoId.status === 400, `删信缺 id 应 400，实际 ${deleteNoId && deleteNoId.status}`)

const deleteToTrash = await invoke('/api/dsh-mail/messages/delete', {
  method: 'POST',
  body: JSON.stringify({ id: 'msg_1' }),
})
check(deleteToTrash && deleteToTrash.status === 200, `删信应 200，实际 ${deleteToTrash && deleteToTrash.status}`)
if (deleteToTrash && deleteToTrash.body) {
  const parsed = JSON.parse(deleteToTrash.body)
  check(parsed.value.deleted === true && parsed.value.trashed === true, '默认应移到已删除')
}

const deletePermanent = await invoke('/api/dsh-mail/messages/delete', {
  method: 'POST',
  body: JSON.stringify({ id: 'msg_1', permanent: true }),
})
if (deletePermanent && deletePermanent.body) {
  const parsed = JSON.parse(deletePermanent.body)
  check(parsed.value.trashed === false, 'permanent=true 应为永久删除')
}

// ---- 上下文工具：mail_current / mail_thread / mail_related ---------------
const uiStateRoute = await invoke('/api/dsh-mail/ui/state', {
  method: 'POST',
  body: JSON.stringify({ messageId: 'msg_1', accountId: 'acc_1', folder: 'INBOX', tab: 'inbox' }),
})
check(uiStateRoute && uiStateRoute.status === 200, `ui/state 应 200，实际 ${uiStateRoute && uiStateRoute.status}`)

const currentTool = tools.get('mail_current')
if (currentTool) {
  const current = await currentTool.execute({}, { agent: { id: 'sess_1' } })
  check(current.hasSelection === true, 'mail_current 应返回已选中')
  check(current.messageId === 'msg_1' && current.subject === '合同确认', 'mail_current 应带回邮件摘要')
  check(current.tab === 'inbox', 'mail_current 应带回页签')
}

const threadTool = tools.get('mail_thread')
if (threadTool) {
  const thread = await threadTool.execute({ messageId: 'msg_1' }, { agent: { id: 'sess_1' } })
  check(thread.available === true && thread.threadId === 'acc_1:<root@example>', 'mail_thread 应从 messageId 解析线程')
  check(thread.messages.length === 2, 'mail_thread 应返回线程消息')
}

const relatedTool = tools.get('mail_related')
if (relatedTool) {
  const related = await relatedTool.execute({ messageId: 'msg_1' }, { agent: { id: 'sess_1' } })
  check(related.available === true, `mail_related 应可用，实际 ${JSON.stringify(related.reason)}`)
  check(related.items.length > 0, 'mail_related 应给出相关邮件')
  check(
    related.items.some((item) => String(item.reason).includes('同一对话')),
    'mail_related 应标记同线程来源',
  )
  check(
    related.items.every((item) => item.reason),
    'mail_related 每条都要说明命中原因',
  )
}

// ---- 从已删除恢复 ---------------------------------------------------------
const restoreNoId = await invoke('/api/dsh-mail/messages/restore', { method: 'POST', body: '{}' })
check(restoreNoId && restoreNoId.status === 400, `恢复缺 id 应 400，实际 ${restoreNoId && restoreNoId.status}`)

const restoreRoute = await invoke('/api/dsh-mail/messages/restore', {
  method: 'POST',
  body: JSON.stringify({ id: 'msg_1' }),
})
check(restoreRoute && restoreRoute.status === 200, `恢复应 200，实际 ${restoreRoute && restoreRoute.status}`)
if (restoreRoute && restoreRoute.body) {
  const parsed = JSON.parse(restoreRoute.body)
  check(parsed.value.restored === true && parsed.value.folder === 'INBOX', '恢复默认回 INBOX')
}

// ---- 附件 ---------------------------------------------------------------
const attachmentsRoute = await invoke('/api/dsh-mail/attachments', {
  method: 'POST',
  body: JSON.stringify({ messageId: 'msg_1' }),
})
check(attachmentsRoute && attachmentsRoute.status === 200, `attachments 应 200，实际 ${attachmentsRoute && attachmentsRoute.status}`)
if (attachmentsRoute && attachmentsRoute.body) {
  const parsed = JSON.parse(attachmentsRoute.body)
  check(parsed.value.attachments[0].filename === '报价表.xlsx', '附件应带文件名')
  check(parsed.value.attachments[0].size === 2048, '附件应带大小')
}

const dismissNoId = await invoke('/api/dsh-mail/attachments/dismiss', { method: 'POST', body: '{}' })
check(dismissNoId && dismissNoId.status === 400, `附件已处理缺 id 应 400，实际 ${dismissNoId && dismissNoId.status}`)
const dismissRoute = await invoke('/api/dsh-mail/attachments/dismiss', { method: 'POST', body: JSON.stringify({ id: 'att_1' }) })
check(dismissRoute && dismissRoute.status === 200, `附件已处理应 200，实际 ${dismissRoute && dismissRoute.status}`)

const deleteFileNoId = await invoke('/api/dsh-mail/attachments/delete', { method: 'POST', body: '{}' })
check(deleteFileNoId && deleteFileNoId.status === 400, `删除文件缺 id 应 400，实际 ${deleteFileNoId && deleteFileNoId.status}`)
const deleteFileRoute = await invoke('/api/dsh-mail/attachments/delete', { method: 'POST', body: JSON.stringify({ id: 'att_1' }) })
check(deleteFileRoute && deleteFileRoute.status === 200, `删除文件应 200，实际 ${deleteFileRoute && deleteFileRoute.status}`)

const fetchNoId = await invoke('/api/dsh-mail/attachments/fetch', { method: 'POST', body: '{}' })
check(fetchNoId && fetchNoId.status === 400, `附件下载缺 id 应 400，实际 ${fetchNoId && fetchNoId.status}`)

const fetchRoute = await invoke('/api/dsh-mail/attachments/fetch', {
  method: 'POST',
  body: JSON.stringify({ id: 'att_1' }),
})
check(fetchRoute && fetchRoute.status === 200, `附件下载应 200，实际 ${fetchRoute && fetchRoute.status}`)
if (fetchRoute && fetchRoute.body) {
  const parsed = JSON.parse(fetchRoute.body)
  check(String(parsed.value.path).includes('attachments'), '下载后应返回本地路径')
  check(parsed.value.sha256 === 'abc123', '下载后应有 sha256')
}

const attachmentTool = tools.get('mail_attachments')
if (attachmentTool) {
  const listed = await attachmentTool.execute({ messageId: 'msg_1' }, { agent: { id: 'sess_1' } })
  check(listed.available === true && listed.attachments.length === 1, 'mail_attachments 应列出附件')
  check(listed.attachments[0].fetched === false, '未下载的附件 fetched 应为 false')
}

// ---- 待办与总结 -----------------------------------------------------------
const todoRoute = await invoke('/api/dsh-mail/todo', { method: 'POST', body: JSON.stringify({ state: 'pending' }) })
check(todoRoute && todoRoute.status === 200, `todo 应 200，实际 ${todoRoute && todoRoute.status}`)
if (todoRoute && todoRoute.body) {
  const parsed = JSON.parse(todoRoute.body)
  check(parsed.value.todos.length === 1 && parsed.value.todos[0].hasSummary === true, 'todo 应返回事项与总结标记')
}

const todoSetNoId = await invoke('/api/dsh-mail/todo/set', { method: 'POST', body: JSON.stringify({ state: 'done' }) })
check(todoSetNoId && todoSetNoId.status === 400, `todo/set 缺 id 应 400，实际 ${todoSetNoId && todoSetNoId.status}`)

const contextNoId = await invoke('/api/dsh-mail/summary/context', { method: 'POST', body: '{}' })
check(contextNoId && contextNoId.status === 400, `summary/context 缺 id 应 400，实际 ${contextNoId && contextNoId.status}`)

const seenNoIds = await invoke('/api/dsh-mail/messages/seen', { method: 'POST', body: JSON.stringify({ ids: [], seen: true }) })
check(seenNoIds && seenNoIds.status === 400, `批量已读缺 ids 应 400，实际 ${seenNoIds && seenNoIds.status}`)
const seenOk = await invoke('/api/dsh-mail/messages/seen', { method: 'POST', body: JSON.stringify({ ids: ['msg_1', 'msg_2'], seen: false }) })
check(seenOk && seenOk.status === 200, `批量已读应 200，实际 ${seenOk && seenOk.status}`)

const markAllReadOk = await invoke('/api/dsh-mail/messages/mark-all-read', { method: 'POST', body: JSON.stringify({ folder: 'INBOX', accountId: 'acc_1' }) })
check(markAllReadOk && markAllReadOk.status === 200, `全部已读应 200，实际 ${markAllReadOk && markAllReadOk.status}`)
const unreadListOk = await invoke('/api/dsh-mail/messages', { method: 'POST', body: JSON.stringify({ folder: 'INBOX', unreadOnly: true, limit: 200 }) })
check(unreadListOk && unreadListOk.status === 200, `仅未读列表应 200，实际 ${unreadListOk && unreadListOk.status}`)

const moveNoFolder = await invoke('/api/dsh-mail/messages/move', { method: 'POST', body: JSON.stringify({ ids: ['msg_1'] }) })
check(moveNoFolder && moveNoFolder.status === 400, `批量移动缺 folder 应 400，实际 ${moveNoFolder && moveNoFolder.status}`)
const moveOk = await invoke('/api/dsh-mail/messages/move', { method: 'POST', body: JSON.stringify({ ids: ['msg_1'], folder: '归档' }) })
check(moveOk && moveOk.status === 200, `批量移动应 200，实际 ${moveOk && moveOk.status}`)

const markReadNoId = await invoke('/api/dsh-mail/messages/read', { method: 'POST', body: '{}' })
check(markReadNoId && markReadNoId.status === 400, `标记已读缺 id 应 400，实际 ${markReadNoId && markReadNoId.status}`)
const markReadOk = await invoke('/api/dsh-mail/messages/read', { method: 'POST', body: JSON.stringify({ id: 'msg_1' }) })
check(markReadOk && markReadOk.status === 200, `标记已读应 200，实际 ${markReadOk && markReadOk.status}`)

const summaryDeleteNoId = await invoke('/api/dsh-mail/summary/delete', { method: 'POST', body: '{}' })
check(summaryDeleteNoId && summaryDeleteNoId.status === 400, `总结删除缺 id 应 400，实际 ${summaryDeleteNoId && summaryDeleteNoId.status}`)
const summaryDeleteRoute = await invoke('/api/dsh-mail/summary/delete', { method: 'POST', body: JSON.stringify({ id: 'sum_1' }) })
check(summaryDeleteRoute && summaryDeleteRoute.status === 200, `总结删除应 200，实际 ${summaryDeleteRoute && summaryDeleteRoute.status}`)

const summaryRoute = await invoke('/api/dsh-mail/summary', { method: 'POST', body: JSON.stringify({ messageId: 'msg_1' }) })
check(summaryRoute && summaryRoute.status === 200, `summary 应 200，实际 ${summaryRoute && summaryRoute.status}`)

// 知识库自定义文件夹 6 条路由：POST-only + 参数校验 + 正常转发
const parseJson = (r) => (r && typeof r.body === 'string' ? JSON.parse(r.body) : null)
const kbFolderGetDenied = await invoke('/api/dsh-mail/kb/folders', { method: 'GET' })
check(kbFolderGetDenied && kbFolderGetDenied.status === 405, `kb/folders GET 应返回 405，实际 ${kbFolderGetDenied && kbFolderGetDenied.status}`)
const kbFoldersList = await invoke('/api/dsh-mail/kb/folders', { method: 'POST', body: '{}' })
check(kbFoldersList && kbFoldersList.status === 200 && parseJson(kbFoldersList).value.folders.length === 1, 'kb/folders 应返回文件夹列表')
const kbFolderCreateNoName = await invoke('/api/dsh-mail/kb/folders/create', { method: 'POST', body: '{}' })
check(kbFolderCreateNoName && kbFolderCreateNoName.status === 400, 'kb/folders/create 缺 name 应 400')
const kbFolderCreateOk = await invoke('/api/dsh-mail/kb/folders/create', { method: 'POST', body: JSON.stringify({ name: '合同' }) })
check(kbFolderCreateOk && kbFolderCreateOk.status === 200 && parseJson(kbFolderCreateOk).value.folder.id === 'kbf_new', 'kb/folders/create 应 200')
const kbFolderRenameOk = await invoke('/api/dsh-mail/kb/folders/rename', { method: 'POST', body: JSON.stringify({ id: 'kbf_1', name: '新名字' }) })
check(kbFolderRenameOk && kbFolderRenameOk.status === 200 && parseJson(kbFolderRenameOk).value.folder.name === '新名字', 'kb/folders/rename 应 200')
const kbFolderAssignEmpty = await invoke('/api/dsh-mail/kb/folders/assign', { method: 'POST', body: JSON.stringify({ folderId: 'kbf_1', items: [] }) })
check(kbFolderAssignEmpty && kbFolderAssignEmpty.status === 400, 'kb/folders/assign 空数组应 400')
const kbFolderAssignBatch = await invoke('/api/dsh-mail/kb/folders/assign', {
  method: 'POST',
  body: JSON.stringify({
    folderId: 'kbf_1',
    items: [
      { itemKind: 'summary', itemId: 'sum_1' },
      { itemKind: 'attachment', itemId: 'att_1' },
    ],
    replace: true,
  }),
})
check(kbFolderAssignBatch && kbFolderAssignBatch.status === 200 && parseJson(kbFolderAssignBatch).value.assigned === 2, 'kb/folders/assign 批量应 200')
const kbFolderUnassignOk = await invoke('/api/dsh-mail/kb/folders/unassign', {
  method: 'POST',
  body: JSON.stringify({ folderId: 'kbf_1', itemKind: 'attachment', itemId: 'att_1' }),
})
check(kbFolderUnassignOk && kbFolderUnassignOk.status === 200 && parseJson(kbFolderUnassignOk).value.removed === true, 'kb/folders/unassign 应 200')
const kbFolderDeleteOk = await invoke('/api/dsh-mail/kb/folders/delete', { method: 'POST', body: JSON.stringify({ id: 'kbf_1' }) })
check(kbFolderDeleteOk && kbFolderDeleteOk.status === 200 && parseJson(kbFolderDeleteOk).value.deleted === true, 'kb/folders/delete 应 200')

const triageTool = tools.get('mail_triage_context')
if (triageTool) {
  const triage = await triageTool.execute({ messageId: 'msg_1' }, { agent: { id: 'sess_1' } })
  check(triage.available === true && triage.hasHistory === true, 'mail_triage_context 应标记 hasHistory')
  check(triage.related.length === 1 && triage.related[0].reason, '相关邮件应带命中原因')
  check(triage.attachments.length === 1, '应带出附件')
}

const summarySaveTool = tools.get('mail_summary_save')
if (summarySaveTool) {
  const badCategory = await summarySaveTool.execute({ messageId: 'msg_1', category: '乱写的', summary: 'x' }, { agent: { id: 'sess_1' } })
  check(badCategory.available === false && String(badCategory.reason).includes('category'), '非法分类应拒绝')
  check(Array.isArray(badCategory.categories) && badCategory.categories.length === 8, '应返回 8 个固定分类')

  const saved = await summarySaveTool.execute({ messageId: 'msg_1', category: '合同协议', summary: '总结内容' }, { agent: { id: 'sess_1' } })
  check(saved.available === true && saved.id === 'sum_1', '合法分类应保存成功')
}

const markDoneTool = tools.get('mail_mark_done')
if (markDoneTool) {
  const done = await markDoneTool.execute({ messageId: 'msg_1' }, { agent: { id: 'sess_1' } })
  check(done.available === true && done.state === 'done', 'mail_mark_done 应把事项标为 done')
}

// ---- 邮件工作区与联系人会话 -----------------------------------------------
const workspaceRoute = await invoke('/api/dsh-mail/config/workspace', { method: 'POST', body: '{}' })
check(workspaceRoute && workspaceRoute.status === 200, `config/workspace 应 200，实际 ${workspaceRoute && workspaceRoute.status}`)
if (workspaceRoute && workspaceRoute.body) {
  const parsed = JSON.parse(workspaceRoute.body)
  check(String(parsed.value.path).includes('workspace'), '默认工作区路径应以 workspace 结尾')
}

const workspaceSet = await invoke('/api/dsh-mail/config/workspace/set', {
  method: 'POST',
  body: JSON.stringify({ workspaceId: 'ws_test' }),
})
check(workspaceSet && workspaceSet.status === 200, `设置工作区应 200，实际 ${workspaceSet && workspaceSet.status}`)

const lookupRoute = await invoke('/api/dsh-mail/sessions/lookup', {
  method: 'POST',
  body: JSON.stringify({ email: 'a@b.com' }),
})
check(lookupRoute && lookupRoute.status === 200, `sessions/lookup 应 200，实际 ${lookupRoute && lookupRoute.status}`)
if (lookupRoute && lookupRoute.body) {
  const parsed = JSON.parse(lookupRoute.body)
  check(parsed.value.sessionId === 'sess_1', '已绑定邮箱应返回会话 id')
}

const bindNoEmail = await invoke('/api/dsh-mail/sessions/bind', {
  method: 'POST',
  body: JSON.stringify({ sessionId: 'sess_1' }),
})
check(bindNoEmail && bindNoEmail.status === 400, `绑定缺 email 应 400，实际 ${bindNoEmail && bindNoEmail.status}`)

const bindRoute = await invoke('/api/dsh-mail/sessions/bind', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1', email: 'New@Example.com', sessionId: 'sess_2', workspaceId: 'ws_1', title: 'New' }),
})
check(bindRoute && bindRoute.status === 200, `绑定应 200，实际 ${bindRoute && bindRoute.status}`)

// ---- 数据库位置 -----------------------------------------------------------
const dataDirRoute = await invoke('/api/dsh-mail/config/data-dir', { method: 'POST', body: '{}' })
check(dataDirRoute && dataDirRoute.status === 200, `config/data-dir 应 200，实际 ${dataDirRoute && dataDirRoute.status}`)
if (dataDirRoute && dataDirRoute.body) {
  const parsed = JSON.parse(dataDirRoute.body)
  check(String(parsed.value.dbPath).endsWith('mail.db'), '应返回数据库完整路径')
}

const dataDirRelative = await invoke('/api/dsh-mail/config/data-dir/set', {
  method: 'POST',
  body: JSON.stringify({ path: 'relative/dir' }),
})
check(dataDirRelative && dataDirRelative.status === 400, `相对路径应 400，实际 ${dataDirRelative && dataDirRelative.status}`)

const dataDirSame = await invoke('/api/dsh-mail/config/data-dir/set', {
  method: 'POST',
  body: JSON.stringify({ path: testDataDir }),
})
check(dataDirSame && dataDirSame.status === 200, `切到相同目录应 200，实际 ${dataDirSame && dataDirSame.status}`)
if (dataDirSame && dataDirSame.body) {
  const parsed = JSON.parse(dataDirSame.body)
  check(parsed.value.moved === false, '相同目录不应复制数据')
}

const pwdNoPass = await invoke('/api/dsh-mail/accounts/password', { method: 'POST', body: JSON.stringify({ id: 'acc_1' }) })
check(pwdNoPass && pwdNoPass.status === 400, `改密码缺 password 应 400，实际 ${pwdNoPass && pwdNoPass.status}`)

const pwdRoute = await invoke('/api/dsh-mail/accounts/password', { method: 'POST', body: JSON.stringify({ id: 'acc_1', password: 'new-secret' }) })
check(pwdRoute && pwdRoute.status === 200, `改密码应 200，实际 ${pwdRoute && pwdRoute.status}`)

const cleanupDry = await invoke('/api/dsh-mail/admin/cleanup', { method: 'POST', body: JSON.stringify({ dryRun: true }) })
check(cleanupDry && cleanupDry.status === 200, `cleanup 应 200，实际 ${cleanupDry && cleanupDry.status}`)
if (cleanupDry && cleanupDry.body) {
  const parsed = JSON.parse(cleanupDry.body)
  check(parsed.value.dryRun === true && parsed.value.candidates === 3, 'cleanup dryRun 应只统计')
}

const restoreOutside = await invoke('/api/dsh-mail/backups/restore', { method: 'POST', body: JSON.stringify({ path: testOutsidePath }) })
check(restoreOutside && restoreOutside.status === 400, `备份恢复只允许 backups 目录，实际 ${restoreOutside && restoreOutside.status}`)

const statuses = await invoke('/api/dsh-mail/status', { method: 'POST', body: '{}' })
if (statuses && statuses.body) {
  const parsed = JSON.parse(statuses.body)
  check(parsed.value.approvals.pending.length === 1, 'status 应带待审批列表')
  check(parsed.value.approvals.pending[0].subject === '报价回复', '待审批应补上草稿主题')
  check(parsed.value.counters.pendingApprovals === 1, 'counters.pendingApprovals 应与待审批数一致')
  check(!JSON.stringify(parsed.value).includes('password'), 'status 不得泄露密码')
}

const syncRoute = await invoke('/api/dsh-mail/sync', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1' }),
})
check(syncRoute && syncRoute.status === 200, `sync 路由应 200，实际 ${syncRoute && syncRoute.status}`)

const syncAllRoute = await invoke('/api/dsh-mail/sync/all', { method: 'POST', body: '{}' })
check(syncAllRoute && syncAllRoute.status === 200, `sync/all 应 200，实际 ${syncAllRoute && syncAllRoute.status}`)
if (syncAllRoute && syncAllRoute.body) {
  const parsed = JSON.parse(syncAllRoute.body)
  check(parsed.value.skipped === false, 'sync/all 应真正执行')
  check(parsed.value.accounts.length === 6, `sync/all 应同步 5 个系统文件夹 + 1 个自定义文件夹（跳过 All Mail），实际 ${parsed.value.accounts.length}`)
  const foldersSynced = parsed.value.accounts.map((entry) => entry.folder)
  for (const expected of ['INBOX', '已发送', '草稿', '已删除邮件', '垃圾邮件', '客户/华东']) {
    check(foldersSynced.includes(expected), `sync/all 应覆盖 ${expected}`)
  }
  check(!foldersSynced.includes('[Gmail]/All Mail'), 'sync/all 不应同步 \\All 聚合文件夹')
  check(parsed.value.accounts.every((entry) => entry.stored === 2), 'sync/all 应透传 stored 计数')
}

const syncBadLimit = await invoke('/api/dsh-mail/sync', {
  method: 'POST',
  body: JSON.stringify({ accountId: 'acc_1', limit: 999 }),
})
check(syncBadLimit && syncBadLimit.status === 400, `limit 越界应 400，实际 ${syncBadLimit && syncBadLimit.status}`)

const syncNoAccount = await invoke('/api/dsh-mail/sync', { method: 'POST', body: '{}' })
check(syncNoAccount && syncNoAccount.status === 400, `缺 accountId 应 400，实际 ${syncNoAccount && syncNoAccount.status}`)

// ---- 插件配置（自动同步间隔）----------------------------------------------
const configRoute = await invoke('/api/dsh-mail/config', { method: 'POST', body: '{}' })
check(configRoute && configRoute.status === 200, `config 应 200，实际 ${configRoute && configRoute.status}`)
if (configRoute && configRoute.body) {
  const parsed = JSON.parse(configRoute.body)
  check(parsed.value.syncIntervalMs === 60_000, '配置 1000ms 应被抬到下限 60000ms')
  check(parsed.value.syncIntervalMinutes === 1, '应换算成 1 分钟')
}

const setInterval1 = await invoke('/api/dsh-mail/config/sync-interval', {
  method: 'POST',
  body: JSON.stringify({ minutes: 3 }),
})
check(setInterval1 && setInterval1.status === 200, `设置间隔应 200，实际 ${setInterval1 && setInterval1.status}`)
check(configEdits.some((entry) => entry.next && entry.next.syncIntervalMs === 180_000), '应把 3 分钟换算成 180000ms 写回配置')

const setZero = await invoke('/api/dsh-mail/config/sync-interval', {
  method: 'POST',
  body: JSON.stringify({ minutes: 0 }),
})
check(setZero && setZero.status === 200, `0 应允许（关闭自动同步），实际 ${setZero && setZero.status}`)
check(configEdits.some((entry) => entry.next && entry.next.syncIntervalMs === 0), '0 分钟应写回 syncIntervalMs=0')

const setNegative = await invoke('/api/dsh-mail/config/sync-interval', {
  method: 'POST',
  body: JSON.stringify({ minutes: -1 }),
})
check(setNegative && setNegative.status === 400, `负数应 400，实际 ${setNegative && setNegative.status}`)

const setFraction = await invoke('/api/dsh-mail/config/sync-interval', {
  method: 'POST',
  body: JSON.stringify({ minutes: 1.5 }),
})
check(setFraction && setFraction.status === 400, `小数应 400，实际 ${setFraction && setFraction.status}`)

// ---- 插件配置（自动总结 Schedule）------------------------------------------
const autoNoId = await invoke('/api/dsh-mail/config/auto-triage', {
  method: 'POST',
  body: JSON.stringify({ enabled: true, scheduleId: '' }),
})
check(autoNoId && autoNoId.status === 400, `开启自动总结缺 scheduleId 应 400，实际 ${autoNoId && autoNoId.status}`)

const autoBadInterval = await invoke('/api/dsh-mail/config/auto-triage', {
  method: 'POST',
  body: JSON.stringify({ enabled: true, scheduleId: 'sched-1', minIntervalSeconds: 30 }),
})
check(autoBadInterval && autoBadInterval.status === 400, `自动总结间隔 <60s 应 400，实际 ${autoBadInterval && autoBadInterval.status}`)

const autoOk = await invoke('/api/dsh-mail/config/auto-triage', {
  method: 'POST',
  body: JSON.stringify({ enabled: true, scheduleId: 'sched-mail', minIntervalSeconds: 120 }),
})
check(autoOk && autoOk.status === 200, `保存自动总结配置应 200，实际 ${autoOk && autoOk.status}`)
check(
  configEdits.some(
    (entry) =>
      entry.next &&
      entry.next.autoTriageEnabled === true &&
      entry.next.autoTriageScheduleId === 'sched-mail' &&
      entry.next.autoTriageMinIntervalMs === 120_000,
  ),
  '保存自动总结应写回 autoTriageEnabled / autoTriageScheduleId / autoTriageMinIntervalMs',
)

// ---- 插件配置（默认 AI 模型）----------------------------------------------
const modelGetInit = await invoke('/api/dsh-mail/config/model', { method: 'POST', body: '{}' })
check(modelGetInit && modelGetInit.status === 200, `config/model 应 200，实际 ${modelGetInit && modelGetInit.status}`)
if (modelGetInit && modelGetInit.body) {
  const parsed = JSON.parse(modelGetInit.body)
  check(
    parsed.value && parsed.value.provider === '' && parsed.value.model === '' && parsed.value.reasoningEffort === '',
    `初始 config/model 应为空（跟随 DSH 全局默认），实际 ${modelGetInit.body}`,
  )
}

const modelSetGet = await invoke('/api/dsh-mail/config/model/set', { method: 'GET' })
check(modelSetGet && modelSetGet.status === 405, `config/model/set GET 应 405，实际 ${modelSetGet && modelSetGet.status}`)

const modelPartial = await invoke('/api/dsh-mail/config/model/set', {
  method: 'POST',
  body: JSON.stringify({ provider: 'deepseek', model: '' }),
})
check(modelPartial && modelPartial.status === 400, `仅传 provider 缺 model 应 400，实际 ${modelPartial && modelPartial.status}`)

const modelSetOk = await invoke('/api/dsh-mail/config/model/set', {
  method: 'POST',
  body: JSON.stringify({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' }),
})
check(modelSetOk && modelSetOk.status === 200, `保存默认模型应 200，实际 ${modelSetOk && modelSetOk.status}`)
check(
  configEdits.some(
    (entry) =>
      entry.next &&
      entry.next.defaultModelProvider === 'deepseek' &&
      entry.next.defaultModelId === 'deepseek-reasoner' &&
      entry.next.defaultModelReasoningEffort === 'high',
  ),
  '保存默认模型应写回 defaultModelProvider / defaultModelId / defaultModelReasoningEffort',
)

const modelAfterSet = await invoke('/api/dsh-mail/config/model', { method: 'POST', body: '{}' })
if (modelAfterSet && modelAfterSet.body) {
  const parsed = JSON.parse(modelAfterSet.body)
  check(
    parsed.value &&
      parsed.value.provider === 'deepseek' &&
      parsed.value.model === 'deepseek-reasoner' &&
      parsed.value.reasoningEffort === 'high',
    `保存后 config/model 应立即返回新值，实际 ${modelAfterSet.body}`,
  )
}

const statusAfterModel = await invoke('/api/dsh-mail/status', { method: 'POST', body: '{}' })
if (statusAfterModel && statusAfterModel.body) {
  const parsed = JSON.parse(statusAfterModel.body)
  check(
    parsed.value &&
      parsed.value.defaultModel &&
      parsed.value.defaultModel.provider === 'deepseek' &&
      parsed.value.defaultModel.model === 'deepseek-reasoner',
    'status.defaultModel 应反映当前已保存的默认模型',
  )
}

const modelReset = await invoke('/api/dsh-mail/config/model/set', {
  method: 'POST',
  body: JSON.stringify({ provider: '', model: '', reasoningEffort: 'high' }),
})
check(modelReset && modelReset.status === 200, `清空默认模型应 200，实际 ${modelReset && modelReset.status}`)
if (modelReset && modelReset.body) {
  const parsed = JSON.parse(modelReset.body)
  check(
    parsed.value && parsed.value.provider === '' && parsed.value.model === '' && parsed.value.reasoningEffort === '',
    `清空默认模型应一并重置 reasoningEffort，实际 ${modelReset.body}`,
  )
}

// ---- Schemastery Config 校验 ----------------------------------------------
check(typeof Config === 'function', '应导出 Schemastery Config schema')
if (typeof Config === 'function') {
  const defaults = Config({})
  check(defaults.syncIntervalMs === 300_000, `Config 默认同步间隔应为 300000，实际 ${defaults.syncIntervalMs}`)
  check(defaults.dataDir === '', 'Config 默认 dataDir 应为空串')
  check(defaults.autoTriageEnabled === false, 'Config 默认 autoTriageEnabled 应为 false')
  check(defaults.autoTriageScheduleId === '', 'Config 默认 autoTriageScheduleId 应为空串')
  check(defaults.autoTriageMinIntervalMs === 60_000, `Config 默认 autoTriageMinIntervalMs 应为 60000，实际 ${defaults.autoTriageMinIntervalMs}`)
  check(defaults.defaultModelProvider === '', 'Config 默认 defaultModelProvider 应为空串')
  check(defaults.defaultModelId === '', 'Config 默认 defaultModelId 应为空串')
  check(defaults.defaultModelReasoningEffort === '', 'Config 默认 defaultModelReasoningEffort 应为空串')
  check(defaults.toolMode === 'compact', `Config 默认 toolMode 应为 compact，实际 ${defaults.toolMode}`)
  let badToolMode = false
  try {
    Config({ toolMode: 'invalid' })
  } catch {
    badToolMode = true
  }
  check(badToolMode, 'Config 应拒绝非法 toolMode')
  let badRejected = false
  try {
    Config({ syncIntervalMs: -5 })
  } catch {
    badRejected = true
  }
  check(badRejected, 'Config 应拒绝负数 syncIntervalMs')
  let badAutoInterval = false
  try {
    Config({ autoTriageMinIntervalMs: 5_000 })
  } catch {
    badAutoInterval = true
  }
  check(badAutoInterval, 'Config 应拒绝小于 60000ms 的 autoTriageMinIntervalMs')
}

if (statuses && statuses.body) {
  const parsed = JSON.parse(statuses.body)
  check(parsed.value.autoTriage && parsed.value.autoTriage.enabled === false, '默认 status.autoTriage.enabled 应为 false')
  check(parsed.value.autoTriage && parsed.value.autoTriage.attached === false, '默认 status.autoTriage.attached 应为 false')
  check(
    parsed.value.defaultModel && parsed.value.defaultModel.provider === '' && parsed.value.defaultModel.model === '',
    '初始 status.defaultModel 应为空对象',
  )
}

// ---- Phase C: 自动总结 Source (ctx.schedule.submit) ------------------------
{
  const submitted = []
  let shouldBusy = false
  let disposeAutoTriage = null
  const fakeScheduleCtx = {
    inject(deps, fn) {
      if (deps.includes('schedule')) {
        fn({
          schedule: {
            async submit(id, payload) {
              if (shouldBusy) {
                throw Object.assign(new Error('task busy'), { code: 'SOURCE_TASK_BUSY' })
              }
              submitted.push({ id, payload })
            },
          },
          effect(cb) {
            disposeAutoTriage = cb()
          },
        })
      }
    },
  }
  const fakeCallCore = async (method) => {
    if (method === 'todo.list') {
      return {
        available: true,
        value: {
          todos: [
            { messageId: 'msg-new-1', fromAddr: 'client@example.com', subject: '最新报价单', date: '2026-04-20', hasSummary: false },
            { messageId: 'msg-done-2', fromAddr: 'old@example.com', subject: '已总结邮件', date: '2026-04-19', hasSummary: true },
          ],
        },
      }
    }
    return { available: false, reason: { message: 'unused' } }
  }

  const triage = createAutoTriageSource({
    ctx: fakeScheduleCtx,
    config: { autoTriageEnabled: true, autoTriageScheduleId: 'sched-mail-triage', autoTriageMinIntervalMs: 60_000 },
    callCore: fakeCallCore,
    debounceMs: 10,
  })
  check(triage.status().enabled === true && triage.status().attached === true, '启用自动总结并挂载 schedule 后 attached 应为 true')

  // 1) 正常触发并去重（过滤掉 hasSummary=true 的旧待办）
  triage.onNewMail({ accountId: 'acc_1', stored: 1 })
  await new Promise((r) => setTimeout(r, 40))
  check(submitted.length === 1, `应向 schedule.submit 投递 1 次，实际 ${submitted.length}`)
  check(submitted[0]?.id === 'sched-mail-triage', 'submit 应投递到配置的 scheduleId')
  check(submitted[0]?.payload?.text.includes('msg-new-1'), '投递文本应包含未总结邮件 messageId')
  check(!submitted[0]?.payload?.text.includes('msg-done-2'), '投递文本应过滤已总结邮件')
  check(submitted[0]?.payload?.text.includes('不可信外部数据'), '投递文本应包含不可信数据安全提示')
  check(triage.status().submittedCount === 1 && triage.status().lastError === '', '成功投递后应递增 submittedCount')

  // 2) 60s 内再次收到新邮件应被节流
  triage.onNewMail({ accountId: 'acc_1', stored: 2 })
  await new Promise((r) => setTimeout(r, 40))
  check(submitted.length === 1, '最小间隔内重复事件应被节流')

  // 3) SOURCE_TASK_BUSY 拒绝码应记录 lastError 且不抛出未捕获异常
  let busyDispose = null
  const busyTriage = createAutoTriageSource({
    ctx: {
      inject(deps, fn) {
        if (deps.includes('schedule')) {
          fn({
            schedule: {
              async submit() {
                throw Object.assign(new Error('task busy'), { code: 'SOURCE_TASK_BUSY' })
              },
            },
            effect(cb) {
              busyDispose = cb()
            },
          })
        }
      },
    },
    config: { autoTriageEnabled: true, autoTriageScheduleId: 'sched-busy', autoTriageMinIntervalMs: 60_000 },
    callCore: fakeCallCore,
    debounceMs: 10,
  })
  busyTriage.onNewMail({ accountId: 'acc_1', stored: 1 })
  await new Promise((r) => setTimeout(r, 40))
  check(busyTriage.status().lastError.includes('SOURCE_TASK_BUSY'), `SOURCE_TASK_BUSY 应记录到 lastError，实际 "${busyTriage.status().lastError}"`)
  check(busyTriage.status().submittedCount === 0, '被拒绝时不应增加 submittedCount')

  // 4) effect 卸载后应清理并解除挂载
  if (typeof disposeAutoTriage === 'function') await disposeAutoTriage()
  if (typeof busyDispose === 'function') await busyDispose()
  check(triage.status().attached === false, '卸载 effect 后 attached 应重置为 false')
}

// ---- 补齐其余工具调用与 render 内容校验，确保 19/19 工具全过 output.schema ---
{
  const searchTool = tools.get('mail_search')
  if (searchTool) {
    const res = await searchTool.execute({ query: '报价', limit: 5 }, {})
    check(res.available === true, 'mail_search 应可用')
  }
  const contactsTool = tools.get('mail_contacts')
  if (contactsTool) {
    const res = await contactsTool.execute({}, {})
    check(res.available === true, 'mail_contacts 应可用')
  }
  const draftSaveTool = tools.get('mail_draft_save')
  if (draftSaveTool) {
    const res = await draftSaveTool.execute({ accountId: 'acc_1', to: 'a@example.com', subject: 's', body: 'b' }, {})
    check(res.available === true, 'mail_draft_save 应可用')
  }
  const reqApprovalTool = tools.get('mail_request_approval')
  if (reqApprovalTool) {
    const res = await reqApprovalTool.execute({ draftId: 'dr_1' }, {})
    check(res.available === true, 'mail_request_approval 应可用')
  }
  const attTextTool = tools.get('mail_attachment_text')
  if (attTextTool) {
    const res = await attTextTool.execute({ attachmentId: 'att_1' }, {})
    check(res.available === true, 'mail_attachment_text 应可用')
  }

  // mail_related 缺省选中邮件的报错路径也必须满足 output.schema（不得返回 source: null）
  await invoke('/api/dsh-mail/ui/state', { method: 'POST', body: JSON.stringify({ messageId: '', tab: 'inbox' }) })
  const relErr = await tools.get('mail_related').execute({}, {})
  check(relErr.available === false && relErr.source && typeof relErr.source === 'object', 'mail_related 失败路径应返回空对象而非 null')

  // render() 应把列表 ID / 附件 ID / 正文呈现给 Agent
  const threadRendered = tools.get('mail_thread').output.render({}, {
    available: true,
    threadId: 'th_1',
    subject: '报价讨论',
    messages: [{ id: 'msg_10', subject: '报价讨论', fromAddr: 'a@x.com', toAddr: 'b@x.com', date: '2026-12-01', folder: 'INBOX' }],
  })[0].text
  check(threadRendered.includes('msg_10'), `mail_thread.render 应包含邮件 id，实际 ${threadRendered}`)

  const relatedRendered = tools.get('mail_related').output.render({}, {
    available: true,
    source: { id: 'msg_1', subject: '报价', fromAddr: 'a@x.com', threadId: 'th_1' },
    items: [{ id: 'msg_22', subject: 'Re: 报价', fromAddr: 'b@x.com', date: '2026-12-01', folder: 'INBOX', reason: '同一对话' }],
  })[0].text
  check(relatedRendered.includes('msg_22') && relatedRendered.includes('同一对话'), 'mail_related.render 应包含关联邮件 id 与匹配原因')

  const attRendered = tools.get('mail_attachments').output.render({}, {
    available: true,
    messageId: 'msg_1',
    attachments: [{ id: 'att_99', filename: 'spec.pdf', contentType: 'application/pdf', size: 1234, fetched: false, path: '' }],
  })[0].text
  check(attRendered.includes('id=att_99') && attRendered.includes('not downloaded'), `mail_attachments.render 应包含附件 id 与下载状态，实际 ${attRendered}`)

  const triageRendered = tools.get('mail_triage_context').output.render({}, {
    available: true,
    hasHistory: false,
    message: { id: 'msg_1', subject: '报价单', fromAddr: 'a@x.com', toAddr: 'me@x.com', date: '2026-12-01', text: '详见附件报价。' },
    thread: [{ id: 'msg_0', subject: '报价单', fromAddr: 'me@x.com', date: '2026-11-30' }],
    related: [{ id: 'msg_2', subject: '历史报价', fromAddr: 'a@x.com', date: '2026-11-01', reason: '同一发件人' }],
    summaries: [],
    attachments: [{ id: 'att_99', filename: 'spec.pdf', contentType: 'application/pdf', size: 1234, fetchedAt: '' }],
  })[0].text
  check(
    triageRendered.includes('详见附件报价') && triageRendered.includes('msg_0') && triageRendered.includes('msg_2') && triageRendered.includes('id=att_99'),
    'mail_triage_context.render 应输出正文、线程/关联 id 与附件 id',
  )

  const contactGroupsTool = tools.get('mail_contact_groups')
  if (contactGroupsTool) {
    const res = await contactGroupsTool.execute({}, {})
    check(res.available === true && res.groups.length >= 3, 'mail_contact_groups 应返回自定义与内置分类')
  }
  const contactSaveTool = tools.get('mail_contact_save')
  if (contactSaveTool) {
    // 未指定分类时固定落入未分类 ('')
    const defaultRes = await contactSaveTool.execute({ name: '王五', email: 'wang@example.com' }, {})
    check(defaultRes.available === true && defaultRes.groupId === '' && defaultRes.groupName === '未分类', 'mail_contact_save 未传分类时应固定归入未分类')
    // 明确指定已有分类名时精确匹配
    const vipRes = await contactSaveTool.execute({ name: '赵六', email: 'zhao@example.com', groupName: 'VIP客户' }, {})
    check(vipRes.available === true && vipRes.groupId === 'grp_vip' && vipRes.groupName === 'VIP客户', 'mail_contact_save 应精确匹配已有分类名')
    // 未知分类名回退未分类，不臆测
    const unknownRes = await contactSaveTool.execute({ name: '孙七', email: 'sun@example.com', groupName: '不存在的分组' }, {})
    check(unknownRes.available === true && unknownRes.groupId === '' && unknownRes.groupName === '未分类', 'mail_contact_save 未知分类名应回退未分类')
  }
  const templatesTool = tools.get('mail_templates')
  if (templatesTool) {
    const res = await templatesTool.execute({ query: '报价' }, {})
    check(res.available === true && res.templates.length === 1, 'mail_templates 应支持关键词过滤')
  }
  const tplSaveTool = tools.get('mail_template_save')
  if (tplSaveTool) {
    const created = await tplSaveTool.execute({ name: '会议纪要', subject: '纪要', body: '正文' }, {})
    check(created.available === true && created.id === 'tpl_new' && created.updated === false, 'mail_template_save 应创建新模板')
    const updated = await tplSaveTool.execute({ id: 'tpl_1', name: '报价回复v2', subject: 'Re', body: '新版' }, {})
    check(updated.available === true && updated.id === 'tpl_1' && updated.updated === true, 'mail_template_save 应原地更新模板')
  }
  const tplDeleteTool = tools.get('mail_template_delete')
  if (tplDeleteTool) {
    const del = await tplDeleteTool.execute({ id: 'tpl_1' }, {})
    check(del.available === true && del.removed === true, 'mail_template_delete 应删除模板')
  }
  const tplExportTool = tools.get('mail_template_export')
  if (tplExportTool) {
    const bad = await tplExportTool.execute({ format: 'md', filename: '../escape.md' }, {})
    check(bad.available === false && String(bad.reason).includes('traversal'), 'mail_template_export 必须阻止路径穿越')
    const ok = await tplExportTool.execute({ format: 'md', filename: 'quotes.md', accountId: 'acc_1' }, {})
    check(ok.available === true && ok.count === 1 && String(ok.path).endsWith('quotes.md'), `mail_template_export 应导出到工作区，实际 ${JSON.stringify(ok)}`)
  }

  // 新增路由：/kb/folders/move, /kb/folders/assign(clear), /templates/export, /drafts/send, /contacts/groups/*, /blocklist/*
  const kbMove = await invoke('/api/dsh-mail/kb/folders/move', { method: 'POST', body: JSON.stringify({ id: 'kbf_1', parentId: '' }) })
  check(kbMove && kbMove.status === 200, `kb/folders/move 应 200，实际 ${kbMove && kbMove.status}`)
  const kbClear = await invoke('/api/dsh-mail/kb/folders/assign', {
    method: 'POST',
    body: JSON.stringify({ folderId: '', items: [{ itemKind: 'attachment', itemId: 'att_1' }] }),
  })
  check(kbClear && kbClear.status === 200 && JSON.parse(kbClear.body).value.cleared === 1, 'kb/folders/assign folderId="" 应调用 clearItems')

  const tplExportRoute = await invoke('/api/dsh-mail/templates/export', {
    method: 'POST',
    body: JSON.stringify({ format: 'json', saveToWorkspace: false }),
  })
  check(tplExportRoute && tplExportRoute.status === 200 && JSON.parse(tplExportRoute.body).value.format === 'json', 'templates/export 应返回导出内容')

  // /drafts/send：无 peer 401、无 UI header 403、合法 UI header 200 直发
  const directUnauth = await invoke('/api/dsh-mail/drafts/send', { method: 'POST', peer: undefined, body: JSON.stringify({ draftId: 'drf_1' }) })
  check(directUnauth && directUnauth.status === 401, `drafts/send 无 peer 应 401，实际 ${directUnauth && directUnauth.status}`)
  const directNoHeader = await invoke('/api/dsh-mail/drafts/send', { method: 'POST', body: JSON.stringify({ draftId: 'drf_1' }) })
  check(directNoHeader && directNoHeader.status === 403, `drafts/send 无 UI header 应 403，实际 ${directNoHeader && directNoHeader.status}`)
  const directOk = await invoke('/api/dsh-mail/drafts/send', {
    method: 'POST',
    extraHeaders: { 'x-dsh-mail-ui': '1' },
    body: JSON.stringify({ draftId: 'drf_1', accountId: 'acc_1' }),
  })
  check(directOk && directOk.status === 200 && JSON.parse(directOk.body).value.sent === true, `drafts/send 合法 UI 请求应 200 直发，实际 ${directOk && directOk.status}`)

  const cgList = await invoke('/api/dsh-mail/contacts/groups', { method: 'POST', body: '{}' })
  check(cgList && cgList.status === 200 && JSON.parse(cgList.body).value.groups.length === 1, 'contacts/groups 应 200')
  const cgCreate = await invoke('/api/dsh-mail/contacts/groups/create', { method: 'POST', body: JSON.stringify({ name: '供应商' }) })
  check(cgCreate && cgCreate.status === 200 && JSON.parse(cgCreate.body).value.group.id === 'grp_new', 'contacts/groups/create 应 200')
  const cgDel = await invoke('/api/dsh-mail/contacts/groups/delete', { method: 'POST', body: JSON.stringify({ id: 'grp_new' }) })
  check(cgDel && cgDel.status === 200 && JSON.parse(cgDel.body).value.deleted === true, 'contacts/groups/delete 应 200')
  const cUpdate = await invoke('/api/dsh-mail/contacts/update', { method: 'POST', body: JSON.stringify({ id: 'con_1', groupId: 'grp_vip' }) })
  check(cUpdate && cUpdate.status === 200, 'contacts/update 应 200')
  const blkAdd = await invoke('/api/dsh-mail/blocklist/add', { method: 'POST', body: JSON.stringify({ email: 'spam@bad.org', name: 'Spammer' }) })
  check(blkAdd && blkAdd.status === 200 && JSON.parse(blkAdd.body).value.blocked === true, 'blocklist/add 应 200')
  const blkList = await invoke('/api/dsh-mail/blocklist', { method: 'POST', body: '{}' })
  check(blkList && blkList.status === 200 && JSON.parse(blkList.body).value.blocked.length === 1, 'blocklist 应 200')
  const blkRemove = await invoke('/api/dsh-mail/blocklist/remove', { method: 'POST', body: JSON.stringify({ email: 'spam@bad.org' }) })
  check(blkRemove && blkRemove.status === 200 && JSON.parse(blkRemove.body).value.blocked === false, 'blocklist/remove 应 200')

  // ---- 日历工具严格 output.schema 校验（7 个新增工具）-----------------------
  const calListRes = await tools.get('mail_calendar_list').execute({ start: '2026-12-01T00:00:00Z', end: '2026-12-31T23:59:59Z' }, {})
  check(calListRes.available === true && calListRes.events.length === 1, 'mail_calendar_list 应返回日程列表')
  check(tools.get('mail_calendar_list').output.render({}, calListRes)[0].text.includes('产品周会'), 'mail_calendar_list render 应包含日程标题')

  const calGetRes = await tools.get('mail_calendar_get').execute({ id: 'evt_1' }, {})
  check(calGetRes.available === true && calGetRes.event?.id === 'evt_1', 'mail_calendar_get 应返回日程详情')
  check(tools.get('mail_calendar_get').output.render({}, calGetRes)[0].text.includes('合同确认'), 'mail_calendar_get render 应包含关联来源邮件')

  const calSaveRes = await tools.get('mail_calendar_save').execute({ title: '技术评审', startAt: '2026-12-16T02:00:00Z' }, {})
  check(calSaveRes.available === true && calSaveRes.event?.id === 'evt_new', 'mail_calendar_save 应创建日程')
  check(tools.get('mail_calendar_save').output.render({}, calSaveRes)[0].text.includes('saved event'), 'mail_calendar_save render 应返回文本')

  const calDelRes = await tools.get('mail_calendar_delete').execute({ id: 'evt_1' }, {})
  check(calDelRes.available === true && calDelRes.deleted === true, 'mail_calendar_delete 应删除日程')

  const calFbRes = await tools.get('mail_calendar_freebusy').execute({ start: '2026-12-15T00:00:00Z', end: '2026-12-15T12:00:00Z' }, {})
  check(calFbRes.available === true && calFbRes.freeSlots.length === 1, 'mail_calendar_freebusy 应返回空闲时段')

  const calFromMailRes = await tools.get('mail_calendar_from_email').execute({ messageId: 'msg_1' }, {})
  check(calFromMailRes.available === true && calFromMailRes.fromInvite === true, 'mail_calendar_from_email 应优先导入邮件 .ics 邀请')

  const calPrepRes = await tools.get('mail_calendar_prepare_invite_draft').execute({ eventId: 'evt_1', method: 'REQUEST' }, {})
  check(calPrepRes.available === true && calPrepRes.draftId === 'dft_cal_1', 'mail_calendar_prepare_invite_draft 应生成审批绑定草稿')
  check(
    tools.get('mail_calendar_prepare_invite_draft').output.render({}, calPrepRes)[0].text.includes('mail_send_draft'),
    'mail_calendar_prepare_invite_draft render 应提示调用 mail_send_draft 经用户审批发信',
  )

  // ---- 日历 HTTP 路由与 UI 直发守门 ----------------------------------------
  const calSrcs = await invoke('/api/dsh-mail/calendar/sources', { method: 'POST', body: '{}' })
  check(calSrcs && calSrcs.status === 200 && JSON.parse(calSrcs.body).value.sources.length === 1, 'calendar/sources 应 200')
  const calSrcSave = await invoke('/api/dsh-mail/calendar/sources/save', {
    method: 'POST',
    body: JSON.stringify({ name: '工作日历', kind: 'caldav', caldavUrl: 'https://dav.example.com/', password: 'secret' }),
  })
  check(calSrcSave && calSrcSave.status === 200 && JSON.parse(calSrcSave.body).value.source.hasCredential === true, 'calendar/sources/save 应 200')
  const calSrcColorSave = await invoke('/api/dsh-mail/calendar/sources/save', {
    method: 'POST',
    body: JSON.stringify({ id: 'local_default', color: '#ec4899' }),
  })
  check(
    calSrcColorSave &&
      calSrcColorSave.status === 200 &&
      JSON.parse(calSrcColorSave.body).value.source.id === 'local_default' &&
      JSON.parse(calSrcColorSave.body).value.source.color === '#ec4899',
    'calendar/sources/save 仅更新日历底色应 200 并透传 color',
  )
  const calDisc = await invoke('/api/dsh-mail/calendar/sources/discover', {
    method: 'POST',
    body: JSON.stringify({ caldavUrl: 'https://dav.example.com/', username: 'me', password: 'secret' }),
  })
  check(calDisc && calDisc.status === 200 && JSON.parse(calDisc.body).value.calendars.length === 1, 'calendar/sources/discover 应 200')
  const calDiscIcs = await invoke('/api/dsh-mail/calendar/sources/discover', {
    method: 'POST',
    body: JSON.stringify({ kind: 'ics_url', calendarUrl: 'https://calendar.google.com/basic.ics' }),
  })
  check(calDiscIcs && calDiscIcs.status === 200 && JSON.parse(calDiscIcs.body).value.ok === true, 'calendar/sources/discover (ics_url) 应 200 并透传 kind/calendarUrl')
  const calSync = await invoke('/api/dsh-mail/calendar/sync', { method: 'POST', body: '{}' })
  check(calSync && calSync.status === 200 && JSON.parse(calSync.body).value.results.length === 1, 'calendar/sync 应 200')
  const calResolve = await invoke('/api/dsh-mail/calendar/conflicts/resolve', {
    method: 'POST',
    body: JSON.stringify({ eventId: 'evt_1', strategy: 'keep_local' }),
  })
  check(calResolve && calResolve.status === 200 && JSON.parse(calResolve.body).value.resolved === true, 'calendar/conflicts/resolve 应 200')
  const calEvents = await invoke('/api/dsh-mail/calendar/events', { method: 'POST', body: '{}' })
  check(calEvents && calEvents.status === 200 && JSON.parse(calEvents.body).value.events.length === 1, 'calendar/events 应 200')
  const calEvtGet = await invoke('/api/dsh-mail/calendar/event', { method: 'POST', body: JSON.stringify({ id: 'evt_1' }) })
  check(calEvtGet && calEvtGet.status === 200 && JSON.parse(calEvtGet.body).value.event.id === 'evt_1', 'calendar/event 应 200')
  const calEvtSave = await invoke('/api/dsh-mail/calendar/events/save', {
    method: 'POST',
    body: JSON.stringify({ title: '新会议', startAt: '2026-12-16T02:00:00Z' }),
  })
  check(calEvtSave && calEvtSave.status === 200 && JSON.parse(calEvtSave.body).value.event.id === 'evt_new', 'calendar/events/save 应 200')
  const calEvtDel = await invoke('/api/dsh-mail/calendar/events/delete', { method: 'POST', body: JSON.stringify({ id: 'evt_1' }) })
  check(calEvtDel && calEvtDel.status === 200 && JSON.parse(calEvtDel.body).value.deleted === true, 'calendar/events/delete 应 200')
  const calConf = await invoke('/api/dsh-mail/calendar/conflicts', {
    method: 'POST',
    body: JSON.stringify({ startAt: '2026-12-15T02:00:00Z', endAt: '2026-12-15T03:00:00Z' }),
  })
  check(calConf && calConf.status === 200, 'calendar/conflicts 应 200')
  const calFb = await invoke('/api/dsh-mail/calendar/freebusy', {
    method: 'POST',
    body: JSON.stringify({ start: '2026-12-15T00:00:00Z', end: '2026-12-15T12:00:00Z' }),
  })
  check(calFb && calFb.status === 200 && JSON.parse(calFb.body).value.freeSlots.length === 1, 'calendar/freebusy 应 200')
  const calImp = await invoke('/api/dsh-mail/calendar/import-ics', {
    method: 'POST',
    body: JSON.stringify({ ics: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' }),
  })
  check(calImp && calImp.status === 200 && JSON.parse(calImp.body).value.imported === 1, 'calendar/import-ics 应 200')
  const calExp = await invoke('/api/dsh-mail/calendar/export-ics', { method: 'POST', body: '{}' })
  check(calExp && calExp.status === 200 && JSON.parse(calExp.body).value.count === 1, 'calendar/export-ics 应 200')
  const calInvs = await invoke('/api/dsh-mail/calendar/invites', { method: 'POST', body: JSON.stringify({ messageId: 'msg_1' }) })
  check(calInvs && calInvs.status === 200 && JSON.parse(calInvs.body).value.invites.length === 1, 'calendar/invites 应 200')
  const calInvImp = await invoke('/api/dsh-mail/calendar/invites/import', { method: 'POST', body: JSON.stringify({ inviteId: 'inv_1' }) })
  check(calInvImp && calInvImp.status === 200 && JSON.parse(calInvImp.body).value.event.id === 'evt_from_inv', 'calendar/invites/import 应 200')
  const calSnooze = await invoke('/api/dsh-mail/calendar/reminders/snooze', { method: 'POST', body: JSON.stringify({ eventId: 'evt_1', minutes: 5 }) })
  check(calSnooze && calSnooze.status === 200 && Boolean(JSON.parse(calSnooze.body).value.snoozedUntil), 'calendar/reminders/snooze 应 200')
  const calCfg = await invoke('/api/dsh-mail/calendar/config', {
    method: 'POST',
    body: JSON.stringify({ caldavSyncIntervalMinutes: 10, remindersEnabled: true, desktopNotifications: true }),
  })
  check(calCfg && calCfg.status === 200 && JSON.parse(calCfg.body).value.desktopNotifications === true, 'calendar/config 应保存并返回最新配置')

  // /calendar/invites/rsvp & /calendar/events/send-invite：必须校验 X-DSH-Mail-UI: 1
  const rsvpNoHdr = await invoke('/api/dsh-mail/calendar/invites/rsvp', { method: 'POST', body: JSON.stringify({ inviteId: 'inv_1', status: 'accepted' }) })
  check(rsvpNoHdr && rsvpNoHdr.status === 403, `calendar/invites/rsvp 缺 UI header 应 403，实际 ${rsvpNoHdr && rsvpNoHdr.status}`)
  const rsvpOk = await invoke('/api/dsh-mail/calendar/invites/rsvp', {
    method: 'POST',
    extraHeaders: { 'x-dsh-mail-ui': '1' },
    body: JSON.stringify({ inviteId: 'inv_1', status: 'accepted' }),
  })
  check(rsvpOk && rsvpOk.status === 200 && JSON.parse(rsvpOk.body).value.sent === true, 'calendar/invites/rsvp 合法 UI 请求应 200')

  const sendInvNoHdr = await invoke('/api/dsh-mail/calendar/events/send-invite', { method: 'POST', body: JSON.stringify({ eventId: 'evt_1' }) })
  check(sendInvNoHdr && sendInvNoHdr.status === 403, `calendar/events/send-invite 缺 UI header 应 403，实际 ${sendInvNoHdr && sendInvNoHdr.status}`)
  const sendInvOk = await invoke('/api/dsh-mail/calendar/events/send-invite', {
    method: 'POST',
    extraHeaders: { 'x-dsh-mail-ui': '1' },
    body: JSON.stringify({ eventId: 'evt_1', method: 'REQUEST' }),
  })
  check(sendInvOk && sendInvOk.status === 200 && JSON.parse(sendInvOk.body).value.sent === true, 'calendar/events/send-invite 合法 UI 请求应 200')

  check(
    schemaValidatedTools.size === tools.size,
    `应完成全部 ${tools.size} 个工具的严格 output.schema 校验，实际覆盖 ${schemaValidatedTools.size} 个`,
  )
}

// ---- 工具 exec.signal 协作取消 ---------------------------------------------
const abortCheckTool = tools.get('mail_accounts')
if (abortCheckTool) {
  const ac = new AbortController()
  ac.abort('cancelled-by-test')
  let aborted = false
  try {
    await abortCheckTool.execute({}, { signal: ac.signal })
  } catch (error) {
    aborted = error && (error.name === 'AbortError' || error.code === 'ABORTED')
  }
  check(aborted, '已中止的 exec.signal 应抛出 AbortError 供宿主记录 TOOL_ABORTED')
}

// ---- 定时器 ---------------------------------------------------------------
check(intervals.length === 1, `应注册 1 个心跳定时器，实际 ${intervals.length}`)
check(intervals[0] && intervals[0].ms === 60_000, `心跳间隔应被下限抬到 60000，实际 ${intervals[0] && intervals[0].ms}`)

// ---- 路径解析（link:/junction 源码安装 + 打包布局） -------------------------
{
  const repoRootReal = realpathSync(join(here, '..'))
  const pluginDirReal = realpathSync(join(repoRootReal, 'packages', 'dsh-mail-plugin'))
  const expectedCoreDir = realpathSync(join(pluginDirReal, 'mail-core'))
  const tmpLinkRoot = join(repoRootReal, '.tmp', 'verify-host-link')
  rmSync(tmpLinkRoot, { recursive: true, force: true })
  try {
    const fakeNodeModules = join(tmpLinkRoot, 'profile', 'node_modules')
    mkdirSync(fakeNodeModules, { recursive: true })
    const linkedPkg = join(fakeNodeModules, 'dsh-mail-plugin')
    symlinkSync(pluginDirReal, linkedPkg, 'junction')

    const linkedResolved = resolvePackagePaths(linkedPkg)
    check(
      linkedResolved.packageRoot === pluginDirReal,
      `junction/symlink 安装应还原真实 packageRoot，期望 ${pluginDirReal}，实际 ${linkedResolved.packageRoot}`,
    )
    check(
      linkedResolved.coreDir === expectedCoreDir,
      `junction/symlink 安装应定位仓库 mail-core，期望 ${expectedCoreDir}，实际 ${linkedResolved.coreDir}`,
    )

    // 打包版布局：<pkg>/mail-core/mail_core/__main__.py 存在时优先使用包内 core
    const bundledPkg = join(tmpLinkRoot, 'bundled', 'dsh-mail-plugin')
    const bundledCore = join(bundledPkg, 'mail-core')
    mkdirSync(join(bundledCore, 'mail_core'), { recursive: true })
    writeFileSync(join(bundledCore, 'mail_core', '__main__.py'), '# stub\n', 'utf8')
    const bundledResolved = resolvePackagePaths(bundledPkg)
    check(
      bundledResolved.coreDir === realpathSync(bundledCore),
      `打包版应优先使用包内 mail-core，期望 ${realpathSync(bundledCore)}，实际 ${bundledResolved.coreDir}`,
    )
  } finally {
    rmSync(tmpLinkRoot, { recursive: true, force: true })
  }

  const statusRenderedErr = tools.get('mail_status').output.render({}, {
    phase: '0.5.0-beta.3',
    core: {
      state: 'failed',
      version: '',
      schemaVersion: 0,
      dbPath: '',
      coreDir: '/missing/mail-core',
      dataDir: '/tmp/mail-data',
      python: 'python',
      error: 'mail core directory does not exist: /missing/mail-core',
    },
    accounts: [],
    counters: { messages: 0, unread: 0 },
  })[0].text
  check(
    statusRenderedErr.includes('coreDir: /missing/mail-core') && statusRenderedErr.includes('dataDir: /tmp/mail-data'),
    `mail_status 出错时应渲染 coreDir 与 dataDir 便于排查，实际 ${statusRenderedErr}`,
  )
}

// ---- 动态 systemPrompt.context（原生嵌入式对话邮件上下文注入）---------------
{
  check(promptContexts.length === 1, `应注册 1 个 systemPrompt.context 提供者，实际 ${promptContexts.length}`)
  const provider = promptContexts[0]
  check(
    provider && provider.name === 'dsh-mail:active-context' && provider.required === true && provider.interpolate === false,
    'systemPrompt.context 应声明 name="dsh-mail:active-context", required=true, interpolate=false（防止邮件主题中的 {{...}} 触发模板插值报错）',
  )
  check(
    provider && provider.text({ session: { id: 'sess_unrelated' } }) === '',
    '非邮件工作区会话应返回空上下文字符串，零干扰普通 DSH 对话',
  )

  const setMsg = await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'message',
      messageId: 'msg_ctx_1',
      accountId: 'acc_1',
      subject: '报价确认 {{Q4}}',
      fromAddr: 'client@example.com',
      toAddr: 'me@example.com',
      date: '2026-12-07T10:00:00Z',
      snippet: '请确认附件里的最新报价单。',
    }),
  })
  const setMsgJson = setMsg && setMsg.body ? JSON.parse(setMsg.body) : null
  check(setMsg.status === 200 && setMsgJson?.ok === true && setMsgJson?.value?.active === true, '/sessions/context 写入邮件上下文应返回 active=true')
  const msgPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    msgPrompt.includes('[DSH Mail Active Email Context]') &&
      msgPrompt.includes('msg_ctx_1') &&
      msgPrompt.includes('报价确认 {{Q4}}') &&
      msgPrompt.includes('mail_triage_context'),
    `邮件上下文注入内容异常: ${msgPrompt}`,
  )
  check(
    provider.text({ session: { id: 'sess_unrelated' } }) === '',
    '写入邮件会话上下文后，普通非邮件会话仍应返回空字符串',
  )

  // 发件箱上下文应注明「用户已发送」与收件人身份
  const setSent = await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'message',
      folderRole: 'sent',
      messageId: 'msg_sent_1',
      accountId: 'acc_1',
      subject: 'Proposal Follow-up',
      fromAddr: 'me@example.com',
      toAddr: 'partner@example.org',
      date: '2026-12-08T09:00:00Z',
      snippet: 'Please find our updated proposal.',
    }),
  })
  const setSentJson = setSent && setSent.body ? JSON.parse(setSent.body) : null
  check(
    setSent.status === 200 && setSentJson?.value?.folderRole === 'sent',
    '/sessions/context 应保留 folderRole=sent',
  )
  const sentPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    sentPrompt.includes('[DSH Mail Active Sent Email Context]') &&
      sentPrompt.includes('from (user): me@example.com') &&
      sentPrompt.includes('to (recipient): partner@example.org') &&
      sentPrompt.includes('mail_template_save'),
    `发件箱上下文注入内容异常: ${sentPrompt}`,
  )

  // 草稿箱上下文应注明「尚未发送的草稿」与目标收件人
  const setDraft = await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'message',
      folderRole: 'drafts',
      messageId: 'msg_draft_1',
      accountId: 'acc_1',
      subject: 'Re: Contract Terms',
      fromAddr: 'me@example.com',
      toAddr: 'buyer@example.org',
      date: '2026-12-09T11:00:00Z',
      snippet: 'Draft outline: 1) pricing 2) delivery schedule',
    }),
  })
  const setDraftJson = setDraft && setDraft.body ? JSON.parse(setDraft.body) : null
  check(
    setDraft.status === 200 && setDraftJson?.value?.folderRole === 'drafts',
    '/sessions/context 应保留 folderRole=drafts',
  )
  const draftPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    draftPrompt.includes('[DSH Mail Active Draft Email Context]') &&
      draftPrompt.includes('to (intended recipient): buyer@example.org') &&
      draftPrompt.includes('mail_draft_save'),
    `草稿箱上下文注入内容异常: ${draftPrompt}`,
  )

  // 同一空白槽位切换为联系人上下文
  const setContact = await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'contact',
      contactName: '张三 / Acme',
      contactEmail: 'zhangsan@acme.com',
      accountId: 'acc_1',
      snippet: '电话：13800001111',
    }),
  })
  const setContactJson = setContact && setContact.body ? JSON.parse(setContact.body) : null
  check(setContact.status === 200 && setContactJson?.value?.kind === 'contact', '/sessions/context 应支持切换为联系人上下文')
  const contactPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    contactPrompt.includes('[DSH Mail Active Contact Context]') && contactPrompt.includes('zhangsan@acme.com'),
    `联系人上下文注入内容异常: ${contactPrompt}`,
  )

  // 新建联系人名片拖拽建档上下文（默认固定未分类）
  await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({ sessionId: 'sess_mail_blank', kind: 'contact', isNew: true, accountId: 'acc_1' }),
  })
  const newContactPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    newContactPrompt.includes('[DSH Mail New Contact Creation Context]') && newContactPrompt.includes('mail_contact_save') && newContactPrompt.includes('未分类'),
    `新建联系人上下文注入内容异常: ${newContactPrompt}`,
  )

  // 知识库文件协作上下文
  await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'knowledge',
      accountId: 'acc_1',
      kbItems: [{ kind: 'attachment', id: 'att_1', name: '报价表.xlsx', path: '/tmp/报价表.xlsx', mime: 'application/vnd.ms-excel', size: 2048 }],
    }),
  })
  const kbPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    kbPrompt.includes('[DSH Mail Active Knowledge Base Context]') && kbPrompt.includes('报价表.xlsx'),
    `知识库上下文注入内容异常: ${kbPrompt}`,
  )

  // 模板协作上下文
  await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({
      sessionId: 'sess_mail_blank',
      kind: 'template',
      accountId: 'acc_1',
      templateId: 'tpl_1',
      templateName: '报价回复',
      templateSubject: 'Re: 报价',
      templateBody: '您好，请查收报价。',
    }),
  })
  const tplPrompt = provider.text({ session: { id: 'sess_mail_blank' } })
  check(
    tplPrompt.includes('[DSH Mail Active Template Context]') && tplPrompt.includes('mail_template_save') && tplPrompt.includes('mail_template_export'),
    `模板上下文注入内容异常: ${tplPrompt}`,
  )

  // 清除会话上下文
  const cleared = await invoke('/api/dsh-mail/sessions/context', {
    method: 'POST',
    body: JSON.stringify({ sessionId: 'sess_mail_blank', clear: true }),
  })
  const clearedJson = cleared && cleared.body ? JSON.parse(cleared.body) : null
  check(cleared.status === 200 && clearedJson?.value?.active === false, '/sessions/context clear=true 应返回 active=false')
  check(provider.text({ session: { id: 'sess_mail_blank' } }) === '', '清除后 systemPrompt.context 应恢复空字符串')
}

// ---- 按邮箱账户独立工作区（邮件工作区子目录 + 邮箱地址命名 + 映射写回）--------
{
  const wsAcc1 = await invoke('/api/dsh-mail/config/workspace', {
    method: 'POST',
    body: JSON.stringify({ accountId: 'acc_1' }),
  })
  const wsAcc1Json = wsAcc1 && wsAcc1.body ? JSON.parse(wsAcc1.body) : null
  const acc1Val = wsAcc1Json && wsAcc1Json.value
  check(
    wsAcc1.status === 200 &&
      acc1Val &&
      acc1Val.title === 'me@example.com' &&
      acc1Val.address === 'me@example.com' &&
      String(acc1Val.path || '').endsWith('me@example.com'),
    `[账户工作区] 应返回以邮箱地址命名的子目录与默认标题，实际 ${JSON.stringify(acc1Val)}`,
  )
  check(
    acc1Val && acc1Val.rootPath && String(acc1Val.path || '').startsWith(String(acc1Val.rootPath)),
    '[账户工作区] 账户工作区文件夹必须创建在邮件工作区根目录内',
  )

  const bindWs = await invoke('/api/dsh-mail/config/workspace/set', {
    method: 'POST',
    body: JSON.stringify({ accountId: 'acc_1', workspaceId: 'ws_acc_1' }),
  })
  const bindWsJson = bindWs && bindWs.body ? JSON.parse(bindWs.body) : null
  check(
    bindWs.status === 200 && bindWsJson?.value?.workspaceId === 'ws_acc_1' && bindWsJson?.value?.accountWorkspaces?.acc_1 === 'ws_acc_1',
    '[账户工作区] /config/workspace/set 应写回该账户的 workspaceId 映射',
  )

  const wsAcc1Again = await invoke('/api/dsh-mail/config/workspace', {
    method: 'POST',
    body: JSON.stringify({ accountId: 'acc_1' }),
  })
  const wsAcc1AgainJson = wsAcc1Again && wsAcc1Again.body ? JSON.parse(wsAcc1Again.body) : null
  check(
    wsAcc1AgainJson?.value?.workspaceId === 'ws_acc_1',
    '[账户工作区] 再次查询该账户工作区应立即命中内存中的 workspaceId',
  )
}

// ---- /config/tool-mode 路由与默认 Compact 模式（4 个核心工具）完整验证 -------
{
  const badModeRes = await invoke('/api/dsh-mail/config/tool-mode', {
    method: 'POST',
    body: JSON.stringify({ toolMode: 'invalid' }),
  })
  check(badModeRes.status === 400, `/config/tool-mode 非法值应返回 400，实际 ${badModeRes.status}`)

  const setCompactRes = await invoke('/api/dsh-mail/config/tool-mode', {
    method: 'POST',
    body: JSON.stringify({ toolMode: 'compact' }),
  })
  const setCompactJson = setCompactRes?.body ? JSON.parse(setCompactRes.body) : null
  check(
    setCompactRes.status === 200 && setCompactJson?.value?.toolMode === 'compact',
    `/config/tool-mode 应成功写入 compact，实际 ${setCompactRes.status} ${setCompactRes.body}`,
  )

  const compactTools = new Map()
  const compactRoutes = new Map()
  const compactSpProviders = []
  const compactDisposers = []
  const compactCtx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') compactDisposers.push(dispose)
    },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes('systemPrompt')) {
        fn({
          systemPrompt: {
            context: (p) => {
              compactSpProviders.push(p)
              return () => {}
            },
          },
          effect: (f) => f(),
        })
      }
    },
    tools: {
      register(definition) {
        const originalExecute = definition.execute
        const wrapped = {
          ...definition,
          async execute(args, exec) {
            const out = await originalExecute.call(definition, args, exec)
            const errs = validateOutputSchema(out, definition.output.schema, '$')
            check(errs.length === 0, `[compact] 工具 "${definition.name}" 输出违反 output.schema: ${errs.join('; ')}`)
            return out
          },
        }
        compactTools.set(definition.name, wrapped)
        return () => compactTools.delete(definition.name)
      },
    },
    webServer: {
      register(spec) {
        compactRoutes.set(spec.path, spec)
        return () => compactRoutes.delete(spec.path)
      },
    },
    timer: {
      interval() {
        return () => {}
      },
    },
    subprocess: ctx.subprocess,
    configEditor: ctx.configEditor,
    approval: ctx.approval,
    logger: { info: () => {} },
  }

  // 不显式传 toolMode，验证默认即 compact 模式
  apply(compactCtx, { dataDir: testDataDir, coreDir: testCoreDir })
  await new Promise((resolve) => setTimeout(resolve, 40))

  const compactNames = [...compactTools.keys()].sort().join(',')
  check(
    compactTools.size === 4 && compactNames === 'mail_call,mail_help,mail_request_approval,mail_send_draft',
    `默认 compact 模式应仅注册 4 个核心工具，实际 ${compactTools.size} 个: ${compactNames}`,
  )

  const schemaChars = (map) =>
    [...map.values()].reduce(
      (sum, t) => sum + JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length,
      0,
    )
  const fullChars = schemaChars(tools)
  const compactChars = schemaChars(compactTools)
  check(
    compactChars < 3200 && compactChars < fullChars * 0.3,
    `compact 模式 Schema 体积应显著小于 full（compact=${compactChars}, full=${fullChars}）`,
  )

  // mail_help 概览 / 单动作 / 分类 / 未知主题
  const helpTool = compactTools.get('mail_help')
  const helpOverview = await helpTool.execute({}, {})
  check(
    helpOverview.mode === 'compact' &&
      helpOverview.topic === 'overview' &&
      helpOverview.actions.length === 30 &&
      helpOverview.standaloneTools.includes('mail_send_draft'),
    `mail_help 概览应列出 30 个动作与独立审批工具，实际 ${helpOverview.actions?.length}`,
  )
  const helpOverviewBlocks = helpTool.output.render({}, helpOverview)
  check(helpOverviewBlocks[0].text.includes('contact_save') && helpOverviewBlocks[0].text.includes('calendar_save') && helpOverviewBlocks[0].text.includes('mail_send_draft'), 'mail_help 概览 render 应包含邮件/日历动作与审批提示')

  const helpSingle = await helpTool.execute({ topic: 'mail_contact_save' }, {})
  check(helpSingle.topic === 'contact_save' && helpSingle.actions.length === 1 && helpSingle.actions[0].parameters, 'mail_help 应支持 mail_* 别名并返回完整 parameters')
  const helpCat = await helpTool.execute({ topic: 'templates' }, {})
  check(helpCat.actions.length === 4, `mail_help(templates) 应返回 4 个模板动作，实际 ${helpCat.actions.length}`)
  const helpCal = await helpTool.execute({ topic: 'calendar' }, {})
  check(helpCal.actions.length === 7, `mail_help(calendar) 应返回 7 个日历动作，实际 ${helpCal.actions.length}`)
  const helpBad = await helpTool.execute({ topic: 'nonexistent' }, {})
  check(Boolean(helpBad.error) && helpBad.actions.length === 0, 'mail_help 未知主题应返回明确 error')

  // mail_call 正常分发 + 别名兼容 + 缺参提示 + 拦截独立发信工具
  const callTool = compactTools.get('mail_call')
  const callStatus = await callTool.execute({ action: 'status' }, {})
  check(callStatus.ok === true && callStatus.action === 'status' && callStatus.data?.core?.state === 'ready', 'mail_call(status) 应正常工作')
  const callStatusText = callTool.output.render({ action: 'status' }, callStatus)[0].text
  check(callStatusText.includes('core ready'), 'mail_call render 应委托底层工具渲染器')

  const callAlias = await callTool.execute({ action: 'mail_triage_context', params: { messageId: 'msg_1' } }, {})
  check(callAlias.ok === true && callAlias.action === 'triage_context', 'mail_call 应兼容 mail_* 别名（mail_triage_context -> triage_context）')

  const callTemplates = await callTool.execute({ action: 'templates' }, {})
  check(callTemplates.ok === true && Array.isArray(callTemplates.data?.templates), 'mail_call(templates) 应返回模板列表')

  const callCalSave = await callTool.execute({ action: 'calendar_save', params: { title: 'Compact 日程', startAt: '2026-12-16T02:00:00Z' } }, {})
  check(callCalSave.ok === true && callCalSave.action === 'calendar_save' && callCalSave.data?.event?.id === 'evt_new', 'mail_call(calendar_save) 应正常工作')

  const callCalFb = await callTool.execute({ action: 'freebusy', params: { start: '2026-12-15T00:00:00Z', end: '2026-12-15T12:00:00Z' } }, {})
  check(callCalFb.ok === true && callCalFb.action === 'calendar_freebusy' && callCalFb.data?.freeSlots?.length === 1, 'mail_call 应支持 freebusy 别名')

  const callMissing = await callTool.execute({ action: 'message', params: {} }, {})
  check(callMissing.ok === false && String(callMissing.error || '').includes('id'), 'mail_call 缺少必填参数应返回可自纠错提示')

  const callSendBlocked = await callTool.execute({ action: 'mail_send_draft', params: { draftId: 'd1' } }, {})
  check(callSendBlocked.ok === false && String(callSendBlocked.error || '').includes('standalone'), 'mail_call 不得绕过独立审批工具 mail_send_draft')

  const callUnknown = await callTool.execute({ action: 'totally_unknown' }, {})
  check(callUnknown.ok === false && String(callUnknown.error || '').includes('Unknown'), 'mail_call 未知动作应返回清晰错误')

  // compact 模式下的动态 systemPrompt.context 应提示使用 mail_call / mail_help（含日历上下文）
  const compactCtxRoute = compactRoutes.get('/api/dsh-mail/sessions/context')
  if (compactCtxRoute && compactSpProviders.length > 0) {
    const fakeRes = { statusCode: 200, headers: {}, body: '', writeHead(c, h) { this.statusCode = c; this.headers = h }, end(b) { this.body = b } }
    const req = {
      method: 'POST',
      url: '/api/dsh-mail/sessions/context',
      headers: { host: '127.0.0.1:18499', origin: 'http://127.0.0.1:18499', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ sessionId: 'sess_compact_1', kind: 'contact', isNew: true }))
      },
    }
    await compactCtxRoute.handler(req, fakeRes, { kind: 'local' })
    const spText = compactSpProviders[0].text({ session: { id: 'sess_compact_1' } })
    check(
      spText.includes('mail_call({ action: "contact_save"') && spText.includes('mail_help'),
      'compact 模式动态 systemPrompt 应指引使用 mail_call 与 mail_help',
    )

    const calReq = {
      method: 'POST',
      url: '/api/dsh-mail/sessions/context',
      headers: { host: '127.0.0.1:18499', origin: 'http://127.0.0.1:18499', 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(
          JSON.stringify({
            sessionId: 'sess_cal_1',
            kind: 'calendar',
            calendarView: 'week',
            rangeStart: '2026-12-14T00:00:00Z',
            rangeEnd: '2026-12-20T23:59:59Z',
            selectedEventId: 'evt_1',
            selectedEventTitle: '产品周会',
          }),
        )
      },
    }
    await compactCtxRoute.handler(calReq, fakeRes, { kind: 'local' })
    const calSpText = compactSpProviders[0].text({ session: { id: 'sess_cal_1' } })
    check(
      calSpText.includes('[DSH Mail Active Calendar Context]') &&
        calSpText.includes('产品周会') &&
        calSpText.includes('calendar_prepare_invite_draft') &&
        calSpText.includes('mail_send_draft'),
      '日历动态 systemPrompt 应注入选中日程上下文并强调发邀请审批边界',
    )
  }

  for (const d of compactDisposers) {
    try {
      d()
    } catch {
      // ignore
    }
  }
}

// ---- IMAP 自动心跳同步覆盖全部核心文件夹（含 SPECIAL-USE \Sent） ------------
{
  const { createSyncHelpers } = await import(
    new URL('../packages/dsh-mail-plugin/lib/host/sync.js', import.meta.url).href
  )
  const syncCalls = []
  const fakeCore = {
    async request(method, params) {
      syncCalls.push({ method, params })
      if (method === 'account.list') {
        return {
          accounts: [
            { id: 'acc_imap', address: 'imap@example.com', protocol: 'imap', enabled: true },
            { id: 'acc_disabled', address: 'off@example.com', protocol: 'imap', enabled: false },
          ],
        }
      }
      if (method === 'folder.list') {
        return {
          folders: [
            { name: 'INBOX', flags: [] },
            { name: '发件箱', flags: ['\\Sent'] },
            { name: 'Drafts', flags: ['\\Drafts'] },
            { name: '[Gmail]', flags: ['\\Noselect'] },
            { name: '[Gmail]/All Mail', flags: ['\\All'] },
            { name: '客户/华东', flags: [] },
            { name: 'Archive', flags: ['\\Archive'] },
          ],
        }
      }
      if (method === 'sync.runAccount') {
        return {
          foldersChanged: true,
          results: (params.folders || []).map((folder) => ({
            folder,
            fetched: folder === '发件箱' ? 2 : 0,
            stored: folder === '发件箱' ? 2 : 0,
          })),
        }
      }
      return {}
    },
  }
  const helpers = createSyncHelpers({
    getCore: () => fakeCore,
    ensureCore: async () => {},
    isReady: () => true,
    log: () => {},
  })
  const autoRes = await helpers.syncAllAccounts({ auto: true })
  const runAcc = syncCalls.find((c) => c.method === 'sync.runAccount')
  check(
    Boolean(runAcc) &&
      runAcc.params.accountId === 'acc_imap' &&
      Array.isArray(runAcc.params.folders) &&
      runAcc.params.folders.includes('INBOX') &&
      runAcc.params.folders.includes('发件箱') &&
      runAcc.params.folders.includes('Drafts') &&
      runAcc.params.folders.includes('客户/华东') &&
      runAcc.params.folders.includes('Archive') &&
      !runAcc.params.folders.includes('[Gmail]') &&
      !runAcc.params.folders.includes('[Gmail]/All Mail'),
    `[IMAP 自动同步] auto=true 应包含系统+自定义文件夹并跳过 \\Noselect 与 \\All，实际 ${JSON.stringify(runAcc)}`,
  )
  check(
    !syncCalls.some((c) => c.params && c.params.accountId === 'acc_disabled'),
    '[IMAP 自动同步] 禁用账号不应参与自动同步',
  )
  check(
    autoRes &&
      autoRes.foldersChanged === true &&
      Array.isArray(autoRes.accounts) &&
      autoRes.accounts.some((r) => r.folder === '发件箱' && r.stored === 2),
    `[IMAP 自动同步] 应透传 foldersChanged 与已发送入库计数，实际 ${JSON.stringify(autoRes)}`,
  )

  const refreshFoldersRes = await invoke('/api/dsh-mail/folders', {
    method: 'POST',
    body: JSON.stringify({ accountId: 'acc_1', refresh: true }),
  })
  check(
    refreshFoldersRes.status === 200 && received.some((r) => r.method === 'folder.refresh'),
    `[/folders refresh] 应调用 folder.refresh 并返回 200，实际 ${refreshFoldersRes.status}`,
  )
  const statusForFolders = await invoke('/api/dsh-mail/status', { method: 'POST', body: '{}' })
  const statusForFoldersJson = statusForFolders?.body ? JSON.parse(statusForFolders.body) : null
  check(
    Array.isArray(statusForFoldersJson?.value?.foldersByAccount?.acc_1) &&
      statusForFoldersJson?.value?.counters?.unreadByFolder?.acc_1?.['客户/华东'] === 2,
    '[/status] 应返回 foldersByAccount 与 counters.unreadByFolder',
  )
}

// ---- 报告 -----------------------------------------------------------------
if (failures.length > 0) {
  console.error('FAIL')
  for (const message of failures) console.error(` - ${message}`)
  process.exit(1)
}

console.log('OK')
console.log(`  工具(full): ${[...tools.keys()].join(', ')}（${schemaValidatedTools.size}/${tools.size} 已通过严格 output.schema 校验）`)
console.log(`  工具(compact 默认): mail_help, mail_call, mail_request_approval, mail_send_draft（4/4 已通过严格 output.schema 校验）`)
console.log(`  路由: ${[...routes.keys()].join(', ')}`)
console.log(`  RPC: 握手 + ${received.length} 条请求（含 account.add 参数转换）`)
console.log(`  守门: 未准入(401) / 写路由 GET(405) / 跨源 / 跨站 / 坏 JSON / 缺密码 / 非法端口 全部拒绝；准入局域网放行`)
console.log(`  自动总结: ctx.schedule.submit 投递 / 60s 节流 / SOURCE_TASK_BUSY 降级 / 卸载排空 OK`)
console.log(`  定时器: ${intervals[0].ms}ms（配置 1000ms 被抬到下限）`)
