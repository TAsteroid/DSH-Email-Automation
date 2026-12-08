/**
 * dsh-mail-plugin Host 同步与文件夹发现编排。
 */

import { SYNC_TIMEOUT_MS } from './utils.js'

/** 自动同步覆盖的文件夹：收件箱、已发送、草稿箱、已删除、垃圾邮件（优先匹配 IMAP SPECIAL-USE 标记，再按名称匹配）。 */
const AUTO_SYNC_SPECS = [
  { flag: null, pattern: /^INBOX$/i },
  { flag: '\\sent', pattern: /sent|已发送|发件箱/i },
  { flag: '\\drafts', pattern: /draft|草稿/i },
  { flag: '\\trash', pattern: /deleted|trash|已删除|废纸/i },
  { flag: '\\junk', pattern: /junk|spam|垃圾/i },
]

const MAX_AUTO_SYNC_CUSTOM_FOLDERS = 10
const ALL_MAIL_NAME_RE = /^(?:\[gmail\]\/)?(?:all mail|所有邮件|全部邮件)$/i

function hasSpecialFlag(folder, expectedFlag) {
  if (!expectedFlag || !folder || !Array.isArray(folder.flags)) return false
  const target = expectedFlag.toLowerCase()
  return folder.flags.some((f) => String(f || '').toLowerCase() === target)
}

function isNoselectFolder(folder) {
  return hasSpecialFlag(folder, '\\noselect')
}

function isAllMailFolder(folder) {
  if (!folder || typeof folder !== 'object') return false
  if (hasSpecialFlag(folder, '\\all')) return true
  return ALL_MAIL_NAME_RE.test(String(folder.name || '').trim())
}

function matchFolder(list, spec) {
  if (spec.flag) {
    const byFlag = list.find((folder) => !isNoselectFolder(folder) && hasSpecialFlag(folder, spec.flag))
    if (byFlag && byFlag.name) return byFlag.name
  }
  const byName = list.find((folder) => !isNoselectFolder(folder) && spec.pattern.test(folder.name || ''))
  return byName && byName.name ? byName.name : null
}

