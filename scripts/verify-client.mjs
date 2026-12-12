/**
 * 渲染测试：跑两遍 client.js。
 *
 *   A. shim 遍 —— 用最小 hooks 运行时驱动「加载 → 数据回来 → 切 tab」的状态流转；
 *   B. 真实 React 遍 —— 用 react-dom/server 真渲染每个视图，拿静态标记断言。
 *
 * 目的：组件抛异常会让整个 slot 变空白（宿主控制台 `slot entry crashed`），必须先拦住。
 * 不覆盖像素布局 —— 那需要浏览器。
 *
 * 用法：node scripts/verify-client.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'packages', 'dsh-mail-plugin', 'lib', 'client.js')
const source = readFileSync(clientPath, 'utf8')

const failures = []
const check = (condition, message) => {
  if (!condition) failures.push(message)
}

/** 每次调用都重新执行一遍 client.js（它会往 window 上挂 loader）。 */
function loadClient(requireImpl) {
  let captured
  globalThis.window = { __ModuleLoader__: { load: (definition) => (captured = definition) } }
  new Function(source)()
  if (!captured) throw new Error('client.js 没有调用 window.__ModuleLoader__.load')
  const module = captured.factory(requireImpl)
  return { id: captured.id, module }
}

function makeFakeCtx(dictionaries, registrations) {
  return {
    effect: (fn) => fn(),
    locale: {
      register: (ns, lang, dict) => {
        dictionaries.push({ ns, lang, dict })
        return () => {}
      },
      bind: (ns) => (key) => `t:${ns}.${key}`,
    },
    slots: {
      inject: (_owner, install) => install(),
      register: (options, component) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
}

function checkRegistrations(id, module, dictionaries, registrations) {
  check(id === 'dsh-email-plugin', `loader id 应为 dsh-email-plugin，实际 ${id}`)
  check(Boolean(module && typeof module.apply === 'function'), 'client 模块没有导出 apply')
  check(dictionaries.length === 2, `locale 字典应注册 2 份，实际 ${dictionaries.length}`)
  check(
    dictionaries.every((entry) => entry.ns === 'mail'),
    'locale 命名空间应为 mail',
  )
  const main = registrations.find((entry) => entry.options.name === 'main')
  const panellist = registrations.find((entry) => entry.options.name === 'sidebar.panellist')
  const trailing = registrations.find((entry) => entry.options.name === 'sidebar.panellist.trailing')
  check(Boolean(main), '没有注册 main 面板')
  check(Boolean(panellist), '没有注册 sidebar.panellist 入口')
  check(Boolean(trailing), '没有注册 sidebar.panellist.trailing 角标入口')
  check(Boolean(main && panellist && main.options.key === panellist.options.id), 'main.key 与 sidebar.panellist.id 必须相同')
  check(Boolean(trailing && main && trailing.options.id === main.options.key), 'sidebar.panellist.trailing.id 必须与 main.key 相同')
  check(Boolean(panellist && typeof panellist.options.label === 'function'), 'panellist.label 应为函数')
  return { main, panellist, trailing }
}

// ===========================================================================
// A. shim 遍：状态流转
// ===========================================================================
let componentSeq = 0
let currentComponent = null
let hookCursor = 0
const hookStates = new Map()
const pendingEffects = []
let dirty = false

function hookKey() {
  const id = (currentComponent.__probeId ??= ++componentSeq)
  return `${id}:${hookCursor++}`
}

const reactShim = {
  Fragment: ({ children }) => children,
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  createContext(defaultValue) {
    const context = { _currentValue: defaultValue }
    context.Provider = ({ value, children }) => {
      const previous = context._currentValue
      context._currentValue = value
      try {
        return render(children)
      } finally {
        context._currentValue = previous
      }
    }
    return context
  },
  useContext: (context) => context._currentValue,
  useState(initial) {
    const key = hookKey()
    if (!hookStates.has(key)) hookStates.set(key, typeof initial === 'function' ? initial() : initial)
    return [
      hookStates.get(key),
      (next) => {
        const previous = hookStates.get(key)
        hookStates.set(key, typeof next === 'function' ? next(previous) : next)
        dirty = true
      },
    ]
  },
  useEffect: (effect) => pendingEffects.push(effect),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (initial) => ({ current: initial }),
}
reactShim.default = reactShim

function render(node) {
  if (node === null || node === undefined) return node
  if (typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(render)
  const { type, props, children } = node
  if (typeof type === 'function') {
    const savedComponent = currentComponent
    const savedCursor = hookCursor
    currentComponent = type
    hookCursor = 0
    try {
      return render(type({ ...props, children }))
    } finally {
      currentComponent = savedComponent
      hookCursor = savedCursor
    }
  }
  return { type, props, children: (children ?? []).map(render) }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function texts(node) {
  const out = []
  walk(node, (element) => {
    for (const child of element.children ?? []) if (typeof child === 'string') out.push(child)
  })
  return out
}

function findButtonByText(node, label) {
  let found
  walk(node, (element) => {
    if (found || element.type !== 'button') return
    const own = (element.children ?? []).filter((child) => typeof child === 'string')
    if (own.includes(label) || texts(element).includes(label)) found = element
  })
  return found
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

const statusPayload = {
  plugin: 'dsh-email-plugin',
  version: '0.5.3',
  phase: 'phase1',
  startedAt: '2026-11-04T11:44:48.184Z',
  syncIntervalMs: 300000,
  core: {
    state: 'ready',
    python: 'C:\\python\\python.exe',
    coreDir: 'C:\\core',
    dataDir: 'C:\\data',
    version: '0.1.0',
    dbPath: 'C:\\data\\mail.db',
    error: null,
  },
  accounts: [],
  accountsError: null,
  counters: { accounts: 0, messages: 0, unread: 0, drafts: 0, pendingApprovals: 0, pendingAi: 0 },
  lastSyncAt: '',
}

const fetchCalls = []
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), body: init && init.body ? String(init.body) : '' })
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, value: statusPayload }),
  }
}

const t = (key) => `t:mail.${key}`

/** 轻量 hooks 运行时仅覆盖真实 SSR 无法驱动的交互流转（effect 拉取、多选操作、角标同步、移动工具条、超时防清空）。 */
async function runInteractivePass() {
  const dictionaries = []
  const registrations = []
  const { module } = loadClient((name) => {
    if (name === 'react') return reactShim
    throw new Error(`未预期的外部模块: ${name}`)
  })
  module.apply(makeFakeCtx(dictionaries, registrations))
  const main = registrations.find((entry) => entry.options.name === 'main')
  const Panel = main.component

  let tree = render(reactShim.createElement(Panel, { t }))
  for (let pass = 0; pass < 8 && (pendingEffects.length > 0 || dirty); pass += 1) {
    for (const effect of pendingEffects.splice(0)) {
      try {
        effect()
      } catch (error) {
        failures.push(`effect 抛异常: ${error.message}`)
      }
    }
    await flush()
    await flush()
    tree = render(reactShim.createElement(Panel, { t }))
  }

  const inboxCall = fetchCalls.find((entry) => entry.url.includes('/messages'))
  check(Boolean(inboxCall), '收件箱应请求 /messages')
  check(
    Boolean(inboxCall) && inboxCall.body.includes('"folder":"INBOX"'),
    '收件箱请求必须限定 folder=INBOX（不带会把已发送也列出来）',
  )

  // 交互切 tab：点击设置并切到「系统状态」子分类
  const settingsButton = findButtonByText(tree, 't:mail.settings')
  check(Boolean(settingsButton), '找不到设置 tab 按钮')
  if (settingsButton) {
    settingsButton.props.onClick()
    for (let pass = 0; pass < 8 && (pendingEffects.length > 0 || dirty); pass += 1) {
      pendingEffects.splice(0).forEach((effect) => effect())
      await flush()
      tree = render(reactShim.createElement(Panel, { t }))
    }
    const statusCatBtn = findButtonByText(tree, 't:mail.settingsCatStatus')
    check(Boolean(statusCatBtn), '设置页应能找到「系统状态」分类按钮')
    if (statusCatBtn) {
      statusCatBtn.props.onClick()
      tree = render(reactShim.createElement(Panel, { t }))
      check(texts(tree).includes('C:\\data\\mail.db'), '设置页切到系统状态后应回显真实 db 路径')
    }
  }

  // 回归测试：待跟进多选点击「已处理」（含仅由待处理附件带入的事项）必须同时调用 /todo/set 与 /attachments/dismiss
  const TodoView = module.__test && module.__test.TodoView
  check(Boolean(TodoView), '未导出 TodoView，无法做多选已处理回归测试')
  if (TodoView) {
    let refreshed = 0
    const todoStatus = {
      ...statusPayload,
      accounts: [{ id: 'a1', address: 'me@example.com' }],
      todos: {
        pending: [
          { messageId: 'msg_100', accountId: 'a1', subject: '报价邮件', fromAddr: 'sales@b.com', date: '2026-12-03' },
        ],
      },
      attachments: {
        pending: [
          { id: 'att_99', messageId: 'msg_99', accountId: 'a1', filename: 'invite.ics', subject: '会议邀请', fromAddr: 'boss@b.com', size: 2300 },
          { id: 'att_100', messageId: 'msg_100', accountId: 'a1', filename: 'quote.pdf', subject: '报价邮件', fromAddr: 'sales@b.com', size: 4096 },
        ],
      },
    }
    const renderTodo = () =>
      render(reactShim.createElement(TodoView, { t, status: todoStatus, onRefresh: () => (refreshed += 1) }))

    let todoTree = renderTodo()
    const checkboxes = []
    walk(todoTree, (el) => {
      if (el.type === 'input' && el.props && el.props.type === 'checkbox' && typeof el.props.onChange === 'function') {
        checkboxes.push(el)
      }
    })
    check(checkboxes.length >= 2, `[待跟进多选] 应渲染全选与逐条复选框，实际 ${checkboxes.length}`)
    if (checkboxes.length > 0) {
      // 点击第 1 个复选框（全选）
      checkboxes[0].props.onChange()
      todoTree = renderTodo()
      const bulkDoneBtn = findButtonByText(todoTree, 't:mail.todoDone')
      check(Boolean(bulkDoneBtn) && !bulkDoneBtn.props.disabled, '[待跟进多选] 勾选后「已处理」按钮应可用')
      if (bulkDoneBtn && typeof bulkDoneBtn.props.onClick === 'function') {
        const beforeCount = fetchCalls.length
        await bulkDoneBtn.props.onClick()
        const newCalls = fetchCalls.slice(beforeCount)
        const calledTodo99 = newCalls.some((c) => c.url.includes('/todo/set') && c.body.includes('"msg_99"'))
        const calledTodo100 = newCalls.some((c) => c.url.includes('/todo/set') && c.body.includes('"msg_100"'))
        const dismissed99 = newCalls.some((c) => c.url.includes('/attachments/dismiss') && c.body.includes('"att_99"'))
        const dismissed100 = newCalls.some((c) => c.url.includes('/attachments/dismiss') && c.body.includes('"att_100"'))
        check(calledTodo99 && calledTodo100, '[待跟进多选] 批量已处理应调用 /todo/set 处理所选邮件')
        check(dismissed99 && dismissed100, '[待跟进多选] 批量已处理必须同时调用 /attachments/dismiss 清理挂在邮件下的待处理附件')
        check(refreshed === 1, `[待跟进多选] 批量已处理完成后应触发 onRefresh，实际 ${refreshed}`)
      }
    }
  }

  // 回归测试：收件箱打开未读邮件 / 多选标为已读 / 多选标为未读，均应立刻同步插件左侧栏收件箱角标与 DSH 左侧栏邮箱角标
  const InboxView = module.__test && module.__test.InboxView
  const LeftSidebar = module.__test && module.__test.LeftSidebar
  const createBadgeStore = module.__test && module.__test.createBadgeStore
  check(Boolean(InboxView && LeftSidebar && createBadgeStore), '未导出 InboxView / LeftSidebar / createBadgeStore')
  if (InboxView && LeftSidebar && createBadgeStore) {
    const prevFetch = globalThis.fetch
    let serverMessages = [
      { id: 'm_unread_1', subject: '待读报价', fromAddr: 'boss@b.com', date: '2026-12-04T08:00:00Z', seen: false },
    ]
    let unreadCounter = 1
    let refreshCalls = 0
    const deltas = []
    const badgeStore = createBadgeStore()
    badgeStore.setCount(unreadCounter)

    const currentStatus = () => ({
      ...statusPayload,
      accounts: [{ id: 'a1', address: 'me@example.com' }],
      todos: { pending: [] },
      attachments: { pending: [] },
      counters: { ...statusPayload.counters, messages: serverMessages.length, unread: unreadCounter },
    })

    const applyDelta = (delta) => {
      deltas.push(delta)
      unreadCounter = Math.max(0, unreadCounter + delta)
      badgeStore.setCount(unreadCounter)
    }

    const onRefresh = async () => {
      refreshCalls += 1
      unreadCounter = serverMessages.filter((m) => m.seen === false).length
      badgeStore.setCount(unreadCounter)
    }

    globalThis.fetch = async (url, init) => {
      const u = String(url)
      const bodyStr = init && init.body ? String(init.body) : ''
      fetchCalls.push({ url: u, body: bodyStr })
      if (u.endsWith('/messages')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { messages: serverMessages.map((m) => ({ ...m })) } }) }
      }
      if (u.endsWith('/message')) {
        const parsed = bodyStr ? JSON.parse(bodyStr) : {}
        const found = serverMessages.find((m) => m.id === parsed.id) || serverMessages[0]
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { ...found, text: 'hello' } }) }
      }
      if (u.endsWith('/messages/read')) {
        const parsed = bodyStr ? JSON.parse(bodyStr) : {}
        serverMessages = serverMessages.map((m) => (m.id === parsed.id ? { ...m, seen: true } : m))
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { seen: true, remote: true } }) }
      }
      if (u.endsWith('/messages/seen')) {
        const parsed = bodyStr ? JSON.parse(bodyStr) : {}
        const idSet = new Set(parsed.ids || [])
        serverMessages = serverMessages.map((m) => (idSet.has(m.id) ? { ...m, seen: Boolean(parsed.seen) } : m))
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { updated: idSet.size, skipped: 0, remote: true } }) }
      }
      if (u.endsWith('/folders')) {
        const parsed = bodyStr ? JSON.parse(bodyStr) : {}
        if (!parsed.accountId) {
          return { ok: false, status: 400, json: async () => ({ ok: false, message: 'accountId is required' }) }
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            value: {
              folders: [
                { name: '[Gmail]', delimiter: '/', flags: ['\\Noselect'] },
                { name: 'INBOX', delimiter: '/', flags: [] },
                { name: 'Archive', delimiter: '/', flags: [] },
                { name: '已发送', delimiter: '/', flags: ['\\Sent'] },
              ],
            },
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: currentStatus() }) }
    }

    try {
      const renderInbox = () =>
        render(
          reactShim.createElement(InboxView, {
            t,
            status: currentStatus(),
            onRefresh,
            onAdjustUnread: applyDelta,
            accountId: null,
          }),
        )

      let inboxTree = renderInbox()
      for (let pass = 0; pass < 6 && (pendingEffects.length > 0 || dirty); pass += 1) {
        pendingEffects.splice(0).forEach((effect) => effect())
        await flush()
        await flush()
        inboxTree = renderInbox()
      }

      // 1) 点击打开未读邮件 → 立刻标为已读并把两个角标归零
      const mailBtn = findButtonByText(inboxTree, '待读报价')
      check(Boolean(mailBtn), '[收件箱角标] 应渲染未读邮件行')
      if (mailBtn && typeof mailBtn.props.onClick === 'function') {
        await mailBtn.props.onClick()
        inboxTree = renderInbox()
        check(deltas[0] === -1, `[收件箱角标] 打开未读邮件应立刻乐观扣减未读数 -1，实际 ${deltas[0]}`)
        check(refreshCalls >= 1, `[收件箱角标] 打开未读邮件后应触发 onRefresh，实际 ${refreshCalls}`)
        check(badgeStore.getSnapshot() === 0, `[收件箱角标] 所有未读变已读后 DSH 侧栏角标应为 0，实际 ${badgeStore.getSnapshot()}`)
        const sidebarAfterRead = render(reactShim.createElement(LeftSidebar, { t, status: currentStatus(), tab: 'inbox' }))
        const inboxNavAfterRead = findButtonByText(sidebarAfterRead, 't:mail.inbox')
        check(
          Boolean(inboxNavAfterRead) && !texts(inboxNavAfterRead).includes('1'),
          '[收件箱角标] 所有未读变已读后插件左侧栏收件箱角标应消失',
        )
      }

      // 2) 勾选已读邮件 → 点击「标为未读」→ 两个角标立刻涨回 1
      const cbs1 = []
      walk(inboxTree, (el) => {
        if (el.type === 'input' && el.props && el.props.type === 'checkbox' && typeof el.props.onChange === 'function') {
          cbs1.push(el)
        }
      })
      check(cbs1.length >= 2, `[收件箱角标] 应渲染复选框，实际 ${cbs1.length}`)
      if (cbs1.length > 0) {
        cbs1[0].props.onChange()
        inboxTree = renderInbox()
        const markUnreadBtn = findButtonByText(inboxTree, 't:mail.markUnread')
        check(Boolean(markUnreadBtn) && !markUnreadBtn.props.disabled, '[收件箱角标] 勾选后「标为未读」按钮应可用')
        if (markUnreadBtn) {
          const prevRefreshes = refreshCalls
          await markUnreadBtn.props.onClick()
          inboxTree = renderInbox()
          check(deltas.includes(1), `[收件箱角标] 标为未读应立刻乐观增加未读数 +1，实际 ${JSON.stringify(deltas)}`)
          check(refreshCalls > prevRefreshes, '[收件箱角标] 标为未读完成后应触发 onRefresh')
          check(badgeStore.getSnapshot() === 1, `[收件箱角标] 标为未读后 DSH 侧栏角标应为 1，实际 ${badgeStore.getSnapshot()}`)
          const sidebarAfterUnread = render(reactShim.createElement(LeftSidebar, { t, status: currentStatus(), tab: 'inbox' }))
          const inboxNavAfterUnread = findButtonByText(sidebarAfterUnread, 't:mail.inbox')
          check(
            Boolean(inboxNavAfterUnread) && texts(inboxNavAfterUnread).includes('1'),
            '[收件箱角标] 标为未读后插件左侧栏收件箱角标应显示 1',
          )
        }
      }

      // 3) 再勾选未读邮件 → 点击「标为已读」→ 两个角标再次立刻归零
      const cbs2 = []
      walk(inboxTree, (el) => {
        if (el.type === 'input' && el.props && el.props.type === 'checkbox' && typeof el.props.onChange === 'function') {
          cbs2.push(el)
        }
      })
      if (cbs2.length > 0) {
        cbs2[0].props.onChange()
        inboxTree = renderInbox()
        const markReadBtn = findButtonByText(inboxTree, 't:mail.markRead')
        check(Boolean(markReadBtn) && !markReadBtn.props.disabled, '[收件箱角标] 勾选后「标为已读」按钮应可用')
        if (markReadBtn) {
          const prevRefreshes = refreshCalls
          await markReadBtn.props.onClick()
          check(refreshCalls > prevRefreshes, '[收件箱角标] 批量标为已读完成后应触发 onRefresh')
          check(badgeStore.getSnapshot() === 0, `[收件箱角标] 批量标为已读后 DSH 侧栏角标应归零，实际 ${badgeStore.getSnapshot()}`)
        }
      }

      // 4) 移动模式：全部账户下应加载真实服务器文件夹（排除 \Noselect），点击「移动到…」整排替换为「下拉框+移动+取消（仅 1 个取消）」，点取消返回正常菜单且保留勾选
      inboxTree = renderInbox()
      const cbs3 = []
      walk(inboxTree, (el) => {
        if (el.type === 'input' && el.props && el.props.type === 'checkbox' && typeof el.props.onChange === 'function') {
          cbs3.push(el)
        }
      })
      if (cbs3.length > 0) {
        cbs3[0].props.onChange()
        inboxTree = renderInbox()
        const moveTrigger = findButtonByText(inboxTree, 't:mail.moveTo')
        check(Boolean(moveTrigger) && !moveTrigger.props.disabled, '[移动菜单] 勾选邮件后「移动到…」按钮应可用')
        if (moveTrigger) {
          moveTrigger.props.onClick()
          inboxTree = renderInbox()
          let moveSelect = null
          const cancelButtons = []
          let hasMarkReadInMove = false
          let hasMoveBar = false
          walk(inboxTree, (el) => {
            if (el.props && el.props['data-mail-move-bar'] === 'true') hasMoveBar = true
            if (el.type === 'select' && el.props && el.props['data-mail-move-select'] === 'true') moveSelect = el
            if (el.type === 'button' && texts(el).includes('t:mail.cancel')) cancelButtons.push(el)
            if (el.type === 'button' && texts(el).includes('t:mail.markRead')) hasMarkReadInMove = true
          })
          const optionValues = []
          if (moveSelect) {
            walk(moveSelect, (el) => {
              if (el.type === 'option' && el.props) optionValues.push(el.props.value)
            })
          }
          check(hasMoveBar, '[移动菜单] 点击「移动到…」后应切换到专用移动工具条')
          check(
            optionValues.includes('INBOX') && optionValues.includes('Archive') && optionValues.includes('已发送') && !optionValues.includes('[Gmail]'),
            `[移动菜单] 全部账户模式下应拉取并解析真实可移动文件夹（排除 \\Noselect），实际 ${JSON.stringify(optionValues)}`,
          )
          check(cancelButtons.length === 1, `[移动菜单] 移动工具条中只能有 1 个取消按钮，实际 ${cancelButtons.length}`)
          check(!hasMarkReadInMove, '[移动菜单] 进入移动模式后应隐藏原正常工具条按钮（标为已读等）')
          if (cancelButtons.length === 1 && typeof cancelButtons[0].props.onClick === 'function') {
            cancelButtons[0].props.onClick()
            inboxTree = renderInbox()
            const restoredMarkRead = findButtonByText(inboxTree, 't:mail.markRead')
            check(Boolean(restoredMarkRead) && !restoredMarkRead.props.disabled, '[移动菜单] 点击取消后应返回正常工具条且保留已勾选邮件')
          }
        }
      }

      // 4) 模拟同步期间 /messages 瞬时失败：界面已加载的邮件绝不能被清空消失
      const okFetch = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith('/messages')) {
          return { ok: false, status: 504, json: async () => ({ ok: false, error: { message: 'timeout' } }) }
        }
        return okFetch(url, init)
      }
      inboxTree = render(
        reactShim.createElement(InboxView, {
          t,
          status: currentStatus(),
          onRefresh,
          onAdjustUnread: applyDelta,
          syncTick: 1,
          accountId: null,
        }),
      )
      for (let pass = 0; pass < 4 && (pendingEffects.length > 0 || dirty); pass += 1) {
        pendingEffects.splice(0).forEach((effect) => effect())
        await flush()
        await flush()
        inboxTree = render(
          reactShim.createElement(InboxView, {
            t,
            status: currentStatus(),
            onRefresh,
            onAdjustUnread: applyDelta,
            syncTick: 1,
            accountId: null,
          }),
        )
      }
      check(
        Boolean(findButtonByText(inboxTree, '待读报价')),
        '[收件箱同步稳定性] /messages 瞬时失败或超时时，已加载邮件不得被清空消失',
      )
    } finally {
      globalThis.fetch = prevFetch
    }
  }

  // 回归测试：会议邀请卡片点击「接受」必须携带 X-DSH-Mail-UI: 1 请求头调用 /calendar/invites/rsvp
  const MeetingInviteCard = module.__test && module.__test.MeetingInviteCard
  check(Boolean(MeetingInviteCard), '未导出 MeetingInviteCard，无法校验 RSVP 直发请求头')
  if (MeetingInviteCard) {
    const prevFetch = globalThis.fetch
    let capturedRsvp = null
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (u.endsWith('/calendar/invites/rsvp')) {
        capturedRsvp = { url: u, headers: (init && init.headers) || {}, body: init && init.body ? JSON.parse(String(init.body)) : {} }
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { sent: true, event: { id: 'ev_rsvp_1' } } }) }
      }
      return prevFetch(url, init)
    }
    try {
      const renderInvite = () =>
        render(
          reactShim.createElement(MeetingInviteCard, {
            t,
            message: { id: 'm_inv_1' },
            initialInvites: [
              {
                id: 'inv_rsvp_1',
                uid: 'uid-rsvp-1',
                method: 'REQUEST',
                title: '季度复盘',
                startAt: '2026-12-12T02:00:00Z',
                endAt: '2026-12-12T03:00:00Z',
              },
            ],
          }),
        )
      let inviteTree = renderInvite()
      for (let pass = 0; pass < 3 && (pendingEffects.length > 0 || dirty); pass += 1) {
        pendingEffects.splice(0).forEach((effect) => effect())
        await flush()
        inviteTree = renderInvite()
      }
      const acceptBtn = findButtonByText(inviteTree, 't:mail.calInviteAccept')
      check(Boolean(acceptBtn), '[会议邀请交互] 应渲染「接受」按钮')
      if (acceptBtn && typeof acceptBtn.props.onClick === 'function') {
        await acceptBtn.props.onClick()
        check(
          Boolean(capturedRsvp) &&
            capturedRsvp.headers['X-DSH-Mail-UI'] === '1' &&
            capturedRsvp.body.inviteId === 'inv_rsvp_1' &&
            capturedRsvp.body.status === 'accepted',
          `[会议邀请交互] 点击接受必须带 X-DSH-Mail-UI: 1 调 /calendar/invites/rsvp，实际 ${JSON.stringify(capturedRsvp)}`,
        )
      }
    } finally {
      globalThis.fetch = prevFetch
    }
  }
}

