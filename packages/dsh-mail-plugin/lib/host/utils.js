/**
 * dsh-mail-plugin Host 公共常量、路径/解释器解析与 HTTP/数据校验辅助。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const API_PREFIX = '/api/dsh-mail'
export const MIN_INTERVAL_MS = 60_000
export const SYNC_TIMEOUT_MS = 300_000
export const MAX_BODY_BYTES = 64 * 1024
export const REBASE_MARKER = '.rebase-from'

export const SECURITY_MODES = new Set(['ssl', 'starttls', 'none'])
export const PROTOCOLS = new Set(['imap', 'pop3', 'graph'])
export const PROVIDERS = new Set(['custom', 'gmail', 'microsoft'])
export const AUTH_TYPES = new Set(['password', 'oauth2'])
export const OAUTH_PROVIDERS = new Set(['google', 'gmail', 'microsoft', 'exchange', 'm365', 'outlook', 'office365'])

export const GMAIL_DEFAULTS = {
  imapHost: 'imap.gmail.com',
  imapPort: 993,
  imapSecurity: 'ssl',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  smtpSecurity: 'ssl',
}

/** 端口按「协议 × 加密方式」推断，与 Core 侧保持一致。 */
export const PORT_DEFAULTS = {
  imap: { ssl: 993, starttls: 143, none: 143 },
  pop3: { ssl: 995, starttls: 110, none: 110 },
  graph: { ssl: 443, starttls: 443, none: 443 },
  smtp: { ssl: 465, starttls: 587, none: 25 },
}

export const SUMMARY_CATEGORIES = [
  '报价询价',
  '合同协议',
  '会议安排',
  '项目进展',
  '发票付款',
  '人事招聘',
  '通知公告',
  '其他',
]

/**
 * 将插件包目录规范化为真实路径（穿透 pnpm `link:` / Windows junction / symlink），
 * 避免 `import.meta.url` 保留 `node_modules/<pkg>` 前缀导致找不到仓库根目录的 `mail-core`。
 */
export function resolvePackagePaths(rawPackageRoot) {
  let resolvedPackageRoot = rawPackageRoot
  try {
    resolvedPackageRoot = realpathSync(rawPackageRoot)
  } catch {
    // 目录尚未就绪或无权读取时回退原路径
  }
  const workspaceRoot = dirname(resolvedPackageRoot)
  /** 仓库布局：`<repo>/packages/<plugin>` 或 `<repo>/<plugin>`。 */
  const repoRoot = ['packages', 'plugins', 'apps'].includes(basename(workspaceRoot))
    ? dirname(workspaceRoot)
    : workspaceRoot
  /**
   * 打包安装时 Python Core 在包内（`<包>/mail-core`）；开发布局时在仓库根目录。
   * 两种情况都要能自动找到，否则从 npm/tgz 装进来的插件起不来。
   */
  const coreDir = existsSync(join(resolvedPackageRoot, 'mail-core', 'mail_core', '__main__.py'))
    ? join(resolvedPackageRoot, 'mail-core')
    : join(repoRoot, 'mail-core')
  /** 数据目录：开发布局沿用仓库的 data/mail；打包安装放到 DSH 家目录下。 */
  const dataDir = existsSync(join(repoRoot, 'data', 'mail'))
    ? join(repoRoot, 'data', 'mail')
    : join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'dsh-mail', 'data')
  return { packageRoot: resolvedPackageRoot, repoRoot, coreDir, dataDir }
}

const here = dirname(fileURLToPath(import.meta.url))
// lib/host/utils.js -> lib/ -> packages/dsh-mail-plugin/
const resolvedPaths = resolvePackagePaths(dirname(dirname(here)))
export const packageRoot = resolvedPaths.packageRoot
export const DEFAULT_CORE_DIR = resolvedPaths.coreDir
export const DEFAULT_DATA_DIR = resolvedPaths.dataDir

export const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    return typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : '0.3.0'
  } catch {
    return '0.3.0'
  }
})()

export function pickConfigured(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > 0 ? text : fallback
}