export function createSyncHelpers({ getCore, ensureCore, isReady, log }) {
  let syncing = false

  /** 找到账号的「已发送」文件夹名（优先 SPECIAL-USE \Sent，再按解码名称匹配）。 */
  async function findSentFolder(accountId) {
    try {
      const folders = await getCore().request('folder.list', { accountId })
      const list = folders?.folders ?? []
      return matchFolder(list, AUTO_SYNC_SPECS[1])
    } catch {
      return null
    }
  }

  /** 按服务器返回的真实文件夹名挑出要同步的那些：5 大系统文件夹 + 最多 maxCustom 个可选自定义文件夹（跳过 \Noselect 与 \All）。 */
  async function autoSyncFolders(accountId, { maxCustom = MAX_AUTO_SYNC_CUSTOM_FOLDERS } = {}) {
    let list = []
    try {
      const folders = await getCore().request('folder.list', { accountId })
      list = folders?.folders ?? []
    } catch {
      list = []
    }
    const targets = []
    for (const spec of AUTO_SYNC_SPECS) {
      const found = matchFolder(list, spec)
      if (found && !targets.includes(found)) targets.push(found)
    }
    if (targets.length === 0) return ['INBOX']
    if (!targets.some((folderName) => /^INBOX$/i.test(folderName))) targets.unshift('INBOX')

    let customAdded = 0
    for (const folder of list) {
      if (customAdded >= maxCustom) break
      const name = String(folder?.name || '').trim()
      if (!name || targets.includes(name)) continue
      if (isNoselectFolder(folder) || isAllMailFolder(folder)) continue
      targets.push(name)
      customAdded += 1
    }
    return targets
  }

  /** 删除后把「已删除」补同步一次，让界面当场一致。 */
  async function syncTrashFolders() {
    try {
      const list = await getCore().request('account.list', {})
      for (const account of list?.accounts ?? []) {
        if (account.enabled === false) continue
        const folders = await getCore().request('folder.list', { accountId: account.id })
        const trashName = matchFolder(folders?.folders ?? [], AUTO_SYNC_SPECS[3])
        if (!trashName) continue
        await getCore().request(
          'sync.run',
          { accountId: account.id, folder: trashName, limit: 50 },
          { timeoutMs: SYNC_TIMEOUT_MS },
        )
      }
    } catch (error) {
      log(`trash sync skipped: ${error?.message ?? error}`)
    }
  }

  /** 同步指定名字的文件夹（所有账号），用于删除/恢复之后让界面即时更新。 */
  async function syncFolderByName(folderName) {
    if (!folderName) return
    try {
      const list = await getCore().request('account.list', {})
      for (const account of list?.accounts ?? []) {
        if (account.enabled === false) continue
        const folders = await getCore().request('folder.list', { accountId: account.id })
        const match = (folders?.folders ?? []).find((folder) => (folder.name || '') === folderName)
        if (!match) continue
        await getCore().request(
          'sync.run',
          { accountId: account.id, folder: match.name, limit: 50 },
          { timeoutMs: SYNC_TIMEOUT_MS },
        )
      }
    } catch (error) {
      log(`folder sync skipped (${folderName}): ${error?.message ?? error}`)
    }
  }

  /** 发送成功后把「已发送」补同步一次，否则界面上看不到刚发出的信。 */
  async function syncSentFolders() {
    try {
      const list = await getCore().request('account.list', {})
      for (const account of list?.accounts ?? []) {
        if (account.enabled === false) continue
        const folder = await findSentFolder(account.id)
        if (!folder) continue
        await getCore().request(
          'sync.run',
          { accountId: account.id, folder, limit: 50 },
          { timeoutMs: SYNC_TIMEOUT_MS },
        )
      }
    } catch (error) {
      log(`sent folder sync skipped: ${error?.message ?? error}`)
    }
  }

  /** 同步单个账号的多个文件夹：优先复用单条 IMAP 连接的 sync.runAccount，旧 Core 自动回退逐文件夹 sync.run。 */
  async function syncOneAccount(account) {
    const targets = await autoSyncFolders(account.id)
    const timeoutMs = Math.min(SYNC_TIMEOUT_MS * Math.max(1, targets.length), 600_000)
    try {
      const batch = await getCore().request(
        'sync.runAccount',
        { accountId: account.id, folders: targets, limit: 50 },
        { timeoutMs },
      )
      const list = Array.isArray(batch?.results) ? batch.results : []
      if (list.length > 0) {
        return {
          foldersChanged: batch?.foldersChanged === true,
          entries: list.map((item) => {
            const folder = item.folder || 'INBOX'
            if (item.error) {
              log(`sync failed for ${account.address}/${folder}: ${item.error}`)
              return { accountId: account.id, address: account.address, folder, error: String(item.error) }
            }
            return {
              accountId: account.id,
              address: account.address,
              folder,
              fetched: item.fetched ?? 0,
              stored: item.stored ?? 0,
            }
          }),
        }
      }
    } catch (error) {
      if (error?.code !== 'UNKNOWN_METHOD') {
        log(`sync.runAccount fallback for ${account.address}: ${error?.message ?? error}`)
      }
    }

    const fallbackResults = []
    for (const folder of targets) {
      try {
        const value = await getCore().request(
          'sync.run',
          { accountId: account.id, folder, limit: 50 },
          { timeoutMs: SYNC_TIMEOUT_MS },
        )
        fallbackResults.push({
          accountId: account.id,
          address: account.address,
          folder,
          fetched: value?.fetched ?? 0,
          stored: value?.stored ?? 0,
        })
      } catch (error) {
        fallbackResults.push({
          accountId: account.id,
          address: account.address,
          folder,
          error: error?.message ?? String(error),
        })
        log(`sync failed for ${account.address}/${folder}: ${error?.message ?? error}`)
      }
    }
    return { foldersChanged: false, entries: fallbackResults }
  }

  /**
   * 同步所有启用账号（多账号并发执行）。
   * 注意：IMAP IDLE 仅监听 INBOX，其它客户端发出的邮件（已发送/草稿/垃圾/已删除/自定义文件夹）及 IDLE 断线窗口不会触发推送，
   * 因此定时心跳（auto=true）同样通过单连接 sync.runAccount 覆盖 IMAP 与 POP3 的核心及自定义文件夹。
   */
  async function syncAllAccounts({ auto = false } = {}) {
    if (syncing) return { skipped: true, accounts: [], foldersChanged: false }
    if (!isReady()) {
      try {
        await ensureCore()
      } catch (error) {
        return { skipped: true, accounts: [], foldersChanged: false, reason: error?.message ?? String(error) }
      }
    }
    syncing = true
    const results = []
    let foldersChanged = false
    try {
      const list = await getCore().request('account.list', {})
      const eligible = (list?.accounts ?? []).filter((account) => account.enabled !== false)
      const perAccount = await Promise.all(eligible.map((account) => syncOneAccount(account)))
      for (const outcome of perAccount) {
        if (outcome?.foldersChanged) foldersChanged = true
        for (const entry of outcome?.entries ?? []) results.push(entry)
      }
    } catch (error) {
      log(`sync all failed: ${error?.message ?? error}`)
      syncing = false
      return { skipped: false, accounts: results, foldersChanged, error: error?.message ?? String(error) }
    }
    syncing = false
    return { skipped: false, accounts: results, foldersChanged }
  }

  return {
    findSentFolder,
    autoSyncFolders,
    syncTrashFolders,
    syncFolderByName,
    syncSentFolders,
    syncAllAccounts,
  }
}