// ===========================================================================
// B. 真实 React 遍：逐视图静态渲染
// ===========================================================================
async function runRealReactPass() {
  const dictionaries = []
  const registrations = []
  const { id, module } = loadClient((name) => {
    if (name === 'react') return React
    throw new Error(`未预期的外部模块: ${name}`)
  })
  module.apply(makeFakeCtx(dictionaries, registrations))
  checkRegistrations(id, module, dictionaries, registrations)

  const views = module.__test
  check(Boolean(views), 'client 模块没有导出 __test（渲染测试需要）')
  if (!views) return

  const h = React.createElement
  const warnings = []
  const originalError = console.error
  console.error = (...args) => warnings.push(args.map(String).join(' '))

  try {
    const loading = renderToStaticMarkup(h(views.MailPanel, { t }))
    check(loading.includes('t:mail.loading'), '[真实渲染] 面板首屏应为加载态')
    check(loading.includes('t:mail.title'), '[真实渲染] 面板应包含标题')

    const emptySidebar = renderToStaticMarkup(h(views.LeftSidebar, { t, status: statusPayload, tab: 'inbox' }))
    check(emptySidebar.includes('t:mail.noAccount'), '[真实渲染] 统一左侧栏无账户时应显示空账户态')
    check(emptySidebar.includes('t:mail.composeNew'), '[真实渲染] 统一左侧栏应有「撰写新邮件」主按钮')
    check(
      !emptySidebar.includes('t:mail.navGroupAi') &&
        !emptySidebar.includes('t:mail.todo') &&
        emptySidebar.includes('t:mail.navGroupMail') &&
        emptySidebar.includes('t:mail.navGroupTools') &&
        emptySidebar.includes('t:mail.knowledge'),
      '[真实渲染] 统一左侧栏应移除 AI 协作与待跟进，并保留邮箱文件夹与工作区（含知识库）',
    )

    const emptyInbox = renderToStaticMarkup(h(views.InboxView, { t, status: statusPayload }))
    check(emptyInbox.includes('t:mail.noMessages'), '[真实渲染] 空收件箱文案缺失')
    check(emptyInbox.includes('t:mail.aiPanel'), '[真实渲染] 右侧 AI 分析卡片缺失')

    const sidebarWithAccount = renderToStaticMarkup(
      h(views.LeftSidebar, {
        t,
        status: { ...statusPayload, accounts: [{ id: 'a1', address: 'me@example.com' }] },
        tab: 'inbox',
      }),
    )
    check(sidebarWithAccount.includes('me@example.com'), '[真实渲染] 有账户时左侧栏应显示账户地址')
    check(!sidebarWithAccount.includes('t:mail.noAccount'), '[真实渲染] 有账户时不应再显示空账户态')

    const settingsGeneral = renderToStaticMarkup(h(views.SettingsView, { t, status: statusPayload, initialCategory: 'general' }))
    check(settingsGeneral.includes('data-settings-layout="true"'), '[真实渲染] 设置页应使用左右两栏布局')
    for (const catKey of ['settingsCatGeneral', 'settingsCatAccounts', 'settingsCatAi', 'settingsCatStorage', 'settingsCatStatus']) {
      check(settingsGeneral.includes(`t:mail.${catKey}`), `[真实渲染] 设置页左侧导航缺少分类 ${catKey}`)
    }
    check(settingsGeneral.includes('t:mail.settingsSyncInterval'), '[真实渲染] 通用分类应显示自动同步间隔')
    check(/value="5"/.test(settingsGeneral), '[真实渲染] 同步间隔应回显 5 分钟')
    check(settingsGeneral.includes('t:mail.settingsSyncIntervalHint'), '[真实渲染] 同步间隔应有 0=关闭 的说明')

    const settingsStatus = renderToStaticMarkup(h(views.SettingsView, { t, status: statusPayload, initialCategory: 'status' }))
    check(settingsStatus.includes('C:\\data\\mail.db'), '[真实渲染] 系统状态分类应回显 Core 数据库路径')
    check(settingsStatus.includes('t:mail.settingsCredsValue'), '[真实渲染] 系统状态分类应说明凭据存储')
    check(settingsStatus.includes('data-settings-bento="true"'), '[真实渲染] 系统状态分类应渲染 4 格 Bento 运行状态卡')

    const settingsStorage = renderToStaticMarkup(h(views.SettingsView, { t, status: statusPayload, initialCategory: 'storage' }))
    check(settingsStorage.includes('t:mail.backupTitle'), '[真实渲染] 数据与存储分类应有备份区')
    check(settingsStorage.includes('t:mail.backupNow'), '[真实渲染] 数据与存储分类应有立即备份按钮')

    const settingsAccountsEmpty = renderToStaticMarkup(h(views.SettingsView, { t, status: statusPayload, initialCategory: 'accounts' }))
    check(settingsAccountsEmpty.includes('t:mail.accountAdd'), '[真实渲染] 无账户时账户分类应默认展开添加账户表单')
    check(settingsAccountsEmpty.includes('t:mail.passwordHint'), '[真实渲染] 设置页应说明密码如何保存')
    check(settingsAccountsEmpty.includes('type="password"'), '[真实渲染] 密码输入框应为 password 类型')
    check(settingsAccountsEmpty.includes('t:mail.accountsEmpty'), '[真实渲染] 无账户时应显示空态')
    check(settingsAccountsEmpty.includes('t:mail.protocolLabel'), '[真实渲染] 应有收信协议选择')
    check(settingsAccountsEmpty.includes('t:mail.protocolImap'), '[真实渲染] 协议应有 IMAP 选项')
    check(settingsAccountsEmpty.includes('t:mail.protocolPop3'), '[真实渲染] 协议应有 POP3 选项')
    check(settingsAccountsEmpty.includes('t:mail.smtpSection'), '[真实渲染] 应有 SMTP 发信分组')
    check(settingsAccountsEmpty.includes('t:mail.smtpHost'), '[真实渲染] 应有 SMTP 服务器输入')
    check(settingsAccountsEmpty.includes('t:mail.usernameHint'), '[真实渲染] 应说明用户名默认等于邮箱地址')
    check(settingsAccountsEmpty.includes('t:mail.smtpSecurity'), '[真实渲染] 应有 SMTP 加密选择')

    const withAccountSettings = renderToStaticMarkup(
      h(views.SettingsView, {
        t,
        initialCategory: 'accounts',
        status: {
          ...statusPayload,
          accounts: [{ id: 'a1', address: 'me@example.com', imapHost: 'imap.example.com', imapPort: 993, imapSecurity: 'ssl', hasCredential: true }],
        },
      }),
    )
    check(withAccountSettings.includes('me@example.com'), '[真实渲染] 账户分类应列出已配置账户')
    check(withAccountSettings.includes('t:mail.accountTest'), '[真实渲染] 账户行应有测试连接按钮')
    check(withAccountSettings.includes('t:mail.settingsAddAccountToggle'), '[真实渲染] 已有账户时应折叠新增表单并显示展开按钮')

    const pane = renderToStaticMarkup(h(views.EmptyPane, { title: 'X', hint: 'Y' }))
    check(pane.includes('X') && pane.includes('Y'), '[真实渲染] EmptyPane 应渲染标题与提示')

    const icon = renderToStaticMarkup(h(views.MailIcon, { size: 20 }))
    check(icon.includes('width="20"'), '[真实渲染] 侧栏图标应接收 size')
    check(icon.includes('svg'), '[真实渲染] 侧栏图标应为 svg')

    // 统一左侧栏后，收件箱为列表｜阅读两栏（1 条分隔条）
    const separators = (emptyInbox.match(/role="separator"/g) || []).length
    check(separators === 1, `[真实渲染] 收件箱应有 1 个分隔条（列表｜阅读），实际 ${separators}`)
    if (views.LAYOUT) {
      check(emptyInbox.includes(`width:${views.LAYOUT.LIST_DEFAULT}px`), '[真实渲染] 列表列应使用默认宽度')

      const { clampWidth, LAYOUT } = views
      check(clampWidth('rail', 50, 320, 1200) === LAYOUT.RAIL_MIN, 'rail 过窄时应抬到下限')
      check(clampWidth('rail', 9999, 320, 1200) === LAYOUT.RAIL_MAX, 'rail 过宽时应压到上限')
      check(clampWidth('list', 100, 200, 1200) === LAYOUT.LIST_MIN, 'list 过窄时应抬到下限')
      check(clampWidth('list', 9999, 200, 1200) === LAYOUT.LIST_MAX, 'list 过宽时应压到上限')
      check(clampWidth('rail', 300, 320, 700) === LAYOUT.RAIL_MIN, '容器过窄时 rail 应让位给阅读区')
      check(clampWidth('list', 600, 200, 700) === LAYOUT.LIST_MIN, '容器过窄时 list 应让位给阅读区')
    } else {
      failures.push('client 模块没有导出 LAYOUT 常量')
    }

    // 各页骨架：统一左侧栏后均为两栏（恰好 1 条分隔条）
    const viewCases = [
      ['待跟进', views.TodoView, 't:mail.aiEmptyTitle', 1],
      ['草稿箱', views.DraftsView, 't:mail.draftDetailTitle', 1],
      ['知识库', views.KnowledgeView, 't:mail.kbDocs', 1],
    ]
    for (const [label, View, needle, expectedSplitters] of viewCases) {
      const markup = renderToStaticMarkup(h(View, { t, status: statusPayload }))
      check(markup.includes(needle), `[真实渲染] ${label} 应包含 ${needle}`)
      const splitters = (markup.match(/role="separator"/g) || []).length
      check(splitters === expectedSplitters, `[真实渲染] ${label} 应有 ${expectedSplitters} 条分隔条，实际 ${splitters}`)
    }

    // 审批栏：直接显示审批历史，按钮用于收起/展开
    const railPending = renderToStaticMarkup(h(views.ApprovalsRail, { t, status: statusPayload }))
    check(railPending.includes('t:mail.approvalHistory'), '[真实渲染] 审批栏应显示「审批历史」')
    check(railPending.includes('t:mail.approvalHistoryEmpty'), '[真实渲染] 审批历史空态缺失')
    check(
      railPending.includes('aria-label="t:mail.collapseHistory"') && railPending.includes('aria-expanded="true"'),
      '[真实渲染] 展开状态应有收起按钮',
    )
    check(
      railPending.includes('role="separator"') && railPending.includes('aria-orientation="vertical"'),
      '[真实渲染] 审批栏应可拖动改宽度',
    )

    const railBusy = renderToStaticMarkup(
      h(views.ApprovalsRail, {
        t,
        status: { ...statusPayload, counters: { ...statusPayload.counters, pendingApprovals: 4 } },
      }),
    )
    check(!railBusy.includes('>4<'), '[真实渲染] 审批栏不再显示红色数量气泡')

    const railHistory = renderToStaticMarkup(
      h(views.ApprovalsRail, {
        t,
        status: {
          ...statusPayload,
          approvals: {
            pending: [],
            history: [
              { id: 'apr_h1', subject: '报价回复', to: 'x@b.com', status: 'approved', decidedVia: 'prompt', decidedBy: 'user' },
            ],
          },
        },
      }),
    )
    check(railHistory.includes('t:mail.decidedByUser'), '[真实渲染] 历史应显示批准方式')
    check(!railHistory.includes('t:mail.back'), '[真实渲染] 不再有返回按钮')

    const pageMarkup = renderToStaticMarkup(h(views.MailPanel, { t }))
    check(pageMarkup.includes('dsh-mail-select'), '[真实渲染] 加密方式下拉框应带 dsh-mail-select 类（暗色靠它）')
    check(pageMarkup.includes('color-scheme'), '[真实渲染] 应注入 color-scheme 规则')
    check(pageMarkup.includes('role="separator"') === false, '[真实渲染] 首屏加载态不应有分隔条')

    // 收件箱：邮件列表与正文
    const sampleMessages = [
      { id: 'm1', subject: '合同确认', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z' },
      { id: 'm2', subject: '(no subject)', fromAddr: 'c@d.com', date: '2026-11-03T08:00:00Z' },
    ]
    const listMarkup = renderToStaticMarkup(
      h(views.MessageList, { t, messages: sampleMessages, selectedId: 'm1', onSync: () => {}, syncing: false }),
    )
    check(listMarkup.includes('合同确认'), '[真实渲染] 邮件列表应显示主题')
    check(listMarkup.includes('a@b.com'), '[真实渲染] 邮件列表应显示发件人')
    check(listMarkup.includes('>2<'), '[真实渲染] 邮件列表应显示数量')
    check((listMarkup.match(/aria-pressed="true"/g) || []).length === 1, '[真实渲染] 应只有一封被选中')
    check(listMarkup.includes('t:mail.syncNow'), '[真实渲染] 列表头应有同步按钮占位')

    const emptyListMarkup = renderToStaticMarkup(h(views.MessageList, { t, messages: [], selectedId: null }))
    check(emptyListMarkup.includes('t:mail.noMessages'), '[真实渲染] 空列表应显示空态')

    const detailMarkup = renderToStaticMarkup(
      h(views.MessageDetail, {
        t,
        message: { id: 'm1', subject: '合同确认', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', text: '正文第一行\n第二行' },
      }),
    )
    check(detailMarkup.includes('合同确认'), '[真实渲染] 正文应显示主题')
    check(detailMarkup.includes('正文第一行'), '[真实渲染] 正文应显示内容')

    const detailWithAgent = renderToStaticMarkup(
      h(views.MessageDetail, {
        t,
        message: { id: 'm1', subject: '合同确认', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', text: '正文' },
        agentChat: true,
        onAgentSend: () => {},
      }),
    )
    check(detailWithAgent.includes('t:mail.agentChatSend'), '[真实渲染] 邮件详情应有「在会话中讨论」')

    const htmlMessage = { id: 'm1', subject: '主题', fromAddr: 'a@b.com', date: '2026-11-06', text: '这是 HTML 正文', html: '<p>这是 <b>HTML</b> 正文</p>' }
    const htmlDetail = renderToStaticMarkup(h(views.MessageDetail, { t, message: htmlMessage }))
    check(htmlDetail.includes('allow-same-origin'), '[真实渲染] 详情页默认应渲染 HTML iframe')
    check(htmlDetail.includes('#0f1115'), '[真实渲染] HTML 邮件画布应为深色')
    check(!views.sanitizeEmailHtml('<div style=\"background:#fff;color:#000\">x</div>').includes('background'), '[HTML] 应剥掉行内背景色')
    check(htmlDetail.includes('background-color:transparent !important'), '[真实渲染] HTML 邮件应按深色主题强制背景')
    check(htmlDetail.includes('t:mail.bodyViewText'), '[真实渲染] 详情页应提供纯文本切换')
    const plainDetail = renderToStaticMarkup(h(views.MessageDetail, { t, message: { ...htmlMessage, html: '' } }))
    check(!plainDetail.includes('allow-same-origin'), '[真实渲染] 无 HTML 时不应渲染 iframe')

    const fromPlain = views.htmlFromPlainDraft(`回复内容\n\n------------------ 原邮件 ------------------\n原文`, '<p>SIG</p>')
    check(fromPlain.includes('<p>SIG</p>') && fromPlain.includes('<blockquote'), '[HTML] 初始 HTML 应带签名与引用块')
    check(fromPlain.indexOf('<p>SIG</p>') < fromPlain.indexOf('<blockquote'), '[HTML] 签名应在引用之前')
    check(fromPlain.includes('回复内容<br><br><br><p>SIG</p>'), '[HTML] 签名上方应留三行空行')
    check(views.plainFromHtml('<p>你好<br>世界</p>').includes('你好'), '[HTML] 应能从 HTML 提取纯文本')

    const composeRich = renderToStaticMarkup(h(views.ComposeModal, { t, initial: { mode: 'reply', to: 'a@b.com', cc: '', subject: 'Re: x', body: '正文' }, onClose: () => {} }))
    check(composeRich.includes('t:mail.composeInsertSignature'), '[真实渲染] 编辑器应有「插入签名」')
    check(composeRich.includes('t:mail.composeSourceOn'), '[真实渲染] 编辑器应有「HTML 源码」切换')
    check(composeRich.toLowerCase().includes('contenteditable'), '[真实渲染] 编辑器应为富文本可编辑区')
    const noSelectionMarkup = renderToStaticMarkup(h(views.MessageDetail, { t, message: null }))
    check(noSelectionMarkup.includes('t:mail.selectMessage'), '[真实渲染] 未选中时应显示占位')

    // 删除确认弹窗
    const confirmMarkup = renderToStaticMarkup(
      h(views.ConfirmDialog, {
        t,
        title: 't:mail.confirmDeleteTitle',
        body: 't:mail.confirmDeleteToTrash',
        confirmLabel: 't:mail.deleteConfirm',
        onConfirm: () => {},
        onCancel: () => {},
      }),
    )
    check(confirmMarkup.includes('t:mail.deleteConfirm'), '[真实渲染] 确认弹窗应有确认按钮')
    check(confirmMarkup.includes('t:mail.cancel'), '[真实渲染] 确认弹窗应有取消按钮')
    check(confirmMarkup.includes('role="dialog"'), '[真实渲染] 确认弹窗应有 dialog 角色')

    // 回复 / 回复全部 / 转发 / 发送 的预填规则
    const baseMessage = {
      id: 'm1',
      subject: '项目 A',
      fromAddr: 'a@b.com',
      toAddr: 'me@b.com',
      ccAddr: 'c@b.com',
      date: '2026-11-04T09:00:00Z',
      text: '正文内容',
    }
    const replyDraft = views.buildCompose('reply', baseMessage, t)
    check(replyDraft.to === 'a@b.com' && replyDraft.cc === '', '[撰写] 回复应只填发件人')
    check(replyDraft.subject === 'Re: 项目 A', '[撰写] 回复主题应加 Re:')
    check(replyDraft.body.includes('原邮件'), '[撰写] 回复应带原文引用')

    const replyAllDraft = views.buildCompose('replyAll', baseMessage, t)
    check(replyAllDraft.cc.includes('me@b.com') && replyAllDraft.cc.includes('c@b.com'), '[撰写] 回复全部应带上原收件人与抄送')

    const quoteLine = '------------------ 原邮件 ------------------'
    const replyWithSig = views.withSignature(`好的，我确认。\n\n${quoteLine}\n发件人: a@b.com\n原文`, 'Alice Chen\nTel 123')
    const sigAt = replyWithSig.indexOf('Alice Chen')
    const quoteAt = replyWithSig.indexOf(quoteLine)
    check(sigAt >= 0 && quoteAt >= 0 && sigAt < quoteAt, '[签名] 回复时签名应在引用原文之前')
    check(replyWithSig.split('Alice Chen').length - 1 === 1, '[签名] 签名只应出现一次')
    check(views.withSignature('正文', 'Alice Chen').trimEnd().endsWith('Alice Chen'), '[签名] 新邮件签名应在末尾')
    check(views.withSignature(`正文\n\n${quoteLine}\n原文`, 'Alice Chen').includes('Alice Chen'), '[签名] 回复应插入签名')
    const forwardDraft = views.buildCompose('forward', baseMessage, t)
    check(forwardDraft.subject === 'Fwd: 项目 A' && forwardDraft.to === '', '[撰写] 转发应加 Fwd: 且收件人为空')

    const sendDraft = views.buildCompose('send', baseMessage, t)
    check(sendDraft.to === 'me@b.com' && sendDraft.body === '正文内容', '[撰写] 草稿发送应沿用原收件人与正文')

    check(
      views.buildCompose('reply', { ...baseMessage, subject: 'Re: 已有前缀' }, t).subject === 'Re: 已有前缀',
      '[撰写] 已有 Re: 前缀时不应重复添加',
    )

    const composeMarkup = renderToStaticMarkup(h(views.ComposeModal, { t, initial: replyDraft, onClose: () => {} }))
    check(composeMarkup.includes('t:mail.composeTo'), '[真实渲染] 编辑页应有收件人')
    check(composeMarkup.includes('t:mail.composeBody'), '[真实渲染] 编辑页应有正文')
    check(composeMarkup.includes('a@b.com'), '[真实渲染] 编辑页应回显预填收件人')
    check(composeMarkup.includes('t:mail.composeSubmit'), '[真实渲染] 编辑页应有发送按钮')
    check(!composeMarkup.includes('t:mail.composeSendBlocked'), '[真实渲染] 人类编辑页已支持直接发送，不应再显示旧版先审批误导提示')
    check(
      composeMarkup.includes('data-compose-recipients="true"') &&
        composeMarkup.includes('data-recipient-field="to"') &&
        composeMarkup.includes('data-recipient-field="cc"') &&
        composeMarkup.includes('data-recipient-chip="true"'),
      '[真实渲染-收件人芯片] 编辑页应渲染上下全宽收件人/抄送芯片栏',
    )

    // 收件人芯片解析、去重、格式校验与序列化
    check(
      views.isValidEmailAddress('alice@example.com') === true &&
        views.isValidEmailAddress('test@t') === false &&
        views.isValidEmailAddress('not-an-email') === false,
      '[收件人芯片] 邮箱格式校验应拦住缺失顶级域名等非法地址',
    )
    const parsedChips = views.parseRecipientTokens(
      '"Song, Serena" <serena@example.com>, Bob <bob@example.org>; bob@example.org；test@t',
    )
    check(parsedChips.length === 3, `[收件人芯片] 应正确拆出 3 个去重后的芯片（尊重带逗号引号显示名），实际 ${parsedChips.length}`)
    check(
      parsedChips[0].name === 'Song, Serena' &&
        parsedChips[0].email === 'serena@example.com' &&
        parsedChips[0].valid === true &&
        parsedChips[1].label === 'Bob' &&
        parsedChips[1].valid === true &&
        parsedChips[2].raw === 'test@t' &&
        parsedChips[2].valid === false,
      '[收件人芯片] 合法芯片应显示姓名、非法芯片应标 valid=false',
    )
    const formattedHeader = views.formatRecipients(parsedChips.slice(0, 2))
    check(
      formattedHeader === '"Song, Serena" <serena@example.com>, Bob <bob@example.org>',
      `[收件人芯片] 序列化邮件头应保留引号与标准格式，实际 ${formattedHeader}`,
    )

    const invalidChipMarkup = renderToStaticMarkup(
      h(views.ComposeModal, {
        t,
        initial: { mode: 'new', to: 'Wendy Franks <wendy@example.com>, test@t', cc: 'cc@example.com', subject: 'Hi', body: '' },
        onClose: () => {},
      }),
    )
    check(
      invalidChipMarkup.includes('Wendy Franks') &&
        invalidChipMarkup.includes('data-recipient-valid="true"') &&
        invalidChipMarkup.includes('data-recipient-valid="false"') &&
        invalidChipMarkup.includes('t:mail.composeEditRecipient') &&
        invalidChipMarkup.includes('t:mail.composeRemoveRecipient') &&
        invalidChipMarkup.includes('data-contact-picker-trigger="to"') &&
        invalidChipMarkup.includes('data-contact-picker-trigger="cc"'),
      '[真实渲染-收件人芯片] 应展示紧凑显示名芯片、非法地址红标、编辑铅笔、移除按钮及通讯录直选按钮',
    )

    // 联想候选过滤（排除已选收件人 + 按关键字匹配 + 保留通讯录/历史来源标签）
    const filteredSuggestions = views.filterRecipientSuggestions(
      [
        { email: 'wendy@example.com', name: 'Wendy Franks', source: 'contact', groupName: '客户' },
        { email: 'allam@partner.org', name: 'Amr Allam', source: 'history' },
        { email: 'allam@partner.org', name: 'Duplicate', source: 'history' },
        { email: 'other@test.com', name: 'Other Person', source: 'contact' },
      ],
      views.parseRecipientTokens('wendy@example.com'),
      'all',
    )
    check(
      filteredSuggestions.length === 1 &&
        filteredSuggestions[0].email === 'allam@partner.org' &&
        filteredSuggestions[0].source === 'history',
      `[收件人联想] 应排除已选地址并去重匹配关键字，实际 ${JSON.stringify(filteredSuggestions)}`,
    )

    const pickerMarkup = renderToStaticMarkup(
      h(views.ContactPickerModal, {
        t,
        targetLabel: t('composeTo'),
        contacts: [
          { id: 'c1', name: 'Alice', email: 'alice@example.com', company: 'Acme', groupId: 'g1' },
          { id: 'c2', name: 'Blocked User', email: 'spam@bad.org', company: '', groupId: '__blacklist__' },
        ],
        groups: [{ id: 'g1', name: 'VIP' }],
        initialEmails: ['alice@example.com'],
        onApply: () => {},
        onClose: () => {},
      }),
    )
    check(
      pickerMarkup.includes('data-contact-picker="true"') &&
        pickerMarkup.includes('Alice') &&
        pickerMarkup.includes('VIP') &&
        !pickerMarkup.includes('Blocked User'),
      '[真实渲染-通讯录选择器] 应渲染分组筛选与可选联系人，并排除黑名单',
    )

    // 密送与分别发送入口及带初始密送时的展开渲染
    check(
      invalidChipMarkup.includes('data-separate-send-toggle="true"') &&
        invalidChipMarkup.includes('t:mail.composeSeparateSend') &&
        invalidChipMarkup.includes('data-bcc-toggle="true"') &&
        invalidChipMarkup.includes('t:mail.composeAddBcc') &&
        !invalidChipMarkup.includes('data-recipient-field="bcc"'),
      '[真实渲染-密送/分别发送] 默认应显示「分别发送」与「添加密送」且密送行收起',
    )
    const withBccMarkup = renderToStaticMarkup(
      h(views.ComposeModal, {
        t,
        initial: { mode: 'new', to: 'a@example.com', cc: '', bcc: 'Secret <secret@example.org>', subject: 'Hi', body: '' },
        onClose: () => {},
      }),
    )
    check(
      withBccMarkup.includes('data-recipient-field="bcc"') &&
        withBccMarkup.includes('t:mail.composeRemoveBcc') &&
        withBccMarkup.includes('data-contact-picker-trigger="bcc"') &&
        withBccMarkup.includes('Secret'),
      '[真实渲染-密送] 有初始密送时应展开密送行、显示「删除密送」与密送通讯录直选按钮',
    )

    // 分别发送部分失败：继续尝试其余收件人并返回准确成功/失败清单（便于只留失败项重发）
    const separateTargets = views.parseRecipientTokens('ok1@example.com, fail@example.com, ok2@example.com')
    const separateOutcome = await views.runSeparateSend(separateTargets, async (chip) => {
      if (chip.email === 'fail@example.com') throw new Error('550 mailbox unavailable')
    })
    check(
      separateOutcome.total === 3 &&
        separateOutcome.succeeded.length === 2 &&
        separateOutcome.failed.length === 1 &&
        separateOutcome.failed[0].recipient.email === 'fail@example.com' &&
        separateOutcome.failed[0].error.includes('550'),
      `[分别发送] 部分失败应继续发送其余收件人并仅把失败项归入 failed，实际 ${JSON.stringify(separateOutcome)}`,
    )

    // 引用原邮件拆分、干净回复编辑区与默认折叠引用条
    const splitRes = views.splitComposeQuote(`收到，明天确认。\n${replyDraft.body}`)
    check(
      splitRes.replyText === '收到，明天确认。' &&
        splitRes.quotedText.includes('正文内容') &&
        splitRes.quoteMeta.from === 'a@b.com' &&
        splitRes.quoteMeta.date === '2026-11-04T09:00:00Z' &&
        splitRes.quoteMeta.subject === '项目 A',
      `[引用折叠] splitComposeQuote 应正确拆出用户回复、引用原文与原邮件元信息，实际 ${JSON.stringify(splitRes)}`,
    )
    const noQuoteSplit = views.splitComposeQuote('纯新邮件正文')
    check(
      noQuoteSplit.replyText === '纯新邮件正文' && noQuoteSplit.quotedText === '',
      '[引用折叠] 无引用分隔线时 quotedText 应为空',
    )
    check(
      views.buildReplyEditorHtml('', '') === '' &&
        views.buildReplyEditorHtml('', '<p>SIG</p>').includes('<p>SIG</p>') &&
        !views.buildReplyEditorHtml('', '<p>SIG</p>').includes('<blockquote') &&
        views.buildReplyEditorHtml('第一行', '<p>SIG</p>').startsWith('第一行<br><br><br><p>SIG</p>'),
      '[引用折叠] buildReplyEditorHtml 应保持上方留白且绝不混入引用 blockquote',
    )
    const payloadWithQuote = views.composeFinalDraftPayload({
      replyHtml: '<div>好的，已确认。</div>',
      replyText: '好的，已确认。',
      quotedText: splitRes.quotedText,
      includeQuote: true,
    })
    const roundTripSegs = views.splitQuoted(payloadWithQuote.body)
    check(
      payloadWithQuote.body.includes('------------------ 原邮件 ------------------') &&
        payloadWithQuote.bodyHtml.includes('<div>好的，已确认。</div>') &&
        payloadWithQuote.bodyHtml.includes('<blockquote') &&
        roundTripSegs.length === 2 &&
        roundTripSegs[0].body.includes('好的，已确认。'),
      `[引用折叠] includeQuote=true 时应合成可被 splitQuoted 闭环拆分的纯文本与 HTML，实际段数 ${roundTripSegs.length}`,
    )
    const payloadWithoutQuote = views.composeFinalDraftPayload({
      replyHtml: '<div>仅发送新回复</div>',
      replyText: '仅发送新回复',
      quotedText: splitRes.quotedText,
      includeQuote: false,
    })
    check(
      payloadWithoutQuote.body === '仅发送新回复' &&
        !payloadWithoutQuote.body.includes('原邮件') &&
        !payloadWithoutQuote.bodyHtml.includes('<blockquote'),
      '[引用折叠] includeQuote=false 时应彻底移除引用原文',
    )
    check(
      composeMarkup.includes('data-compose-quote-box="true"') &&
        composeMarkup.includes('data-compose-quote-toggle="true"') &&
        composeMarkup.includes('aria-expanded="false"') &&
        composeMarkup.includes('t:mail.composeShowQuote') &&
        composeMarkup.includes('t:mail.composeRemoveQuote') &&
        composeMarkup.includes('data-placeholder="t:mail.composeReplyPlaceholder"') &&
        !composeMarkup.includes('data-compose-quote-preview="true"') &&
        !composeMarkup.includes('正文内容'),
      '[真实渲染-引用折叠] 回复弹窗应默认折叠引用条（显示引用）且不把引用原文塞进可见编辑区',
    )
    check(
      !invalidChipMarkup.includes('data-compose-quote-box="true"') &&
        invalidChipMarkup.includes('data-placeholder="t:mail.composeBodyPlaceholder"'),
      '[真实渲染-引用折叠] 新建无引用邮件不应渲染引用折叠条并应显示正文占位提示',
    )

    // 审批栏：待审批项要能批准发送 / 拒绝
    const pendingStatus = {
      ...statusPayload,
      approvals: {
        pending: [{ id: 'apr_1', subject: '报价回复', to: 'x@b.com', expiresAt: '2026-11-05T10:00:00Z' }],
        history: [],
      },
      counters: { ...statusPayload.counters, pendingApprovals: 1 },
    }
    const railWithPending = renderToStaticMarkup(h(views.ApprovalsRail, { t, status: pendingStatus }))
    check(!railWithPending.includes('报价回复'), '[真实渲染] 审批栏不应显示待审批项（只展示历史）')
    check(!railWithPending.includes('t:mail.copySendCommand'), '[真实渲染] 未选中时不应展开复制指令')

    // 审批历史要显示批准方式
    const historyStatus = {
      ...statusPayload,
      approvals: {
        pending: [],
        history: [
          { id: 'apr_h1', subject: '报价回复', to: 'x@b.com', status: 'approved', decidedVia: 'prompt', decidedBy: 'user' },
          { id: 'apr_h2', subject: '另一封', to: 'y@b.com', status: 'approved', decidedVia: 'policy-never', decidedBy: '' },
          { id: 'apr_h3', subject: '过期的一封', to: 'z@b.com', status: 'expired', decidedVia: '', decidedBy: '' },
        ],
      },
    }
    const historyMarkup = renderToStaticMarkup(
      h(views.ApprovalsRail, { t, status: historyStatus, initialMode: 'history' }),
    )
    check(historyMarkup.includes('t:mail.decidedByUser'), '[真实渲染] 历史应显示「用户批准」')
    check(historyMarkup.includes('t:mail.decidedByPolicy'), '[真实渲染] 历史应显示「策略放行」')
    check(historyMarkup.includes('t:mail.approvalStateApproved'), '[真实渲染] 已批准条目应有状态角标')
    check(historyMarkup.includes('t:mail.approvalStateExpired'), '[真实渲染] 已过期条目应有状态角标')
    check(!historyMarkup.includes('t:mail.copySendCommand'), '[真实渲染] 历史条目未选中时不显示复制指令')
    check(!railWithPending.includes('t:mail.rejectApproval'), '[真实渲染] 审批栏不应再有「拒绝」（发信走 DSH 弹窗）')

    const agentMarkup = renderToStaticMarkup(h(views.AgentMailComposer, { t, message: baseMessage }))
    check(agentMarkup.includes('t:mail.agentChatTitle'), '[真实渲染] 详情页应有 Agent 区')
    check(agentMarkup.includes('t:mail.agentChatCopy'), '[真实渲染] Agent 区应有复制提示词')

    const detailWithActions = renderToStaticMarkup(
      h(views.MessageDetail, {
        t,
        message: baseMessage,
        actions: [{ key: 'reply', label: '回复', onClick: () => {} }],
        agentChat: true,
      }),
    )
    check(detailWithActions.includes('回复'), '[真实渲染] 详情页应渲染操作按钮')
    check(detailWithActions.includes('t:mail.agentChatTitle'), '[真实渲染] 详情页右侧应渲染 Agent 协作区')
    check(
      detailWithActions.includes('data-mail-agent-split="true"') &&
        detailWithActions.includes('data-mail-agent-layout="side"') &&
        detailWithActions.includes('data-mail-agent-dock') &&
        detailWithActions.indexOf('data-mail-scroll') < detailWithActions.indexOf('data-mail-agent-dock'),
      '[真实渲染] Agent 协作区应与邮件正文左右分屏展示',
    )
    check(
      detailWithActions.includes('data-mail-agent-toggle="true"') && detailWithActions.includes('t:mail.agentPaneToggle'),
      '[真实渲染] 详情页应渲染「AI 协作」展开/收起按钮',
    )
    check(
      detailWithActions.includes('data-mail-agent-collapse="true"'),
      '[真实渲染] AI 协作侧栏头部应有收起按钮',
    )
    check(
      detailWithActions.includes('aria-orientation="vertical"'),
      '[真实渲染] 左右分屏 AI 协作区应有可左右拖动的宽度手柄',
    )
    check(detailWithActions.includes('t:mail.agentChatResize'), '[真实渲染] 宽度手柄应带可访问标签')

    // 引用拆分与气泡
    const quotedBody = [
      '这是当前这封邮件的新内容。',
      '',
      '------------------ 原始邮件 ------------------',
      '发件人: "Serena SONG" <s@b.com>',
      '发送时间: 2026年10月9日 21:25',
      '收件人: me@b.com',
      '主题: Re: 测试',
      '',
      '这是被引用的历史内容。',
      '',
      'QUOTED-TAIL-MARKER 引用末尾的独有内容',
    ].join('\n')
    const segments = views.splitQuoted(quotedBody)
    check(segments.length === 2, `[拆分] 应切成 2 段，实际 ${segments.length}`)
    check(segments[0] && segments[0].quoted === false && segments[0].body.includes('新内容'), '[拆分] 第 0 段是当前邮件')
    check(segments[1] && segments[1].quoted === true, '[拆分] 第 1 段应标记为引用')
    check(segments[1] && String(segments[1].header.from).includes('Serena'), '[拆分] 应解析出引用发件人')
    check(segments[1] && String(segments[1].header.date).includes('2026'), '[拆分] 应解析出引用日期')
    check(segments[1] && segments[1].body.includes('被引用的历史内容'), '[拆分] 引用正文应保留')
    check(!(segments[1] && segments[1].body.includes('发件人:')), '[拆分] 头部不应混进正文')

    const bubbleMarkup = renderToStaticMarkup(
      h(views.ThreadBubbles, {
        t,
        message: { id: 'm1', text: quotedBody, fromAddr: 'me@b.com', date: '2026-11-04' },
        accountAddress: 'me@b.com',
      }),
    )
    check(bubbleMarkup.includes('新内容'), '[气泡] 最新一封应展开')
    check(!bubbleMarkup.includes('QUOTED-TAIL-MARKER'), '[气泡] 历史引用默认折叠（只给预览，不渲染全文）')
    check(bubbleMarkup.includes('t:mail.clickToExpand'), '[气泡] 折叠气泡应有展开提示')
    check(bubbleMarkup.includes('Serena'), '[气泡] 折叠时仍显示对方与时间')
    check(
      bubbleMarkup.indexOf('新内容') >= 0 &&
        bubbleMarkup.indexOf('新内容') < bubbleMarkup.indexOf('Serena'),
      '[气泡] 最新一封应排在最上方',
    )

    // 回归测试 1：Outlook 下划线分隔多轮引用
    const outlookUnderscore = [
      '最新回复内容。',
      '________________________________',
      'From: Alice <alice@example.com>',
      'Sent: Monday, November 9, 2026 8:27 PM',
      'To: Bob <bob@example.com>',
      'Subject: Re: Project',
      '',
      '第一轮历史回复。',
      '________________________________',
      'From: Bob <bob@example.com>',
      'Sent: Tuesday, October 27, 2026 6:10 PM',
      'To: Alice <alice@example.com>',
      'Subject: Project',
      '',
      '最早一封邮件。',
    ].join('\n')
    const outlookSegs = views.splitQuoted(outlookUnderscore)
    check(outlookSegs.length === 3, `[拆分-下划线] 应切成 3 段，实际 ${outlookSegs.length}`)
    check(
      outlookSegs[1] &&
        outlookSegs[1].header.from === 'Alice <alice@example.com>' &&
        outlookSegs[1].header.date === 'Monday, November 9, 2026 8:27 PM' &&
        !outlookSegs[0].body.includes('____'),
      '[拆分-下划线] 应吸收下划线分隔行并提取发件人与日期',
    )

    // 回归测试 2：第 0 行纯转发 + 内部无分隔线裸抬头 + ThreadBubbles 纯转发首段展开展示
    const pureForwardText = [
      '------------------------------------------------------------------',
      'From:External Partner <partner@example.org>',
      'Send Time:2026年12月4日(周五) 15:48',
      'To:Colleague <colleague@example.com>',
      'Subject:Re: Schedule',
      '',
      'FORWARDED-TOP-BODY 外部伙伴转发正文。',
      '',
      'From: Colleague <colleague@example.com>',
      'Sent: 03 December 2026 06:44',
      'To: External Partner <partner@example.org>',
      'Subject: Schedule',
      '',
      '嵌套更早的历史邮件首行。',
      '',
      'NESTED-QUOTED-TAIL 嵌套更早的历史邮件末尾独有内容。',
    ].join('\n')
    const pureFwdSegs = views.splitQuoted(pureForwardText)
    check(pureFwdSegs.length === 2, `[拆分-纯转发] 应切成 2 段，实际 ${pureFwdSegs.length}`)
    check(
      pureFwdSegs[0] &&
        pureFwdSegs[0].quoted === true &&
        pureFwdSegs[0].header.from === 'External Partner <partner@example.org>' &&
        pureFwdSegs[0].header.date === '2026年12月4日(周五) 15:48' &&
        pureFwdSegs[0].body.startsWith('FORWARDED-TOP-BODY'),
      '[拆分-纯转发] 第 0 段应标记 quoted 且干净提取原发件人与正文',
    )
    check(
      pureFwdSegs[1] &&
        pureFwdSegs[1].header.from === 'Colleague <colleague@example.com>' &&
        pureFwdSegs[1].body.includes('NESTED-QUOTED-TAIL'),
      '[拆分-纯转发] 内部无分隔线的裸抬头也应拆成第 2 段',
    )
    const pureFwdMarkup = renderToStaticMarkup(
      h(views.ThreadBubbles, {
        t,
        message: { id: 'm-fwd', text: pureForwardText, fromAddr: 'colleague@example.com', date: '2026-12-05' },
        accountAddress: 'me@example.com',
      }),
    )
    check(
      pureFwdMarkup.includes('t:mail.forwardedFrom External Partner') &&
        pureFwdMarkup.includes('FORWARDED-TOP-BODY') &&
        !pureFwdMarkup.includes('NESTED-QUOTED-TAIL'),
      '[气泡-纯转发] 首段应默认展开并显示 转发自 <原发件人>，嵌套历史段保持折叠',
    )

    // 回归测试 3：带客户端标签横线 + 全角空格中文抬头（日　期 / 抄　送 / 主　题）
    const cnFullWidthForward = [
      '示例邮箱------------------------------------------------------------------',
      '发件人：王先生<wang@example.cn>',
      '日\u3000期：2026年12月09日 11:11:49',
      '收件人：李女士<li@example.cn>',
      '抄\u3000送：张先生<zhang@example.cn>',
      '主\u3000题：项目合作方案',
      '',
      '李总好，以下是方案说明。',
    ].join('\n')
    const cnSegs = views.splitQuoted(cnFullWidthForward)
    check(cnSegs.length === 1, `[拆分-中文全角] 应产出 1 段，实际 ${cnSegs.length}`)
    check(
      cnSegs[0] &&
        cnSegs[0].quoted === true &&
        cnSegs[0].header.from === '王先生<wang@example.cn>' &&
        cnSegs[0].header.date === '2026年12月09日 11:11:49' &&
        cnSegs[0].header.cc === '张先生<zhang@example.cn>' &&
        cnSegs[0].header.subject === '项目合作方案' &&
        cnSegs[0].body === '李总好，以下是方案说明。',
      '[拆分-中文全角] 应吸收标签横线并完整剥离含全角空格的中文邮件头',
    )

    // 回归测试 4：Samsung/Android 单行扁平化抬头（横线后紧跟 From:/Date:/To:/Subject: 与长正文）
    const inlineFlattened = [
      'Noted with thanks, please call me.',
      `-------- Original message --------From: Alice <alice@example.com> Date: 27/11/2026  16:14  (GMT+08:00) To: Bob <bob@example.com> Subject: Cooperation Proposal Dear Bob, ${'A'.repeat(160)}`,
    ].join('\n')
    const inlineSegs = views.splitQuoted(inlineFlattened)
    check(inlineSegs.length === 2, `[拆分-单行内联] 应切成 2 段，实际 ${inlineSegs.length}`)
    check(
      inlineSegs[1] &&
        inlineSegs[1].header.from === 'Alice <alice@example.com>' &&
        inlineSegs[1].header.date === '27/11/2026  16:14  (GMT+08:00)' &&
        inlineSegs[1].body.includes('Dear Bob,') &&
        inlineSegs[1].body.includes('A'.repeat(160)),
      '[拆分-单行内联] 应提取内联 From/Date 且完整保留同行的长正文',
    )

    // 回归测试 5：Gmail 嵌套 `> `、折行 `On ... \nwrote:`、`> *From:*` 粗体抬头与美式无逗号 `\u202f` 归因行
    const gmailNested = [
      'Thanks, confirmed.',
      '',
      'On Mon, 30 Nov 2026 at 08:31, Alice <alice@example.com>',
      'wrote:',
      '',
      '> Hi Bob, following up on the proposal.',
      '>',
      '> ------------------------------',
      '> *From:* Bob <bob@example.com>',
      '> *Sent:* Wednesday, November 25, 2026 5:08 PM',
      '> *To:* Alice <alice@example.com>',
      '> *Subject:* Re: Proposal',
      '>',
      '> Looks good to me.',
      '>',
      '> On Mon, Nov 16, 2026 at 8:51\u202fAM Alice <alice@example.com>',
      '> wrote:',
      '> Please find attached the draft.',
    ].join('\n')
    const gmailSegs = views.splitQuoted(gmailNested)
    check(gmailSegs.length === 4, `[拆分-Gmail嵌套] 应切成 4 段，实际 ${gmailSegs.length}`)
    check(
      gmailSegs[1] &&
        gmailSegs[1].header.from === 'Alice <alice@example.com>' &&
        gmailSegs[1].header.date === 'Mon, 30 Nov 2026 at 08:31' &&
        gmailSegs[1].body.startsWith('Hi Bob'),
      '[拆分-Gmail嵌套] 折行 On...wrote: 应正确提取发件人与日期',
    )
    check(
      gmailSegs[2] &&
        gmailSegs[2].header.from === 'Bob <bob@example.com>' &&
        gmailSegs[2].header.date === 'Wednesday, November 25, 2026 5:08 PM' &&
        gmailSegs[2].body === 'Looks good to me.',
      '[拆分-Gmail嵌套] `> *From:*` 粗体抬头应正确解析并吸收前导横线',
    )
    check(
      gmailSegs[3] &&
        gmailSegs[3].header.from === 'Alice <alice@example.com>' &&
        gmailSegs[3].header.date === 'Mon, Nov 16, 2026 at 8:51 AM' &&
        gmailSegs[3].body === 'Please find attached the draft.',
      '[拆分-Gmail嵌套] 美式无逗号 + \\u202f 窄空格归因行应正确提取发件人与日期',
    )

    // 回归测试 6：中文归因行 `在 ... 写道：` 提取发件人与时间
    const zhAttribution = [
      '收到，明天确认。',
      '',
      '在 2026年11月30日 08:31，张三 <zhangsan@example.cn> 写道：',
      '> 请确认会议纪要。',
    ].join('\n')
    const zhAttrSegs = views.splitQuoted(zhAttribution)
    check(
      zhAttrSegs.length === 2 &&
        zhAttrSegs[1].header.from === '张三 <zhangsan@example.cn>' &&
        zhAttrSegs[1].header.date === '2026年11月30日 08:31' &&
        zhAttrSegs[1].body === '请确认会议纪要。',
      '[拆分-中文归因] 应从 `在 ... 写道：` 中提取发件人与日期',
    )

    // 回归测试 7：正文/签名内部装饰横线不得触发误切
    const decorativeRules = [
      '第一段正文。',
      '----------',
      '第二段正文，仅用装饰线隔开。',
      '________________________________',
      '公司免责声明（无邮件头）。',
    ].join('\n')
    const decoSegs = views.splitQuoted(decorativeRules)
    check(
      decoSegs.length === 1 && decoSegs[0].quoted === false && decoSegs[0].body.includes('公司免责声明'),
      `[拆分-防误切] 装饰横线后无邮件头时不得切分，实际 ${decoSegs.length} 段`,
    )

    // 回归测试 8：插件自身 buildCompose 产出的「原邮件 + 时间:」往返闭环
    const selfDraft = views.buildCompose(
      'reply',
      {
        fromAddr: 'Alice <alice@example.com>',
        date: '2026-12-09 10:00',
        subject: '季度同步',
        text: '这是原始邮件正文。',
      },
      t,
    )
    const selfRoundTrip = views.splitQuoted(`好的，已收到。\n${selfDraft.body}`)
    check(
      selfRoundTrip.length === 2 &&
        selfRoundTrip[1].header.from === 'Alice <alice@example.com>' &&
        selfRoundTrip[1].header.date === '2026-12-09 10:00' &&
        selfRoundTrip[1].body === '这是原始邮件正文。',
      '[拆分-自产闭环] buildCompose 生成的「原邮件 + 时间:」应可被 splitQuoted 完整拆分',
    )

    // 统一左侧栏分组顺序：邮箱文件夹（收件箱 < 发件箱 < 草稿箱 < 已删除 < 垃圾邮件）< 工作区（知识库 < 模板 < 通讯录）< 设置
    const inboxAt = pageMarkup.indexOf('t:mail.inbox')
    const sentAt = pageMarkup.indexOf('t:mail.sent')
    const draftsAt = pageMarkup.indexOf('t:mail.drafts')
    check(
      inboxAt >= 0 && sentAt > inboxAt && draftsAt > sentAt,
      '[真实渲染] 导航顺序应为 收件箱 < 发件箱 < 草稿箱',
    )

    const sentMarkup = renderToStaticMarkup(h(views.SentView, { t, status: statusPayload }))
    check(sentMarkup.includes('t:mail.sent'), '[真实渲染] 发件箱页应渲染')
    const draftsMailMarkup = renderToStaticMarkup(h(views.DraftsMailView, { t, status: statusPayload }))
    check(draftsMailMarkup.includes('t:mail.drafts'), '[真实渲染] 草稿箱页应渲染')

    // 发件箱 / 草稿箱专属悬浮泡泡与对手方邮箱解析
    const sentChipsPlain = views.buildMailSuggestionChips(t, { id: 's1', attachmentCount: 0 }, null, 'sent')
    const sentChipsAttach = views.buildMailSuggestionChips(t, { id: 's2', attachmentCount: 1 }, null, 'sent')
    check(
      sentChipsPlain.length === 4 &&
        sentChipsPlain.map((c) => c.label).includes('t:mail.agentChipSentCheckProgress') &&
        sentChipsPlain.map((c) => c.label).includes('t:mail.agentChipSentFollowUp') &&
        sentChipsPlain.map((c) => c.label).includes('t:mail.agentChipSentCommitments') &&
        sentChipsPlain.map((c) => c.label).includes('t:mail.agentChipSentToTemplate'),
      '[AI泡泡-发件箱] 无附件时应返回 4 个发件箱专属建议泡泡',
    )
    check(
      sentChipsAttach.length === 5 && sentChipsAttach[4].label === 't:mail.agentChipSentAttachments',
      '[AI泡泡-发件箱] 带附件时应自动追加「核对附件要点」泡泡',
    )

    const draftChipsPlain = views.buildMailSuggestionChips(t, { id: 'd1', attachmentCount: 0 }, null, 'drafts')
    const draftChipsAttach = views.buildMailSuggestionChips(t, { id: 'd2', attachments: [{ id: 'a1' }] }, null, 'drafts')
    check(
      draftChipsPlain.length === 4 &&
        draftChipsPlain.map((c) => c.label).includes('t:mail.agentChipDraftPolish') &&
        draftChipsPlain.map((c) => c.label).includes('t:mail.agentChipDraftPrecheck') &&
        draftChipsPlain.map((c) => c.label).includes('t:mail.agentChipDraftComplete') &&
        draftChipsPlain.map((c) => c.label).includes('t:mail.agentChipDraftTranslate'),
      '[AI泡泡-草稿箱] 无附件时应返回 4 个草稿箱专属建议泡泡',
    )
    check(
      draftChipsAttach.length === 5 && draftChipsAttach[4].label === 't:mail.agentChipDraftAttachments',
      '[AI泡泡-草稿箱] 带附件时应自动追加「核对正文与附件」泡泡',
    )

    check(
      views.extractMessageCounterpartyEmail(
        { fromAddr: 'Me <me@example.com>', toAddr: 'Client A <client@example.org>, CC <cc@example.org>' },
        'sent',
      ) === 'client@example.org' &&
        views.extractMessageCounterpartyEmail(
          { fromAddr: 'Me <me@example.com>', toAddr: '' },
          'drafts',
        ) === 'me@example.com' &&
        views.extractMessageCounterpartyEmail(
          { fromAddr: 'Vendor <vendor@example.net>', toAddr: 'Me <me@example.com>' },
          'inbox',
        ) === 'vendor@example.net',
      '[AI上下文] 发件箱/草稿箱应优先提取收件人首地址作为对手方邮箱，收件箱仍取发件人',
    )

    const sentDetailMarkup = renderToStaticMarkup(
      h(views.MessageDetail, {
        t,
        message: {
          id: 'sent_m1',
          subject: 'Proposal Sent',
          fromAddr: 'me@example.com',
          toAddr: 'partner@example.org',
          date: '2026-12-08',
          text: 'Sent body',
          attachmentCount: 1,
        },
        accountAddress: 'me@example.com',
        accountId: 'a1',
        agentChat: true,
        folderRole: 'sent',
        agentStorageKey: 'agentSideSent',
      }),
    )
    check(
      sentDetailMarkup.includes('t:mail.agentChipSentCheckProgress') &&
        sentDetailMarkup.includes('t:mail.agentChipSentFollowUp') &&
        sentDetailMarkup.includes('t:mail.agentChipSentAttachments') &&
        !sentDetailMarkup.includes('t:mail.agentChipDraftReply'),
      '[真实渲染-发件箱AI] MessageDetail(folderRole=sent) 应渲染发件箱专属悬浮泡泡而非收件箱回复泡泡',
    )

    const draftDetailMarkup = renderToStaticMarkup(
      h(views.MessageDetail, {
        t,
        message: {
          id: 'draft_m1',
          subject: 'Draft Follow-up',
          fromAddr: 'me@example.com',
          toAddr: 'buyer@example.org',
          date: '2026-12-09',
          text: 'Draft outline',
        },
        accountAddress: 'me@example.com',
        accountId: 'a1',
        agentChat: true,
        folderRole: 'drafts',
        agentStorageKey: 'agentSideDrafts',
      }),
    )
    check(
      draftDetailMarkup.includes('t:mail.agentChipDraftPolish') &&
        draftDetailMarkup.includes('t:mail.agentChipDraftPrecheck') &&
        draftDetailMarkup.includes('t:mail.agentChipDraftComplete') &&
        !draftDetailMarkup.includes('t:mail.agentChipSummarize'),
      '[真实渲染-草稿箱AI] MessageDetail(folderRole=drafts) 应渲染草稿箱专属悬浮泡泡而非收件箱总结泡泡',
    )

    check(pageMarkup.indexOf('t:mail.todo') < 0, '[真实渲染] 侧栏待跟进页签应已移除')
    check(pageMarkup.includes('t:mail.searchPlaceholder'), '[真实渲染] 顶栏应有搜索框')
    const orderKeys = ['t:mail.inbox', 't:mail.sent', 't:mail.drafts', 't:mail.deleted', 't:mail.junk', 't:mail.knowledge', 't:mail.templates', 't:mail.contacts', 't:mail.settings']
    const positions = orderKeys.map((key) => pageMarkup.indexOf(key))
    check(pageMarkup.indexOf('t:mail.historyMail') < 0, '[真实渲染] 历史邮件页签已移除')
    check(pageMarkup.indexOf('t:mail.ai') < 0, '[真实渲染] AI 工作台页签已移除')
    check(
      positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])),
      '[真实渲染] 统一左侧栏分组顺序应为 收件箱 < 发件箱 < 草稿箱 < 已删除 < 垃圾邮件 < 知识库 < 模板 < 通讯录 < 设置',
    )

    // 账户显示名优先（统一由 LeftSidebar 托管账户切换器）
    const twoAccounts = [
      { id: 'a1', address: 'one@b.com', displayName: '工作邮箱' },
      { id: 'a2', address: 'two@b.com', displayName: '' },
    ]
    const sidebarWithNames = renderToStaticMarkup(
      h(views.LeftSidebar, { t, status: { ...statusPayload, accounts: twoAccounts }, tab: 'inbox' }),
    )
    check(sidebarWithNames.includes('工作邮箱'), '[真实渲染] 左侧栏账户选择器有显示名称时应显示名称')
    check(!sidebarWithNames.includes('one@b.com'), '[真实渲染] 有显示名称时不再显示地址')
    check(sidebarWithNames.includes('two@b.com'), '[真实渲染] 没有显示名称时回落到地址')
    check(sidebarWithNames.includes('t:mail.allAccounts'), '[真实渲染] 左侧栏账户选择器应有「全部账户」')

    // 左侧栏按选中账户精确展示未读角标（全账户 12，a1=3，a2=0 时角标消失）
    const multiUnreadStatus = {
      ...statusPayload,
      accounts: twoAccounts,
      counters: { ...statusPayload.counters, unread: 12, unreadByAccount: { a1: 3, a2: 0 } },
    }
    const sidebarAcc1 = renderToStaticMarkup(h(views.LeftSidebar, { t, status: multiUnreadStatus, tab: 'inbox', accountId: 'a1' }))
    check(sidebarAcc1.includes('>3<') && !sidebarAcc1.includes('>12<'), '[真实渲染] 选中单账户时收件箱角标应仅显示该账户未读数')
    const sidebarAcc2 = renderToStaticMarkup(h(views.LeftSidebar, { t, status: multiUnreadStatus, tab: 'inbox', accountId: 'a2' }))
    check(!sidebarAcc2.includes('>12<') && !sidebarAcc2.includes('>3<'), '[真实渲染] 选中无未读账户时收件箱角标应隐藏')

    // MessageList 使用数据库真实 totalCount/totalUnread，并在存在未读时展示「全部已读」按钮
    const listWithHiddenUnread = renderToStaticMarkup(
      h(views.MessageList, {
        t,
        messages: [{ id: 'm1', subject: '已读邮件', fromAddr: 'a@b.com', date: '2026-12-04T08:00:00Z', seen: true }],
        totalCount: 150,
        totalUnread: 12,
        onMarkAllRead: () => {},
      }),
    )
    check(listWithHiddenUnread.includes('>150<'), '[真实渲染] 全部页签应显示本地总邮件数而非截断后的 100')
    check(listWithHiddenUnread.includes('>12<'), '[真实渲染] 仅未读页签应显示数据库真实未读数（含超过首屏的未读）')
    check(listWithHiddenUnread.includes('data-mail-mark-all-read="true"'), '[真实渲染] 存在未读邮件时应渲染「全部已读」按钮')

    // 独立 AccountRail 组件仍保留兼容并带 aria-pressed
    const accountRailMarkup = renderToStaticMarkup(
      h(views.AccountRail, { t, accounts: twoAccounts, accountId: null, onSelect: () => {} }),
    )
    check(
      (accountRailMarkup.match(/aria-pressed="(true|false)"/g) || []).length >= 2,
      '[真实渲染] AccountRail 应渲染为可点击按钮（带 aria-pressed）',
    )

    const todoWithAccounts = renderToStaticMarkup(
      h(views.TodoView, { t, status: { ...statusPayload, accounts: twoAccounts } }),
    )
    check(todoWithAccounts.includes('工作邮箱'), '[真实渲染] 待跟进分组标题应显示账户名称')
    const todoSplitters = (todoWithAccounts.match(/role="separator"/g) || []).length
    check(todoSplitters === 1, `[真实渲染] 待跟进统一左侧栏后应为列表｜工作卡 1 处分隔条，实际 ${todoSplitters}`)

    // 其它视图：发件箱为两栏（1 处垂直分隔条）；模板与通讯录默认展开右侧 AI 协作分屏（共 2 处垂直分隔条）
    for (const [label, View, expectedSplitters] of [
      ['发件箱', views.SentView, 1],
      ['模板', views.TemplatesView, 2],
      ['通讯录', views.ContactsView, 2],
    ]) {
      const markup = renderToStaticMarkup(
        h(View, { t, status: { ...statusPayload, accounts: twoAccounts }, accountId: null, onSelectAccount: () => {} }),
      )
      const verticalSplitters = (markup.match(/aria-orientation="vertical"/g) || []).length
      check(
        verticalSplitters === expectedSplitters,
        `[真实渲染] ${label} 应有 ${expectedSplitters} 处垂直分隔条，实际 ${verticalSplitters}`,
      )
    }

    // 收件箱 / 待跟进 / 联系人 统一左右分屏与展开/收起状态持久化回归校验
    {
      const prevStorage = globalThis.localStorage
      const mem = new Map()
      globalThis.localStorage = {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: (k) => mem.delete(k),
      }
      try {
        const todoSample = {
          messageId: 'msg_todo_split',
          accountId: 'a1',
          subject: '项目合作方案',
          fromAddr: 'partner@example.com',
          date: '2026-12-07T09:00:00Z',
          bodyExcerpt: '请确认本周五的会议安排。',
          attachments: [],
        }
        const aiCardSample = { id: 'ai_1', title: '待跟进事项', summary: '需要跟进报价' }

        // 1) 展开态（默认）
        globalThis.localStorage.setItem('dsh-mail:agentPaneOpen', '1')
        const openInbox = renderToStaticMarkup(
          h(views.MessageDetail, { t, message: baseMessage, agentChat: true, onAgentSend: () => {} }),
        )
        const openTodo = renderToStaticMarkup(
          h(views.MailTodoCard, { t, item: todoSample, onSummary: () => {}, onDone: () => {}, onAgentSend: () => {} }),
        )
        const openAiCard = renderToStaticMarkup(
          h(views.AiCard, { t, item: aiCardSample, onAct: () => {}, fluid: true }),
        )
        const openContacts = renderToStaticMarkup(
          h(views.ContactsView, { t, status: { ...statusPayload, accounts: twoAccounts } }),
        )
        for (const [name, html] of [
          ['收件箱', openInbox],
          ['待跟进邮件卡', openTodo],
          ['待跟进AI卡', openAiCard],
          ['联系人', openContacts],
        ]) {
          check(
            html.includes('data-mail-agent-split="true"') &&
              html.includes('data-mail-agent-open="true"') &&
              html.includes('data-mail-agent-toggle="true"') &&
              html.includes('aria-expanded="true"'),
            `[左右分屏展开态] ${name} 应渲染左右分屏容器与已展开的 AI 协作按钮`,
          )
        }

        // 2) 收起态（点击 AI 协作按钮或侧栏收起按钮写入 '0' 后）
        globalThis.localStorage.setItem('dsh-mail:agentPaneOpen', '0')
        const closedInbox = renderToStaticMarkup(
          h(views.MessageDetail, { t, message: baseMessage, agentChat: true, onAgentSend: () => {} }),
        )
        const closedTodo = renderToStaticMarkup(
          h(views.MailTodoCard, { t, item: todoSample, onSummary: () => {}, onDone: () => {}, onAgentSend: () => {} }),
        )
        const closedAiCard = renderToStaticMarkup(
          h(views.AiCard, { t, item: aiCardSample, onAct: () => {}, fluid: true }),
        )
        const closedContacts = renderToStaticMarkup(
          h(views.ContactsView, { t, status: { ...statusPayload, accounts: twoAccounts } }),
        )
        for (const [name, html] of [
          ['收件箱', closedInbox],
          ['待跟进邮件卡', closedTodo],
          ['待跟进AI卡', closedAiCard],
          ['联系人', closedContacts],
        ]) {
          check(
            html.includes('data-mail-agent-split="true"') &&
              html.includes('data-mail-agent-open="false"') &&
              html.includes('data-mail-agent-toggle="true"') &&
              html.includes('aria-expanded="false"') &&
              html.includes('aria-hidden="true"') &&
              !html.includes('dm-agent-split-handle'),
            `[左右分屏收起态] ${name} 收起后应隐藏右侧 AI 协作栏与拖动分隔条，且按钮标记为未展开`,
          )
        }
        const closedContactsSplitters = (closedContacts.match(/aria-orientation="vertical"/g) || []).length
        check(closedContactsSplitters === 1, `[左右分屏收起态] 联系人收起 AI 协作区后应恢复 1 处垂直分隔条，实际 ${closedContactsSplitters}`)
      } finally {
        if (prevStorage === undefined) delete globalThis.localStorage
        else globalThis.localStorage = prevStorage
      }
    }

    check(pageMarkup.includes('t:mail.composeNew'), '[真实渲染] 面板应有新建邮件主按钮')

    // 附件并入所属邮件：不再单独成项
    const todoWithAttachment = renderToStaticMarkup(
      h(views.TodoView, {
        t,
        status: {
          ...statusPayload,
          accounts: twoAccounts,
          todos: {
            pending: [
              { messageId: 'msg_1', accountId: 'a1', subject: '报价回复', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', hasSummary: false },
            ],
          },
          attachments: {
            pending: [
              { id: 'att_1', messageId: 'msg_1', accountId: 'a1', filename: '报价表.xlsx', subject: '报价回复', contentType: 'application/vnd.ms-excel', size: 2048 },
            ],
          },
        },
      }),
    )
    check(todoWithAttachment.includes('报价回复'), '[真实渲染] 待跟进应列出待处理邮件')
    check(!todoWithAttachment.includes('报价表.xlsx'), '[真实渲染] 附件不应单独成为一项')

    const mailTodoCardWithFiles = renderToStaticMarkup(
      h(views.MailTodoCard, {
        t,
        item: {
          subject: '报价回复',
          fromAddr: 'a@b.com',
          date: '2026-11-04T09:12:00Z',
          attachments: [{ id: 'att_1', filename: '报价表.xlsx', size: 2048, fetchedAt: '' }],
        },
        busy: false,
        onSummary: () => {},
        onDone: () => {},
        onFetchAttachment: () => {},
        onDismissAttachment: () => {},
        fetchingId: '',
        results: {},
      }),
    )
    check(mailTodoCardWithFiles.includes('报价表.xlsx'), '[真实渲染] 附件应挂在邮件卡片里')
    check(mailTodoCardWithFiles.includes('t:mail.attachmentAnalyze'), '[真实渲染] 附件应有下载按钮')
    check(mailTodoCardWithFiles.includes('t:mail.todoDone'), '[真实渲染] 附件应有已处理按钮')

    // 邮件事项：总结 / 已处理
    const todoWithMail = renderToStaticMarkup(
      h(views.TodoView, {
        t,
        status: {
          ...statusPayload,
          accounts: twoAccounts,
          todos: {
            pending: [
              { messageId: 'msg_1', accountId: 'a1', subject: '报价回复', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z', hasSummary: false },
            ],
          },
        },
      }),
    )
    check(todoWithMail.includes('报价回复'), '[真实渲染] 待跟进应列出待处理邮件')

    const mailTodoCard = renderToStaticMarkup(
      h(views.MailTodoCard, {
        t,
        item: { subject: '报价回复', fromAddr: 'a@b.com', date: '2026-11-04T09:12:00Z' },
        busy: false,
        onSummary: () => {},
        onDone: () => {},
      }),
    )
    check(mailTodoCard.includes('t:mail.todoSummary'), '[真实渲染] 邮件事项应有总结按钮')
    check(mailTodoCard.includes('t:mail.todoDone'), '[真实渲染] 邮件事项应有已处理按钮')

    const attachmentCard = renderToStaticMarkup(
      h(views.AttachmentCard, {
        t,
        item: { title: '报价表.xlsx', subject: '报价回复', size: 2048, contentType: 'application/vnd.ms-excel' },
        fetching: false,
        result: null,
        onFetch: () => {},
      }),
    )
    check(attachmentCard.includes('t:mail.attachmentAnalyze'), '[真实渲染] 附件卡片应有下载并分析按钮')
    check(attachmentCard.includes('t:mail.attachmentHint'), '[真实渲染] 附件卡片应说明下载后才能分析')

    // 通讯录：可折叠分类（内置未分类/黑名单不可删 + 自定义分类）+ 新建名片导入提示 + 选中联系人内联实时 Agent 协作栏
    const sampleContacts = [
      { id: 'c1', name: '张三', email: 'zhang@example.com', company: '星辰科技', title: '总监', groupId: 'grp_vip' },
      { id: 'c2', name: '李四', email: 'li@example.com', groupId: '' },
      { id: 'c3', name: '广告号', email: 'spam@bad.com', groupId: '__blacklist__' },
    ]
    const sampleContactGroups = [{ id: 'grp_vip', name: '重要客户' }]
    const contactsNewMarkup = renderToStaticMarkup(
      h(views.ContactsView, { t, status: statusPayload, initialContacts: sampleContacts, initialGroups: sampleContactGroups }),
    )
    for (const key of ['contactName', 'contactEmail', 'contactPhone', 'contactCompany', 'contactTitle', 'contactNotes', 'contactGroupLabel']) {
      check(contactsNewMarkup.includes(`t:mail.${key}`), `[真实渲染] 通讯录缺少字段 ${key}`)
    }
    check(contactsNewMarkup.includes('t:mail.contactGroupUncategorized') && contactsNewMarkup.includes('t:mail.contactGroupBlacklist'), '[真实渲染] 通讯录左侧应展示内置分类「未分类」与「黑名单」')
    check(contactsNewMarkup.includes('重要客户'), '[真实渲染] 通讯录左侧应展示自定义分类')
    check((contactsNewMarkup.match(/data-contact-group-builtin="true"/g) || []).length === 2, '[真实渲染] 通讯录应将未分类与黑名单标记为内置不可删分类')
    check(contactsNewMarkup.includes('t:mail.contactNewAiHint'), '[真实渲染] 新建联系人态应显示名片/图文拖入 AI 建档提示')
    check(
      contactsNewMarkup.includes('t:mail.contactNewChipCard') &&
        contactsNewMarkup.includes('t:mail.contactNewChipText') &&
        contactsNewMarkup.includes('t:mail.contactNewChipFromMail'),
      '[真实渲染] 新建联系人态应提供名片识别快捷泡泡',
    )

    const contactsMarkup = renderToStaticMarkup(
      h(views.ContactsView, {
        t,
        status: statusPayload,
        initialContacts: sampleContacts,
        initialGroups: sampleContactGroups,
        initialSelectedId: 'c1',
      }),
    )
    check(contactsMarkup.includes('data-mail-agent-dock="true"'), '[真实渲染] 通讯录应挂载内联实时 Agent 协作栏')
    check(contactsMarkup.includes('t:mail.contactChatTitle'), '[真实渲染] 通讯录应有 Agent 区标题')
    check(contactsMarkup.includes('t:mail.contactChatCopy'), '[真实渲染] 通讯录 Agent 区应保留复制提示词按钮')
    check(contactsMarkup.includes('t:mail.agentChatSend'), '[真实渲染] 通讯录 Agent 区应有发送按钮')
    for (const chipKey of ['contactChipHistory', 'contactChipDraftEmail', 'contactChipFollowUp']) {
      check(contactsMarkup.includes(`t:mail.${chipKey}`), `[真实渲染] 通讯录 Agent 区缺少快捷芯片 ${chipKey}`)
    }
    check(!contactsMarkup.includes('t:mail.contactChatHint'), '[真实渲染] 通讯录不应再渲染旧版静态提示文案')
    check(
      !String(views.messages.zh.contactChatHint || '').includes('没有向运行中的 Agent 注入消息') &&
        !String(views.messages.en.contactChatHint || '').includes('no public API to inject'),
      '[i18n] contactChatHint 不得再残留「无公开接口」过时文案',
    )

    // 模板：本地保存 + 右侧 AI 协作分屏 + 导出（Markdown/JSON）
    const templatesMarkup = renderToStaticMarkup(h(views.TemplatesView, { t, status: statusPayload }))
    check(templatesMarkup.includes('t:mail.templateName'), '[真实渲染] 模板页应有名称字段')
    check(templatesMarkup.includes('t:mail.templateSave'), '[真实渲染] 模板页应有保存按钮')
    check(templatesMarkup.includes('data-mail-agent-dock="true"'), '[真实渲染] 模板页应挂载右侧 AI 协作分屏')
    check(templatesMarkup.includes('t:mail.templateExportMd') && templatesMarkup.includes('t:mail.templateExportJson'), '[真实渲染] 模板页应有导出 Markdown/JSON 按钮')

    // 搜索结果空态
    const searchMarkup = renderToStaticMarkup(h(views.SearchView, { t, query: '合同', status: statusPayload }))
    check(searchMarkup.includes('t:mail.searchResults'), '[真实渲染] 搜索页应有结果标题')
    check(searchMarkup.includes('t:mail.searchEmpty'), '[真实渲染] 无结果时应有空态')

    const selectMarkup = renderToStaticMarkup(
      h(views.MessageList, {
        t,
        messages: [{ id: 'm1', subject: 'A', fromAddr: 'a@b.com', date: '2026-11-06', seen: true }],
        selectedId: null,
        selection: { selected: [], has: () => false, toggle: () => {}, toggleAll: () => {}, clear: () => {}, count: 0 },
        actions: [h('button', { key: 'probe', type: 'button' }, 'BULK_ACTION')],
      }),
    )
    check(selectMarkup.includes('t:mail.selectAll'), '[真实渲染] 多选工具条应有「全选」')
    check(selectMarkup.includes('BULK_ACTION'), '[真实渲染] 批量动作按钮应显示在列表标题行')
    check(selectMarkup.includes('type="checkbox"'), '[真实渲染] 多选应渲染复选框')

    const unreadMarkup = renderToStaticMarkup(
      h(views.MessageList, {
        t,
        messages: [
          { id: 'm1', subject: '未读邮件', fromAddr: 'a@b.com', date: '2026-11-06', seen: false },
          { id: 'm2', subject: '已读邮件', fromAddr: 'c@d.com', date: '2026-11-05', seen: true },
        ],
        selectedId: 'm1',
      }),
    )
    check(unreadMarkup.includes('data-unread="true"'), '[真实渲染] 未读邮件应有未读标记')
    check(unreadMarkup.includes('dm-avatar'), '[真实渲染] 邮件列表应渲染发件人头像圆标')
    check(unreadMarkup.includes('t:mail.filterAll') && unreadMarkup.includes('t:mail.filterUnread'), '[真实渲染] 邮件列表头应有全部/仅未读分段切换')

    const todoMarkup = renderToStaticMarkup(
      h(views.MailTodoCard, {
        t,
        item: { messageId: 'msg_1', subject: '主题', fromAddr: 'a@b.com', date: '2026-11-06', bodyExcerpt: '这是邮件正文内容', attachments: [] },
        onSummary: () => {},
        onDone: () => {},
        onAgentSend: () => {},
      }),
    )
    check(todoMarkup.includes('这是邮件正文内容'), '[真实渲染] 待办卡片应显示邮件正文')
    check(todoMarkup.includes('t:mail.agentChatSend'), '[真实渲染] 待办卡片应有 Agent 对话框')

    const kbMarkup = renderToStaticMarkup(h(views.KnowledgeView, { t, status: statusPayload }))
    const accountRowMarkup = renderToStaticMarkup(
      h(views.AccountRow, {
        t,
        account: { id: 'acc_1', address: 'a@b.com', imapHost: 'imap', imapPort: 993, imapSecurity: 'ssl', hasCredential: true, signatureHtml: '' },
        onChanged: () => {},
      }),
    )
    check(accountRowMarkup.includes('t:mail.accountSignature'), '[真实渲染] 账户行应有签名按钮')

    const formMarkup = renderToStaticMarkup(h(views.AccountForm, { t }))
    check(formMarkup.includes('t:mail.accountPasswordField'), '[真实渲染] 新增账户的密码字段应标为「密码」')
    check(!formMarkup.includes('t:mail.accountPassword\b'), '[真实渲染] 新增账户不应显示「改密码」')
    check(
      formMarkup.includes('t:mail.accountPresetCustom') &&
        formMarkup.includes('t:mail.accountPresetGmail') &&
        formMarkup.includes('t:mail.accountPresetMicrosoft'),
      '[真实渲染] AccountForm 应展示自定义/Gmail/Microsoft 三个服务商预设页签',
    )

    const gmailAppMarkup = renderToStaticMarkup(
      h(views.AccountForm, { t, initialPreset: 'gmail', initialGmailAuthMode: 'app_password' }),
    )
    check(
      gmailAppMarkup.includes('t:mail.accountGmailAppPasswordLabel') &&
        gmailAppMarkup.includes('t:mail.accountGmailServerPresetSummary') &&
        gmailAppMarkup.includes('t:mail.accountShowAdvancedServer'),
      '[真实渲染] AccountForm Gmail 应用密码预设应显示 16 位密码指引与折叠高级服务器入口',
    )

    const gmailOAuthMarkup = renderToStaticMarkup(
      h(views.AccountForm, { t, initialPreset: 'gmail', initialGmailAuthMode: 'oauth2' }),
    )
    check(
      gmailOAuthMarkup.includes('t:mail.accountOAuthClientId') &&
        gmailOAuthMarkup.includes('t:mail.accountOAuthClientSecret') &&
        gmailOAuthMarkup.includes('t:mail.accountOAuthGoogleSignIn'),
      '[真实渲染] AccountForm Gmail OAuth 模式应显示 Client ID/Secret 与 Google 登录按钮',
    )

    const gmailOAuthRowMarkup = renderToStaticMarkup(
      h(views.AccountRow, {
        t,
        account: {
          id: 'acc_g_oauth',
          address: 'alice@gmail.com',
          provider: 'gmail',
          authType: 'oauth2',
          oauthConfig: { provider: 'google', clientId: 'gid-ui-1' },
          imapHost: 'imap.gmail.com',
          imapPort: 993,
          imapSecurity: 'ssl',
          hasCredential: true,
          signatureHtml: '',
        },
        onChanged: () => {},
      }),
    )
    check(
      gmailOAuthRowMarkup.includes('t:mail.accountBadgeGmailOAuth') &&
        gmailOAuthRowMarkup.includes('t:mail.accountReauthorize') &&
        !gmailOAuthRowMarkup.includes('>t:mail.accountPassword<'),
      '[真实渲染] OAuth2 账户卡片应显示 Gmail · OAuth 2.0 徽标并将改密码替换为重新授权按钮',
    )

    const gmailAppRowMarkup = renderToStaticMarkup(
      h(views.AccountRow, {
        t,
        account: {
          id: 'acc_g_app',
          address: 'bob@gmail.com',
          provider: 'gmail',
          authType: 'password',
          imapHost: 'imap.gmail.com',
          imapPort: 993,
          imapSecurity: 'ssl',
          hasCredential: true,
          signatureHtml: '',
        },
        onChanged: () => {},
      }),
    )
    check(
      gmailAppRowMarkup.includes('t:mail.accountBadgeGmailAppPassword') &&
        gmailAppRowMarkup.includes('t:mail.accountPassword'),
      '[真实渲染] Gmail 应用密码账户卡片应显示 Gmail · App Password 徽标并保留改密码按钮',
    )

    const msFormMarkup = renderToStaticMarkup(h(views.AccountForm, { t, initialPreset: 'microsoft' }))
    check(
      msFormMarkup.includes('data-microsoft-oauth-panel="true"') &&
        msFormMarkup.includes('t:mail.accountOAuthMsClientId') &&
        msFormMarkup.includes('t:mail.accountOAuthMsTenantId') &&
        msFormMarkup.includes('value="common"') &&
        msFormMarkup.includes('t:mail.accountOAuthMsSignIn'),
      '[真实渲染] AccountForm Microsoft 365 预设应显示 Entra ID Client ID、Tenant ID(common) 与 Microsoft 登录按钮',
    )

    const msGraphRowMarkup = renderToStaticMarkup(
      h(views.AccountRow, {
        t,
        account: {
          id: 'acc_ms_graph',
          address: 'carol@contoso.com',
          displayName: 'Carol M365',
          protocol: 'graph',
          provider: 'microsoft',
          authType: 'oauth2',
          oauthConfig: { provider: 'microsoft', clientId: 'ms-ui-cid-1', tenantId: 'common' },
          imapHost: '',
          imapPort: 0,
          imapSecurity: 'ssl',
          hasCredential: true,
          signatureHtml: '',
        },
        onChanged: () => {},
      }),
    )
    check(
      msGraphRowMarkup.includes('t:mail.accountBadgeMicrosoftOAuth') &&
        msGraphRowMarkup.includes('t:mail.accountGraphEndpoint') &&
        msGraphRowMarkup.includes('data-account-endpoint="graph"') &&
        !msGraphRowMarkup.includes(':0 ·') &&
        msGraphRowMarkup.includes('t:mail.accountReauthorize') &&
        !msGraphRowMarkup.includes('>t:mail.accountPassword<'),
      '[真实渲染] Microsoft Graph 账户卡片应显示 Graph 端点与 Microsoft 365 徽标、不显示 :0 且展示重新授权按钮',
    )

    // Sidebar 对 protocol === 'graph' 账户应正常渲染动态文件夹树与刷新入口（与 IMAP 一致）
    const graphPanelStatus = {
      ...statusPayload,
      accounts: [
        {
          id: 'acc_ms_graph',
          address: 'carol@contoso.com',
          displayName: 'Carol M365',
          protocol: 'graph',
          provider: 'microsoft',
          authType: 'oauth2',
          imapHost: '',
          imapPort: 0,
          imapSecurity: 'ssl',
          hasCredential: true,
        },
      ],
      foldersByAccount: {
        acc_ms_graph: [
          { name: 'INBOX', delimiter: '/', flags: [], remoteId: 'fid_inbox' },
          { name: 'Sent Items', delimiter: '/', flags: ['\\Sent'], remoteId: 'fid_sent' },
          { name: 'Deleted Items', delimiter: '/', flags: ['\\Trash'], remoteId: 'fid_trash' },
          { name: 'Projects/2026', delimiter: '/', flags: [], remoteId: 'fid_proj' },
        ],
      },
    }
    const graphSidebarMarkup = renderToStaticMarkup(
      h(views.LeftSidebar, { t, status: graphPanelStatus, tab: 'inbox', onRefreshFolders: () => {} }),
    )
    check(
      graphSidebarMarkup.includes('data-mail-other-folders="true"') &&
        graphSidebarMarkup.includes('Projects') &&
        graphSidebarMarkup.includes('2026') &&
        graphSidebarMarkup.includes('t:mail.refreshFolders'),
      '[真实渲染] Sidebar 应对 Microsoft Graph 账户渲染自定义文件夹树与刷新入口',
    )

    check(kbMarkup.includes('t:mail.kbViewByType') && kbMarkup.includes('t:mail.kbViewByFolder'), '[真实渲染] 知识库应显示按类型分类与文件夹视图并行切换器')
    check(kbMarkup.includes('t:mail.kbViewDetails') && kbMarkup.includes('t:mail.kbViewLarge') && kbMarkup.includes('t:mail.kbViewMedium') && kbMarkup.includes('t:mail.kbViewSmall'), '[真实渲染] 知识库右侧工具栏应支持详细信息与大/中/小图标 4 种视图切换')
    check(kbMarkup.includes('t:mail.kbAiCollab'), '[真实渲染] 知识库右侧工具栏应有 AI 协作按钮')
    check(kbMarkup.includes('t:mail.kbSelectAll'), '[真实渲染] 知识库右侧工具栏应有全选按钮')

    for (const key of ['kbSummaries', 'kbDocs', 'kbSheets', 'kbImages', 'kbCalendar', 'kbArchives', 'kbVideos', 'kbOther']) {
      check(kbMarkup.includes(`t:mail.${key}`), `[真实渲染] 知识库左侧类型切换缺少 ${key}`)
    }

    const kbFolderMarkup = renderToStaticMarkup(
      h(views.KnowledgeView, {
        t,
        status: statusPayload,
        initialViewMode: 'folder',
        initialFolders: [
          { id: 'kbf_1', name: '重点项目合同', parentId: '', itemCount: 1 },
          { id: 'kbf_1_sub', name: '补充协议', parentId: 'kbf_1', itemCount: 0 },
          { id: 'kbf_2', name: '财务发票', parentId: '', itemCount: 0 },
        ],
        initialFolderLinks: [{ folderId: 'kbf_1', itemKind: 'attachment', itemId: 'att_1' }],
        initialSummaries: [{ id: 'sum_1', subject: '周会纪要', category: '会议安排', summary: '要点', createdAt: '2026-12-01' }],
        initialAttachments: [{ id: 'att_1', filename: '合作协议.pdf', size: 4096, fetchedAt: '2026-12-01', subject: '合同', fromAddr: 'a@b.com' }],
      }),
    )
    check(kbFolderMarkup.includes('data-kb-folder-view="true"'), '[真实渲染] 知识库文件夹视图应正常渲染')
    check(kbFolderMarkup.includes('t:mail.kbFolderAll') && kbFolderMarkup.includes('t:mail.kbFolderUnfiled'), '[真实渲染] 文件夹视图应包含全部资料与未归类')
    check(kbFolderMarkup.includes('重点项目合同') && kbFolderMarkup.includes('财务发票') && kbFolderMarkup.includes('t:mail.clickToExpand'), '[真实渲染] 文件夹视图应列出自定义文件夹树并显示可展开子文件夹箭头')
    check(kbFolderMarkup.includes('t:mail.kbFolderCreate'), '[真实渲染] 文件夹视图应有新建文件夹控件')
    check(kbFolderMarkup.includes('t:mail.kbMoveTo'), '[真实渲染] 文件夹视图工具栏应有「移动至」按钮')
    check(kbFolderMarkup.includes('合作协议.pdf') && kbFolderMarkup.includes('周会纪要'), '[真实渲染] 文件夹视图应同时展示附件与总结')
    check(kbFolderMarkup.includes('draggable="true"'), '[真实渲染] 知识库条目应支持拖拽归类')

    // AI 卡片：上半内容 + 下半对话 + 三个动作
    const cardMarkup = renderToStaticMarkup(
      h(views.AiCard, { t, item: { id: 'i1', title: '示例事项', summary: '摘要' }, onAct: () => {} }),
    )
    for (const key of ['actDone', 'actLater', 'actDelete', 'cardPendingContent', 'cardChat', 'cardChatPlaceholder']) {
      check(cardMarkup.includes(`t:mail.${key}`), `[真实渲染] AI 卡片缺少 ${key}`)
    }

    // 顶栏精简：移除待跟进后不再展示 pendingAi 红标
    const busyTopBar = renderToStaticMarkup(
      h(views.TopBar, {
        t,
        status: { ...statusPayload, counters: { ...statusPayload.counters, pendingAi: 3 } },
        onRefresh: () => {},
      }),
    )
    check(!busyTopBar.includes('t:mail.pendingAi'), '[真实渲染] 删除待跟进后顶栏不应再显示 pendingAi 角标')

    // Phase B: DSH 0.2.3 契约（React 19、文档相对路径、侧栏角标、HTML CSP 与深浅主题）
    check(String(React.version).startsWith('19.'), `[真实渲染] 应运行在 React 19，实际 ${React.version}`)
    check(views.API === 'api/dsh-mail', `[真实渲染] API 应使用文档相对路径 api/dsh-mail，实际 ${views.API}`)

    const badgeStore = views.createBadgeStore()
    badgeStore.setCount(7)
    const badgeWide = renderToStaticMarkup(
      h(views.MailBadge, { wide: true, useBadgeCount: (sel) => sel(badgeStore.getSnapshot()) }),
    )
    check(badgeWide.includes('>7<'), `[真实渲染] 侧栏宽模式角标应显示 7，实际 ${badgeWide}`)
    const badgeZero = renderToStaticMarkup(
      h(views.MailBadge, { wide: true, useBadgeCount: () => 0 }),
    )
    check(badgeZero === '', '[真实渲染] 角标计数为 0 时不应渲染元素')

    const darkDoc = views.emailHtmlDocument('<p>Hello</p><img src="https://track.example/p.png">')
    check(darkDoc.includes("default-src 'none'"), '[真实渲染] HTML 邮件必须带严格 CSP')
    check(darkDoc.includes('img-src data:;'), '[真实渲染] 默认应拦截外部远程图片')
    check(darkDoc.includes('#0f1115'), '[真实渲染] 深色主题应使用深色画布')

    const lightDoc = views.emailHtmlDocument('<p>Hello</p>', { allowRemoteImages: true, theme: 'light' })
    check(lightDoc.includes('img-src data: https: http:'), '[真实渲染] 开启外部图片后应放行 https/http')
    check(lightDoc.includes('#ffffff'), '[真实渲染] 浅色主题应使用浅色画布')

    const msgWithRemoteImg = renderToStaticMarkup(
      h(views.MessageHtml, { t, html: '<p>Quote</p><img src="https://cdn.example/logo.png">' }),
    )
    check(msgWithRemoteImg.includes('t:mail.remoteImagesBlocked'), '[真实渲染] 远程图片提示应走 i18n key')
    check(msgWithRemoteImg.includes('t:mail.showRemoteImages'), '[真实渲染] 显示远程图片按钮应走 i18n key')

    // 远程图片识别覆盖：协议相对 //、属性含 >（如邮箱尖括号）、srcset、background、VML，且不误报 data:
    check(views.hasRemoteImages('<img src="//cdn.example/logo.png">') === true, '[远程图片] 应识别协议相对 // 图片链接')
    check(
      views.hasRemoteImages('<img title="Aster <aster@example.com>" src="https://cdn.example/logo.png">') === true,
      '[远程图片] 应识别属性内含 > 字符的 <img> 标签',
    )
    check(views.hasRemoteImages('<img srcset="https://cdn.example/a.png 2x">') === true, '[远程图片] 应识别 srcset 远程图片')
    check(views.hasRemoteImages('<td background="https://cdn.example/bg.png"></td>') === true, '[远程图片] 应识别 background 远程图片')
    check(views.hasRemoteImages('<v:imagedata src="https://cdn.example/vml.png">') === true, '[远程图片] 应识别 Outlook VML 远程图片')
    check(views.hasRemoteImages('<img src="data:image/png;base64,AAAA">') === false, '[远程图片] data: 内嵌图不应误判为远程图片')
    check(views.hasCidImages('<img src="cid:logo001@example.com">') === true, '[内嵌图] 应识别未解析的 cid: 图片引用')
    check(
      views.sanitizeEmailHtml('<img src="//cdn.example/logo.png">').includes('src="https://cdn.example/logo.png"'),
      '[HTML 清洗] 协议相对 // 图片链接应补全为 https:// 以便在 srcDoc 中加载',
    )
    const msgWithProtoRelative = renderToStaticMarkup(
      h(views.MessageHtml, { t, html: '<img title="A <a@b.com>" src="//cdn.example/logo.png">' }),
    )
    check(msgWithProtoRelative.includes('t:mail.remoteImagesBlocked'), '[真实渲染] 协议相对与含 > 属性的远程图也应弹出拦截提示')
    check(darkDoc.includes('<meta name="referrer" content="no-referrer">'), '[HTML 清洗] iframe 文档应带 no-referrer 以避免防盗链 403')
    check(
      views.sanitizeEmailHtml('<base href="https://www.chinabridgeenergy.com/"><img src="/images/cbe.png" alt="CBE">').includes(
        'src="https://www.chinabridgeenergy.com/images/cbe.png"',
      ),
      '[HTML 清洗] 应基于 <base href> 补全相对路径图片链接',
    )
    check(
      views.hasRemoteImages('<base href="https://www.chinabridgeenergy.com/"><img src="/images/cbe.png" alt="CBE">') === true,
      '[远程图片] 应识别通过 <base href> 解析的远程图片',
    )
    check(
      views.hasRemoteImages('<img src="https&#58;//cdn.example/logo.png">') === true,
      '[远程图片] 应识别含 HTML 实体编码的远程图片链接',
    )
    check(
      views.hasRemoteImages("<img alt=It's src=\"https://cdn.example/logo.png\">") === true,
      '[远程图片] 应识别前序无引号属性含单引号的 <img> 远程图片',
    )
    check(
      views.hasRemoteImages('<svg><image xlink:href="https://cdn.example/a.png"/></svg>') === true &&
        views.hasRemoteImages('<a href="https://cdn.example/page">link</a>') === false,
      '[远程图片] 应识别 SVG <image> 远程图且不误报普通 <a> 链接',
    )
    check(
      views.hasUnresolvedInlineImages('<img src="cid:cbe@corp">') === true &&
        views.hasUnresolvedInlineImages('<img src="image001.png" alt="CBE">') === true &&
        views.hasUnresolvedInlineImages('<img src="data:image/png;base64,AAAA">') === false &&
        views.hasUnresolvedInlineImages('<img src="https://cdn.example/logo.png">') === false,
      '[内嵌图] hasUnresolvedInlineImages 应识别 cid: 与相对路径 Content-Location 引用且排除 data:/https:',
    )

    const autoTriageStatus = {
      ...statusPayload,
      autoTriage: {
        enabled: true,
        scheduleId: 'sched-inbox-01',
        attached: true,
        minIntervalMs: 120_000,
        submittedCount: 4,
        lastSubmittedAt: '2026-12-01T00:00:00Z',
        lastError: 'SOURCE_TASK_BUSY: task busy',
      },
    }
    const settingsAutoTriage = renderToStaticMarkup(
      h(views.SettingsView, { t, status: autoTriageStatus, initialCategory: 'ai' }),
    )
    check(settingsAutoTriage.includes('t:mail.settingsAutoTriage'), '[真实渲染] 设置页 AI 分类应显示自动总结区块')
    check(settingsAutoTriage.includes('sched-inbox-01'), '[真实渲染] 设置页 AI 分类应回显 Schedule 任务 ID')
    check(settingsAutoTriage.includes('t:mail.autoTriageAttached'), '[真实渲染] 设置页 AI 分类应显示已挂载 Schedule 状态')
    check(settingsAutoTriage.includes('SOURCE_TASK_BUSY'), '[真实渲染] 设置页 AI 分类应展示最近一次 Schedule 拒绝/错误')

    // 内联 Agent 协作栏：快捷芯片、会话状态与「打开完整会话」按钮
    check(agentMarkup.includes('t:mail.agentChipSummarize'), '[真实渲染] Agent 区应显示快捷指令芯片（总结）')
    check(agentMarkup.includes('t:mail.agentChipDraftReply'), '[真实渲染] Agent 区应显示快捷指令芯片（起草回复）')
    check(agentMarkup.includes('t:mail.agentChipActionItems'), '[真实渲染] Agent 区应显示快捷指令芯片（提取待办）')
    const agentWithSession = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        {
          value: {
            openSessionInDsh: () => {},
            retainSession: () => ({ release() {}, stop() {} }),
            lookupContactSession: async () => '',
          },
        },
        h(views.AgentMailComposer, { t, message: baseMessage, sessionId: 'sess_live_1' }),
      ),
    )
    check(agentWithSession.includes('t:mail.agentInlineLive'), '[真实渲染] 绑定会话后应显示内联实时状态标签')
    check(agentWithSession.includes('t:mail.agentInlineOpenFull'), '[真实渲染] 绑定会话后应显示「打开完整会话」按钮')
    check(!agentWithSession.includes('data-mail-agent-model-select="true"'), '[真实渲染] 无模型目录且未设置模型时不应渲染空下拉框')

    // 模型编解码 + 设置页默认模型选择器 + AI 协作区模型切换下拉框
    const encodedSlash = views.encodeModelKey({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4' })
    const decodedSlash = views.decodeModelKey(encodedSlash)
    check(
      decodedSlash && decodedSlash.provider === 'openrouter' && decodedSlash.model === 'anthropic/claude-sonnet-4',
      `[模型键] encode/decode 应无损支持含斜杠模型 ID，实际 ${JSON.stringify(decodedSlash)}`,
    )
    const sampleCatalog = {
      default: { provider: 'deepseek', model: 'deepseek-chat' },
      routableProviders: ['deepseek', 'openrouter'],
      groups: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          models: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat' },
            {
              id: 'deepseek-reasoner',
              name: 'DeepSeek Reasoner',
              badge: 'R1',
              reasoning: {
                defaultEffort: 'medium',
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'medium', name: 'Medium' },
                  { id: 'high', name: 'High' },
                ],
              },
            },
          ],
        },
        {
          id: 'openrouter',
          name: 'OpenRouter',
          models: [{ id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' }],
        },
      ],
      failures: [],
    }
    const sampleModelCtx = {
      catalog: sampleCatalog,
      loading: false,
      error: '',
      unavailable: false,
      defaultModel: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
      reload: async () => {},
    }
    const settingsWithModels = renderToStaticMarkup(
      h(
        views.ModelCatalogContext.Provider,
        { value: sampleModelCtx },
        h(views.SettingsView, {
          t,
          initialCategory: 'ai',
          status: { ...statusPayload, defaultModel: sampleModelCtx.defaultModel },
        }),
      ),
    )
    check(settingsWithModels.includes('data-settings-default-model="true"'), '[真实渲染] 设置页 AI 分类应渲染默认模型配置区')
    check(settingsWithModels.includes('data-mail-default-model-select="true"'), '[真实渲染] 设置页 AI 分类应渲染默认模型下拉框')
    check(settingsWithModels.includes('<optgroup label="DeepSeek">') && settingsWithModels.includes('Claude Sonnet 4'), '[真实渲染] 设置页默认模型下拉框应按提供方分组展示模型')
    check(settingsWithModels.includes('data-mail-default-reasoning-select="true"'), '[真实渲染] 选中支持推理深度的模型时应显示推理深度下拉框')
    check(
      settingsWithModels.includes('data-settings-tool-mode="true"') &&
        settingsWithModels.includes('data-mail-tool-mode-select="true"') &&
        settingsWithModels.includes('t:mail.toolModeCompact') &&
        settingsWithModels.includes('t:mail.toolModeFull'),
      '[真实渲染] 设置页 AI 分类应渲染 Agent 工具注入模式切换器（compact/full）',
    )

    const agentWithModels = renderToStaticMarkup(
      h(
        views.ModelCatalogContext.Provider,
        { value: sampleModelCtx },
        h(views.AgentMailComposer, { t, message: baseMessage, sessionId: 'sess_live_1' }),
      ),
    )
    check(agentWithModels.includes('data-mail-agent-model-select="true"'), '[真实渲染] AI 协作区应渲染模型切换下拉框')
    check(agentWithModels.includes('DeepSeek Reasoner') && agentWithModels.includes('Claude Sonnet 4'), '[真实渲染] AI 协作区模型下拉框应包含目录模型')
    check(agentWithModels.includes('data-mail-agent-reasoning-select="true"'), '[真实渲染] AI 协作区应为推理模型渲染推理深度下拉框')

    // PR 3/3: Modern Soft Workspace × DSH 0.2.3 设计系统与无障碍验收
    const css = String(views.DSH_MAIL_CSS || '')
    check(css.includes('.dm-card') && css.includes('.dm-elevated') && css.includes('.dm-ai-dock'), '[DSH 样式] 应注入 .dm-card / .dm-elevated / .dm-ai-dock 作用域类')
    check(css.includes(':focus-visible'), '[DSH 样式] 应包含 :focus-visible 键盘焦点环')
    check(css.includes('@media (hover: hover)'), '[DSH 样式] 悬停规则必须包在 @media (hover: hover) 内')
    check(css.includes('prefers-reduced-motion'), '[DSH 样式] 应尊重 prefers-reduced-motion 减弱动效')
    check(css.includes('0.5px solid'), '[DSH 样式] 应使用 0.5px 发丝中性边框')
    check(css.includes('corner-shape:round'), '[DSH 样式] 圆形/胶囊圆角应配对 corner-shape: round')
    check(!css.includes('body[data-ds-dark-theme]'), '[DSH 样式] 不得使用官方已弃用的 body[data-ds-dark-theme] 选择器')
    check(!/\#[0-9a-fA-F]{3,8}\b/.test(css), '[DSH 样式] 作用域样式表不得包含硬编码十六进制色值')

    // useTheme 主题读取修复：优先 active.colorScheme，回退 resolved
    check(views.resolveThemeMode({ active: { colorScheme: 'light' }, resolved: 'dark' }) === 'light', '[主题] 应优先读取 active.colorScheme=light')
    check(views.resolveThemeMode({ active: { colorScheme: 'dark' }, resolved: 'light' }) === 'dark', '[主题] 应优先读取 active.colorScheme=dark')
    check(views.resolveThemeMode({ resolved: 'light' }) === 'light', '[主题] 无 active 字段时应回退到 resolved')

    // SettingsView 4 格 Bento 状态卡（系统状态分类）+ AutoTriageField role="switch"（AI 模型分类）
    const settingsStatusBento = renderToStaticMarkup(
      h(views.SettingsView, { t, status: autoTriageStatus, initialCategory: 'status' }),
    )
    check(settingsStatusBento.includes('data-settings-bento="true"'), '[真实渲染] 设置页系统状态分类应渲染 4 格 Bento 运行状态卡')
    check(settingsAutoTriage.includes('role="switch"') && settingsAutoTriage.includes('aria-checked="true"'), '[真实渲染] AutoTriage 开关应使用 role="switch" 与 aria-checked')

    // ContactCardPopover 发件人名片浮窗：外域提示 + 查看往来邮件 + 写信/拉黑/添加联系人三栏动作
    const contactCardHtml = renderToStaticMarkup(
      h(views.ContactCardPopover, {
        t,
        rawAddress: '王总 <wang@partner.io>',
        accountAddress: 'me@company.com',
        onClose: () => {},
      }),
    )
    check(contactCardHtml.includes('data-contact-card-popover="true"'), '[真实渲染] ContactCardPopover 应正常渲染')
    check(contactCardHtml.includes('王总') && contactCardHtml.includes('wang@partner.io'), '[真实渲染] 名片浮窗应显示姓名与邮箱')
    check(contactCardHtml.includes('t:mail.cardExternalWarning'), '[真实渲染] 外域发件人名片应显示外域提示')
    check(
      contactCardHtml.includes('t:mail.cardViewHistory') &&
        contactCardHtml.includes('t:mail.cardCompose') &&
        contactCardHtml.includes('t:mail.cardBlock') &&
        contactCardHtml.includes('t:mail.cardAddContact'),
      '[真实渲染] 名片浮窗应具备查看往来邮件、写信、拉黑、添加联系人功能',
    )

    // LeftSidebar 折叠大图标精简侧栏（Icon Rail）
    const collapsedSidebarHtml = renderToStaticMarkup(
      h(views.LeftSidebar, {
        t,
        status: { ...statusPayload, accounts: twoAccounts, counters: { ...statusPayload.counters, unread: 7 } },
        tab: 'inbox',
        collapsed: true,
        onToggleCollapse: () => {},
      }),
    )
    check(collapsedSidebarHtml.includes('dm-sidebar-collapsed') && collapsedSidebarHtml.includes('data-sidebar-collapsed="true"'), '[真实渲染] 侧栏收起态应应用 dm-sidebar-collapsed 类')
    check(collapsedSidebarHtml.includes('dm-sidebar-rail-compose') && collapsedSidebarHtml.includes('dm-sidebar-rail-badge') && collapsedSidebarHtml.includes('>7<'), '[真实渲染] 收起态应显示圆形写信按钮与收件箱未读角标')
    check(collapsedSidebarHtml.includes('dm-sidebar-rail-divider') && collapsedSidebarHtml.includes('t:mail.sidebarExpand'), '[真实渲染] 收起态应包含分组分隔线与展开按钮')

    // 动态邮箱文件夹分类、嵌套树构造与侧栏可折叠「其它文件夹」渲染
    {
      const sampleRawFolders = [
        { name: 'INBOX', delimiter: '/', flags: [] },
        { name: '发件箱', delimiter: '/', flags: ['\\Sent'] },
        { name: 'Drafts', delimiter: '/', flags: ['\\Drafts'] },
        { name: 'Deleted Messages', delimiter: '/', flags: ['\\Trash'] },
        { name: 'Spam', delimiter: '/', flags: ['\\Junk'] },
        { name: '[Gmail]', delimiter: '/', flags: ['\\Noselect'] },
        { name: '[Gmail]/All Mail', delimiter: '/', flags: ['\\All'] },
        { name: '[Gmail]/Starred', delimiter: '/', flags: ['\\Flagged'] },
        { name: '所有邮件', delimiter: '/', flags: [] },
        { name: 'EmptyContainer', delimiter: '/', flags: ['\\Noselect'] },
        { name: 'Archive', delimiter: '/', flags: ['\\Archive'] },
        { name: '客户/华东', delimiter: '/', flags: [] },
        { name: '客户/华南', delimiter: '/', flags: [] },
      ]
      const classified = views.classifyMailboxFolders(sampleRawFolders)
      check(
        classified.system.sent === '发件箱' && classified.system.junk === 'Spam',
        `[动态文件夹] classifyMailboxFolders 应按 SPECIAL-USE 识别系统目录，实际 ${JSON.stringify(classified.system)}`,
      )
      const customNames = classified.customFolders.map((f) => f.name)
      check(
        !customNames.includes('[Gmail]') &&
          !customNames.includes('EmptyContainer') &&
          !customNames.includes('[Gmail]/All Mail') &&
          !customNames.includes('所有邮件') &&
          !customNames.includes('发件箱') &&
          customNames.includes('Archive') &&
          customNames.includes('客户/华东'),
        `[动态文件夹] 应过滤 \\Noselect、\\All 与 5 大系统目录并保留自定义文件夹，实际 ${JSON.stringify(customNames)}`,
      )
      const tree = views.buildMailboxFolderTree(classified.customFolders)
      const gmailNode = tree.find((n) => n.label === '[Gmail]')
      const clientNode = tree.find((n) => n.label === '客户')
      const archiveNode = tree.find((n) => n.label === 'Archive')
      check(
        Boolean(gmailNode) && !gmailNode.selectable && gmailNode.children.length === 1 && gmailNode.children[0].label === 'Starred' && gmailNode.children[0].icon === 'sparkles',
        '[动态文件夹] buildMailboxFolderTree 应保留含子节点的 \\Noselect 父目录并为 \\Flagged 选配图标',
      )
      check(
        !tree.some((n) => n.label === 'EmptyContainer'),
        '[动态文件夹] buildMailboxFolderTree 应裁剪无子节点的 \\Noselect 空容器',
      )
      check(
        Boolean(clientNode) && clientNode.children.length === 2 && Boolean(archiveNode) && archiveNode.icon === 'archive',
        '[动态文件夹] 应按 delimiter 构造多级树并为 \\Archive 选配归档图标',
      )

      const dynamicStatus = {
        ...statusPayload,
        accounts: twoAccounts,
        foldersByAccount: {
          a1: sampleRawFolders,
          a2: [
            { name: 'INBOX', delimiter: '/', flags: [] },
            { name: '财务报销', delimiter: '/', flags: [] },
          ],
        },
        counters: {
          ...statusPayload.counters,
          unread: 5,
          unreadByFolder: {
            a1: { '客户/华东': 4 },
            a2: { 财务报销: 2 },
          },
        },
      }
      const expandedOtherFoldersHtml = renderToStaticMarkup(
        h(views.LeftSidebar, {
          t,
          status: dynamicStatus,
          tab: 'customFolder',
          activeCustomFolder: { accountId: 'a1', folderName: '客户/华东', label: '华东', icon: 'folder' },
          onRefreshFolders: () => {},
        }),
      )
      check(
        expandedOtherFoldersHtml.includes('data-mail-other-folders="true"') &&
          expandedOtherFoldersHtml.includes('t:mail.navGroupOtherFolders') &&
          expandedOtherFoldersHtml.includes('t:mail.refreshFolders'),
        '[真实渲染] 侧栏应渲染可折叠「其它文件夹」分组与刷新按钮',
      )
      check(
        expandedOtherFoldersHtml.includes('data-custom-folder="客户/华东"') &&
          expandedOtherFoldersHtml.includes('Archive') &&
          expandedOtherFoldersHtml.includes('财务报销') &&
          !expandedOtherFoldersHtml.includes('All Mail') &&
          expandedOtherFoldersHtml.includes('>4<') &&
          expandedOtherFoldersHtml.includes('>2<'),
        '[真实渲染] 「其它文件夹」应列出各账户自定义文件夹树与未读角标并隐藏 All Mail',
      )

      const collapsedOtherFoldersHtml = renderToStaticMarkup(
        h(views.LeftSidebar, {
          t,
          status: dynamicStatus,
          tab: 'customFolder',
          collapsed: true,
          onToggleCollapse: () => {},
        }),
      )
      check(
        collapsedOtherFoldersHtml.includes('data-mail-other-folders-rail="true"') && collapsedOtherFoldersHtml.includes('>6<'),
        '[真实渲染] 收起精简侧栏应显示「其它文件夹」汇总图标与总未读角标（4+2=6）',
      )

      const customTopBarHtml = renderToStaticMarkup(
        h(views.TopBar, {
          t,
          status: dynamicStatus,
          tab: 'customFolder',
          activeCustomFolder: { accountId: 'a1', folderName: '客户/华东', label: '华东', icon: 'folder' },
        }),
      )
      check(customTopBarHtml.includes('华东'), '[真实渲染] TopBar 应展示当前选中的自定义文件夹名称')

      const customFolderViewHtml = renderToStaticMarkup(
        h(views.MailFolderView, {
          t,
          status: dynamicStatus,
          storageKey: 'customFolder',
          exactFolder: '客户/华东',
          fixedAccountId: 'a1',
          titleKey: 'navGroupOtherFolders',
          emptyHintKey: 'customFolderEmptyHint',
          composeMode: 'reply',
          agentChat: true,
        }),
      )
      check(customFolderViewHtml.includes('客户/华东'), '[真实渲染] MailFolderView 应支持 exactFolder 直接渲染自定义文件夹标题')
    }

    // ApprovalsRail 受控抽屉：关闭时不占阅读宽度，展开时不带硬编码十六进制色值
    const closedRail = renderToStaticMarkup(h(views.ApprovalsRail, { t, status: statusPayload, open: false, onClose: () => {} }))
    check(closedRail === '', '[真实渲染] 审批抽屉关闭时不应占据布局宽度')
    check(!historyMarkup.includes('#3fb950') && !historyMarkup.includes('#f85149'), '[DSH 样式] 审批状态徽章不得硬编码十六进制色值')

    // 头像圆标与相对时间
    const avatarHtml = renderToStaticMarkup(h(views.AvatarBadge, { label: 'Alice Chen <alice@example.com>' }))
    check(avatarHtml.includes('>AC<') && avatarHtml.includes('dm-avatar'), '[真实渲染] AvatarBadge 应提取双字母首字')
    check(views.formatRelativeDate(new Date().toISOString(), t).includes(':'), '[时间] 当日邮件应格式化为 HH:mm')

    // i18n 完整性与侧栏分组 key 校验（防止出现 draftsMail/Summarize 等漏译或拼写回归）
    const zhKeys = Object.keys(views.messages.zh || {})
    const enKeys = Object.keys(views.messages.en || {})
    const missingInZh = enKeys.filter((k) => !Object.hasOwn(views.messages.zh, k))
    const missingInEn = zhKeys.filter((k) => !Object.hasOwn(views.messages.en, k))
    check(missingInZh.length === 0, `[i18n] messages.zh 缺少 key: ${missingInZh.join(', ')}`)
    check(missingInEn.length === 0, `[i18n] messages.en 缺少 key: ${missingInEn.join(', ')}`)
    for (const group of views.NAV_GROUPS || []) {
      check(Object.hasOwn(views.messages.zh, group.titleKey), `[i18n] NAV_GROUPS 分组标题缺少中文 key: ${group.titleKey}`)
      for (const item of group.items || []) {
        check(Object.hasOwn(views.messages.zh, item.key), `[i18n] NAV_GROUPS 导航项缺少中文 key: ${item.key}`)
        check(Object.hasOwn(views.messages.en, item.key), `[i18n] NAV_GROUPS 导航项缺少英文 key: ${item.key}`)
      }
    }

    // 待跟进计数：todos.pending 与 attachments.pending 按 messageId 去重
    check(
      views.countPendingTodoItems({
        todos: { pending: [{ messageId: 'm1' }] },
        attachments: { pending: [{ id: 'a1', messageId: 'm1' }, { id: 'a2', messageId: 'm2' }] },
        counters: { pendingAi: 0 },
      }) === 2,
      '[待跟进计数] 应合并去重邮件待办与附件待办',
    )

    // ---- 日历与 CalDAV 全套 UI 静态渲染 & 纯函数校验 -------------------------
    {
      // 1) zh / en 字典键严格对称
      const zhKeys = Object.keys(views.messages.zh || {}).sort()
      const enKeys = Object.keys(views.messages.en || {}).sort()
      const missingInEn = zhKeys.filter((k) => !Object.hasOwn(views.messages.en, k))
      const missingInZh = enKeys.filter((k) => !Object.hasOwn(views.messages.zh, k))
      check(
        missingInEn.length === 0 && missingInZh.length === 0,
        `[i18n 严格对称] zh/en 字典键必须完全一致，缺 en=${JSON.stringify(missingInEn)} 缺 zh=${JSON.stringify(missingInZh)}`,
      )

      // 2) 纯函数：月网格、RRULE 往返、重叠分栏
      const grid = views.calMonthGridRange(new Date('2026-12-10T00:00:00Z'))
      check(grid && grid.days.length === 42 && grid.days[0].date.getDay() === 1, '[日历工具] 月视图网格应为周一起始的 42 天')
      const builtRrule = views.calBuildRrule({ preset: 'weekdays', endMode: 'count', count: 12 })
      check(builtRrule === 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=12', `[日历工具] RRULE 构造异常: ${builtRrule}`)
      const parsedRrule = views.calParseRrule(builtRrule)
      check(
        parsedRrule.preset === 'weekdays' && parsedRrule.endMode === 'count' && parsedRrule.count === 12,
        `[日历工具] RRULE 解析往返异常: ${JSON.stringify(parsedRrule)}`,
      )
      const laidOut = views.calLayoutDayEvents([
        { id: 'e1', startAt: '2026-12-10T09:00:00Z', endAt: '2026-12-10T10:30:00Z' },
        { id: 'e2', startAt: '2026-12-10T09:30:00Z', endAt: '2026-12-10T11:00:00Z' },
        { id: 'e3', startAt: '2026-12-10T14:00:00Z', endAt: '2026-12-10T15:00:00Z' },
      ])
      check(
        laidOut.length === 3 && laidOut[0].colCount === 2 && laidOut[1].colCount === 2 && laidOut[2].colCount === 1,
        `[日历工具] 重叠日程应分 2 栏、非重叠保持 1 栏，实际 ${JSON.stringify(laidOut)}`,
      )

      const calStatus = {
        ...statusPayload,
        accounts: [{ id: 'acc_1', address: 'me@example.com' }],
        calendar: {
          pendingInvites: 3,
          config: { caldavSyncIntervalMs: 300000, remindersEnabled: true, desktopNotifications: false },
          presets: [
            { id: 'aliyun', name: '阿里邮箱', caldavUrl: 'https://caldav.mxhichina.com/', hint: '授权码' },
            { id: 'qq', name: 'QQ 邮箱', caldavUrl: 'https://dav.qq.com/', hint: '授权码' },
          ],
          sources: [
            { id: 'local_default', name: '本地日历', kind: 'local', color: '#3b82f6', enabled: true, readOnly: false },
            { id: 'src_dav', name: '公司日历', kind: 'caldav', color: '#10b981', enabled: true, readOnly: false, lastSyncAt: '2026-12-10T08:00:00Z' },
          ],
        },
      }
      const todayDate = new Date()
      const todayY = todayDate.getFullYear()
      const todayM = String(todayDate.getMonth() + 1).padStart(2, '0')
      const todayD = String(todayDate.getDate()).padStart(2, '0')
      const sampleEvents = [
        {
          id: 'ev_1',
          sourceId: 'local_default',
          title: 'Q4 架构评审',
          startAt: `${todayY}-${todayM}-${todayD}T02:00:00Z`,
          endAt: `${todayY}-${todayM}-${todayD}T03:00:00Z`,
          color: '#f59e0b',
          location: '3F 会议室',
          meetingUrl: 'https://meeting.example.com/123',
          attendees: [{ email: 'alice@example.com', name: 'Alice', status: 'accepted' }],
          sourceMessageId: 'msg_1',
          rrule: 'FREQ=WEEKLY;COUNT=5',
          hasConflict: true,
          syncState: 'conflict',
        },
        {
          id: 'ev_2',
          sourceId: 'src_dav',
          title: '全天发布会',
          startAt: `${todayY}-${todayM}-${todayD}T00:00:00Z`,
          endAt: `${todayY}-${todayM}-${todayD}T23:59:59Z`,
          allDay: true,
        },
      ]

      // 3) 左侧栏（展开 + 折叠）渲染日历入口与 pendingInvites 角标
      const sidebarExpCal = renderToStaticMarkup(h(views.LeftSidebar, { t, status: calStatus, tab: 'calendar', collapsed: false }))
      check(sidebarExpCal.includes('t:mail.calendar') && sidebarExpCal.includes('>3<'), '[日历侧栏] 展开侧栏应显示日历入口与待处理邀请角标 3')
      const sidebarColCal = renderToStaticMarkup(h(views.LeftSidebar, { t, status: calStatus, tab: 'calendar', collapsed: true }))
      check(sidebarColCal.includes('aria-label="t:mail.calendar"') && sidebarColCal.includes('>3<'), '[日历侧栏] 折叠侧栏应显示日历图标与角标 3')

      // 4) CalendarView 四视图（月/周/日/日程列表）+ 右侧 AI 协作区 + 双层颜色与调色盘入口
      for (const mode of ['month', 'week', 'day', 'agenda']) {
        const html = renderToStaticMarkup(
          h(views.CalendarView, { t, status: calStatus, initialView: mode, initialEvents: sampleEvents }),
        )
        check(html.includes(`data-cal-view="${mode}"`), `[日历视图] 应正常渲染 ${mode} 视图`)
        check(html.includes('data-cal-toolbar="true"') && html.includes('t:mail.calNewEvent'), `[日历视图] ${mode} 视图应包含工具栏与新建按钮`)
        check(html.includes('t:mail.calImportIcs') && html.includes('t:mail.calExportIcs') && html.includes('t:mail.calSync'), `[日历视图] ${mode} 视图应包含导入/导出/同步按钮`)
        check(
          html.includes('data-cal-source-color-btn="local_default"') &&
            html.includes('data-cal-source-color-btn="src_dav"'),
          `[日历视图] ${mode} 视图筛选条应为每个日历渲染调色盘色块按钮`,
        )
        check(
          html.includes('--dm-cal-bg:#3b82f6') &&
            html.includes('--dm-ev-accent:#f59e0b') &&
            html.includes('--dm-cal-bg:#10b981') &&
            html.includes('--dm-ev-accent:#10b981'),
          `[日历视图] ${mode} 视图应将日历底色(--dm-cal-bg)与日程强调竖条(--dm-ev-accent)分离渲染`,
        )
      }

      // 4b) CalendarColorPickerPopover 调色盘浮层与色值工具函数
      check(
        views.calNormalizeHexColor('#F0A', '') === '#ff00aa' &&
          views.calNormalizeHexColor('invalid', '#3b82f6') === '#3b82f6' &&
          views.calPickDistinctSourceColor(calStatus.calendar.sources) === '#ec4899',
        '[日历调色工具] 应正确归一化色值并跳过已用颜色分配区分色',
      )
      const colorPopHtml = renderToStaticMarkup(
        h(views.CalendarColorPickerPopover, {
          t,
          title: '公司日历',
          color: '#10b981',
          anchorRect: { left: 120, bottom: 100 },
          onSelect: () => {},
          onClose: () => {},
        }),
      )
      check(
        colorPopHtml.includes('data-cal-color-popover="true"') &&
          colorPopHtml.includes('data-cal-color-wheel="true"') &&
          colorPopHtml.includes('data-cal-color-hex="true"') &&
          colorPopHtml.includes('data-cal-color-apply="true"') &&
          colorPopHtml.includes('data-cal-color-preview="true"') &&
          colorPopHtml.includes('data-cal-swatch="#ec4899"'),
        '[日历调色盘] 应渲染预设色板、自定义选色器、Hex 输入、应用按钮与实时预览条',
      )

      // 5) CalendarEventEditorModal（新建与重复日程编辑）
      const editorHtml = renderToStaticMarkup(
        h(views.CalendarEventEditorModal, { t, status: calStatus, initial: sampleEvents[0], accountId: 'acc_1' }),
      )
      check(
        editorHtml.includes('data-cal-editor-modal="true"') &&
          editorHtml.includes('Q4 架构评审') &&
          editorHtml.includes('t:mail.calDeleteOccurrence') &&
          editorHtml.includes('t:mail.calDeleteSeries') &&
          editorHtml.includes('t:mail.calSendInviteCheck') &&
          editorHtml.includes('data-cal-accent-default="true"') &&
          editorHtml.includes('data-cal-accent-custom="true"') &&
          editorHtml.includes('data-cal-editor-color-preview="true"') &&
          editorHtml.includes('--dm-cal-bg:#3b82f6') &&
          editorHtml.includes('--dm-ev-accent:#f59e0b'),
        '[日历编辑弹窗] 应渲染标题、重复删除选项、发送会议邀请勾选框及强调竖条实时预览',
      )

      // 6) CalendarEventDetailCard（详情、会议链接、来源邮件、412 冲突解决）
      const detailCalHtml = renderToStaticMarkup(
        h(
          views.MailActionsContext.Provider,
          { value: { openSourceMessage: () => {} } },
          h(views.CalendarEventDetailCard, {
            t,
            event: sampleEvents[0],
            sourceMessage: { id: 'msg_1', subject: '评审议程邮件' },
            sourcesById: { local_default: calStatus.calendar.sources[0] },
            onEdit: () => {},
            onDelete: () => {},
          }),
        ),
      )
      check(
        detailCalHtml.includes('data-cal-detail-card="true"') &&
          detailCalHtml.includes('t:mail.calJoinMeeting') &&
          detailCalHtml.includes('t:mail.calOpenSourceEmail') &&
          detailCalHtml.includes('data-cal-sync-conflict="true"') &&
          detailCalHtml.includes('t:mail.calKeepLocal') &&
          detailCalHtml.includes('t:mail.calKeepRemote') &&
          detailCalHtml.includes('data-cal-detail-accent="#f59e0b"') &&
          detailCalHtml.includes('data-cal-detail-source-color="#3b82f6"'),
        '[日历详情卡] 应渲染加入会议、查看来源邮件、412 冲突解决及强调竖条/日历底色标记',
      )

      // 7) MessageDetail「转为日程」按钮 + MeetingInviteCard
      const msgDetailCal = renderToStaticMarkup(
        h(views.MessageDetail, {
          t,
          message: { id: 'msg_1', subject: '项目启动会', fromAddr: 'pm@example.com', date: '2026-12-10', text: '周四下午两点开会' },
        }),
      )
      check(
        msgDetailCal.includes('data-mail-to-calendar="true"') && msgDetailCal.includes('t:mail.calConvertFromEmail'),
        '[邮件详情] 应渲染「转为日程」快捷按钮',
      )
      const inviteHtml = renderToStaticMarkup(
        h(
          views.MailActionsContext.Provider,
          { value: { openCalendarEvent: () => {} } },
          h(views.MeetingInviteCard, {
            t,
            message: { id: 'msg_1' },
            initialInvites: [
              {
                id: 'inv_1',
                uid: 'u1@example.com',
                method: 'REQUEST',
                title: '客户对齐会',
                startAt: '2026-12-11T06:00:00Z',
                endAt: '2026-12-11T07:00:00Z',
                location: '腾讯会议',
                meetingUrl: 'https://meeting.tencent.com/dm/abc',
                organizerEmail: 'boss@example.com',
                attendees: [{ email: 'me@example.com' }],
                linkedEventId: 'ev_1',
              },
            ],
          }),
        ),
      )
      check(
        inviteHtml.includes('data-mail-invite-card="true"') &&
          inviteHtml.includes('客户对齐会') &&
          inviteHtml.includes('t:mail.calInviteAccept') &&
          inviteHtml.includes('t:mail.calInviteTentative') &&
          inviteHtml.includes('t:mail.calInviteDecline') &&
          inviteHtml.includes('t:mail.calInviteViewInCal'),
        '[会议邀请卡] 应渲染接受/暂定/拒绝与在日历中查看按钮',
      )

      // 8) 设置页「日历与同步」分类（含四源日历导入向导与全远端源同步按钮）
      const settingsCalHtml = renderToStaticMarkup(
        h(views.SettingsView, { t, status: calStatus, initialCategory: 'calendar' }),
      )
      check(
        settingsCalHtml.includes('t:mail.settingsCatCalendar') &&
          settingsCalHtml.includes('data-cal-settings-prefs="true"') &&
          settingsCalHtml.includes('data-cal-settings-sources="true"') &&
          settingsCalHtml.includes('data-cal-source-color-btn="local_default"') &&
          settingsCalHtml.includes('data-cal-source-color-btn="src_dav"') &&
          settingsCalHtml.includes('data-cal-add-tabs="true"') &&
          settingsCalHtml.includes('data-cal-add-tab="google"') &&
          settingsCalHtml.includes('data-cal-add-tab="graph"') &&
          settingsCalHtml.includes('data-cal-add-tab="ics_url"') &&
          settingsCalHtml.includes('阿里邮箱') &&
          settingsCalHtml.includes('QQ 邮箱') &&
          settingsCalHtml.includes('t:mail.calSettingsReuseAccount'),
        '[日历设置] 应渲染提醒偏好、日历源列表（含调色盘入口）、四源添加页签与 CalDAV 预设',
      )

      // 8b) Google / Exchange / .ics 三种新日历源设置页签与徽标、只读日程详情保护
      const multiCalStatus = {
        ...calStatus,
        accounts: [
          { id: 'acc_g', address: 'alice@gmail.com', provider: 'gmail', authType: 'oauth2', protocol: 'imap' },
          { id: 'acc_m', address: 'bob@contoso.com', provider: 'microsoft', authType: 'oauth2', protocol: 'graph' },
        ],
        calendar: {
          ...calStatus.calendar,
          sources: [
            ...calStatus.calendar.sources,
            { id: 'src_g', name: 'Alice Gmail', kind: 'google', color: '#4285f4', enabled: true, readOnly: false },
            { id: 'src_ms', name: 'Exchange 日历', kind: 'graph', color: '#0078d4', enabled: true, readOnly: false },
            { id: 'src_ics', name: '节假日订阅', kind: 'ics_url', color: '#ec4899', enabled: true, readOnly: true },
          ],
        },
      }
      const googleTabHtml = renderToStaticMarkup(
        h(views.CalendarSettingsSection, { t, status: multiCalStatus, initialAddKind: 'google' }),
      )
      check(
        googleTabHtml.includes('data-cal-add-panel="google"') &&
          googleTabHtml.includes('alice@gmail.com') &&
          googleTabHtml.includes('t:mail.calSettingsDiscoverGoogle') &&
          googleTabHtml.includes('data-cal-source-kind-badge="google"') &&
          googleTabHtml.includes('data-cal-source-kind-badge="graph"') &&
          googleTabHtml.includes('data-cal-source-kind-badge="ics_url"') &&
          googleTabHtml.includes('data-cal-sync-source="src_g"') &&
          googleTabHtml.includes('data-cal-sync-source="src_ms"') &&
          googleTabHtml.includes('data-cal-sync-source="src_ics"'),
        '[日历设置] Google 页签应展示已授权 Gmail 账户，且所有远端日历源均显示正确徽标与同步按钮',
      )
      const googleEmptyHtml = renderToStaticMarkup(
        h(views.CalendarSettingsSection, { t, status: calStatus, initialAddKind: 'google' }),
      )
      check(
        googleEmptyHtml.includes('t:mail.calSettingsNoGoogleOAuth') &&
          googleEmptyHtml.includes('t:mail.calSettingsSwitchToIcs'),
        '[日历设置] 未绑定 Google OAuth 账户时应引导切换至 .ics 订阅链接',
      )
      const graphTabHtml = renderToStaticMarkup(
        h(views.CalendarSettingsSection, { t, status: multiCalStatus, initialAddKind: 'graph' }),
      )
      check(
        graphTabHtml.includes('data-cal-add-panel="graph"') &&
          graphTabHtml.includes('bob@contoso.com') &&
          graphTabHtml.includes('t:mail.calSettingsDiscoverGraph'),
        '[日历设置] Microsoft 365 / Exchange 页签应展示已授权 Graph 账户与发现按钮',
      )
      const icsTabHtml = renderToStaticMarkup(
        h(views.CalendarSettingsSection, { t, status: multiCalStatus, initialAddKind: 'ics_url' }),
      )
      check(
        icsTabHtml.includes('data-cal-add-panel="ics_url"') &&
          icsTabHtml.includes('t:mail.calSettingsProbeIcs') &&
          icsTabHtml.includes('t:mail.calSettingsSubscribeDirect'),
        '[日历设置] .ics 订阅页签应展示测试预览与直接订阅按钮',
      )
      const roDetailHtml = renderToStaticMarkup(
        h(
          views.MailActionsContext.Provider,
          { value: { openSourceMessage: () => {} } },
          h(views.CalendarEventDetailCard, {
            t,
            event: { ...sampleEvents[1], sourceId: 'src_ics' },
            sourcesById: { src_ics: multiCalStatus.calendar.sources[4] },
            onEdit: () => {},
            onDelete: () => {},
          }),
        ),
      )
      check(
        roDetailHtml.includes('data-cal-detail-readonly="true"') &&
          roDetailHtml.includes('t:mail.calExportEvent') &&
          !roDetailHtml.includes('t:mail.calEditEvent') &&
          !roDetailHtml.includes('t:mail.calDeleteEvent'),
        '[日历详情卡] 只读日历日程应显示只读徽标并隐藏编辑与删除按钮',
      )

      // 9) CalendarReminderToast 浮窗
      const reminderHtml = renderToStaticMarkup(
        h(views.CalendarReminderToast, {
          t,
          reminders: [
            {
              eventId: 'ev_1',
              title: '产品周会',
              startAt: '2026-12-10T02:00:00Z',
              endAt: '2026-12-10T03:00:00Z',
              location: 'Zoom',
              meetingUrl: 'https://zoom.us/j/123',
              minutesUntilStart: 10,
            },
          ],
          onSnooze: () => {},
          onView: () => {},
          onDismiss: () => {},
        }),
      )
      check(
        reminderHtml.includes('data-cal-reminder-stack="true"') &&
          reminderHtml.includes('产品周会') &&
          reminderHtml.includes('t:mail.calReminderSnooze5') &&
          reminderHtml.includes('t:mail.calJoinMeeting'),
        '[日程提醒浮窗] 应渲染会议标题、稍后 5 分钟与加入会议按钮',
      )
    }
  } finally {
    console.error = originalError
  }

  const reactWarnings = warnings.filter((line) => /Warning:|validateDOMNesting|Each child/i.test(line))
  if (reactWarnings.length > 0) {
    failures.push(`React 告警 ${reactWarnings.length} 条: ${reactWarnings[0].slice(0, 200)}`)
  }
}

async function runInlineAgentPass() {
  const { module: realModule } = loadClient((name) => {
    if (name === 'react') return React
    throw new Error(`未预期的外部模块: ${name}`)
  })
  const views = realModule.__test

  // 1) extractInlineSessionState：按真实 DSH 0.2.3 SessionEventWindow / SessionEventLikeEntry 结构解析
  const parsed = views.extractInlineSessionState(
    {
      entries: [
        { event: { seq: 1, type: 'user/message', time: 100, data: { message: { content: [{ type: 'text', text: '总结这封邮件' }] } } } },
        { event: { seq: 2, type: 'tool/call', time: 110, data: { callId: 'c1', name: 'mail_triage_context' } } },
        { event: { seq: 3, type: 'tool/result', time: 120, data: { message: { toolCallId: 'c1', isError: false } } } },
        { event: { seq: 4, type: 'assistant/message', time: 130, data: { message: { content: [{ type: 'text', text: '要点：1. 合同周五截止。' }] } } } },
        { event: { seq: 5, type: 'user/message', time: 200, data: { message: { content: '帮我起草回复' } } } },
        { event: { seq: 6, type: 'tool/call', time: 210, data: { callId: 'c2', name: 'mail_draft_create' } } },
        { event: { seq: 7, type: 'tool/result', time: 220, data: { message: { toolCallId: 'c2', isError: true } } } },
        { event: { seq: 8, type: 'assistant/live-chunk', time: 230, data: { attemptId: 'a1', chunk: { type: 'text-delta', delta: '正在起草' } } } },
        { event: { seq: 9, type: 'assistant/live-chunk', time: 235, data: { attemptId: 'a1', chunk: { type: 'text-delta', delta: '回复草稿…' } } } },
      ],
    },
    {
      running: true,
      openState: 'open',
      pendingSubmissions: [{ requestId: 'req1', text: '请顺带抄送王总', time: 240 }],
      promptError: { error: { message: 'network blip' } },
    },
  )
  check(parsed.items.length === 4, `[内联会话] 应解析出 4 条消息（含 pendingSubmission），实际 ${parsed.items.length}`)
  check(parsed.items[0] && parsed.items[0].role === 'user' && parsed.items[0].text === '总结这封邮件', '[内联会话] 第 1 条应为用户消息')
  check(
    parsed.items[1] &&
      parsed.items[1].role === 'assistant' &&
      parsed.items[1].tools.length === 1 &&
      parsed.items[1].tools[0].name === 'mail_triage_context' &&
      parsed.items[1].tools[0].done === true &&
      parsed.items[1].tools[0].isError === false,
    '[内联会话] 助手消息应关联已完成的工具调用',
  )
  check(parsed.items[3] && parsed.items[3].pending === true && parsed.items[3].text === '请顺带抄送王总', '[内联会话] 应保留乐观回显的 pendingSubmission')
  check(parsed.activeTools.length === 1 && parsed.activeTools[0].isError === true, '[内联会话] 应记录进行中轮次的工具错误状态')
  check(parsed.liveText === '正在起草回复草稿…', `[内联会话] 应拼接同 attemptId 的流式文本，实际 ${parsed.liveText}`)
  check(parsed.running === true && parsed.promptError === 'network blip', '[内联会话] 应透传 running 与 promptError')

  // 2) createHostActions：验证复用旧会话时不再丢弃 prompt、内联发送不跳走、模型目录/切换与 retainSession 实时流式推送与清理
  const prevFetch = globalThis.fetch
  const callOrder = []
  const prompted = []
  const selectedModels = []
  const openedSessions = []
  const retainedArgs = []
  let stoppedCount = 0
  let releasedCount = 0
  const eventListeners = new Set()
  const sessionListeners = new Set()
  const modelListeners = new Set()
  const remoteListeners = new Map()
  let currentEvents = { entries: [] }
  let currentSnap = { running: false, openState: 'open', pendingSubmissions: [] }
  let currentModelSnap = { next: { provider: 'deepseek', model: 'deepseek-chat' } }

  const mockBinding = {
    session: {
      prompt: async (parts, mode) => {
        callOrder.push('prompt')
        prompted.push({ parts, mode })
      },
      rename: async () => {},
      stop: async () => {
        stoppedCount += 1
      },
      getSnapshot: () => currentSnap,
      subscribe: (fn) => {
        sessionListeners.add(fn)
        return () => sessionListeners.delete(fn)
      },
      projections: {
        faceOf: (name) =>
          name === 'modelSelection'
            ? {
                getSnapshot: () => currentModelSnap,
                subscribe: (fn) => {
                  modelListeners.add(fn)
                  return () => modelListeners.delete(fn)
                },
              }
            : null,
      },
    },
    eventSource: {
      getSnapshot: () => currentEvents,
      subscribe: (fn) => {
        eventListeners.add(fn)
        return () => eventListeners.delete(fn)
      },
    },
  }

  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/sessions/lookup')) {
      return { ok: true, json: async () => ({ ok: true, value: { sessionId: 'sess_bound_1' } }) }
    }
    if (u.includes('/attachments')) {
      return { ok: true, json: async () => ({ ok: true, value: { attachments: [] } }) }
    }
    if (u.includes('/config/workspace')) {
      return { ok: true, json: async () => ({ ok: true, value: { workspaceId: 'ws_1', path: '/tmp/ws' } }) }
    }
    return { ok: true, json: async () => ({ ok: true, value: {} }) }
  }

  try {
    const sessionsService = {
      list: { getSnapshot: () => ({ byId: { sess_bound_1: { id: 'sess_bound_1' } } }) },
      create: async () => 'sess_new_1',
      using: async (id, opts, fn) => fn({ sessionId: id, binding: mockBinding }),
      retain: (id, opts) => {
        retainedArgs.push({ id, opts })
        return {
          sessionId: id,
          binding: mockBinding,
          ready: Promise.resolve(mockBinding),
          release: () => {
            releasedCount += 1
          },
        }
      },
    }
    const uiWorkspaceService = {
      openSession: (id) => openedSessions.push(id),
    }
    const remoteService = {
      session: {
        modelCatalog: async () => ({
          ok: true,
          value: {
            default: { provider: 'deepseek', model: 'deepseek-chat' },
            routableProviders: ['deepseek'],
            groups: [
              {
                id: 'deepseek',
                name: 'DeepSeek',
                models: [
                  { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
                ],
              },
            ],
            failures: [],
          },
        }),
        selectModel: async (req) => {
          callOrder.push('selectModel')
          selectedModels.push(req)
          currentModelSnap = {
            next: {
              provider: req.provider,
              model: req.model,
              ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
            },
          }
          return { ok: true, value: { selected: currentModelSnap.next } }
        },
      },
      $on: (event, fn) => {
        if (!remoteListeners.has(event)) remoteListeners.set(event, new Set())
        remoteListeners.get(event).add(fn)
        return () => remoteListeners.get(event).delete(fn)
      },
    }
    const services = { sessions: sessionsService, uiWorkspace: uiWorkspaceService, remote: remoteService }
    const ctx = { get: (k) => services[k] }
    const actions = views.createHostActions(ctx)

    check(actions.canInlineChat === true, '[HostActions] 支持 sessions.retain 时 canInlineChat 应为 true')
    check(actions.canSelectModel === true, '[HostActions] 支持 remote.session.modelCatalog 时 canSelectModel 应为 true')

    // 2.0) loadModelCatalog + subscribeModelCatalog
    const catRes = await actions.loadModelCatalog()
    check(
      catRes.ok === true && catRes.catalog && catRes.catalog.groups.length === 1 && catRes.catalog.default.model === 'deepseek-chat',
      '[HostActions] loadModelCatalog 应解包 remote.session.modelCatalog() 的 Result',
    )
    let catalogUpdateCount = 0
    const offCatalog = actions.subscribeModelCatalog(() => {
      catalogUpdateCount += 1
    })
    for (const fn of remoteListeners.get('llm/models-updated') || []) fn()
    check(catalogUpdateCount === 1, '[HostActions] subscribeModelCatalog 应响应 llm/models-updated 事件')
    offCatalog()
    check((remoteListeners.get('llm/models-updated') || new Set()).size === 0, '[HostActions] 取消订阅后应移除 remote.$on 监听')

    // 2a) 回归测试：复用已绑定联系人会话调用 openAgentSession 时，必须把新 prompt 派发进去
    const openRes = await actions.openAgentSession({
      prompt: '请跟进这份新合同',
      email: 'alice@example.com',
      accountId: 'acc_1',
      messageId: 'msg_9',
    })
    check(openRes.ok === true && openRes.sessionId === 'sess_bound_1' && openRes.reused === true, '[HostActions] 应复用已绑定会话')
    check(
      prompted.length === 1 && prompted[0].parts[0].text === '请跟进这份新合同' && prompted[0].mode === 'queue',
      '[HostActions] 复用旧会话时不得丢弃新 prompt（回归校验）',
    )
    check(openedSessions.length === 1 && openedSessions[0] === 'sess_bound_1', '[HostActions] openAgentSession 应打开完整会话')

    // 2b) sendInlineAgentMessage 带指定模型：应先调用 remote.session.selectModel 再调用 binding.session.prompt
    callOrder.length = 0
    const inlineRes = await actions.sendInlineAgentMessage({
      prompt: '语气再正式一点',
      email: 'alice@example.com',
      accountId: 'acc_1',
      model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    })
    check(inlineRes.ok === true && inlineRes.sessionId === 'sess_bound_1', '[HostActions] sendInlineAgentMessage 应返回 sessionId')
    check(
      selectedModels.length === 1 &&
        selectedModels[0].sessionId === 'sess_bound_1' &&
        selectedModels[0].provider === 'deepseek' &&
        selectedModels[0].model === 'deepseek-reasoner' &&
        selectedModels[0].reasoningEffort === 'high',
      '[HostActions] sendInlineAgentMessage 带 model 时应调用 remote.session.selectModel',
    )
    check(
      callOrder[0] === 'selectModel' && callOrder[1] === 'prompt',
      `[HostActions] 必须先切换模型再发送 prompt，实际顺序 ${callOrder.join(' -> ')}`,
    )
    check(prompted.length === 2 && prompted[1].parts[0].text === '语气再正式一点', '[HostActions] sendInlineAgentMessage 应派发 prompt')
    check(openedSessions.length === 1, '[HostActions] 支持内联订阅时不应触发 uiWorkspace.openSession 跳转')

    // 2b-2) 直接调用 selectSessionModel 切换已有会话模型
    const switchRes = await actions.selectSessionModel('sess_bound_1', { provider: 'deepseek', model: 'deepseek-chat' })
    check(switchRes.ok === true && selectedModels.length === 2 && selectedModels[1].model === 'deepseek-chat', '[HostActions] selectSessionModel 应直接切换会话模型')

    // 2c) lookupContactSession：存活返回 ID，不存在返回空串
    const foundId = await actions.lookupContactSession('alice@example.com', 'acc_1')
    check(foundId === 'sess_bound_1', '[HostActions] lookupContactSession 应返回存活的绑定会话 ID')

    // 2d) retainSession：实时订阅、流式推送、modelSelection 投影推送、stop、release 清理
    const received = []
    const handle = actions.retainSession('sess_bound_1', (st) => received.push(st))
    check(retainedArgs.length === 1 && retainedArgs[0].opts.connection === true, '[HostActions] retainSession 必须带 connection: true')
    check(
      received.length === 1 && received[0].currentModel && received[0].currentModel.model === 'deepseek-chat',
      '[HostActions] retainSession 挂载后应立即推送初始状态与当前模型投影',
    )

    currentEvents = {
      entries: [{ event: { seq: 1, type: 'assistant/live-chunk', data: { attemptId: 'x', chunk: { type: 'text-delta', delta: '实时流式回复' } } } }],
    }
    currentSnap = { running: true, openState: 'open', pendingSubmissions: [] }
    for (const fn of eventListeners) fn()
    check(
      received.length === 2 && received[1].liveText === '实时流式回复' && received[1].running === true,
      '[HostActions] eventSource 更新时应实时推送给 UI',
    )

    currentModelSnap = { next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' } }
    for (const fn of modelListeners) fn()
    check(
      received.length === 3 &&
        received[2].currentModel &&
        received[2].currentModel.model === 'deepseek-reasoner' &&
        received[2].currentModel.reasoningEffort === 'medium',
      '[HostActions] modelSelection 投影更新时应实时推送 currentModel 给 UI',
    )

    handle.stop()
    check(stoppedCount === 1, '[HostActions] handle.stop() 应转发到 binding.session.stop()')

    handle.release()
    check(
      releasedCount === 1 && eventListeners.size === 0 && sessionListeners.size === 0 && modelListeners.size === 0,
      '[HostActions] release() 应释放全部订阅（含 modelSelection）与引用',
    )

    // 2e) 旧版宿主降级：无 sessions.retain / 无 remote 时自动降级不抛错
    const legacyOpened = []
    const legacyActions = views.createHostActions({
      get: (k) =>
        k === 'sessions'
          ? { ...sessionsService, retain: undefined }
          : k === 'uiWorkspace'
            ? { openSession: (id) => legacyOpened.push(id) }
            : undefined,
    })
    check(legacyActions.canInlineChat === false, '[HostActions] 无 retain 时 canInlineChat 应为 false')
    check(legacyActions.canSelectModel === false, '[HostActions] 无 remote.session 时 canSelectModel 应为 false')
    const legacyCat = await legacyActions.loadModelCatalog()
    check(legacyCat.ok === false && legacyCat.unavailable === true, '[HostActions] 无 remote.session 时 loadModelCatalog 应优雅降级为 unavailable')
    await legacyActions.sendInlineAgentMessage({ prompt: '旧宿主提问', email: 'alice@example.com', accountId: 'acc_1' })
    check(legacyOpened.length === 1 && legacyOpened[0] === 'sess_bound_1', '[HostActions] 无 retain 时应降级跳转到完整会话')

    // 2f) DSH v0.2.3-alpha.4 回归：Cordis remote 代理读 .session/.models 抛 "without inject" 时，
    // 必须走 ctx.get('remote.models').catalog() 与 ctx.get('remote.session').selectModel() 且零报错
    const alpha4Selected = []
    const throwingRemoteProxy = new Proxy(
      {
        $on: (event, fn) => {
          if (!remoteListeners.has(event)) remoteListeners.set(event, new Set())
          remoteListeners.get(event).add(fn)
          return () => remoteListeners.get(event).delete(fn)
        },
      },
      {
        get(target, prop) {
          if (prop === 'session' || prop === 'models') {
            throw new Error(`cannot get property "remote.${String(prop)}" without inject`)
          }
          return target[prop]
        },
      },
    )
    const alpha4Services = {
      sessions: {
        ...sessionsService,
        // 首包到达前 phase='pending' 且 byId={}，绝不能把已绑定会话误判为已销毁
        list: { getSnapshot: () => ({ phase: 'pending', ids: [], byId: {} }) },
      },
      remote: throwingRemoteProxy,
      'remote.models': {
        catalog: async () => ({
          ok: true,
          value: {
            default: { provider: 'deepseek', model: 'deepseek-chat' },
            routableProviders: ['deepseek'],
            groups: [
              {
                id: 'deepseek',
                name: 'DeepSeek',
                models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
              },
            ],
            failures: [],
          },
        }),
      },
      'remote.session': {
        selectModel: async (req) => {
          alpha4Selected.push(req)
          return { ok: true, value: { selected: { provider: req.provider, model: req.model } } }
        },
      },
    }
    const alpha4Actions = views.createHostActions({ get: (k) => alpha4Services[k] })
    check(alpha4Actions.canSelectModel === true, '[DSH alpha.4] ctx.get("remote.models").catalog 存在时 canSelectModel 应为 true')
    const alpha4Cat = await alpha4Actions.loadModelCatalog()
    check(
      alpha4Cat.ok === true && alpha4Cat.catalog && alpha4Cat.catalog.groups[0].models[0].id === 'deepseek-chat',
      `[DSH alpha.4] loadModelCatalog 应调用 remote.models.catalog() 且不触发 without inject 错误，实际 ${JSON.stringify(alpha4Cat)}`,
    )
    const alpha4Switch = await alpha4Actions.selectSessionModel('sess_bound_1', { provider: 'deepseek', model: 'deepseek-chat' })
    check(
      alpha4Switch.ok === true && alpha4Selected.length === 1,
      '[DSH alpha.4] selectSessionModel 应通过 ctx.get("remote.session") 调用且不抛 without inject',
    )
    const pendingFound = await alpha4Actions.lookupContactSession('alice@example.com', 'acc_1')
    check(pendingFound === 'sess_bound_1', '[DSH alpha.4] sessions.list phase=pending 时不得丢弃已绑定的会话 ID')

    // 2g) 切换邮件再切回原邮件：keepWarm 留存热会话 + rememberSession/getCachedSessionState 0ms 恢复原对话
    const prevRetains = retainedArgs.length
    const prevReleases = releasedCount
    const warm1 = []
    const warmHandle1 = actions.retainSession('sess_bound_1', (st) => warm1.push(st), { keepWarm: true })
    check(retainedArgs.length === prevRetains + 1, '[热会话] 首次 keepWarm 应调用 sessions.retain')
    currentEvents = {
      entries: [
        { event: { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '帮我分析这封邮件' }] } } },
        { event: { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '这是分析结论。' }] } } } },
      ],
    }
    currentSnap = { running: false, openState: 'open', pendingSubmissions: [] }
    for (const fn of eventListeners) fn()
    actions.rememberSession({ messageKey: 'msg_a', email: 'alice@example.com', accountId: 'acc_1', sessionId: 'sess_bound_1', sent: true })

    // 切离邮件 A：release() 仅摘除当前组件监听，保留底层热连接与缓存状态
    warmHandle1.release()
    check(releasedCount === prevReleases, '[热会话] keepWarm 切离邮件时不应立刻销毁 DSH session retain')
    check(actions.getRememberedSession({ messageKey: 'msg_a', email: 'alice@example.com', accountId: 'acc_1' }) === 'sess_bound_1', '[热会话] 切回原邮件应同步命中本地会话记忆')
    check(actions.hasSentMessageContext('sess_bound_1', 'msg_a') === true, '[热会话] 切回原邮件应记住已发过首轮上下文以便直接续聊')
    const cachedA = actions.getCachedSessionState('sess_bound_1')
    check(cachedA && cachedA.items.length === 2 && cachedA.items[1].text === '这是分析结论。', '[热会话] 切回原邮件应立刻命中完整历史对话缓存')

    // 切回邮件 A：再次 retainSession 复用现有热会话，0ms 同步回显历史，无需二次 retain
    const warm2 = []
    const warmHandle2 = actions.retainSession('sess_bound_1', (st) => warm2.push(st), { keepWarm: true })
    check(retainedArgs.length === prevRetains + 1, '[热会话] 切回原邮件应复用热池连接，不重复调用 sessions.retain')
    check(warm2.length === 1 && warm2[0].items.length === 2, '[热会话] 切回原邮件应立即收到完整历史消息')
    warmHandle2.release()

    // 渲染验证：1) 未开始对话前（sessionId=""）且默认模型为"跟随 DSH 全局默认"时，仍渲染模型切换下拉框；
    // 2) 切回已聊过的邮件时，AgentMailComposer 首帧直接渲染历史对话（无空白闪回）
    const h = React.createElement
    const t = (key) => `t:mail.${key}`
    const preChatComposer = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        { value: alpha4Actions },
        h(
          views.ModelCatalogContext.Provider,
          {
            value: {
              catalog: alpha4Cat.catalog,
              loading: false,
              error: '',
              unavailable: false,
              defaultModel: { provider: '', model: '', reasoningEffort: '' },
              reload: async () => {},
            },
          },
          h(views.AgentMailComposer, {
            t,
            message: { id: 'msg_brand_new', subject: '新邮件', fromAddr: 'new@example.com', date: '2026-12-07' },
          }),
        ),
      ),
    )
    check(preChatComposer.includes('data-mail-agent-model-select="true"'), '[未对话前模型切换] 未开始对话时也必须显示模型切换下拉框')
    check(
      preChatComposer.includes('data-mail-agent-bubbles="true"') &&
        preChatComposer.includes('t:mail.agentChipDraftReply') &&
        preChatComposer.indexOf('data-mail-agent-bubbles="true"') < preChatComposer.indexOf('data-mail-agent-input-bar="true"'),
      '[AI 输入栏] 首次发送消息前快捷建议应作为悬浮泡泡浮在输入栏上方',
    )
    check(
      preChatComposer.includes('data-mail-agent-input-bar="true"') &&
        preChatComposer.indexOf('data-mail-agent-input-bar="true"') < preChatComposer.indexOf('data-mail-agent-model-select="true"') &&
        preChatComposer.indexOf('<textarea') < preChatComposer.indexOf('data-mail-agent-model-select="true"'),
      '[AI 输入栏] 模型选择应位于下方一体式输入栏内部（输入框下方工具行）',
    )

    const preChatWithReasoning = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        { value: alpha4Actions },
        h(
          views.ModelCatalogContext.Provider,
          {
            value: {
              catalog: {
                default: { provider: 'deepseek', model: 'deepseek-reasoner' },
                routableProviders: ['deepseek'],
                groups: [
                  {
                    id: 'deepseek',
                    name: 'DeepSeek',
                    models: [
                      {
                        id: 'deepseek-reasoner',
                        name: 'DeepSeek Reasoner',
                        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
                      },
                    ],
                  },
                ],
                failures: [],
              },
              loading: false,
              error: '',
              unavailable: false,
              defaultModel: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
              reload: async () => {},
            },
          },
          h(views.AgentMailComposer, {
            t,
            message: { id: 'msg_brand_new_r', subject: '新邮件', fromAddr: 'new@example.com', date: '2026-12-07' },
          }),
        ),
      ),
    )
    check(
      preChatWithReasoning.indexOf('data-mail-agent-input-bar="true"') < preChatWithReasoning.indexOf('data-mail-agent-reasoning-select="true"') &&
        preChatWithReasoning.indexOf('<textarea') < preChatWithReasoning.indexOf('data-mail-agent-reasoning-select="true"'),
      '[AI 输入栏] 推理深度（effort）选择应与模型选择一起位于下方输入栏内部',
    )

    const restoredComposer = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        { value: actions },
        h(views.AgentMailComposer, {
          t,
          message: { id: 'msg_a', accountId: 'acc_1', subject: '原邮件', fromAddr: 'Alice <alice@example.com>', date: '2026-12-07' },
        }),
      ),
    )
    check(
      restoredComposer.includes('帮我分析这封邮件') && restoredComposer.includes('这是分析结论。') && restoredComposer.includes('t:mail.agentInlineLive'),
      '[热会话恢复] 切回原邮件后首帧应直接恢复历史对话与实时会话态',
    )
    check(
      !restoredComposer.includes('data-mail-agent-bubbles="true"'),
      '[AI 输入栏] 发出第一条消息后快捷建议悬浮泡泡应自动消失',
    )

    // 插件卸载 dispose() 时彻底释放全部热池会话与监听
    actions.dispose()
    check(releasedCount === prevReleases + 1 && eventListeners.size === 0, '[热会话] dispose() 应释放全部热池引用与监听')
  } finally {
    globalThis.fetch = prevFetch
  }
}

