/**
 * dsh-mail-plugin Host 同步与文件夹发现编排。
 */

import { SYNC_TIMEOUT_MS } from './utils.js'

/** 自动同步覆盖的文件夹：收件箱、发件箱、草稿箱、已删除、垃圾邮件。 */
const AUTO_SYNC_PATTERNS = [/^INBOX$/i, /sent|已发送/i, /draft|草稿/i, /deleted|trash|已删除|废纸/i, /junk|spam|垃圾/i]

export function createSyncHelpers({ getCore, ensureCore, isReady, log }) {
  let syncing = false

  /** 找到账号的「已发送」文件夹名（服务器返回的是解码后的名字）。 */
  async function findSentFolder(accountId) {
    try {
      const folders = await getCore().request('folder.list', { accountId })
      const list = folders?.folders ?? []
      const found = list.find((folder) => /sent|已发送/i.test(folder.name || ''))
      return found ? found.name : null
    } catch {
      return null
    }
  }

  /** 按服务器返回的真实文件夹名挑出要同步的那些。 */
  async function autoSyncFolders(accountId) {
    let names = []
    try {
      const folders = await getCore().request('folder.list', { accountId })
      names = (folders?.folders ?? []).map((folder) => folder.name || '')
    } catch {
      names = []
    }
    const targets = []
    for (const pattern of AUTO_SYNC_PATTERNS) {
      const found = names.find((folderName) => pattern.test(folderName))
      if (found && !targets.includes(found)) targets.push(found)
    }
    if (targets.length === 0) return ['INBOX']
    if (!targets.some((folderName) => /^INBOX$/i.test(folderName))) targets.unshift('INBOX')
    return targets
  }

  /** 删除后把「已删除」补同步一次，让界面当场一致。 */
  async function syncTrashFolders() {
    try {
      const list = await getCore().request('account.list', {})
      for (const account of list?.accounts ?? []) {
        if (account.enabled === false) continue
        const folders = await getCore().request('folder.list', { accountId: account.id })
        const trash = (folders?.folders ?? []).find((folder) => /deleted|trash|已删除|废纸/i.test(folder.name || ''))
        if (!trash) continue
        await getCore().request(
          'sync.run',
          { accountId: account.id, folder: trash.name, limit: 50 },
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

  /** 同步所有启用账号；auto=true 时只同步 POP3（IMAP 由 IDLE 推送）。 */
  async function syncAllAccounts({ auto = false } = {}) {
    if (syncing) return { skipped: true, accounts: [] }
    if (!isReady()) {
      try {
        await ensureCore()
      } catch (error) {
        return { skipped: true, accounts: [], reason: error?.message ?? String(error) }
      }
    }
    syncing = true
    const results = []
    try {
      const list = await getCore().request('account.list', {})
      for (const account of list?.accounts ?? []) {
        if (account.enabled === false) continue
        // 自动模式只处理 POP3：IMAP 账号已经挂着 IDLE，不需要轮询
        if (auto && account.protocol !== 'pop3') continue
        const targets = await autoSyncFolders(account.id)
        for (const folder of targets) {
          try {
            const value = await getCore().request(
              'sync.run',
              { accountId: account.id, folder, limit: 50 },
              { timeoutMs: SYNC_TIMEOUT_MS },
            )
            results.push({
              accountId: account.id,
              address: account.address,
              folder,
              fetched: value?.fetched ?? 0,
              stored: value?.stored ?? 0,
            })
          } catch (error) {
            results.push({
              accountId: account.id,
              address: account.address,
              folder,
              error: error?.message ?? String(error),
            })
            log(`sync failed for ${account.address}/${folder}: ${error?.message ?? error}`)
          }
        }
      }
    } catch (error) {
      log(`sync all failed: ${error?.message ?? error}`)
      syncing = false
      return { skipped: false, accounts: results, error: error?.message ?? String(error) }
    }
    syncing = false
    return { skipped: false, accounts: results }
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