/** DSH 的 Python 装在 $DSH_HOME/dsh-runtimes 下，系统里没有 python。 */
export function resolvePython(config) {
  const explicit = typeof config?.pythonPath === 'string' ? config.pythonPath.trim() : ''
  if (explicit.length > 0) return explicit

  const candidates = []
  if (process.env.DSH_HOME) {
    candidates.push(join(process.env.DSH_HOME, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
  }
  candidates.push(join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      // 探测失败就继续下一个候选
    }
  }
  return 'python'
}

/** 自动同步间隔（毫秒）。0 表示关闭自动同步；其余不得低于 60 秒。 */
export function syncIntervalMs(config) {
  const raw = Number(config?.syncIntervalMs)
  if (!Number.isFinite(raw)) return 300_000
  if (raw <= 0) return 0
  return Math.max(MIN_INTERVAL_MS, raw)
}

export function writeJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** 纵深防御：DSH 0.2.3 webServer 已做 Host/Origin 与凭据准入，这里补充拦截跨站与不一致 Origin（不阻断局域网/远程连接）。 */
export function rejectReason(req) {
  const host = String(req.headers.host ?? '')
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'cross-site request'
  const origin = req.headers.origin
  if (origin !== undefined && origin !== 'null') {
    let originHost
    try {
      originHost = new URL(origin).host
    } catch {
      return 'bad origin'
    }
    if (host && originHost !== host) return 'forbidden origin'
  }
  return undefined
}

export async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  return JSON.parse(text)
}

export function requireText(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${field} is required`)
  return value.trim()
}

export function requirePort(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${field} must be a port number`)
  return port
}

export function normalizeSecurity(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const mode = String(value).toLowerCase()
  if (!SECURITY_MODES.has(mode)) throw new Error('security must be one of ssl / starttls / none')
  return mode
}

export function normalizeProtocol(value, fallback = 'imap') {
  if (value === undefined || value === null || value === '') return fallback
  const protocol = String(value).toLowerCase()
  if (!PROTOCOLS.has(protocol)) throw new Error('protocol must be imap, pop3 or graph')
  return protocol
}

export function normalizeProvider(value, fallback = 'custom') {
  if (value === undefined || value === null || value === '') return fallback
  const provider = String(value).trim().toLowerCase()
  if (!PROVIDERS.has(provider)) throw new Error('provider must be custom, gmail or microsoft')
  return provider
}

export function normalizeAuthType(value, fallback = 'password') {
  if (value === undefined || value === null || value === '') return fallback
  const authType = String(value).trim().toLowerCase()
  if (!AUTH_TYPES.has(authType)) throw new Error('authType must be password or oauth2')
  return authType
}

export function normalizeOAuthProvider(value) {
  const provider = String(value ?? '').trim().toLowerCase()
  if (!provider) throw new Error('provider is required')
  if (!OAUTH_PROVIDERS.has(provider)) throw new Error('provider must be google or microsoft')
  return provider === 'gmail' || provider === 'google' ? 'google' : 'microsoft'
}

/** 审批记录只带 draftId，界面需要主题与收件人，这里按草稿补上。 */
export function decorateApprovals(list, draftsResult) {
  const drafts = (draftsResult && draftsResult.available && draftsResult.value?.drafts) || []
  const byId = new Map(drafts.map((draft) => [draft.id, draft]))
  return (list || []).map((approval) => {
    const draft = byId.get(approval.draftId) || {}
    return { ...approval, subject: draft.subject ?? '', to: draft.to ?? '' }
  })
}

export const messageBrief = (message) => ({
  id: message?.id ?? '',
  subject: message?.subject ?? '',
  fromAddr: message?.fromAddr ?? '',
  toAddr: message?.toAddr ?? '',
  date: message?.date ?? '',
  folder: message?.folder ?? '',
  threadId: message?.threadId ?? '',
})

/** 去掉 Re:/Fwd:/回复: 之类前缀，得到可检索的主题核心。 */
export function subjectCore(subject) {
  return String(subject || '')
    .replace(/^\s*((re|fw|fwd|答复|回复|转发)\s*[:：]\s*)+/i, '')
    .trim()
}