async function runNativeConversationPass() {
  const { module: mod } = loadClient((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require(${name})`)
  })
  const h = React.createElement
  const views = mod.__test

  // 1) 验证 apply(ctx) 在 sessions + uiSession + uiConversation 就绪时注册原生嵌入式槽位，且 main 声明 root 级子槽位
  const registeredSlots = []
  const registeredInjects = []
  let nativeScopeDisposed = false
  const mockApplyCtx = {
    locale: { bind: () => (k) => `t:${k}`, register: () => () => {} },
    effect: () => () => {},
    get: () => undefined,
    slots: {
      inject: (name, fn) => {
        registeredInjects.push(name)
        const d = fn()
        return typeof d === 'function' ? d : () => {}
      },
      register: (opts, Comp) => {
        registeredSlots.push({ opts, Comp })
        return () => {}
      },
    },
    inject: (deps, cb) => {
      if (Array.isArray(deps) && deps.includes('uiConversation') && typeof cb === 'function') {
        cb({
          slots: mockApplyCtx.slots,
          get: () => undefined,
          effect: (fn) => {
            const cleanup = fn()
            return () => {
              nativeScopeDisposed = true
              if (typeof cleanup === 'function') cleanup()
            }
          },
        })
      }
    },
  }
  mod.apply(mockApplyCtx)
  const mainSlot = registeredSlots.find((s) => s.opts && s.opts.name === 'main')
  const hostSlot = registeredSlots.find((s) => s.opts && s.opts.name === 'mail.agent.host')
  const convSlot = registeredSlots.find((s) => s.opts && s.opts.name === 'mail.agent.conversation')
  const dockSlot = registeredSlots.find((s) => s.opts && s.opts.name === 'conversation.input.dock')
  check(
    mainSlot && mainSlot.opts.children && mainSlot.opts.children['mail.agent.host']?.scope === 'root',
    '[原生嵌入] main 面板应声明 root 作用域子槽位 mail.agent.host（兼容无 uiSession 的旧版宿主）',
  )
  check(
    hostSlot && hostSlot.opts.children && hostSlot.opts.children['mail.agent.conversation']?.scope === 'session',
    '[原生嵌入] mail.agent.host 应声明 session 作用域子槽位 mail.agent.conversation 以获取 SessionProvider',
  )
  check(Boolean(convSlot), '[原生嵌入] 应注册 mail.agent.conversation 槽位组件')
  check(
    Boolean(dockSlot && dockSlot.opts.id === 'dsh-mail-suggestions'),
    '[原生嵌入] 应在 DSH 原生 conversation.input.dock 注册悬浮建议泡泡（id=dsh-mail-suggestions）',
  )
  check(!nativeScopeDisposed, '[原生嵌入] 活跃期内不应提前释放原生作用域')

  // 2) 单一可复用隐藏空白槽位 + 晋升绑定生命周期验证
  let createCalls = 0
  const activeRetains = new Map()
  const retainRecords = []
  const renamedTitles = []
  const selectedModels = []
  const syncedContexts = []
  const boundContacts = []
  const sentPrompts = []
  const sessionBlankFlags = new Map()

  const makeRef = (sid, source, facets) => {
    let released = false
    activeRetains.set(sid, (activeRetains.get(sid) || 0) + 1)
    retainRecords.push({ sid, source, facets })
    const binding = {
      session: {
        getSnapshot: () => ({
          blank: sessionBlankFlags.get(sid) !== false,
          promptAttempted: sessionBlankFlags.get(sid) === false,
          running: false,
          removed: false,
          openState: 'open',
        }),
        subscribe: () => () => {},
        rename: async (title) => {
          renamedTitles.push({ sid, title })
        },
        prompt: async (parts) => {
          sessionBlankFlags.set(sid, false)
          sentPrompts.push({ sid, parts })
        },
      },
      eventSource: {
        getSnapshot: () => ({ events: [] }),
        subscribe: () => () => {},
      },
    }
    return {
      sessionId: sid,
      binding,
      ready: Promise.resolve(binding),
      release() {
        if (released) return
        released = true
        activeRetains.set(sid, Math.max(0, (activeRetains.get(sid) || 1) - 1))
      },
    }
  }

  const fakeSessions = {
    list: {
      getSnapshot: () => {
        const byId = {}
        for (const [sid, isBlank] of sessionBlankFlags.entries()) {
          byId[sid] = { id: sid, blank: isBlank }
        }
        return { phase: 'ready', byId }
      },
    },
    create: async () => {
      createCalls += 1
      const sid = `sess_blank_${createCalls}`
      sessionBlankFlags.set(sid, true)
      return sid
    },
    retain: (sid, opts) => makeRef(sid, opts && opts.source, opts && opts.facets),
    using: async (sid, opts, fn) => {
      const r = makeRef(sid, opts && opts.source, opts && opts.facets)
      try {
        return await fn(r)
      } finally {
        r.release()
      }
    },
  }

  const dockStore = views.createMailDockStore()
  const nativeCtx = {
    get(key) {
      if (key === 'sessions') return fakeSessions
      if (key === 'remote.session') {
        return {
          selectModel: async (payload) => {
            selectedModels.push(payload)
            return { ok: true, value: { selected: payload } }
          },
        }
      }
      return undefined
    },
  }

  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const path = String(url)
    const body = init && init.body ? JSON.parse(String(init.body)) : {}
    if (path.endsWith('/config/workspace')) {
      return { ok: true, json: async () => ({ ok: true, value: { workspaceId: 'ws_mail', path: '/mail' } }) }
    }
    if (path.endsWith('/sessions/context')) {
      syncedContexts.push(body)
      return { ok: true, json: async () => ({ ok: true, value: { sessionId: body.sessionId, active: true } }) }
    }
    if (path.endsWith('/sessions/bind')) {
      boundContacts.push(body)
      return { ok: true, json: async () => ({ ok: true, value: { ok: true } }) }
    }
    if (path.endsWith('/attachments')) {
      return { ok: true, json: async () => ({ ok: true, value: { attachments: [] } }) }
    }
    return { ok: true, json: async () => ({ ok: true, value: {} }) }
  }

  try {
    const actions = views.createHostActions(nativeCtx, views.createBadgeStore(), dockStore)
    check(actions.canNativeConversation === false, '[原生嵌入] nativeReady 未就绪前 canNativeConversation 应为 false（安全降级）')
    actions.markNativeReady(true)
    check(actions.canNativeConversation === true, '[原生嵌入] nativeReady 就绪且 sessions 完整时 canNativeConversation 应为 true')

    // 首次获取空白槽位：创建 1 次，source 为 dsh-mail-blank（非 mainView），含 conversation facet，并预选默认模型
    const blank1 = await actions.acquireBlankSession({ provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
    check(blank1 && blank1.sessionId === 'sess_blank_1' && createCalls === 1, '[空白槽位] 首次获取应创建 1 个空白槽位')
    check(
      retainRecords[0] &&
        retainRecords[0].source === 'dsh-mail-blank' &&
        retainRecords[0].facets &&
        retainRecords[0].facets.conversation === true,
      '[空白槽位] 留存 source 必须为非 mainView（dsh-mail-blank）且携带 conversation facet，确保不在左侧边栏显示',
    )
    check(
      selectedModels.length === 1 && selectedModels[0].sessionId === 'sess_blank_1' && selectedModels[0].reasoningEffort === 'high',
      '[空白槽位] 应为新建空白槽位预选插件默认模型与推理深度',
    )

    // 切到另一封未对话邮件：直接复用同一个空白槽位，不新建 Session！
    const blankReuse = await actions.acquireBlankSession({ provider: 'deepseek', model: 'deepseek-reasoner' })
    check(
      blankReuse && blankReuse.sessionId === 'sess_blank_1' && createCalls === 1,
      `[空白槽位] 切换未对话邮件应复用同一空白槽位，期望 createCalls=1，实际 ${createCalls}`,
    )

    // 同步当前邮件上下文到宿主
    await actions.syncSessionContext('sess_blank_1', {
      kind: 'message',
      messageId: 'msg_native_1',
      subject: '测试主题',
      fromAddr: 'bob@example.com',
    })
    check(
      syncedContexts.length === 1 && syncedContexts[0].sessionId === 'sess_blank_1' && syncedContexts[0].messageId === 'msg_native_1',
      '[原生上下文] syncSessionContext 应把当前邮件上下文同步到 /sessions/context',
    )

    // 发送首条消息后晋升：先用 dsh-mail-inline 留存再释放 dsh-mail-blank，保证引用计数不归零
    let refDroppedToZero = false
    const origRelease = blank1.ref.release.bind(blank1.ref)
    blank1.ref.release = () => {
      origRelease()
      if ((activeRetains.get('sess_blank_1') || 0) <= 0) refDroppedToZero = true
    }
    const warmHandle = await actions.promoteBlankSession('sess_blank_1', {
      messageKey: 'msg_native_1',
      email: 'bob@example.com',
      accountId: 'acc_1',
      title: '邮件：测试主题',
    })
    await new Promise((r) => setTimeout(r, 10))
    check(!refDroppedToZero && (activeRetains.get('sess_blank_1') || 0) >= 1, '[空白槽位晋升] 晋升过程中会话引用计数不应归零断链')
    check(
      warmHandle && warmHandle.ref && actions.getRememberedSession({ messageKey: 'msg_native_1', email: 'bob@example.com', accountId: 'acc_1' }) === 'sess_blank_1',
      '[空白槽位晋升] 晋升后应记住该邮件与联系人的会话绑定',
    )
    check(
      boundContacts.length === 1 && boundContacts[0].sessionId === 'sess_blank_1' && boundContacts[0].email === 'bob@example.com',
      '[空白槽位晋升] 晋升后应持久化联系人绑定到 /sessions/bind',
    )
    check(
      renamedTitles.some((r) => r.sid === 'sess_blank_1' && r.title === '邮件：测试主题'),
      '[空白槽位晋升] 晋升后应为正式会话设置可读标题',
    )

    // 晋升后再看一封全新未对话邮件 → 按需补建 1 个新的隐藏空白槽位
    const blank2 = await actions.acquireBlankSession()
    check(blank2 && blank2.sessionId === 'sess_blank_2' && createCalls === 2, '[空白槽位] 原槽位晋升后，下一封未对话邮件应按需补建新槽位')

    // 原生悬浮泡泡点击发送
    const chipRes = await actions.sendNativeChipPrompt({ sessionId: 'sess_blank_1', prompt: '起草专业回复', messageId: 'msg_native_1' })
    check(
      chipRes.ok && sentPrompts.length === 1 && sentPrompts[0].parts[0].text === '起草专业回复',
      '[原生泡泡] sendNativeChipPrompt 应向当前会话发送简洁指令',
    )

    // 3) 渲染校验：MailNativeAgentHost / MailNativeConversationPanel / MailSuggestionDock / AgentMailComposer 路由
    const t = (k) => `t:mail.${k}`
    let factoryCall = null
    const hostHtml = renderToStaticMarkup(
      h(views.MailNativeAgentHost, {
        SessionProvider: ({ session, children }) => h('div', { 'data-mock-session-provider': session && session.sessionId }, children),
        renderSlot: (slotName, ownerProps) => {
          if (slotName !== 'mail.agent.conversation') return null
          return h(views.MailNativeConversationPanel, {
            ...ownerProps,
            sessionId: 'sess_blank_2',
            useSession: (sel) => sel({ blank: true, promptAttempted: false, running: false, openState: 'open' }),
            useConversation: (sel) => sel({ activeTargets: new Set() }),
            useSessions: (sel) => sel({ byId: { sess_blank_2: { blank: true } } }),
            renderFactorySlot: (name, props, opts) => {
              factoryCall = { name, props, opts }
              const ViewsComp = opts && opts.slots && opts.slots.views
              return h(
                'div',
                { 'data-mock-factory': name, 'data-variant': props.variant, 'data-hero': String(props.hero) },
                ViewsComp ? h(ViewsComp, { renderSlot: () => null }) : null,
              )
            },
          })
        },
        sessionRef: blank2.ref,
        emptyHint: 't:mail.agentInlineEmpty',
      }),
    )
    check(
      hostHtml.includes('data-mail-native-conversation="true"') &&
        hostHtml.includes('data-mock-session-provider="sess_blank_2"') &&
        hostHtml.includes('data-mock-factory="conversation.content"') &&
        hostHtml.includes('data-variant="embedded"') &&
        hostHtml.includes('data-hero="false"') &&
        hostHtml.includes('data-mail-native-blank="true"'),
      '[原生渲染] MailNativeAgentHost + MailNativeConversationPanel 应以 variant=embedded, hero=false 挂载 DSH 原生 conversation.content',
    )
    check(
      factoryCall && factoryCall.opts && factoryCall.opts.slots && factoryCall.opts.slots.views === views.FixedMailChatView,
      '[原生渲染] views 局部替换应传入静态模块级 FixedMailChatView，防止空白→活跃切换时重挂载',
    )

    // MailSuggestionDock：空白邮件会话显示悬浮泡泡；首条消息发出后或非邮件会话完全隐藏
    dockStore.setEntry('sess_blank_2', {
      visible: true,
      chips: ['总结邮件', '起草回复'],
      busy: false,
      onPick: () => {},
    })
    const useMailDock = (sel) => sel(dockStore.getSnapshot())
    const dockBlankHtml = renderToStaticMarkup(
      h(views.MailSuggestionDock, {
        sessionId: 'sess_blank_2',
        useSession: (sel) => sel({ blank: true, promptAttempted: false, running: false }),
        useConversation: (sel) => sel({ activeTargets: new Set() }),
        useMailDock,
      }),
    )
    check(
      dockBlankHtml.includes('data-mail-native-bubbles="true"') && dockBlankHtml.includes('总结邮件') && dockBlankHtml.includes('起草回复'),
      '[原生泡泡] 未发首条消息的邮件会话应在 conversation.input.dock 渲染悬浮建议泡泡',
    )
    const dockEngagedHtml = renderToStaticMarkup(
      h(views.MailSuggestionDock, {
        sessionId: 'sess_blank_2',
        useSession: (sel) => sel({ blank: false, promptAttempted: true, running: false }),
        useConversation: (sel) => sel({ activeTargets: new Set() }),
        useMailDock,
      }),
    )
    check(dockEngagedHtml === '', `[原生泡泡] 发出首条消息后悬浮泡泡应自动消失，实际 "${dockEngagedHtml}"`)
    const dockForeignHtml = renderToStaticMarkup(
      h(views.MailSuggestionDock, {
        sessionId: 'sess_other_dsh_session',
        useSession: (sel) => sel({ blank: true, promptAttempted: false, running: false }),
        useConversation: (sel) => sel({ activeTargets: new Set() }),
        useMailDock,
      }),
    )
    check(dockForeignHtml === '', `[原生泡泡] 普通非邮件 DSH 会话不应渲染任何邮件泡泡，实际 "${dockForeignHtml}"`)

    // AgentMailComposer 路由：原生能力就绪时切入原生面板；缺失时降级内置面板
    const nativePaneHtml = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        { value: actions },
        h(
          views.NativeSlotContext.Provider,
          { value: { renderAgentHost: () => h('div', { 'data-rendered-native-host': 'true' }) } },
          h(views.AgentMailComposer, {
            t,
            message: { id: 'msg_native_1', accountId: 'acc_1', subject: '测试主题', fromAddr: 'bob@example.com' },
            layout: 'side',
          }),
        ),
      ),
    )
    check(
      nativePaneHtml.includes('data-mail-agent-mode="native"') && !nativePaneHtml.includes('data-mail-agent-input-bar="true"'),
      '[原生路由] DSH 支持原生嵌入式对话时 AgentMailComposer 应渲染原生协作面板而非内置重复输入框',
    )

    const fallbackPaneHtml = renderToStaticMarkup(
      h(
        views.HostActionsContext.Provider,
        { value: actions },
        h(
          views.NativeSlotContext.Provider,
          { value: { renderAgentHost: null } },
          h(views.AgentMailComposer, {
            t,
            message: { id: 'msg_fallback_1', accountId: 'acc_1', subject: '旧宿主邮件', fromAddr: 'old@example.com' },
            layout: 'side',
          }),
        ),
      ),
    )
    check(
      fallbackPaneHtml.includes('data-mail-agent-input-bar="true"') && !fallbackPaneHtml.includes('data-mail-agent-mode="native"'),
      '[原生路由] 旧版宿主缺少原生槽位时 AgentMailComposer 应自动降级为内置底栏',
    )

    // 4) 按邮箱账户独立工作区（创建在邮件工作区子目录下、默认以邮箱地址命名、不同账户会话归入各自工作区）
    {
      const createdWs = []
      const renamedWs = []
      const createdSessionsByWs = []
      const persistedWsBindings = []
      const accountWsMap = {}

      const multiById = {}
      const multiSessions = {
        list: { getSnapshot: () => ({ phase: 'ready', byId: multiById }) },
        create: async (opts) => {
          const sid = `sess_ws_${createdSessionsByWs.length + 1}`
          multiById[sid] = { id: sid, blank: true }
          createdSessionsByWs.push({ sid, workspaceId: (opts && opts.workspaceId) || '' })
          return sid
        },
        retain: (sid, opts) => makeRef(sid, opts && opts.source, opts && opts.facets),
      }
      const multiWorkspaces = {
        list: { getSnapshot: () => ({ phase: 'ready', items: createdWs.map((w) => ({ workspaceId: w.id, title: w.title })) }) },
        create: async ({ path }) => {
          const id = `ws_${createdWs.length + 1}`
          const row = { id, workspaceId: id, path, title: path.split('/').pop() }
          createdWs.push(row)
          return row
        },
        rename: async (id, title) => {
          renamedWs.push({ id, title })
          const row = createdWs.find((w) => w.id === id)
          if (row) row.title = title
          return row
        },
      }
      const multiCtx = {
        get(key) {
          if (key === 'sessions') return multiSessions
          if (key === 'workspaces') return multiWorkspaces
          return undefined
        },
      }
      const prevInnerFetch = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        const path = String(url)
        const body = init && init.body ? JSON.parse(String(init.body)) : {}
        if (path.endsWith('/config/workspace')) {
          const accId = body.accountId || ''
          const addr = accId === 'acc_a' ? 'alice@company.com' : accId === 'acc_b' ? 'bob@personal.org' : ''
          return {
            ok: true,
            json: async () => ({
              ok: true,
              value: {
                path: addr ? `/mail-ws/${addr}` : '/mail-ws',
                rootPath: '/mail-ws',
                accountId: accId,
                address: addr,
                title: addr,
                workspaceId: accountWsMap[accId] || '',
              },
            }),
          }
        }
        if (path.endsWith('/config/workspace/set')) {
          if (body.accountId && body.workspaceId) {
            accountWsMap[body.accountId] = body.workspaceId
            persistedWsBindings.push(body)
          }
          return { ok: true, json: async () => ({ ok: true, value: body }) }
        }
        return prevInnerFetch(url, init)
      }
      try {
        const multiActions = views.createHostActions(multiCtx, views.createBadgeStore(), views.createMailDockStore())
        multiActions.markNativeReady(true)

        const slotA1 = await multiActions.acquireBlankSession({ accountId: 'acc_a' })
        const slotA2 = await multiActions.acquireBlankSession({ accountId: 'acc_a' })
        const slotB1 = await multiActions.acquireBlankSession({ accountId: 'acc_b' })

        check(
          createdWs.length === 2 &&
            createdWs[0].path === '/mail-ws/alice@company.com' &&
            createdWs[1].path === '/mail-ws/bob@personal.org',
          `[账户工作区] 每个邮箱账户应在邮件工作区根目录下创建独立子目录工作区，实际 ${JSON.stringify(createdWs)}`,
        )
        check(
          persistedWsBindings.length === 2 && accountWsMap.acc_a === 'ws_1' && accountWsMap.acc_b === 'ws_2',
          '[账户工作区] 创建后应将各账户 workspaceId 持久化回配置',
        )
        check(
          slotA1 && slotA2 && slotA1.sessionId === slotA2.sessionId && slotA1.workspaceId === 'ws_1',
          '[账户工作区] 同一邮箱账户内切换未对话邮件应复用该账户自己的隐藏空白槽位',
        )
        check(
          slotB1 && slotB1.sessionId !== slotA1.sessionId && slotB1.workspaceId === 'ws_2',
          '[账户工作区] 切换到另一邮箱账户时会话必须归入该账户自己的工作区',
        )
        check(
          createdSessionsByWs.length === 2 &&
            createdSessionsByWs[0].workspaceId === 'ws_1' &&
            createdSessionsByWs[1].workspaceId === 'ws_2',
          '[账户工作区] sessions.create 必须传入各账户对应的 workspaceId',
        )
        multiActions.dispose()
      } finally {
        globalThis.fetch = prevInnerFetch
      }
    }

    // 5) 重做后的悬浮建议泡泡（总结邮件 · 生成回复 · 提取待办与时间 · 查历史往来 + 带附件动态追加解析附件要点）
    {
      const zhT = (k) => views.messages.zh[k] || k
      const plainChips = views.buildMailSuggestionChips(zhT, { id: 'm1', attachments: [] })
      check(
        plainChips.map((c) => c.label).join('|') === '总结邮件|生成回复|提取待办与时间|查历史往来',
        `[悬浮泡泡] 无附件邮件应展示 4 个核心建议泡泡，实际 ${plainChips.map((c) => c.label).join('|')}`,
      )
      const attachChips = views.buildMailSuggestionChips(zhT, { id: 'm2', attachments: [{ id: 'att_1', filename: 'quote.pdf' }] })
      check(
        attachChips.map((c) => c.label).join('|') === '总结邮件|生成回复|提取待办与时间|查历史往来|解析附件要点',
        `[悬浮泡泡] 带附件邮件应自动追加「解析附件要点」泡泡，实际 ${attachChips.map((c) => c.label).join('|')}`,
      )
    }

    // 6) 知识库 AI 协作自动投递选中文件至 DSH 原生输入框（addReferences）
    {
      const addedRefs = []
      const kbCtx = {
        get: (name) => {
          if (name === 'sessions') {
            return { scope: (sid) => (sid === 'sess_kb_1' ? { id: sid } : null) }
          }
          if (name === 'conversation') {
            return {
              input: {
                for: () => ({
                  addReferences: (refs) => addedRefs.push(...refs),
                }),
              },
            }
          }
          return null
        },
      }
      const kbActions = views.createHostActions(kbCtx, views.createBadgeStore(), views.createMailDockStore())
      const attached = await kbActions.attachFilesToNativeInput('sess_kb_1', [
        { kind: 'file', id: 'att_1', path: '/tmp/a.pdf', name: 'a.pdf' },
        { kind: 'file', id: 'att_2', path: '/tmp/b.xlsx', name: 'b.xlsx' },
      ])
      check(
        attached &&
          attached.ok === true &&
          attached.count === 2 &&
          addedRefs.length === 2 &&
          addedRefs[0].ref === '@/tmp/a.pdf' &&
          addedRefs[1].label === 'b.xlsx',
        `[知识库 AI 协作] attachFilesToNativeInput 应把选中文件路径自动投入 DSH 输入框，实际 attached=${JSON.stringify(attached)} refs=${JSON.stringify(addedRefs)}`,
      )
      kbActions.dispose()
    }

    // dispose 释放空白槽位、清空 dockStore 并回收热池
    if (warmHandle && typeof warmHandle.release === 'function') warmHandle.release()
    actions.dispose()
    check((activeRetains.get('sess_blank_2') || 0) === 0, '[空白槽位] dispose() 应释放隐藏空白槽位引用')
    check(Object.keys(dockStore.getSnapshot()).length === 0, '[原生泡泡] dispose() 应清空 mailDockStore')
  } finally {
    globalThis.fetch = prevFetch
  }
}

await runInteractivePass()
await runRealReactPass()
await runInlineAgentPass()
await runNativeConversationPass()

if (failures.length > 0) {
  console.error('FAIL')
  for (const message of failures) console.error(` - ${message}`)
  process.exit(1)
}

const reactVersion = React.version
console.log('OK')
console.log(`  交互状态流转遍: 收件箱拉取 / 设置分类切换 / 待跟进批量已处理 / 未读角标同步 / 移动工具条 / 504 防清空`)
console.log(`  真实 React 遍: ${reactVersion}，覆盖 面板/收件箱（空/有账户）/设置页/空态/图标/内联 Agent 对话/DSH 原生嵌入式对话`)
