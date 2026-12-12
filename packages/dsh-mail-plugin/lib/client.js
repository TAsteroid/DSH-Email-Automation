/**
 * dsh-mail-plugin — Client half
 *
 * 浏览器全局脚本，**不是 ESM**：不要写 import / export。
 * 注册一个一级工作区：`main` keyed 面板 + `sidebar.panellist` 图标入口，
 * 两者 id 必须相同（宿主用侧栏 id 去 main 里取面板）。
 * 证据：docs/compat/ui.md 第 2 节。
 *
 * 页面结构：
 *   收件箱    三栏（账户 / 列表 / 阅读 + AI 分析），两条分隔条可拖动
 *   待跟进    两栏（待办标题 / 详情）
 *   AI 工作台 两栏（事项列表：待处理 + 已处理；右侧卡片横向滑动，上内容下对话）
 *   草稿箱    两栏（草稿标题 / 详情）
 *   审批中心  两栏（待审批 + 审批历史 / 详情）
 *   知识库    两栏（联系人 / 公司 / 项目 / 文件类型 分类 / 条目）
 *   设置      收窄的单栏
 */
window.__ModuleLoader__.load({
  id: 'dsh-email-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'mail'
    const PANEL_ID = 'mail-workspace'
    /** 文档相对路径，兼容子路径挂载与反向代理（遵循 DSH 0.2.3 路由约定）。 */
    const API = 'api/dsh-mail'

    const defaultHostActions = {
      openAgentSession: async () => ({ ok: false, error: 'session services unavailable' }),
      sendInlineAgentMessage: async () => ({ ok: false, error: 'session services unavailable' }),
      lookupContactSession: async () => '',
      getRememberedSession: () => '',
      rememberSession: () => {},
      getCachedSessionState: () => null,
      hasSentMessageContext: () => false,
      retainSession: () => null,
      openSessionInDsh: () => false,
      canInlineChat: false,
      canNativeConversation: false,
      canSelectModel: false,
      acquireBlankSession: async () => null,
      acquireNativeSession: () => null,
      promoteBlankSession: async () => null,
      syncSessionContext: async () => ({ ok: false }),
      sendNativeChipPrompt: async () => ({ ok: false }),
      setMailDockEntry: () => {},
      clearMailDockEntry: () => {},
      subscribeNativeReady: () => () => {},
      markNativeReady: () => {},
      loadModelCatalog: async () => ({ ok: false, unavailable: true, error: 'model catalog unavailable' }),
      subscribeModelCatalog: () => () => {},
      notifyModelCatalogReady: () => {},
      selectSessionModel: async () => ({ ok: false, error: 'model selection unavailable' }),
      dispose: () => {},
      fallbackToDraft: async (prompt, error) => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(prompt)
        } catch {
          // ignore
        }
        return { opened: false, message: error && error.message ? `: ${error.message}` : '' }
      },
      canPickDirectory: false,
      pickDirectory: async () => null,
      attachFilesToNativeInput: async () => ({ ok: false, count: 0 }),
      renderOfficePreview: async () => ({ ok: false, error: 'office preview unavailable' }),
      openDesktopFile: async () => ({ ok: false, error: 'desktop files unavailable' }),
      selectPanel: () => {},
      setBadgeCount: () => {},
    }

    const HostActionsContext = React.createContext(defaultHostActions)
    const NativeSlotContext = React.createContext({ renderAgentHost: null })
    const MailNativeViewContext = React.createContext({ isBlank: false, emptyHint: '' })
    const MailActionsContext = React.createContext({
      openComposeTo: null,
      searchCorrespondence: null,
      openContacts: null,
      refreshStatus: null,
      openCalendarEvent: null,
      createEventFromMessage: null,
      openSourceMessage: null,
    })
    const ThemeModeContext = React.createContext('dark')
    const ModelCatalogContext = React.createContext({
      catalog: null,
      loading: false,
      error: '',
      unavailable: false,
      defaultModel: { provider: '', model: '', reasoningEffort: '' },
      reload: async () => {},
    })

    /** 规范化模型选择对象；provider 与 model 任一为空时返回 null（表示跟随 DSH 全局默认）。 */
    function normalizeModelSelection(selection) {
      if (!selection || typeof selection !== 'object') return null
      const provider = typeof selection.provider === 'string' ? selection.provider.trim() : ''
      const model = typeof selection.model === 'string' ? selection.model.trim() : ''
      if (!provider || !model) return null
      const reasoningEffort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
      return reasoningEffort ? { provider, model, reasoningEffort } : { provider, model, reasoningEffort: '' }
    }

    function encodeModelKey(selection) {
      const normalized = normalizeModelSelection(selection)
      if (!normalized) return ''
      return `${encodeURIComponent(normalized.provider)}/${encodeURIComponent(normalized.model)}`
    }

    function decodeModelKey(key) {
      if (!key || typeof key !== 'string') return null
      const idx = key.indexOf('/')
      if (idx <= 0 || idx >= key.length - 1 || key.indexOf('/', idx + 1) !== -1) return null
      try {
        const provider = decodeURIComponent(key.slice(0, idx)).trim()
        const model = decodeURIComponent(key.slice(idx + 1)).trim()
        if (!provider || !model) return null
        return { provider, model }
      } catch {
        return null
      }
    }

    function sameModelSelection(a, b) {
      const na = normalizeModelSelection(a)
      const nb = normalizeModelSelection(b)
      if (!na && !nb) return true
      if (!na || !nb) return false
      return na.provider === nb.provider && na.model === nb.model && (na.reasoningEffort || '') === (nb.reasoningEffort || '')
    }

    function findCatalogModel(catalog, selection) {
      const normalized = normalizeModelSelection(selection)
      if (!normalized || !catalog || !Array.isArray(catalog.groups)) return null
      for (const group of catalog.groups) {
        if (!group || group.id !== normalized.provider || !Array.isArray(group.models)) continue
        const found = group.models.find((m) => m && m.id === normalized.model)
        if (found) return { group, model: found }
      }
      return null
    }

    function formatModelLabel(catalog, selection) {
      const normalized = normalizeModelSelection(selection)
      if (!normalized) return ''
      const match = findCatalogModel(catalog, normalized)
      if (match) {
        const modelName = match.model.name || match.model.id
        const groupName = match.group.name || match.group.id
        return groupName ? `${modelName} (${groupName})` : modelName
      }
      return `${normalized.provider} / ${normalized.model}`
    }

    /** 侧栏未读/待办角标可观察源（交由 DSH ui-renderer 绑定为 useBadgeCount）。 */
    function createBadgeStore() {
      let count = 0
      const listeners = new Set()
      return {
        getSnapshot: () => count,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        setCount(next) {
          const normalized = Number.isFinite(Number(next)) && Number(next) > 0 ? Math.floor(Number(next)) : 0
          if (normalized === count) return
          count = normalized
          for (const listener of [...listeners]) {
            try {
              listener()
            } catch {
              // ignore
            }
          }
        },
      }
    }

    /** 原生 DSH conversation.input.dock 悬浮建议泡泡状态源（按 sessionId 索引，非邮件会话查无此项即不渲染）。 */
    function createMailDockStore() {
      let entries = {}
      const listeners = new Set()
      const notify = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // ignore
          }
        }
      }
      return {
        getSnapshot: () => entries,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        setEntry(sessionId, entry) {
          if (!sessionId) return
          entries = { ...entries, [sessionId]: entry }
          notify()
        },
        deleteEntry(sessionId, ownerToken) {
          if (!sessionId || !Object.prototype.hasOwnProperty.call(entries, sessionId)) return
          if (ownerToken !== undefined && entries[sessionId] && entries[sessionId].ownerToken !== ownerToken) return
          const next = { ...entries }
          delete next[sessionId]
          entries = next
          notify()
        },
        clear() {
          if (Object.keys(entries).length === 0) return
          entries = {}
          notify()
        },
      }
    }

    /** 遵循 DSH 0.2.3 主题快照规范：优先读取 active.colorScheme，兼容回退 resolved。 */
    function resolveThemeMode(snapshot) {
      const scheme = (snapshot && snapshot.active && snapshot.active.colorScheme) || (snapshot && snapshot.resolved)
      return scheme === 'light' ? 'light' : 'dark'
    }

    /** 侧栏尾部非交互数字角标（sidebar.panellist.trailing，inline: true）。 */
    function MailBadge({ wide = true, useBadgeCount }) {
      const count = typeof useBadgeCount === 'function' ? useBadgeCount((value) => value) : 0
      if (!count || count <= 0) return null
      const label = count > 99 ? '99+' : String(count)
      return h(
        'span',
        {
          style: wide
            ? {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                minWidth: 18,
                height: 18,
                padding: '0 5px',
                borderRadius: 999,
                cornerShape: 'round',
                fontSize: 11,
                fontWeight: 600,
                fontVariantNumeric: 'tabular-nums',
                lineHeight: 1,
                background: 'var(--dsw-alias-state-business-primary)',
                color: 'var(--dsw-alias-label-primary-inverted)',
              }
            : {
                display: 'inline-block',
                width: 7,
                height: 7,
                borderRadius: 999,
                cornerShape: 'round',
                background: 'var(--dsw-alias-state-business-primary)',
              },
          'aria-label': `${label}`,
        },
        wide ? label : null,
      )
    }

    // ---- 列宽 --------------------------------------------------------------
    const LAYOUT_KEY = 'dsh-mail:layouts'
    const LEGACY_LAYOUT_KEY = 'dsh-mail:layout'
    const RAIL_DEFAULT = 200
    const RAIL_MIN = 140
    const RAIL_MAX = 360
    const LIST_DEFAULT = 420
    const LIST_MIN = 380
    const LIST_MAX = 640
    const READING_MIN = 320
    const DETAIL_MIN = 360
    const HANDLE = 5

    const RAIL_SPEC = { initial: RAIL_DEFAULT, min: RAIL_MIN, max: RAIL_MAX }
    const LIST_SPEC = { initial: LIST_DEFAULT, min: LIST_MIN, max: LIST_MAX }
    const PANE_SPEC = { initial: 300, min: 220, max: 520 }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    /** 两栏页面：左列宽度夹进 [min, min(max, 容器宽 - 右列下限)]。 */
    function clampPane(value, spec, minRight, total) {
      const available = total > 0 ? total - minRight - HANDLE : spec.max
      return Math.round(clamp(value, spec.min, Math.max(spec.min, Math.min(spec.max, available))))
    }

    /** 收件箱三栏：左列还要给中间列和阅读区留位置，语义与 clampPane 略有不同。 */
    function clampWidth(which, value, otherWidth, total) {
      const isRail = which === 'rail'
      const spec = isRail ? RAIL_SPEC : LIST_SPEC
      const available = total > 0 ? total - otherWidth - READING_MIN - HANDLE * 2 : spec.max
      return Math.round(clamp(value, spec.min, Math.max(spec.min, Math.min(spec.max, available))))
    }

    function readStoredWidths() {
      try {
        const raw = window.localStorage.getItem(LAYOUT_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object') return parsed
        }
        // 兼容上一版只存 { rail, list } 的键
        const legacy = window.localStorage.getItem(LEGACY_LAYOUT_KEY)
        if (legacy) {
          const parsed = JSON.parse(legacy)
          if (parsed && typeof parsed === 'object') return { rail: parsed.rail, list: parsed.list }
        }
      } catch {
        // 存储不可用时退回默认宽度
      }
      return {}
    }

    function storeWidth(name, width) {
      try {
        const all = readStoredWidths()
        all[name] = width
        window.localStorage.setItem(LAYOUT_KEY, JSON.stringify(all))
      } catch {
        // 写不进去不影响使用
      }
    }

    function storedWidth(name, spec) {
      const stored = readStoredWidths()[name]
      return Number.isFinite(stored) ? clamp(stored, spec.min, spec.max) : spec.initial
    }

    // ---- 文案 --------------------------------------------------------------
    const messages = {
      zh: {
        nav: '邮箱',
        title: '邮箱管理',
        inbox: '收件箱',
        sent: '发件箱',
        sentFolderMissing: '没找到「已发送」文件夹，先到设置里点一次「测试连接」把文件夹列表拉下来。',
        sentEmpty: '发件箱为空',
        sentEmptyHint: '点右上角同步按钮，从服务器拉取已发送的邮件。',
        earlierMail: '更早的邮件',
        forwardedFrom: '转发自',
        clickToExpand: '点击展开',
        clickToCollapse: '点击收起',
        deleted: '已删除',
        junk: '垃圾邮件',
        historyMail: '历史邮件',
        templates: '模板',
        contacts: '通讯录',
        searchPlaceholder: '搜索联系人 / 主题 / 邮件内容',
        searchFilesPlaceholder: '搜索文件名 / 来源邮件',
        kbDeleteFile: '删除文件',
        kbDeleteConfirmTitle: '删除这条记录？',
        kbDeleteSummary: '删除总结',
        kbSummaryDeleted: '总结已删除',
        kbDeleteConfirmBody: '总结会从知识库移除；文件只删本地副本，元数据保留可重新下载。',
        kbDeleted: '本地文件已删除',
        searchResults: '搜索结果',
        searchEmpty: '没有匹配的邮件',
        folderMissing: '没找到对应文件夹，先到设置里点一次「测试连接」把文件夹列表拉下来。',
        templateNew: '新建模板',
        templateName: '模板名称',
        templateSubject: '默认主题',
        templateBody: '正文',
        templateSave: '保存',
        templateDelete: '删除',
        templateSaved: '已保存',
        templatesEmpty: '还没有模板',
        contactNew: '新建联系人',
        contactName: '姓名',
        contactEmail: '邮箱',
        contactPhone: '电话',
        contactCompany: '公司',
        contactTitle: '职位',
        contactNotes: '备注',
        contactSave: '保存',
        contactDelete: '删除',
        contactSaved: '已保存',
        contactsEmpty: '还没有联系人',
        contactChatTitle: '让 Agent 处理这个联系人',
        contactChatPlaceholder: '例如：给这个人起草一封回复邮件，语气正式一些…（Enter 发送，Shift+Enter 换行）',
        contactChatCopy: '复制提示词',
        contactChatCopied: '已复制到剪贴板',
        contactChatHint: '直接在此与 Agent 实时对话（按联系人邮箱自动复用会话，也可一键打开完整会话或复制提示词）。',
        contactChipHistory: '梳理往来邮件',
        contactChipDraftEmail: '起草跟进邮件',
        contactChipFollowUp: '整理待办事项',
        reply: '回复',
        replyAll: '回复全部',
        forward: '转发',
        send: '发送',
        composeTitle: '编辑邮件',
        composeNew: '新建邮件',
        composeTo: '收件人',
        composeCc: '抄送',
        composeBcc: '密送',
        composeToPlaceholder: '输入邮箱后回车，可粘贴多个地址',
        composeCcPlaceholder: '添加抄送人（可选）',
        composeBccPlaceholder: '添加密送人（其他收件人不可见）',
        composeAddBcc: '添加密送',
        composeRemoveBcc: '删除密送',
        composeSeparateSend: '分别发送',
        composeCancelSeparateSend: '取消分别发送',
        composeSeparateSendHint: '分别发送模式：每位收件人将收到一封独立邮件，彼此不可见',
        composeSeparateSending: '正在分别发送',
        composeSeparateSentAll: '已分别发送完成',
        composeSeparatePartial: '部分发送失败，失败收件人已保留在收件栏以便重发',
        composeEditRecipient: '编辑地址',
        composeRemoveRecipient: '移除收件人',
        composeInvalidRecipient: '邮箱格式有误，点击铅笔图标修改',
        composeInvalidRecipientError: '存在格式有误的邮箱地址，请先修改标红项再发送',
        composeRecipientRequired: '请至少填写一位收件人',
        composePickContacts: '从通讯录选择',
        composeContactPickerTitle: '选择联系人',
        composeContactPickerSearch: '搜索姓名、邮箱或公司',
        composeContactPickerAll: '全部',
        composeContactPickerUncategorized: '未分类',
        composeContactPickerEmpty: '没有匹配的联系人',
        composeContactPickerApply: '确定',
        composeSuggestSourceContact: '通讯录',
        composeSuggestSourceHistory: '往来记录',
        composeSuggestEscHint: '↑↓ 选择 · Enter 填入 · ESC 关闭',
        composeSubject: '主题',
        composeBody: '正文',
        composeReplyPlaceholder: '在此输入回复内容…',
        composeBodyPlaceholder: '在此输入邮件正文…',
        composeShowQuote: '显示引用',
        composeHideQuote: '隐藏引用',
        composeRemoveQuote: '移除引用',
        composeRestoreQuote: '恢复引用',
        composeQuoteRemoved: '已移除引用原邮件',
        composeLink: '链接',
        composeLinkText: '显示文字（可留空）',
        composeLinkUrl: '链接地址',
        composeLinkApply: '插入链接',
        composeLinkPrompt: '输入链接地址',
        composeClearFormat: '清除格式',
        composeInsertSignature: '插入签名',
        composeSourceOn: 'HTML 源码',
        composeSourceOff: '返回编辑',
        composeNoSignature: '这个账户还没有设置签名',
        composeClose: '关闭',
        composeCopyBody: '复制邮件',
        composeCopied: '已复制',
        composeSendBlocked: '点「发送」会先存为草稿并提交审批；批准在右侧审批栏完成，Core 在校验内容哈希后才真正发信。',
        composeSubmit: '发送',
        composeSaveDraft: '存为草稿',
        composeDraftSaved: '已存入草稿箱，可稍后再发',
        composePendingHint: '已提交审批，去右侧审批栏批准后才会真正发送。',
        approveAndSend: '批准并发送',
        rejectApproval: '拒绝',
        approvalSendHint: '发送只能由 Agent 发起并弹出 DSH 审批确认。点「复制发送指令」，把它粘到对话里即可。',
        copySendCommand: '复制发送指令',
        sendCommandCopied: '指令已复制',
        loadOlder: '加载更早邮件',
        backupTitle: '数据库备份',
        backupNow: '立即备份',
        backupRestore: '恢复',
        backupRestoreTitle: '从备份恢复数据库？',
        backupRestoreBody: '当前库会先另存为 pre-restore-*.db，然后用这份备份替换并重启 Core。',
        backupRestored: '已恢复',
        backupDone: '备份完成',
        backupEmpty: '还没有备份，点右上角「立即备份」生成一份',
        backupDirLabel: '备份目录',
        backupRestoreManual: '从文件恢复',
        backupRestoreManualHint: '填入备份文件的完整路径（必须在备份目录内）',
        backupsRecent: '最近备份',
        settingsBackupHint: '备份写入数据目录下的 backups/，迁移前 Core 会自动备份一次。',

        deleteMail: '删除',
        idleState: '实时推送（IDLE）',
        idleWaiting: '等待中',
        cleanupTitle: '正文清理',
        cleanupHint: '只清理 30 天前、已生成摘要、且不在待处理里的邮件正文；标题/发件人/摘要/定位信息保留，可回溯原文。',
        cleanupPreview: '预览',
        cleanupRun: '执行清理',
        cleanupCandidates: '候选',
        cleanupDone: '已清理',
        cleanupNoSummary: '无摘要跳过',
        cleanupTodo: '待处理跳过',
        cleanupConfirmTitle: '清理旧邮件正文？',
        cleanupConfirmBody: '只会清掉满足条件的正文，附件与摘要不受影响。',
        dataDirTitle: '数据库位置',
        dataDirPick: '选择目录',
        dataDirHint: '切换目录时会把数据库、附件和备份复制过去，然后重启 Core。之后新目录独立。',
        dataDirSaved: '已切换',
        workspaceTitle: '邮件工作区',
        workspacePick: '选择目录',
        workspaceHint: '所有邮件会话都创建在这个工作区；同名发件人复用同一条会话。',
        workspaceSaved: '已保存',
        todoSummary: '交给 Agent 总结',
        todoDone: '已处理',
        todoBody: '邮件内容',
        todoShowMore: '展开全文',
        todoShowLess: '收起',
        todoSummarized: '已总结',
        todoSummaryHint: '会把邮件交给 Agent：先拉上下文，有历史总结会先问你如何处理。',
        todoSessionFailed: '无法打开会话，已把提示词复制到剪贴板',
        todoSessionDraftOpened: '已新建会话并把提示词放进输入框，按发送即可',
        attachmentTitle: '附件待处理',
        attachmentAnalyze: '下载并准备分析',
        attachmentFetched: '已下载',
        attachmentHint: '附件需先下载到本地，Agent 才能读取；下载前仅保留文件名与大小。',
        attachmentFrom: '来自',
        attachmentSize: '大小',
        restoreMail: '恢复',
        restoredOk: '已恢复到',
        polls: '次轮询',
        confirmDeleteTitle: '删除这封邮件？',
        confirmDeleteToTrash: '邮件会移到「已删除」。',
        confirmDeletePermanent: '邮件将被永久删除，无法恢复。',
        deleteConfirm: '确认删除',
        cancel: '取消',
        selectAll: '全选',
        selectedCount: '已选',
        markRead: '标为已读',
        markUnread: '标为未读',
        markAllRead: '全部已读',
        moveTo: '移动到…',
        movePick: '选择文件夹',
        moveConfirm: '移动',
        deletedOk: '已删除',
        deleteLocalOnly: 'POP3 账户：只删除了本地副本，服务器上的邮件仍在。',

        sentOk: '已发送',
        decidedByUser: '用户批准',
        decidedByPolicy: '策略放行',
        decidedByAgent: 'Agent 批准',
        approvalExpired: '已过期',
        agentChatTitle: '与 Agent 对话处理这封邮件',
        agentChatPlaceholder: '例如：帮我起草一封回复，确认周五 9:30 的会议…',
        agentChatSend: '在会话中讨论',
        agentChatCopy: '复制提示词',
        agentChatResize: '拖动调整宽度，双击复位',
        todo: '待跟进',
        ai: 'AI 工作台',
        drafts: '草稿箱',
        approvals: '审批中心',
        knowledge: '知识库',
        settings: '设置',
        settingsStatus: '运行状态',
        settingsSync: '收信与同步',
        settingsStorage: '数据位置',
        settingsBackup: '数据库备份',
        accounts: '账户',
        allAccounts: '全部账户',
        resize: '调整宽度',
        resizeHint: '拖动调整宽度，双击恢复默认',
        noAccount: '尚未配置邮箱账户',
        noAccountHint: 'Phase 1 接入 IMAP 后，账户与文件夹会显示在这里。',
        messages: '邮件',
        noMessages: '暂无邮件',
        noMessagesHint: '同步接通后，这里显示邮件列表：发件人、主题、摘要、标签。',
        syncNow: '立即同步',
        noSubject: '（无主题）',
        selectMessage: '选择一封邮件',
        selectMessageHint: '右侧显示正文、线程和 AI 分析结果。',
        aiPanel: 'AI 分析',
        aiPanelHint: '摘要、分类、实体、金额与待办会显示在这里。',
        emptyList: '暂无',
        pendingAi: '待处理',
        todoDetailTitle: '待办详情',
        todoDetailHint: '选中左侧待办后，这里显示事项内容、来源邮件、承诺期限和负责人。',
        draftDetailTitle: '草稿详情',
        draftDetailHint: '收件人、主题、正文预览与审批状态显示在这里。',
        approvalPending: '待审批',
        approvalHistory: '审批历史',
        approvalHistoryEmpty: '暂无审批历史',
        collapseHistory: '收起审批历史',
        expandHistory: '展开审批历史',
        approvalPendingLabel: '待审批',
        bodyViewHtml: 'HTML',
        bodyViewText: '纯文本',
        approvalStateApproved: '已批准',
        approvalStateRejected: '已拒绝',
        approvalStateExpired: '已过期',
        approvalHistoryHint: '已批准或已拒绝的操作会留在这里。',
        back: '返回',
        approvalDetailTitle: '审批详情',
        approvalDetailHint: '操作类型、目标账户、收件人、正文、附件、影响范围与有效期显示在这里。',
        kbSummaries: '总结',
        kbDocs: '文档',
        kbSheets: '表格',
        kbImages: '图片',
        kbCalendar: '日程',
        kbArchives: '压缩文件',
        kbVideos: '视频',
        kbOther: '其他',
        kbNoText: '没有可显示的内容',
        kbContacts: '联系人',
        kbCompanies: '公司',
        kbProjects: '项目',
        kbFiles: '文件类型',
        kbDetailTitle: '知识库条目',
        kbDetailHint: '选择左侧分类后，这里显示该分类下的条目。',
        kbViewByType: '按类型分类',
        kbViewByFolder: '文件夹视图',
        kbFolderAll: '全部资料',
        kbFolderUnfiled: '未归类',
        kbFolderCreate: '新建文件夹',
        kbFolderNamePlaceholder: '输入新文件夹名称…',
        kbFolderRename: '重命名',
        kbFolderDelete: '删除文件夹',
        kbFolderDeleteConfirmTitle: '删除此文件夹？',
        kbFolderDeleteConfirmBody: '仅删除文件夹分类，其中的总结与本地文件均会保留，可在「未归类」或「按类型分类」中继续查看。',
        kbFolderDeleted: '文件夹已删除',
        kbFolderCreated: '文件夹已创建',
        kbFolderRenamed: '文件夹已重命名',
        kbFolderEmpty: '此文件夹暂无资料',
        kbFolderEmptyHint: '可将任意文件或总结拖拽到文件夹，或在详情页 / 批量栏归类。',
        kbFolderAssignTitle: '所属文件夹',
        kbFolderAssignPick: '选择文件夹…',
        kbFolderAssignAdd: '加入文件夹',
        kbFolderAssignMove: '移动到',
        kbFolderRemoveItem: '移出',
        kbFolderNone: '尚未归类到任何文件夹',
        kbFolderBatchLabel: '批量归类',
        kbFolderDropHint: '拖放条目至此归类',
        navGroupAi: 'AI 协作',
        navGroupMail: '邮箱文件夹',
        navGroupTools: '工作区',
        filterAll: '全部',
        filterUnread: '仅未读',
        approvalsToggle: '审批历史',
        sidebarToggle: '切换导航栏',
        accountSwitcher: '切换账户',
        dateYesterday: '昨天',
        dateDaysAgo: '天前',
        bentoSchema: 'SQLite Schema',
        bentoIdle: 'IMAP IDLE',
        bentoAutoTriage: '自动总结',
        searchShortcutHint: '/',
        aiQueue: '待处理',
        aiDone: '已处理',
        aiEmptyTitle: '暂无待处理事项',
        aiEmptyHint: '新邮件经 AI 处理后，事项会以卡片出现在这里：左侧是待处理内容，右侧是可展开/收起的 AI 协作区。',
        aiDoneEmpty: '暂无已处理事项',
        prevCard: '上一张',
        nextCard: '下一张',
        cardPendingContent: '待处理内容',
        cardChat: '与 Agent 的对话',
        cardChatEmpty: '还没有对话',
        cardChatPlaceholder: '让 Agent 处理这件事…',
        actDone: '处理完成',
        actLater: '稍后',
        actDelete: '删除',
        backend: '邮件服务',
        connected: '已连接',
        offline: '未连接',
        coreState: 'Mail Core',
        coreVersion: 'Core 版本',
        coreDb: '数据库',
        coreDataDir: '数据目录',
        coreError: 'Core 错误',
        accountsEmpty: '还没有配置任何邮箱账户',
        accountAdd: '添加邮箱账户',
        accountAddress: '邮箱地址',
        accountDisplayName: '显示名称（可选）',
        accountHostImap: 'IMAP 服务器',
        accountHostPop3: 'POP3 服务器',
        accountImapPort: '端口',
        accountSecurity: '加密方式',
        protocolLabel: '收信协议',
        protocolImap: 'IMAP',
        protocolPop3: 'POP3',
        smtpSection: '发信（SMTP）',
        smtpHost: 'SMTP 服务器',
        smtpPort: 'SMTP 端口',
        smtpSecurity: 'SMTP 加密',
        smtpOptionalHint: '可以留空：不填就只能收信、不能发信。',
        accountUsername: '用户名',
        usernameHint: '默认与邮箱地址相同；服务器要求别的登录名时再改（如 域\\账号）。',
        accountPassword: '密码 / 应用专用密码',
        passwordHint: '保存时用 Windows DPAPI 加密，插件进程拿不到明文。',
        accountSubmit: '保存账户',
        accountSubmitting: '保存中…',
        accountSaved: '账户已保存',
        accountFailed: '保存失败',
        accountPassword: '改密码',
        accountPasswordField: '密码',
        accountSignature: '签名',
        accountSignatureSaved: '签名已保存',
        accountSignatureHint: '支持 HTML 与内嵌图片，保存后会在新邮件 / 回复 / 转发时自动附在正文底部。',
        accountSignatureImage: '插入图片',
        accountSignatureTemplate: '名片模板',
        accountSignaturePreview: '预览',
        accountSignatureHidePreview: '隐藏预览',
        accountSignatureImageAdded: '图片已插入',
        accountSignatureImageFailed: '图片上传失败',
        accountSignaturePlaceholder: '<p>你的名字<br>你的公司</p>',
        accountPasswordPlaceholder: '输入邮箱当前密码 / 授权码',
        accountPasswordSaved: '密码已更新，正在重启连接',
        saving: '保存中…',
        accountTest: '测试连接',
        accountTesting: '连接中…',
        accountRemove: '删除',
        accountTestOk: '连接成功，文件夹数',
        accountTestFailed: '连接失败',
        accountNoCredential: '无凭据',
        accountPresetLabel: '服务商预设',
        accountPresetCustom: '自定义 IMAP / POP3',
        accountPresetGmail: 'Gmail',
        accountPresetMicrosoft: 'Microsoft 365 / Exchange',
        accountGmailAuthModeLabel: 'Gmail 登录方式',
        accountGmailModeAppPassword: '应用专用密码（推荐·免配置）',
        accountGmailModeOAuth: 'OAuth 2.0（浏览器授权）',
        accountGmailAppPasswordLabel: '16 位应用专用密码',
        accountGmailAppPasswordPlaceholder: 'xxxx xxxx xxxx xxxx（自动去除空格）',
        accountGmailAppPasswordGuide: '开启 Google 两步验证后，在 Google 账号「安全性 → 应用专用密码」中生成 16 位密码并粘贴即可，空格会自动去除。',
        accountGmailServerPresetSummary: '已自动填入 Gmail 服务器：imap.gmail.com:993 (SSL) · smtp.gmail.com:465 (SSL)',
        accountShowAdvancedServer: '展开高级服务器设置',
        accountHideAdvancedServer: '收起高级服务器设置',
        accountOAuthClientId: 'Google Client ID',
        accountOAuthClientIdPlaceholder: '例如 1234567890-xxxx.apps.googleusercontent.com',
        accountOAuthClientSecret: 'Google Client Secret（桌面应用必填）',
        accountOAuthClientSecretPlaceholder: 'GOCSPX-...',
        accountOAuthClientSecretReusePlaceholder: '留空则复用已保存的 Client Secret',
        accountOAuthLoginHint: 'Gmail 地址（可选，用于预填登录页）',
        accountOAuthGoogleGuide: '在 Google Cloud Console 创建「桌面应用（Desktop app）」OAuth 客户端后填入 Client ID 与 Client Secret。Client ID 会记住在本机浏览器中以便复用，密钥由 Mail Core 用 DPAPI 加密存储。',
        accountOAuthGoogleSignIn: '使用 Google 登录',
        accountOAuthStarting: '正在启动授权…',
        accountOAuthWaiting: '请在浏览器中完成 Google 授权，完成后此处会自动保存账号…',
        accountOAuthOpenPage: '打开授权页',
        accountOAuthCopyLink: '复制链接',
        accountOAuthCopied: '授权链接已复制',
        accountOAuthCancel: '取消授权',
        accountOAuthCancelled: '已取消授权',
        accountOAuthCompleted: 'OAuth 授权成功，账号已保存',
        accountOAuthReauthCompleted: '重新授权成功，连接已刷新',
        accountOAuthClientIdRequired: '请先填写 Google Client ID',
        accountReauthorize: '重新授权',
        accountReauthorizeStart: '打开浏览器重新授权',
        accountReauthorizeHint: '将通过浏览器重新完成 OAuth 2.0 授权并刷新本地加密令牌；Client Secret 留空时默认复用上次保存的值。',
        accountBadgeGmailOAuth: 'Gmail · OAuth 2.0',
        accountBadgeGmailAppPassword: 'Gmail · 应用专用密码',
        accountBadgeMicrosoftOAuth: 'Microsoft 365 · OAuth 2.0',
        accountBadgeOAuth: 'OAuth 2.0',
        accountGraphEndpoint: 'Microsoft Graph · OAuth 2.0',
        accountOAuthMsClientId: 'Entra ID Client ID',
        accountOAuthMsClientIdPlaceholder: '例如 00000000-0000-0000-0000-000000000000',
        accountOAuthMsClientIdRequired: '请先填写 Microsoft Entra ID Client ID',
        accountOAuthMsTenantId: 'Tenant ID（租户 ID）',
        accountOAuthMsTenantHint: '默认 common（同时支持工作/学校账号与个人 Outlook.com）；仅限组织账号填 organizations，或填写企业租户 GUID / 域名。',
        accountOAuthMsLoginHint: 'Microsoft 邮箱地址（可选，用于预填登录页）',
        accountOAuthMsGuide: '在 Microsoft Entra ID 注册公共客户端应用，添加重定向 URI http://localhost（移动和桌面应用程序）并授予 Delegated 权限 Mail.ReadWrite、Mail.Send、User.Read、offline_access。Client ID 会记住在本机以便复用。',
        accountOAuthMsSignIn: '使用 Microsoft 账号登录',
        accountOAuthMsWaiting: '请在浏览器中完成 Microsoft 登录与授权，完成后将自动同步文件夹与收件箱…',
        accountOAuthMsCompleted: 'Microsoft 授权成功，已完成账号添加与首次同步',
        accountReauthorizeMsHint: '将通过浏览器重新完成 Microsoft 365 / Exchange OAuth 2.0 授权并刷新本地加密令牌。',
        securitySsl: 'SSL',
        securityStarttls: 'STARTTLS',
        securityNone: '不加密',
        loading: '加载中…',
        failed: '加载失败',
        retry: '重试',
        refreshStatus: '同步所有账户并刷新',
        phase0: 'Phase 0 骨架：入口与数据通道已打通，邮件同步尚未实现。',
        settingsBackend: 'Mail Core 地址',
        settingsPoll: '自动同步间隔',
        settingsSyncInterval: '自动同步间隔',
        settingsSyncIntervalHint: '单位分钟，填整数；0 表示不自动同步。用于 POP3、Microsoft Graph 增量同步及 IMAP 全文件夹心跳刷新。',
        save: '保存',
        syncIntervalInvalid: '请输入不小于 0 的整数',
        syncIntervalSaved: '已保存',
        settingsCreds: '凭据存储',
        settingsCredsValue: 'Windows DPAPI（由 Mail Core 管理）',
        settingsAccounts: '邮箱账户',
        settingsAccountsValue: '尚未配置',
        minute: '分钟',
        remoteImagesBlocked: '已拦截外部远程图片以保护隐私',
        showRemoteImages: '显示外部图片',
        inlineImagesFailed: '部分内嵌图片无法加载（原始邮件可能未附带或格式不受支持）',
        inlineImagesRetry: '重试加载',
        settingsAutoTriage: '自动总结（DSH Schedule）',
        autoTriageEnable: '新邮件到达时自动触发总结',
        autoTriageScheduleId: 'Schedule 任务 ID',
        autoTriageSchedulePlaceholder: '输入 DSH 活动 Schedule 任务 ID',
        autoTriageMinInterval: '最小触发间隔',
        autoTriageSeconds: '秒',
        autoTriageHint: '需先在 DSH 启用官方 schedule 插件并创建活动任务；新邮件将按 ≥60 秒节流投递，绝不自动发信或标记已处理。',
        autoTriageState: '自动总结状态',
        autoTriageAttached: '已挂载 Schedule',
        autoTriageWaitingSchedule: '已开启（等待 DSH schedule 服务挂载）',
        autoTriageDisabled: '未开启（点击总结手动触发）',
        autoTriageSubmitted: '已投递',
        autoTriageLastError: '最近拒绝/错误',
        autoTriageScheduleRequired: '开启自动总结前请填写 Schedule 任务 ID',
        autoTriageIntervalInvalid: '最小触发间隔须为不小于 60 的整数秒',
        autoTriageSaved: '已保存（配置重载后生效）',
        agentInlineLive: '内联实时会话',
        agentInlineThinking: '思考中…',
        agentInlineOpenFull: '在完整会话中打开',
        agentInlineExpand: '展开对话',
        agentInlineCollapse: '收起对话',
        agentInlineStop: '停止',
        agentInlineEmpty: '直接输入问题即可在此与 Agent 多轮对话，不会跳出当前邮件。',
        agentChipSummarize: '总结邮件',
        agentChipSummarizePrompt: '请总结这封邮件的核心结论、关键背景与需要关注的信息。',
        agentChipDraftReply: '生成回复',
        agentChipDraftReplyPrompt: '请结合这封邮件的上下文，为我起草一封专业、得体的回复邮件。',
        agentChipActionItems: '提取待办与时间',
        agentChipActionItemsPrompt: '请从这封邮件中提取所有待办事项、责任人及关键截止时间。',
        agentChipHistory: '查历史往来',
        agentChipHistoryPrompt: '请先查询同主题及该发件人的历史往来邮件，结合前情脉络帮我梳理当前邮件背景。',
        agentChipAttachments: '解析附件要点',
        agentChipAttachmentsPrompt: '请读取并解析这封邮件的附件内容，提炼关键要点和需要注意的细节。',
        agentChipSentCheckProgress: '查进展与回复',
        agentChipSentCheckProgressPrompt: '请查询同主题及该收件人的最新往来邮件，确认对方是否已回复、目前进展如何，以及有没有需要我处理的遗漏事项。',
        agentChipSentFollowUp: '写跟进 / 催复',
        agentChipSentFollowUpPrompt: '请基于我已发出的这封邮件内容和发送时间，起草一封礼貌、得体的 Follow-up 跟进/催复邮件。',
        agentChipSentCommitments: '核对承诺与节点',
        agentChipSentCommitmentsPrompt: '请梳理我在这封已发邮件里向对方做出的所有承诺、报价/条件、交付项及关键时间节点，方便我复盘与盯进。',
        agentChipSentToTemplate: '沉淀为模板',
        agentChipSentToTemplatePrompt: '请把这封已发邮件提炼成一份可复用的标准邮件模板（抽离可变字段为占位符），整理好标题与正文并在我确认后或直接帮我保存为模板。',
        agentChipSentAttachments: '核对附件要点',
        agentChipSentAttachmentsPrompt: '请读取并回顾我在这封已发邮件里附带的附件内容，提炼关键数据与要点，方便我对外核对或继续跟进。',
        agentChipDraftPolish: '润色与调语气',
        agentChipDraftPolishPrompt: '请帮我润色这封草稿的措辞、逻辑结构与专业礼貌程度，指出可优化之处并给出可直接使用的改写版（如需更正式或更简洁也可给建议）。',
        agentChipDraftPrecheck: '发前体检',
        agentChipDraftPrecheckPrompt: '请对照同主题的历史往来邮件，为这封草稿做一次发前体检：检查是否漏答了对方的问题、数字/日期是否前后矛盾、是否提到附件却漏附或有表述风险。',
        agentChipDraftComplete: '补全正文',
        agentChipDraftCompletePrompt: '请结合同主题历史往来和这封草稿现有的提纲/内容，帮我把正文补充完整，生成一封结构清晰、可直接发送的邮件。',
        agentChipDraftTranslate: '商务翻译 / 改写',
        agentChipDraftTranslatePrompt: '请把这封草稿翻译或改写为地道、专业的商务英文（若原文为英文则译为自然流畅的商务中文），保持邮件礼仪与原意准确。',
        agentChipDraftAttachments: '核对正文与附件',
        agentChipDraftAttachmentsPrompt: '请读取这封草稿的附件内容，核对草稿正文里的数据、版本、标题及引用描述与附件是否完全一致。',
        settingsDefaultModel: 'AI 协作默认模型',
        defaultModelLabel: '默认模型',
        defaultModelFollowDsh: '跟随 DSH 全局默认',
        defaultModelCurrent: '当前',
        defaultModelReasoning: '推理深度',
        defaultModelReasoningAuto: '模型默认',
        defaultModelHint: '收件箱与联系人 AI 协作默认使用该模型；您仍可在单次对话中随时切换。',
        defaultModelSaved: '默认模型已保存',
        defaultModelRefresh: '刷新模型列表',
        defaultModelLoading: '正在加载可用模型…',
        defaultModelUnavailable: '当前 DSH 环境暂不支持读取模型目录，将使用 DSH 全局默认模型。',
        defaultModelEmpty: '尚未配置可用模型，请先在 DSH 设置中配置模型提供方与密钥。',
        defaultModelCustomMissing: '已保存（不在当前目录中）',
        agentModelLabel: '切换 AI 协作模型',
        agentModelSwitching: '切换模型中…',
        agentModelSwitchFailed: '切换模型失败',
        agentPaneToggle: 'AI 协作',
        agentPaneExpand: '展开 AI 协作区',
        agentPaneCollapse: '收起 AI 协作区',
        agentSendHint: 'Enter 发送 · Shift+Enter 换行',
        // 知识库文件管理器重构
        kbAllTypes: '全部文件',
        kbSelectAll: '全选',
        kbClearSelection: '取消选择',
        kbMoveTo: '移动至',
        kbMoveApply: '移动',
        kbMoveRoot: '根目录（未归类）',
        kbAiCollab: 'AI 协作',
        kbAiCollabNeedSelect: '请先勾选至少 1 个文件或摘要',
        kbAiAttachedNotice: '已将所选文件带入 DSH 对话框',
        kbViewDetails: '详细信息',
        kbViewLarge: '大图标',
        kbViewMedium: '中图标',
        kbViewSmall: '小图标',
        kbColName: '名称',
        kbColType: '类型 / 大小',
        kbColSource: '来源 / 文件夹',
        kbColDate: '时间',
        kbPreviewTitle: '文件预览',
        kbPreviewClose: '关闭预览',
        kbPreviewOpenSystem: '系统打开',
        kbPreviewReveal: '定位文件',
        kbPreviewAskAi: '转入 AI 协作',
        kbPreviewOfficeLoading: '正在通过 DSH 转换预览…',
        kbPreviewUnsupported: '当前文件格式暂不支持直接内嵌预览，可点击「系统打开」或转入 AI 协作解析。',
        kbPreviewZoomIn: '放大',
        kbPreviewZoomOut: '缩小',
        kbPreviewZoomReset: '100%',
        kbNewSubfolder: '新建子文件夹',
        kbDoubleClickHint: '双击文件可在右侧分栏预览；勾选文件后点「AI 协作」将自动带入对话框。',
        kbChipKeyPoints: '提炼核心要点',
        kbChipKeyPointsPrompt: '请通读所选知识库文件，提炼核心要点、关键结论与重要数据。',
        kbChipCompare: '对比多份文件',
        kbChipComparePrompt: '请对比所选多份文件的内容异同、关键条款变化与潜在冲突。',
        kbChipDraftReport: '起草汇报/邮件',
        kbChipDraftReportPrompt: '请基于所选资料，帮我起草一封结构清晰的对外回复邮件或汇报摘要。',
        kbChipOrganize: '整理归档建议',
        kbChipOrganizePrompt: '请根据所选文件内容，给出清晰的命名规范、文件夹归档与标签整理建议。',
        // 模板 AI 协作与导出
        templateAiTitle: '模板 AI 协作',
        templateExport: '导出',
        templateExportMd: '导出 Markdown',
        templateExportJson: '导出 JSON',
        templateExported: '模板已导出',
        templateUpdated: '模板已更新',
        tplChipCreate: '新建邮件模板',
        tplChipCreatePrompt: '请帮我设计并创建一个专业的邮件模板，并直接保存到模板库。',
        tplChipPolish: '优化当前模板',
        tplChipPolishPrompt: '请润色并优化当前正在编辑的邮件模板，使语气更得体、结构更清晰，然后直接更新保存。',
        tplChipSend: '用此模板发信',
        tplChipSendPrompt: '请帮我用当前模板起草一封待发送草稿并提交发送审批。',
        tplChipExport: '导出模板文件',
        tplChipExportPrompt: '请将当前邮件模板导出为 Markdown 文件保存到邮件工作区目录。',
        // 新建邮件直发
        composeSentDirect: '邮件已发送',
        // 发件人名片浮窗
        cardCopy: '复制',
        cardCopied: '已复制',
        cardExternalWarning: '外部邮箱，请注意信息安全',
        cardBlockedBadge: '已拉黑',
        cardViewHistory: '查看往来邮件',
        cardCompose: '写信',
        cardBlock: '拉黑',
        cardUnblock: '取消拉黑',
        cardAddContact: '添加为联系人',
        cardInContacts: '已在通讯录',
        cardContactAdded: '已添加到通讯录（未分类）',
        cardBlockedDone: '已拉黑并移入黑名单',
        cardUnblockedDone: '已取消拉黑',
        // 通讯录分类与 AI 名片建档
        contactGroupLabel: '分类',
        contactGroupUncategorized: '未分类',
        contactGroupBlacklist: '黑名单',
        contactGroupNew: '新建分类',
        contactGroupPlaceholder: '输入分类名称',
        contactGroupDeleteConfirm: '删除该分类？分类下的联系人将自动移回「未分类」，不会被删除。',
        contactNewAiHint: '可将联系人的名片图片、截图或图文信息直接拖入右侧 DSH 对话框，让 Agent 自动识别并建档；未具体说明分类时固定加入「未分类」。',
        contactNewChipCard: '识别名片创建联系人',
        contactNewChipCardPrompt: '请识别我拖入或粘贴的名片/图文信息，提取姓名、邮箱、电话、公司、职位和备注，并调用工具自动创建联系人（如未说明分类则固定加入未分类）。',
        contactNewChipText: '从图文提取并建档',
        contactNewChipTextPrompt: '请从我提供的图文/签名信息中整理联系人资料并自动保存到通讯录（未指定分类时归入未分类）。',
        contactNewChipFromMail: '从最近邮件添加发件人',
        contactNewChipFromMailPrompt: '请查看最近的收件箱发件人，帮我整理还未建档的重要联系人并询问是否创建。',
        contactAiCreated: 'Agent 已自动创建联系人',
        // 设置 5 分类精简
        settingsCatGeneral: '通用',
        settingsCatAccounts: '账户',
        settingsCatAi: 'AI 模型',
        settingsCatStorage: '数据与存储',
        settingsCatStatus: '系统状态',
        settingsAddAccountToggle: '＋ 添加邮箱账户',
        settingsAddAccountClose: '收起表单',
        // 侧栏折叠
        sidebarCollapse: '收起侧栏',
        sidebarExpand: '展开侧栏',
        // Agent 工具注入模式
        settingsToolMode: 'Agent 工具注入模式',
        toolModeCompact: '精简模式 · 4 工具（推荐，省 ~80% 上下文）',
        toolModeFull: '完整模式 · 32 个独立工具',
        toolModeHint: '精简模式仅注入 mail_help、mail_call 与独立发信审批工具（mail_request_approval / mail_send_draft），大幅减少非邮件会话的上下文占用；切换后将自动重载插件生效。',
        toolModeSaved: '已保存工具注入模式',
        // 动态邮箱文件夹
        navGroupOtherFolders: '其它文件夹',
        refreshFolders: '刷新文件夹列表',
        customFolderEmptyHint: '该文件夹暂无邮件，可点击右上角刷新同步。',
        // 日历与日程管理
        calendar: '日历',
        calendarSearchPlaceholder: '搜索日程标题、地点或参会人…',
        settingsCatCalendar: '日历与同步',
        calViewMonth: '月',
        calViewWeek: '周',
        calViewDay: '日',
        calViewAgenda: '日程列表',
        calToday: '今天',
        calPrev: '上一周期',
        calNext: '下一周期',
        calNewEvent: '新建日程',
        calSync: '同步日历',
        calSyncing: '同步中…',
        calImportIcs: '导入 .ics',
        calExportIcs: '导出 .ics',
        calAllSources: '全部日历',
        calNoEvents: '当前时间段暂无日程',
        calNoEventsHint: '点击右上角「新建日程」，或从任意邮件一键转为日程。',
        calAllDay: '全天',
        calMoreCount: '还有 {n} 项',
        calWeekdaysShort: '一,二,三,四,五,六,日',
        calEventDetail: '日程详情',
        calSelectEventHint: '点击日程查看详情、参会人状态与来源邮件',
        calEditEvent: '编辑',
        calDeleteEvent: '删除',
        calDeleteSeries: '删除整个系列',
        calDeleteOccurrence: '仅删除本次',
        calDeleteConfirm: '确定要删除该日程吗？',
        calExportEvent: '导出 .ics',
        calJoinMeeting: '加入会议',
        calSourceEmail: '来源邮件',
        calOpenSourceEmail: '查看来源邮件',
        calAttendees: '参会人',
        calOrganizer: '组织者',
        calLocation: '地点',
        calMeetingUrl: '会议链接',
        calNotes: '备注',
        calRecurrence: '重复',
        calReminder: '提醒',
        calCalendarSource: '所属日历',
        calStatusConfirmed: '已确认',
        calStatusTentative: '待定',
        calStatusCancelled: '已取消',
        calRsvpAccepted: '已接受',
        calRsvpTentative: '暂定',
        calRsvpDeclined: '已拒绝',
        calRsvpNeedsAction: '待回复',
        calConflictSyncTitle: 'CalDAV 同步冲突（远端与本地均已修改）',
        calKeepLocal: '保留本地版本并覆盖远端',
        calKeepRemote: '采纳远端版本',
        calCreateTitle: '新建日程',
        calEditTitle: '编辑日程',
        calFieldTitle: '标题',
        calFieldTitlePlaceholder: '例如：Q2 产品评审会',
        calFieldStart: '开始时间',
        calFieldEnd: '结束时间',
        calFieldTimezone: '时区',
        calFieldColor: '颜色标记',
        calFieldAccentColor: '颜色标记（强调竖条）',
        calColorFollowCalendar: '跟随日历',
        calCustomizeColor: '自定义日历底色',
        calColorPresets: '预设底色',
        calColorCustom: '自由调色',
        calColorApply: '应用',
        calColorPreview: '效果预览',
        calColorPreviewSample: '10:00 产品评审会',
        calColorInvalidHex: '请输入有效色值（如 #3b82f6）',
        calFieldDescription: '日程说明 / 议程',
        calFieldAttendeesPlaceholder: '输入参会人邮箱或姓名搜索通讯录，按回车添加',
        calRepeatNone: '不重复',
        calRepeatDaily: '每天',
        calRepeatWeekly: '每周',
        calRepeatWeekdays: '每个工作日（周一至周五）',
        calRepeatMonthly: '每月',
        calRepeatYearly: '每年',
        calRepeatEndNever: '永不结束',
        calRepeatEndCount: '重复次数',
        calRepeatEndUntil: '截止日期',
        calReminderNone: '无提醒',
        calReminder0: '日程开始时',
        calReminder5: '提前 5 分钟',
        calReminder10: '提前 10 分钟',
        calReminder15: '提前 15 分钟',
        calReminder30: '提前 30 分钟',
        calReminder60: '提前 1 小时',
        calReminder1440: '提前 1 天',
        calConflictWarning: '与已有日程时间冲突：',
        calSendInviteCheck: '保存后直接向参会人发送 .ics 会议邀请邮件',
        calSendInviteHint: '将通过所选邮箱账户发送标准 RFC 6047 会议邀请（包含内联邀请与 .ics 附件）。',
        calSaveBtn: '保存日程',
        calSaving: '正在保存…',
        calSaved: '日程已保存',
        calInviteSent: '会议邀请已发送',
        calTitleRequired: '请输入日程标题',
        calTimeInvalid: '结束时间必须晚于开始时间',
        calConvertFromEmail: '转为日程',
        calInviteCardTitle: '会议邀请',
        calInviteMethodRequest: '邀请',
        calInviteMethodCancel: '取消通知',
        calInviteMethodReply: '参会回复',
        calInviteAccept: '接受',
        calInviteTentative: '暂定',
        calInviteDecline: '拒绝',
        calInviteImportOnly: '仅加入日历',
        calInviteViewInCal: '在日历中查看',
        calInviteHydrate: '解析 .ics 会议邀请',
        calInviteStatusImported: '已加入日历',
        calInviteStatusResponded: '已回复',
        calInviteRsvpSuccess: '已回复并同步到日历',
        calInviteImportSuccess: '已加入本地日历',
        calInviteCancelledNotice: '组织者已取消此会议',
        calReminderSoon: '分钟后开始',
        calReminderNow: '即将开始',
        calReminderSnooze5: '稍后 5 分钟',
        calReminderView: '查看日程',
        calReminderDismiss: '知道了',
        calSettingsPrefsTitle: '提醒与自动同步',
        calSettingsReminders: '启用应用内日程提醒弹窗',
        calSettingsRemindersHint: 'DSH 运行期间在日程开始前弹出提醒卡片，支持一键稍后提醒。',
        calSettingsDesktopNotify: '同时发送系统桌面通知',
        calSettingsDesktopNotifyHint: '需要浏览器/桌面端通知权限，开启时将向系统请求授权。',
        calSettingsSyncInterval: '日历自动同步间隔（分钟）',
        calSettingsSyncIntervalHint: '0 表示仅手动同步；最小间隔为 1 分钟，默认 5 分钟（覆盖 CalDAV / Google / Exchange / .ics 订阅）。',
        calSettingsSourcesTitle: '日历源与在线同步',
        calSettingsAddTitle: '添加在线日历',
        calSettingsTabCaldav: 'CalDAV',
        calSettingsTabGoogle: 'Google 日历',
        calSettingsTabGraph: 'Microsoft 365 / Exchange',
        calSettingsTabIcs: '.ics 订阅（只读）',
        calSettingsAddCaldav: '添加 CalDAV 日历',
        calSettingsGoogleAccount: '选择已授权的 Gmail (OAuth 2.0) 账户',
        calSettingsGoogleHint: '使用 Google Calendar API v3 双向同步。需在 Google Cloud 启用 Google Calendar API；旧账号如提示缺少日历权限，请在「邮箱账户」中点击一次「重新授权」。',
        calSettingsNoGoogleOAuth: '尚未绑定 OAuth 2.0 模式的 Gmail 账户。若你使用的是应用专用密码模式，可点击下方按钮改用「.ics 订阅链接」导入 Google 日历私有 iCal 地址。',
        calSettingsSwitchToIcs: '改用 .ics 订阅链接',
        calSettingsDiscoverGoogle: '发现 Google 日历',
        calSettingsGraphAccount: '选择已授权的 Microsoft 365 / Exchange 账户',
        calSettingsGraphHint: '使用 Microsoft Graph Calendar API 双向同步。需在 Entra ID 添加 Calendars.ReadWrite 权限；旧账号如提示缺少权限，请在「邮箱账户」中点击一次「重新授权」。',
        calSettingsNoGraphAccount: '尚未绑定 Microsoft 365 / Exchange 账户。请先在「设置 → 邮箱账户」中使用 Microsoft OAuth 登录。',
        calSettingsDiscoverGraph: '发现 Exchange / Outlook 日历',
        calSettingsIcsUrl: '日历订阅地址（支持 https:// 或 webcal://）',
        calSettingsIcsName: '自定义日历名称（留空则自动识别）',
        calSettingsIcsHint: '支持 Google 日历「iCal 格式的私密地址」、Outlook 发布的 .ics 或任意公开节假日日历链接（只读定时拉取）。',
        calSettingsProbeIcs: '测试并预览日历',
        calSettingsSubscribeDirect: '直接订阅并同步',
        calSettingsEventCount: '{n} 个日程',
        calSettingsPreset: '服务商预设',
        calSettingsPresetCustom: '自定义 CalDAV 服务器',
        calSettingsUrl: 'CalDAV 服务器地址',
        calSettingsUsername: '用户名 / 邮箱',
        calSettingsPassword: '应用专用密码 / 授权码',
        calSettingsReuseAccount: '复用已有邮箱账户的密码/授权码',
        calSettingsReuseAccountSelect: '选择邮箱账户',
        calSettingsDiscover: '测试并发现日历',
        calSettingsDiscovering: '正在发现远端日历…',
        calSettingsDiscoveredEmpty: '未发现可用日历集合，请检查服务器地址与凭据。',
        calSettingsDiscoveredTitle: '已发现远端日历（勾选要导入的日历）',
        calSettingsImportSelected: '导入选中日历',
        calSettingsLocalBadge: '本地',
        calSettingsCaldavBadge: 'CalDAV',
        calSettingsGoogleBadge: 'Google',
        calSettingsGraphBadge: 'Exchange',
        calSettingsIcsBadge: 'ICS 订阅',
        calReadOnlyBadge: '只读',
        calSettingsLastSync: '上次同步',
        calSettingsNeverSynced: '尚未同步',
        calSettingsSyncNow: '立即同步',
        calSettingsDeleteSource: '移除',
        calSettingsSaved: '日历设置已保存',
        calAiTitle: '日程 AI 助手',
        calAiChipToday: '今日日程总览',
        calAiChipTodayPrompt: '请梳理我今天与接下来几天的日程安排，标出时间紧张或可能冲突的时段，并提醒我需要提前准备的会议。',
        calAiChipFreeSlots: '查找本周空闲时段',
        calAiChipFreeSlotsPrompt: '请调用空闲时段查询工具，帮我找出本周工作日（09:00–18:00）可安排 1 小时会议的推荐空闲时间段。',
        calAiChipPrep: '准备会议议程与要点',
        calAiChipPrepPrompt: '请结合我当前选中的日程（以及关联邮件或相关历史往来），帮我整理一份简明会议议程与会前准备清单。',
        calAiChipNew: '帮我安排新会议',
        calAiChipNewPrompt: '我想安排一个新会议，请先查看我未来 3 天的忙闲情况，再帮我建议 2 个合适的时间并在我确认后创建日程。',
      },
      en: {
        nav: 'Mail',
        title: 'Mail',
        inbox: 'Inbox',
        sent: 'Sent',
        sentFolderMissing: 'No "Sent" folder found. Run "Test connection" in Settings once to load the folder list.',
        sentEmpty: 'Sent is empty',
        sentEmptyHint: 'Use the sync button at the top right to fetch sent mail from the server.',
        earlierMail: 'Earlier message',
        forwardedFrom: 'Forwarded from',
        clickToExpand: 'Click to expand',
        clickToCollapse: 'Click to collapse',
        deleted: 'Deleted',
        junk: 'Junk',
        historyMail: 'Archive',
        templates: 'Templates',
        contacts: 'Contacts',
        searchPlaceholder: 'Search contacts, subjects, mail bodies',
        searchFilesPlaceholder: 'Search file names and source mails',
        kbDeleteFile: 'Delete file',
        kbDeleteConfirmTitle: 'Delete this item?',
        kbDeleteSummary: 'Delete summary',
        kbSummaryDeleted: 'Summary deleted',
        kbDeleteConfirmBody: 'Summaries are removed from the knowledge base; files only lose the local copy and can be downloaded again.',
        kbDeleted: 'Local file deleted',
        searchResults: 'Search results',
        searchEmpty: 'No matching mail',
        folderMissing: 'Folder not found. Run "Test connection" in Settings once to load the folder list.',
        templateNew: 'New template',
        templateName: 'Template name',
        templateSubject: 'Default subject',
        templateBody: 'Body',
        templateSave: 'Save',
        templateDelete: 'Delete',
        templateSaved: 'Saved',
        templatesEmpty: 'No templates yet',
        contactNew: 'New contact',
        contactName: 'Name',
        contactEmail: 'Email',
        contactPhone: 'Phone',
        contactCompany: 'Company',
        contactTitle: 'Title',
        contactNotes: 'Notes',
        contactSave: 'Save',
        contactDelete: 'Delete',
        contactSaved: 'Saved',
        contactsEmpty: 'No contacts yet',
        contactChatTitle: 'Ask the Agent about this contact',
        contactChatPlaceholder: 'e.g. Draft a formal reply to this person… (Enter to send, Shift+Enter for newline)',
        contactChatCopy: 'Copy prompt',
        contactChatCopied: 'Copied to clipboard',
        contactChatHint: 'Chat live with the Agent right here (reuses the session bound to this contact email, with one-click full session view or prompt copy).',
        contactChipHistory: 'Review email history',
        contactChipDraftEmail: 'Draft follow-up email',
        contactChipFollowUp: 'List action items',
        reply: 'Reply',
        replyAll: 'Reply all',
        forward: 'Forward',
        send: 'Send',
        composeTitle: 'Compose',
        composeNew: 'New mail',
        composeTo: 'To',
        composeCc: 'Cc',
        composeBcc: 'Bcc',
        composeToPlaceholder: 'Type an email and press Enter (paste multiple supported)',
        composeCcPlaceholder: 'Add Cc recipients (optional)',
        composeBccPlaceholder: 'Add Bcc recipients (hidden from others)',
        composeAddBcc: 'Add Bcc',
        composeRemoveBcc: 'Remove Bcc',
        composeSeparateSend: 'Separate send',
        composeCancelSeparateSend: 'Cancel separate',
        composeSeparateSendHint: 'Separate send: each recipient gets an individual private email',
        composeSeparateSending: 'Sending individually',
        composeSeparateSentAll: 'Sent individually to all recipients',
        composeSeparatePartial: 'Some sends failed; failed recipients remain in To for retry',
        composeEditRecipient: 'Edit address',
        composeRemoveRecipient: 'Remove recipient',
        composeInvalidRecipient: 'Invalid email format — click the pencil icon to fix',
        composeInvalidRecipientError: 'Some recipient addresses are invalid. Please fix the highlighted items before sending.',
        composeRecipientRequired: 'Please enter at least one recipient',
        composePickContacts: 'Pick from contacts',
        composeContactPickerTitle: 'Select contacts',
        composeContactPickerSearch: 'Search name, email, or company',
        composeContactPickerAll: 'All',
        composeContactPickerUncategorized: 'Uncategorized',
        composeContactPickerEmpty: 'No matching contacts',
        composeContactPickerApply: 'Apply',
        composeSuggestSourceContact: 'Contact',
        composeSuggestSourceHistory: 'History',
        composeSuggestEscHint: '↑↓ select · Enter insert · ESC close',
        composeSubject: 'Subject',
        composeBody: 'Body',
        composeReplyPlaceholder: 'Write your reply...',
        composeBodyPlaceholder: 'Write your message...',
        composeShowQuote: 'Show quote',
        composeHideQuote: 'Hide quote',
        composeRemoveQuote: 'Remove quote',
        composeRestoreQuote: 'Restore quote',
        composeQuoteRemoved: 'Quoted email removed',
        composeLink: 'Link',
        composeLinkText: 'Text (optional)',
        composeLinkUrl: 'URL',
        composeLinkApply: 'Insert link',
        composeLinkPrompt: 'Enter the link URL',
        composeClearFormat: 'Clear formatting',
        composeInsertSignature: 'Insert signature',
        composeSourceOn: 'HTML source',
        composeSourceOff: 'Back to editor',
        composeNoSignature: 'This account has no signature yet',
        composeClose: 'Close',
        composeCopyBody: 'Copy mail',
        composeCopied: 'Copied',
        composeSendBlocked: 'Sending saves the draft and requests approval first; approving happens in the Approvals rail, and the Core verifies the content hash before sending.',
        composeSubmit: 'Send',
        composeSaveDraft: 'Save as draft',
        composeDraftSaved: 'Saved to drafts — you can send it later',
        composePendingHint: 'Submitted for approval — it is sent only after you approve it in the rail.',
        approveAndSend: 'Approve and send',
        rejectApproval: 'Reject',
        approvalSendHint: 'Sending is agent-initiated and confirmed through the DSH approval prompt. Use "Copy send command" and paste it into the conversation.',
        copySendCommand: 'Copy send command',
        sendCommandCopied: 'Command copied',
        backupTitle: 'Database backup',
        loadOlder: 'Load older mail',
        backupNow: 'Back up now',
        backupRestore: 'Restore',
        backupRestoreTitle: 'Restore database from backup?',
        backupRestoreBody: 'The current database is saved as pre-restore-*.db first, then this backup replaces it and the Core restarts.',
        backupRestored: 'Restored',
        backupDone: 'Backup created',
        backupEmpty: 'No backups yet — use the backup button first',
        backupDirLabel: 'Backup folder',
        backupRestoreManual: 'Restore from file',
        backupRestoreManualHint: 'Full path of a backup file inside the backup folder',
        backupsRecent: 'Recent backups',
        settingsBackupHint: 'Backups go to backups/ under the data directory; the Core also backs up automatically before a migration.',

        deleteMail: 'Delete',
        idleState: 'Live push (IDLE)',
        idleWaiting: 'waiting',
        cleanupTitle: 'Body cleanup',
        cleanupHint: 'Purges bodies of mails older than 30 days that have a summary and are not pending. Subjects, senders, summaries and locators stay.',
        cleanupPreview: 'Preview',
        cleanupRun: 'Run cleanup',
        cleanupCandidates: 'candidates',
        cleanupDone: 'cleaned',
        cleanupNoSummary: 'skipped (no summary)',
        cleanupTodo: 'skipped (pending)',
        cleanupConfirmTitle: 'Purge old mail bodies?',
        cleanupConfirmBody: 'Only qualifying bodies are removed; attachments and summaries stay.',
        dataDirTitle: 'Database location',
        dataDirPick: 'Choose folder',
        dataDirHint: 'Switching copies the database, attachments and backups to the new folder, then restarts the Core. The new folder is independent afterwards.',
        dataDirSaved: 'Switched',
        workspaceTitle: 'Mail workspace',
        workspacePick: 'Choose folder',
        workspaceHint: 'Every mail conversation lives in this workspace; the same sender reuses one conversation.',
        workspaceSaved: 'Saved',
        todoSummary: 'Summarize',
        todoDone: 'Mark done',
        todoBody: '邮件内容',
        todoShowMore: '展开全文',
        todoShowLess: '收起',
        todoBody: 'Mail body',
        todoShowMore: 'Show full text',
        todoShowLess: 'Collapse',
        todoSummarized: 'Summarized',
        todoSummaryHint: 'Hands the mail to the agent: it loads context first and asks how to handle any existing summary.',
        todoSessionFailed: 'Could not open a session; the prompt was copied to the clipboard',
        todoSessionDraftOpened: 'Opened a new session with the prompt in the composer — press send',
        attachmentHint: 'The agent can only read an attachment after it is downloaded; before that we store only the filename and size.',
        attachmentTitle: 'Attachments to review',
        attachmentAnalyze: 'Download for analysis',
        attachmentFetched: 'Downloaded',
        attachmentFrom: 'From',
        attachmentSize: 'Size',
        restoreMail: 'Restore',
        restoredOk: 'Restored to',
        confirmDeleteTitle: 'Delete this message?',
        confirmDeleteToTrash: 'The message will move to Deleted.',
        confirmDeletePermanent: 'The message will be deleted permanently.',
        deleteConfirm: 'Delete',
        cancel: 'Cancel',
        selectAll: 'Select all',
        selectedCount: 'selected',
        markRead: 'Mark as read',
        markUnread: 'Mark as unread',
        markAllRead: 'Mark all read',
        moveTo: 'Move to…',
        movePick: 'Pick a folder',
        moveConfirm: 'Move',
        deletedOk: 'Deleted',
        deleteLocalOnly: 'POP3 account: only the local copy was removed; the server copy remains.',

        sentOk: 'Sent',
        decidedByUser: 'approved by user',
        decidedByPolicy: 'auto (policy)',
        decidedByAgent: 'approved by agent',
        approvalExpired: 'expired',
        agentChatTitle: 'Ask the Agent about this mail',
        agentChatPlaceholder: 'e.g. Draft a reply confirming the meeting on Friday 9:30…',
        agentChatSend: 'Discuss in a session',
        agentChatCopy: 'Copy prompt',
        agentChatResize: 'Drag to resize, double-click to reset',
        todo: 'Follow-ups',
        ai: 'AI workspace',
        drafts: 'Drafts',
        approvals: 'Approvals',
        knowledge: 'Knowledge',
        settings: 'Settings',
        settingsStatus: 'Status',
        settingsSync: 'Receiving & sync',
        settingsStorage: 'Data location',
        settingsBackup: 'Database backup',
        accounts: 'Accounts',
        allAccounts: 'All accounts',
        resize: 'Resize',
        resizeHint: 'Drag to resize, double-click to reset',
        noAccount: 'No mailbox configured',
        noAccountHint: 'Accounts and folders appear here once IMAP is wired up in Phase 1.',
        messages: 'Messages',
        noMessages: 'No messages',
        noMessagesHint: 'Once syncing works, this list shows sender, subject, summary and labels.',
        syncNow: 'Sync now',
        noSubject: '(no subject)',
        selectMessage: 'Select a message',
        selectMessageHint: 'Body, thread and AI analysis render on the right.',
        aiPanel: 'AI analysis',
        aiPanelHint: 'Summary, category, entities, amounts and action items appear here.',
        emptyList: 'None',
        pendingAi: 'Pending',
        todoDetailTitle: 'Follow-up detail',
        todoDetailHint: 'Pick a follow-up on the left to see the item, its source mail, due date and owner.',
        draftDetailTitle: 'Draft detail',
        draftDetailHint: 'Recipients, subject, body preview and approval state appear here.',
        approvalPending: 'Awaiting approval',
        approvalHistory: 'Approval history',
        approvalHistoryEmpty: 'No approval history',
        collapseHistory: 'Collapse approval history',
        expandHistory: 'Expand approval history',
        approvalPendingLabel: 'pending',
        bodyViewHtml: 'HTML',
        bodyViewText: 'Plain text',
        approvalStateApproved: 'approved',
        approvalStateRejected: 'rejected',
        approvalStateExpired: 'expired',
        approvalHistoryHint: 'Approved and rejected actions stay here.',
        back: 'Back',
        approvalDetailTitle: 'Approval detail',
        approvalDetailHint: 'Action type, target account, recipients, body, attachments, impact and expiry appear here.',
        kbSummaries: 'Summaries',
        kbDocs: 'Documents',
        kbSheets: 'Spreadsheets',
        kbImages: 'Images',
        kbCalendar: 'Calendar',
        kbArchives: 'Archives',
        kbVideos: 'Videos',
        kbOther: 'Other',
        kbNoText: 'Nothing to show',
        kbContacts: 'Contacts',
        kbCompanies: 'Companies',
        kbProjects: 'Projects',
        kbFiles: 'File types',
        kbDetailTitle: 'Knowledge entries',
        kbDetailHint: 'Pick a category on the left to list its entries here.',
        kbViewByType: 'By type',
        kbViewByFolder: 'Folders',
        kbFolderAll: 'All items',
        kbFolderUnfiled: 'Unfiled',
        kbFolderCreate: 'New folder',
        kbFolderNamePlaceholder: 'New folder name…',
        kbFolderRename: 'Rename',
        kbFolderDelete: 'Delete folder',
        kbFolderDeleteConfirmTitle: 'Delete this folder?',
        kbFolderDeleteConfirmBody: 'Only the folder grouping is removed. Summaries and local files are kept and remain visible under Unfiled or By type.',
        kbFolderDeleted: 'Folder deleted',
        kbFolderCreated: 'Folder created',
        kbFolderRenamed: 'Folder renamed',
        kbFolderEmpty: 'No items in this folder',
        kbFolderEmptyHint: 'Drag items onto a folder, or assign them from the detail panel or bulk toolbar.',
        kbFolderAssignTitle: 'Folders',
        kbFolderAssignPick: 'Pick a folder…',
        kbFolderAssignAdd: 'Add to folder',
        kbFolderAssignMove: 'Move to',
        kbFolderRemoveItem: 'Remove',
        kbFolderNone: 'Not in any folder yet',
        kbFolderBatchLabel: 'Assign selected',
        kbFolderDropHint: 'Drop item here to file',
        navGroupAi: 'AI Workspace',
        navGroupMail: 'Mailboxes',
        navGroupTools: 'Workspace',
        filterAll: 'All',
        filterUnread: 'Unread',
        approvalsToggle: 'Approvals',
        sidebarToggle: 'Toggle navigation',
        accountSwitcher: 'Switch account',
        dateYesterday: 'Yesterday',
        dateDaysAgo: 'd ago',
        bentoSchema: 'SQLite Schema',
        bentoIdle: 'IMAP IDLE',
        bentoAutoTriage: 'Auto-Triage',
        searchShortcutHint: '/',
        aiQueue: 'Pending',
        aiDone: 'Done',
        aiEmptyTitle: 'Nothing pending',
        aiEmptyHint: 'After AI processes new mail, items appear here as cards: pending content on the left, collapsible AI collaboration on the right.',
        aiDoneEmpty: 'Nothing processed yet',
        prevCard: 'Previous',
        nextCard: 'Next',
        cardPendingContent: 'Pending content',
        cardChat: 'Chat with the Agent',
        cardChatEmpty: 'No messages yet',
        cardChatPlaceholder: 'Ask the Agent to handle this…',
        actDone: 'Mark done',
        actLater: 'Later',
        actDelete: 'Delete',
        backend: 'Mail service',
        connected: 'connected',
        offline: 'offline',
        coreState: 'Mail Core',
        coreVersion: 'Core version',
        coreDb: 'Database',
        coreDataDir: 'Data directory',
        coreError: 'Core error',
        accountsEmpty: 'No mailbox accounts yet',
        accountAdd: 'Add mailbox account',
        accountAddress: 'Address',
        accountDisplayName: 'Display name (optional)',
        accountHostImap: 'IMAP host',
        accountHostPop3: 'POP3 host',
        accountImapPort: 'Port',
        accountSecurity: 'Encryption',
        protocolLabel: 'Incoming protocol',
        protocolImap: 'IMAP',
        protocolPop3: 'POP3',
        smtpSection: 'Sending (SMTP)',
        smtpHost: 'SMTP host',
        smtpPort: 'SMTP port',
        smtpSecurity: 'SMTP encryption',
        smtpOptionalHint: 'Optional: leave it empty to read mail without sending.',
        accountUsername: 'Username',
        usernameHint: 'Defaults to the address; change it only if the server expects another login name.',
        accountPassword: 'Password / app password',
        passwordHint: 'Encrypted with Windows DPAPI before storage; the plugin process never sees the plaintext.',
        accountSubmit: 'Save account',
        accountSubmitting: 'Saving…',
        accountSaved: 'Account saved',
        accountFailed: 'Save failed',
        accountPassword: 'Password',
        accountPasswordField: 'Password',
        accountSignature: 'Signature',
        accountSignatureSaved: 'Signature saved',
        accountSignatureHint: 'HTML and inline images supported; appended to the bottom of new / reply / forward mail.',
        accountSignatureImage: 'Insert image',
        accountSignatureTemplate: 'Card template',
        accountSignaturePreview: 'Preview',
        accountSignatureHidePreview: 'Hide preview',
        accountSignatureImageAdded: 'Image inserted',
        accountSignatureImageFailed: 'Image upload failed',
        accountSignaturePlaceholder: '<p>Your Name<br>Company</p>',
        accountPasswordPlaceholder: 'Current mailbox password / app password',
        accountPasswordSaved: 'Password updated, restarting connection',
        saving: 'Saving…',
        accountTest: 'Test connection',
        accountTesting: 'Connecting…',
        accountRemove: 'Remove',
        accountTestOk: 'Connected, folders',
        accountTestFailed: 'Connection failed',
        accountNoCredential: 'no credential',
        accountPresetLabel: 'Provider preset',
        accountPresetCustom: 'Custom IMAP / POP3',
        accountPresetGmail: 'Gmail',
        accountPresetMicrosoft: 'Microsoft 365 / Exchange',
        accountGmailAuthModeLabel: 'Gmail sign-in method',
        accountGmailModeAppPassword: 'App Password (Recommended · Zero setup)',
        accountGmailModeOAuth: 'OAuth 2.0 (Browser sign-in)',
        accountGmailAppPasswordLabel: '16-character App Password',
        accountGmailAppPasswordPlaceholder: 'xxxx xxxx xxxx xxxx (spaces stripped automatically)',
        accountGmailAppPasswordGuide: 'Enable 2-Step Verification in your Google Account, then generate a 16-character password under Security -> App passwords. Pasted spaces are stripped automatically.',
        accountGmailServerPresetSummary: 'Gmail servers pre-filled: imap.gmail.com:993 (SSL) · smtp.gmail.com:465 (SSL)',
        accountShowAdvancedServer: 'Show advanced server settings',
        accountHideAdvancedServer: 'Hide advanced server settings',
        accountOAuthClientId: 'Google Client ID',
        accountOAuthClientIdPlaceholder: 'e.g. 1234567890-xxxx.apps.googleusercontent.com',
        accountOAuthClientSecret: 'Google Client Secret (required for Desktop app)',
        accountOAuthClientSecretPlaceholder: 'GOCSPX-...',
        accountOAuthClientSecretReusePlaceholder: 'Leave blank to reuse saved Client Secret',
        accountOAuthLoginHint: 'Gmail address (optional login hint)',
        accountOAuthGoogleGuide: 'Create a Desktop app OAuth client in Google Cloud Console and paste your Client ID and Client Secret. Client ID is remembered locally for convenience; tokens and secret are DPAPI-encrypted by Mail Core.',
        accountOAuthGoogleSignIn: 'Sign in with Google',
        accountOAuthStarting: 'Starting authorization…',
        accountOAuthWaiting: 'Finish signing in with Google in your browser. This account will be saved automatically once approved…',
        accountOAuthOpenPage: 'Open sign-in page',
        accountOAuthCopyLink: 'Copy link',
        accountOAuthCopied: 'Authorization link copied',
        accountOAuthCancel: 'Cancel authorization',
        accountOAuthCancelled: 'Authorization cancelled',
        accountOAuthCompleted: 'OAuth authorization complete; account saved',
        accountOAuthReauthCompleted: 'Re-authorization complete; connection refreshed',
        accountOAuthClientIdRequired: 'Please enter a Google Client ID first',
        accountReauthorize: 'Re-authorize',
        accountReauthorizeStart: 'Open browser to re-authorize',
        accountReauthorizeHint: 'Complete OAuth 2.0 sign-in in your browser to refresh the encrypted token bundle. Leave Client Secret blank to reuse the stored secret.',
        accountBadgeGmailOAuth: 'Gmail · OAuth 2.0',
        accountBadgeGmailAppPassword: 'Gmail · App Password',
        accountBadgeMicrosoftOAuth: 'Microsoft 365 · OAuth 2.0',
        accountBadgeOAuth: 'OAuth 2.0',
        accountGraphEndpoint: 'Microsoft Graph · OAuth 2.0',
        accountOAuthMsClientId: 'Entra ID Client ID',
        accountOAuthMsClientIdPlaceholder: 'e.g. 00000000-0000-0000-0000-000000000000',
        accountOAuthMsClientIdRequired: 'Please enter a Microsoft Entra ID Client ID first',
        accountOAuthMsTenantId: 'Tenant ID',
        accountOAuthMsTenantHint: 'Defaults to common (work/school + personal Outlook.com); use organizations for work/school only, or your tenant GUID / domain.',
        accountOAuthMsLoginHint: 'Microsoft email address (optional login hint)',
        accountOAuthMsGuide: 'Register a public client app in Microsoft Entra ID with Mobile & desktop redirect URI http://localhost and Delegated permissions Mail.ReadWrite, Mail.Send, User.Read, offline_access. Client ID is remembered locally for reuse.',
        accountOAuthMsSignIn: 'Sign in with Microsoft',
        accountOAuthMsWaiting: 'Finish signing in with Microsoft in your browser. Folders and INBOX will sync automatically once approved…',
        accountOAuthMsCompleted: 'Microsoft authorization complete; account added and initial sync triggered',
        accountReauthorizeMsHint: 'Complete Microsoft 365 / Exchange OAuth 2.0 sign-in in your browser to refresh your encrypted token bundle.',
        securitySsl: 'SSL',
        securityStarttls: 'STARTTLS',
        securityNone: 'None',
        polls: 'polls',
        loading: 'Loading…',
        failed: 'Failed to load',
        retry: 'Retry',
        refreshStatus: 'Sync all accounts and refresh',
        phase0: 'Phase 0 skeleton: entry point and data channel work; mail sync is not implemented yet.',
        settingsBackend: 'Mail Core URL',
        settingsPoll: 'Auto sync interval',
        settingsSyncInterval: 'Auto sync interval',
        settingsSyncIntervalHint: 'Integer minutes; 0 disables automatic sync. Applies to POP3, Microsoft Graph delta sync, and IMAP all-folder heartbeat refresh.',
        save: 'Save',
        syncIntervalInvalid: 'Enter an integer >= 0',
        syncIntervalSaved: 'Saved',
        settingsCreds: 'Credential storage',
        settingsCredsValue: 'Windows DPAPI (managed by Mail Core)',
        settingsAccounts: 'Mailbox accounts',
        settingsAccountsValue: 'Not configured',
        minute: 'min',
        remoteImagesBlocked: 'Remote images blocked to protect your privacy',
        showRemoteImages: 'Show remote images',
        inlineImagesFailed: 'Some inline images could not be loaded (missing or unsupported format)',
        inlineImagesRetry: 'Retry',
        settingsAutoTriage: 'Auto-triage (DSH Schedule)',
        autoTriageEnable: 'Summarize new mail automatically',
        autoTriageScheduleId: 'Schedule task ID',
        autoTriageSchedulePlaceholder: 'Enter an active DSH Schedule task ID',
        autoTriageMinInterval: 'Min throttle interval',
        autoTriageSeconds: 'sec',
        autoTriageHint: 'Requires the official DSH schedule plugin with an active task; new mail is throttled (≥60s) and never sends or marks done automatically.',
        autoTriageState: 'Auto-triage',
        autoTriageAttached: 'Attached to Schedule',
        autoTriageWaitingSchedule: 'Enabled (waiting for DSH schedule service)',
        autoTriageDisabled: 'Disabled (manual summarize only)',
        autoTriageSubmitted: 'Submitted',
        autoTriageLastError: 'Last refusal/error',
        autoTriageScheduleRequired: 'Enter a Schedule task ID before enabling auto-triage',
        autoTriageIntervalInvalid: 'Min interval must be an integer >= 60 seconds',
        autoTriageSaved: 'Saved (takes effect after reload)',
        agentInlineLive: 'Inline session',
        agentInlineThinking: 'Thinking…',
        agentInlineOpenFull: 'Open full session',
        agentInlineExpand: 'Expand chat',
        agentInlineCollapse: 'Collapse chat',
        agentInlineStop: 'Stop',
        agentInlineEmpty: 'Chat with the Agent right here without leaving this email.',
        agentChipSummarize: 'Summarize email',
        agentChipSummarizePrompt: 'Summarize the core conclusions, key context, and notable points of this email.',
        agentChipDraftReply: 'Draft reply',
        agentChipDraftReplyPrompt: 'Draft a clear, professional reply based on the context of this email.',
        agentChipActionItems: 'Action items & dates',
        agentChipActionItemsPrompt: 'Extract all action items, owners, and key deadlines from this email.',
        agentChipHistory: 'Check email history',
        agentChipHistoryPrompt: 'Look up earlier messages in this thread and from this sender to summarize the background context.',
        agentChipAttachments: 'Analyze attachments',
        agentChipAttachmentsPrompt: 'Read and analyze the attachments in this email, highlighting key points and details to watch.',
        agentChipSentCheckProgress: 'Check reply & status',
        agentChipSentCheckProgressPrompt: 'Look up the latest messages in this thread and with this recipient to check whether they replied, current progress, and any missed items.',
        agentChipSentFollowUp: 'Draft follow-up',
        agentChipSentFollowUpPrompt: 'Draft a polite, well-timed follow-up email based on what I sent and when it was sent.',
        agentChipSentCommitments: 'Audit commitments',
        agentChipSentCommitmentsPrompt: 'List all commitments, terms/quotes, deliverables, and key dates I stated in this sent email so I can track them.',
        agentChipSentToTemplate: 'Save as template',
        agentChipSentToTemplatePrompt: 'Distill this sent email into a reusable template with placeholders for variable fields, and save it as a template.',
        agentChipSentAttachments: 'Review sent attachments',
        agentChipSentAttachmentsPrompt: 'Read and summarize the key figures and points in the attachments I sent with this email for follow-up reference.',
        agentChipDraftPolish: 'Polish & tune tone',
        agentChipDraftPolishPrompt: 'Polish the wording, structure, and professional tone of this draft, highlight improvements, and provide a ready-to-send revision.',
        agentChipDraftPrecheck: 'Pre-send check',
        agentChipDraftPrecheckPrompt: 'Cross-check this draft against earlier messages in the thread for unanswered questions, date/number inconsistencies, missing mentioned attachments, or tone risks.',
        agentChipDraftComplete: 'Complete draft',
        agentChipDraftCompletePrompt: 'Expand and complete this unfinished draft or outline into a clear, ready-to-send email using the thread context.',
        agentChipDraftTranslate: 'Translate / rewrite',
        agentChipDraftTranslatePrompt: 'Translate or rewrite this draft into natural, idiomatic business English (or natural business Chinese if written in English) while preserving intent and etiquette.',
        agentChipDraftAttachments: 'Check draft vs attachments',
        agentChipDraftAttachmentsPrompt: 'Read the attachments on this draft and verify that all numbers, titles, versions, and references in the draft body match them.',
        settingsDefaultModel: 'Default AI model',
        defaultModelLabel: 'Default model',
        defaultModelFollowDsh: 'Follow DSH global default',
        defaultModelCurrent: 'Current',
        defaultModelReasoning: 'Reasoning effort',
        defaultModelReasoningAuto: 'Model default',
        defaultModelHint: 'Used by default in Inbox and Contacts AI chats; you can still switch models per conversation.',
        defaultModelSaved: 'Default model saved',
        defaultModelRefresh: 'Refresh model list',
        defaultModelLoading: 'Loading available models…',
        defaultModelUnavailable: 'This DSH host does not expose the model catalog API; DSH global default will be used.',
        defaultModelEmpty: 'No models available yet. Configure a provider and credentials in DSH settings first.',
        defaultModelCustomMissing: 'Saved (not in current catalog)',
        agentModelLabel: 'Switch AI model',
        agentModelSwitching: 'Switching model…',
        agentModelSwitchFailed: 'Failed to switch model',
        agentPaneToggle: 'AI Assist',
        agentPaneExpand: 'Expand AI panel',
        agentPaneCollapse: 'Collapse AI panel',
        agentSendHint: 'Enter to send · Shift+Enter for newline',
        // Knowledge Base Explorer redesign
        kbAllTypes: 'All files',
        kbSelectAll: 'Select all',
        kbClearSelection: 'Deselect',
        kbMoveTo: 'Move to',
        kbMoveApply: 'Move',
        kbMoveRoot: 'Root (Unfiled)',
        kbAiCollab: 'AI Assist',
        kbAiCollabNeedSelect: 'Select at least 1 file or summary first',
        kbAiAttachedNotice: 'Selected files attached to DSH input',
        kbViewDetails: 'Details',
        kbViewLarge: 'Large icons',
        kbViewMedium: 'Medium icons',
        kbViewSmall: 'Small icons',
        kbColName: 'Name',
        kbColType: 'Type / Size',
        kbColSource: 'Source / Folder',
        kbColDate: 'Date',
        kbPreviewTitle: 'Preview',
        kbPreviewClose: 'Close preview',
        kbPreviewOpenSystem: 'Open in system app',
        kbPreviewReveal: 'Reveal in folder',
        kbPreviewAskAi: 'Send to AI Assist',
        kbPreviewOfficeLoading: 'Rendering preview via DSH…',
        kbPreviewUnsupported: 'Inline preview is unavailable for this format. Use "Open in system app" or send to AI Assist.',
        kbPreviewZoomIn: 'Zoom in',
        kbPreviewZoomOut: 'Zoom out',
        kbPreviewZoomReset: '100%',
        kbNewSubfolder: 'New subfolder',
        kbDoubleClickHint: 'Double-click a file to preview in split pane; select files and click "AI Assist" to drop them into chat.',
        kbChipKeyPoints: 'Extract key points',
        kbChipKeyPointsPrompt: 'Review the selected Knowledge Base files and extract key points, conclusions, and important figures.',
        kbChipCompare: 'Compare files',
        kbChipComparePrompt: 'Compare the selected files and highlight differences, clause changes, and potential conflicts.',
        kbChipDraftReport: 'Draft email / brief',
        kbChipDraftReportPrompt: 'Draft a clear client email or summary brief based on the selected Knowledge Base files.',
        kbChipOrganize: 'Suggest organization',
        kbChipOrganizePrompt: 'Recommend naming conventions, folder placement, and tagging for the selected files.',
        // Templates AI & export
        templateAiTitle: 'Template AI Assist',
        templateExport: 'Export',
        templateExportMd: 'Export Markdown',
        templateExportJson: 'Export JSON',
        templateExported: 'Template exported',
        templateUpdated: 'Template updated',
        tplChipCreate: 'Create new template',
        tplChipCreatePrompt: 'Design and create a professional email template and save it directly to the template library.',
        tplChipPolish: 'Polish current template',
        tplChipPolishPrompt: 'Refine the tone and structure of the current email template and save the updated version.',
        tplChipSend: 'Send with template',
        tplChipSendPrompt: 'Draft an email using the current template and request send approval.',
        tplChipExport: 'Export template file',
        tplChipExportPrompt: 'Export the current email template as a Markdown file to the mail workspace.',
        // Direct human send
        composeSentDirect: 'Email sent',
        // Sender Contact Card popover
        cardCopy: 'Copy',
        cardCopied: 'Copied',
        cardExternalWarning: 'External email — verify sender before sharing info',
        cardBlockedBadge: 'Blocked',
        cardViewHistory: 'View correspondence',
        cardCompose: 'Write email',
        cardBlock: 'Block',
        cardUnblock: 'Unblock',
        cardAddContact: 'Add contact',
        cardInContacts: 'In contacts',
        cardContactAdded: 'Added to Contacts (Uncategorized)',
        cardBlockedDone: 'Blocked and moved to Blacklist',
        cardUnblockedDone: 'Unblocked sender',
        // Contacts categories & AI business card import
        contactGroupLabel: 'Category',
        contactGroupUncategorized: 'Uncategorized',
        contactGroupBlacklist: 'Blacklist',
        contactGroupNew: 'New category',
        contactGroupPlaceholder: 'Category name',
        contactGroupDeleteConfirm: 'Delete this category? Contacts inside will move back to Uncategorized and will not be deleted.',
        contactNewAiHint: 'Drag a business card image, screenshot, or contact text into the DSH chat on the right to create a contact automatically (defaults to Uncategorized unless you specify a category).',
        contactNewChipCard: 'Scan card & create contact',
        contactNewChipCardPrompt: 'Extract name, email, phone, company, title, and notes from the business card / text I drop in, and save the contact (place in Uncategorized unless I specify a category).',
        contactNewChipText: 'Extract from text',
        contactNewChipTextPrompt: 'Parse the contact details I provide and save them to Contacts (Uncategorized unless specified).',
        contactNewChipFromMail: 'Add from recent emails',
        contactNewChipFromMailPrompt: 'Review recent inbox senders and suggest important contacts not yet saved.',
        contactAiCreated: 'Contact created by Agent',
        // 5-category Settings redesign
        settingsCatGeneral: 'General',
        settingsCatAccounts: 'Accounts',
        settingsCatAi: 'AI Model',
        settingsCatStorage: 'Data & Storage',
        settingsCatStatus: 'System Status',
        settingsAddAccountToggle: '+ Add email account',
        settingsAddAccountClose: 'Hide form',
        // Collapsible sidebar
        sidebarCollapse: 'Collapse sidebar',
        sidebarExpand: 'Expand sidebar',
        // Agent tool injection mode
        settingsToolMode: 'Agent tool injection mode',
        toolModeCompact: 'Compact · 4 tools (Recommended, saves ~80% context)',
        toolModeFull: 'Full · 32 standalone tools',
        toolModeHint: 'Compact mode registers only mail_help, mail_call, and standalone send-approval tools (mail_request_approval / mail_send_draft), cutting tool schema context by ~80%; reloads automatically after saving.',
        toolModeSaved: 'Tool injection mode saved',
        // Dynamic mailbox folders
        navGroupOtherFolders: 'Other folders',
        refreshFolders: 'Refresh folders',
        customFolderEmptyHint: 'No messages in this folder yet. Click refresh to sync.',
        // Calendar & scheduling
        calendar: 'Calendar',
        calendarSearchPlaceholder: 'Search events by title, location, or attendee…',
        settingsCatCalendar: 'Calendar & Sync',
        calViewMonth: 'Month',
        calViewWeek: 'Week',
        calViewDay: 'Day',
        calViewAgenda: 'Agenda',
        calToday: 'Today',
        calPrev: 'Previous period',
        calNext: 'Next period',
        calNewEvent: 'New event',
        calSync: 'Sync calendars',
        calSyncing: 'Syncing…',
        calImportIcs: 'Import .ics',
        calExportIcs: 'Export .ics',
        calAllSources: 'All calendars',
        calNoEvents: 'No events in this period',
        calNoEventsHint: 'Click "New event" above, or convert any email into a calendar event.',
        calAllDay: 'All day',
        calMoreCount: '+{n} more',
        calWeekdaysShort: 'Mon,Tue,Wed,Thu,Fri,Sat,Sun',
        calEventDetail: 'Event details',
        calSelectEventHint: 'Select an event to view details, attendee RSVPs, and source email',
        calEditEvent: 'Edit',
        calDeleteEvent: 'Delete',
        calDeleteSeries: 'Delete entire series',
        calDeleteOccurrence: 'Delete this occurrence only',
        calDeleteConfirm: 'Are you sure you want to delete this event?',
        calExportEvent: 'Export .ics',
        calJoinMeeting: 'Join meeting',
        calSourceEmail: 'Source email',
        calOpenSourceEmail: 'View source email',
        calAttendees: 'Attendees',
        calOrganizer: 'Organizer',
        calLocation: 'Location',
        calMeetingUrl: 'Meeting link',
        calNotes: 'Notes',
        calRecurrence: 'Recurrence',
        calReminder: 'Reminder',
        calCalendarSource: 'Calendar',
        calStatusConfirmed: 'Confirmed',
        calStatusTentative: 'Tentative',
        calStatusCancelled: 'Cancelled',
        calRsvpAccepted: 'Accepted',
        calRsvpTentative: 'Tentative',
        calRsvpDeclined: 'Declined',
        calRsvpNeedsAction: 'Pending',
        calConflictSyncTitle: 'CalDAV sync conflict (both local and remote changed)',
        calKeepLocal: 'Keep local & overwrite remote',
        calKeepRemote: 'Use remote version',
        calCreateTitle: 'New event',
        calEditTitle: 'Edit event',
        calFieldTitle: 'Title',
        calFieldTitlePlaceholder: 'e.g. Q2 Product Review',
        calFieldStart: 'Start',
        calFieldEnd: 'End',
        calFieldTimezone: 'Timezone',
        calFieldColor: 'Color',
        calFieldAccentColor: 'Color tag (accent bar)',
        calColorFollowCalendar: 'Follow calendar',
        calCustomizeColor: 'Customize calendar color',
        calColorPresets: 'Preset colors',
        calColorCustom: 'Custom color',
        calColorApply: 'Apply',
        calColorPreview: 'Preview',
        calColorPreviewSample: '10:00 Product Review',
        calColorInvalidHex: 'Enter a valid hex color (e.g. #3b82f6)',
        calFieldDescription: 'Description / Agenda',
        calFieldAttendeesPlaceholder: 'Type email or name to search contacts, press Enter to add',
        calRepeatNone: 'Does not repeat',
        calRepeatDaily: 'Daily',
        calRepeatWeekly: 'Weekly',
        calRepeatWeekdays: 'Weekdays (Mon–Fri)',
        calRepeatMonthly: 'Monthly',
        calRepeatYearly: 'Yearly',
        calRepeatEndNever: 'Never ends',
        calRepeatEndCount: 'After occurrences',
        calRepeatEndUntil: 'On date',
        calReminderNone: 'No reminder',
        calReminder0: 'At start time',
        calReminder5: '5 minutes before',
        calReminder10: '10 minutes before',
        calReminder15: '15 minutes before',
        calReminder30: '30 minutes before',
        calReminder60: '1 hour before',
        calReminder1440: '1 day before',
        calConflictWarning: 'Conflicts with existing event(s):',
        calSendInviteCheck: 'Send .ics meeting invitation emails to attendees on save',
        calSendInviteHint: 'Sends a standard RFC 6047 invitation email (inline calendar part + .ics attachment) via the selected account.',
        calSaveBtn: 'Save event',
        calSaving: 'Saving…',
        calSaved: 'Event saved',
        calInviteSent: 'Meeting invitation sent',
        calTitleRequired: 'Event title is required',
        calTimeInvalid: 'End time must be after start time',
        calConvertFromEmail: 'Add to calendar',
        calInviteCardTitle: 'Meeting Invitation',
        calInviteMethodRequest: 'Invite',
        calInviteMethodCancel: 'Cancelled',
        calInviteMethodReply: 'RSVP Reply',
        calInviteAccept: 'Accept',
        calInviteTentative: 'Tentative',
        calInviteDecline: 'Decline',
        calInviteImportOnly: 'Add to calendar only',
        calInviteViewInCal: 'View in Calendar',
        calInviteHydrate: 'Parse .ics invite',
        calInviteStatusImported: 'Added to calendar',
        calInviteStatusResponded: 'Responded',
        calInviteRsvpSuccess: 'RSVP sent & synced to calendar',
        calInviteImportSuccess: 'Added to local calendar',
        calInviteCancelledNotice: 'This meeting was cancelled by the organizer',
        calReminderSoon: 'min until start',
        calReminderNow: 'Starting now',
        calReminderSnooze5: 'Snooze 5 min',
        calReminderView: 'View event',
        calReminderDismiss: 'Dismiss',
        calSettingsPrefsTitle: 'Reminders & Auto-Sync',
        calSettingsReminders: 'Enable in-app calendar reminder popups',
        calSettingsRemindersHint: 'Shows reminder cards inside DSH before events start, with one-click snooze.',
        calSettingsDesktopNotify: 'Also send desktop notifications',
        calSettingsDesktopNotifyHint: 'Requires browser/desktop notification permission when enabled.',
        calSettingsSyncInterval: 'Calendar auto-sync interval (minutes)',
        calSettingsSyncIntervalHint: '0 disables auto-sync; minimum 1 minute, default 5 minutes (covers CalDAV, Google, Exchange, and .ics feeds).',
        calSettingsSourcesTitle: 'Calendar Sources & Online Sync',
        calSettingsAddTitle: 'Add Online Calendar',
        calSettingsTabCaldav: 'CalDAV',
        calSettingsTabGoogle: 'Google Calendar',
        calSettingsTabGraph: 'Microsoft 365 / Exchange',
        calSettingsTabIcs: '.ics Feed (Read-only)',
        calSettingsAddCaldav: 'Add CalDAV calendar',
        calSettingsGoogleAccount: 'Select Google OAuth 2.0 Gmail account',
        calSettingsGoogleHint: 'Two-way sync via Google Calendar API v3. Enable Google Calendar API in Google Cloud; for previously linked accounts, click "Re-authorize" in Email Accounts if a 403 scope error occurs.',
        calSettingsNoGoogleOAuth: 'No Google OAuth 2.0 Gmail account connected yet. If you use an App Password, switch to ".ics Feed" to subscribe to your Google Calendar private iCal URL.',
        calSettingsSwitchToIcs: 'Use .ics Feed instead',
        calSettingsDiscoverGoogle: 'Discover Google calendars',
        calSettingsGraphAccount: 'Select Microsoft 365 / Exchange account',
        calSettingsGraphHint: 'Two-way sync via Microsoft Graph Calendar API. Add Calendars.ReadWrite in Entra ID; for previously linked accounts, click "Re-authorize" in Email Accounts if a 403 scope error occurs.',
        calSettingsNoGraphAccount: 'No Microsoft 365 / Exchange account connected yet. Sign in under Settings → Email Accounts first.',
        calSettingsDiscoverGraph: 'Discover Exchange / Outlook calendars',
        calSettingsIcsUrl: 'Subscription URL (https:// or webcal://)',
        calSettingsIcsName: 'Custom display name (optional, auto-detected if empty)',
        calSettingsIcsHint: 'Works with Google Calendar secret iCal URLs, published Outlook .ics links, or public holiday calendars (read-only periodic sync).',
        calSettingsProbeIcs: 'Test & preview feed',
        calSettingsSubscribeDirect: 'Subscribe & sync now',
        calSettingsEventCount: '{n} events',
        calSettingsPreset: 'Provider preset',
        calSettingsPresetCustom: 'Custom CalDAV server',
        calSettingsUrl: 'CalDAV server URL',
        calSettingsUsername: 'Username / Email',
        calSettingsPassword: 'App password / Auth code',
        calSettingsReuseAccount: 'Reuse credentials from an existing email account',
        calSettingsReuseAccountSelect: 'Select email account',
        calSettingsDiscover: 'Test & discover calendars',
        calSettingsDiscovering: 'Discovering remote calendars…',
        calSettingsDiscoveredEmpty: 'No calendar collections found. Check the URL and credentials.',
        calSettingsDiscoveredTitle: 'Discovered calendars (select to import)',
        calSettingsImportSelected: 'Import selected calendars',
        calSettingsLocalBadge: 'Local',
        calSettingsCaldavBadge: 'CalDAV',
        calSettingsGoogleBadge: 'Google',
        calSettingsGraphBadge: 'Exchange',
        calSettingsIcsBadge: 'ICS Feed',
        calReadOnlyBadge: 'Read-only',
        calSettingsLastSync: 'Last sync',
        calSettingsNeverSynced: 'Never synced',
        calSettingsSyncNow: 'Sync now',
        calSettingsDeleteSource: 'Remove',
        calSettingsSaved: 'Calendar settings saved',
        calAiTitle: 'Calendar AI Assistant',
        calAiChipToday: 'Schedule overview',
        calAiChipTodayPrompt: 'Review my upcoming schedule for today and the next few days, highlight tight transitions or conflicts, and flag meetings I should prepare for.',
        calAiChipFreeSlots: 'Find free slots',
        calAiChipFreeSlotsPrompt: 'Use the free/busy tool to find available 1-hour weekday meeting slots (09:00–18:00) for me this week.',
        calAiChipPrep: 'Meeting prep & agenda',
        calAiChipPrepPrompt: 'Based on my selected event (and any linked email or related correspondence), draft a concise meeting agenda and preparation checklist.',
        calAiChipNew: 'Schedule a meeting',
        calAiChipNewPrompt: 'I want to schedule a new meeting. Check my availability over the next 3 days, propose 2 good time slots, and create the event once I confirm.',
      },
    }

    const TABS = [
      ['todo', 'todo'],
      ['inbox', 'inbox'],
      ['sent', 'sent'],
      ['draftsMail', 'drafts'],
      ['deleted', 'deleted'],
      ['junk', 'junk'],
      ['calendar', 'calendar'],
      ['templates', 'templates'],
      ['contacts', 'contacts'],
      ['knowledge', 'knowledge'],
      ['settings', 'settings'],
    ]

    const CARD_WIDTH = 520

    // ---- 样式（100% 语义 Token，遵循 DSH 0.2.3 web-styling 规范）------------
    const styles = {
      panel: {
        boxSizing: 'border-box',
        height: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'row',
        position: 'relative',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-base)',
        fontFamily: 'var(--dsw-font-family)',
      },
      topbar: {
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 18px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
      },
      title: { fontSize: 15, fontWeight: 600, margin: 0, display: 'inline-flex', alignItems: 'center', gap: 8 },
      spacer: { flex: 1 },
      pill: (ok) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 10px',
        borderRadius: 999,
        cornerShape: 'round',
        fontSize: 11,
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
      }),
      dot: (ok) => ({
        width: 7,
        height: 7,
        borderRadius: 999,
        cornerShape: 'round',
        flex: 'none',
        background: ok ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-error-primary)',
      }),
      badge: (active) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '3px 10px',
        borderRadius: 999,
        cornerShape: 'round',
        fontSize: 11,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
        color: active ? 'var(--dsw-alias-label-primary-inverted)' : 'var(--dsw-alias-label-secondary)',
        background: active ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-bg-layer-2)',
        border: active ? '0.5px solid transparent' : '0.5px solid var(--dsw-alias-border-l2)',
      }),
      iconBtn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 30,
        height: 30,
        borderRadius: 9,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      nav: { flex: 'none', display: 'flex', gap: 2, padding: '0 20px', borderBottom: '0.5px solid var(--dsw-alias-border-l2)' },
      tab: (active) => ({
        background: 'transparent',
        border: 'none',
        padding: '8px 12px',
        cursor: 'pointer',
        fontSize: 13,
        color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        fontWeight: active ? 500 : 400,
        boxShadow: active ? 'inset 0 -2px 0 var(--dsw-alias-state-business-primary)' : 'none',
      }),
      body: { flex: 1, minHeight: 0, display: 'flex' },
      handle: {
        width: HANDLE,
        flex: 'none',
        cursor: 'col-resize',
        touchAction: 'none',
        display: 'flex',
        alignItems: 'stretch',
        justifyContent: 'center',
        background: 'transparent',
      },
      handleLine: (active) => ({
        width: active ? 1.5 : 0.5,
        background: active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l1)',
        transition: 'background 140ms ease',
      }),
      column: { flex: 'none', minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
      rail: { flex: 'none', overflowY: 'auto', padding: '12px 8px' },
      railTitle: {
        fontSize: 11,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: 'var(--dsw-alias-label-tertiary)',
        padding: '4px 8px 8px',
      },
      railItem: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 8px',
        fontSize: 13,
        borderRadius: 9,
        color: 'var(--dsw-alias-label-secondary)',
      },
      list: { flex: 'none', overflowY: 'auto', display: 'flex', flexDirection: 'column' },
      listColumn: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' },
      listHead: {
        flex: 'none',
        padding: '10px 14px',
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: 'var(--dsw-alias-label-tertiary)',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
      },
      listCount: { color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums', fontSize: 11 },
      listItem: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: '10px 14px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        cursor: 'pointer',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        textAlign: 'left',
        border: 'none',
        width: '100%',
      },
      listItemMeta: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' },
      msgItem: {
        display: 'flex',
        flexDirection: 'column',
        gap: 3,
        width: '100%',
        textAlign: 'left',
        padding: '10px 14px',
        border: 'none',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        fontSize: 13,
      },
      todoScroll: {
        flex: 1,
        minHeight: 0,
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '16px 18px',
      },
      todoBody: {
        marginTop: 8,
        padding: '12px 14px',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '0.5px solid var(--dsw-alias-border-l1)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        alignItems: 'flex-start',
      },
      todoBodyText: {
        margin: 0,
        fontFamily: 'inherit',
        fontSize: 13,
        lineHeight: 1.7,
        whiteSpace: 'pre-wrap',
        color: 'var(--dsw-alias-label-secondary)',
      },
      selectionBar: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 12px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        flex: 'none',
      },
      selectionAll: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' },
      selectionRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 12px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
      },
      selectionTopRow: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' },
      selectionCount: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', minWidth: 14, textAlign: 'center', fontVariantNumeric: 'tabular-nums' },
      selectCell: { display: 'flex', alignItems: 'center', paddingLeft: 10, flex: 'none' },
      unreadDot: {
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: 999,
        cornerShape: 'round',
        background: 'var(--dsw-alias-state-business-primary)',
        flex: 'none',
      },
      msgTitle: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      msgMeta: {
        fontSize: 11,
        color: 'var(--dsw-alias-label-tertiary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      msgSubject: { fontSize: 16, fontWeight: 600, margin: '0 0 6px', lineHeight: 1.35 },
      thread: { display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 },
      bubble: {
        maxWidth: '78%',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: '10px 14px',
        borderRadius: 14,
        border: '0.5px solid var(--dsw-alias-border-l1)',
      },
      bubbleMine: {
        alignSelf: 'flex-end',
        background: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-label-primary-inverted)',
        borderColor: 'transparent',
      },
      bubbleTheirs: { alignSelf: 'flex-start', background: 'var(--dsw-alias-bg-layer-2)' },
      bubbleHead: { fontSize: 11, opacity: 0.8, display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' },
      bubbleName: { fontWeight: 500 },
      bubbleBody: {
        fontSize: 13,
        lineHeight: 1.7,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        margin: 0,
        fontFamily: 'var(--dsw-font-family)',
        color: 'inherit',
      },
      bubbleToggle: {
        marginTop: 6,
        fontSize: 11,
        background: 'transparent',
        border: 'none',
        padding: 0,
        color: 'inherit',
        opacity: 0.75,
        cursor: 'pointer',
        textAlign: 'left',
      },
      msgBody: {
        fontSize: 13,
        lineHeight: 1.7,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontFamily: 'var(--dsw-font-family)',
        color: 'var(--dsw-alias-label-primary)',
        margin: 0,
      },
      detail: { flex: 1, minWidth: 0, overflowY: 'auto', padding: '18px 22px' },
      paneHeader: {
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '10px 16px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
      },
      paneHeaderText: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      reading: { flex: 1, minWidth: 0, overflowY: 'auto', padding: '18px 22px' },
      empty: { margin: 'auto', textAlign: 'center', padding: '44px 24px', color: 'var(--dsw-alias-label-tertiary)' },
      emptyIcon: {
        width: 44,
        height: 44,
        margin: '0 auto 12px',
        borderRadius: 14,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--dsw-alias-label-secondary)',
      },
      emptyTitle: { fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-secondary)', margin: '0 0 4px' },
      emptyHint: { fontSize: 12, margin: 0, lineHeight: 1.6 },
      card: {
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 14,
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: 18,
        marginBottom: 14,
      },
      row: {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 16,
        padding: '7px 0',
        fontSize: 13,
      },
      rowKey: { color: 'var(--dsw-alias-label-secondary)' },
      rowVal: { color: 'var(--dsw-alias-label-primary)', textAlign: 'right' },
      sectionTitle: { fontSize: 13, fontWeight: 600, margin: '0 0 10px', color: 'var(--dsw-alias-label-primary)' },
      muted: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, margin: '4px 0 0' },
      error: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, margin: '0 0 8px' },
      errBox: { padding: '18px 22px' },
      btn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        marginTop: 8,
        padding: '6px 14px',
        borderRadius: 10,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontWeight: 500,
        cursor: 'pointer',
      },
      btnPrimary: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        padding: '7px 14px',
        borderRadius: 10,
        border: 'none',
        background: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-label-primary-inverted)',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
      },
      btnSmall: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        padding: '4px 10px',
        borderRadius: 9,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
        fontWeight: 500,
        cursor: 'pointer',
      },
      btnDisabled: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        padding: '4px 10px',
        borderRadius: 9,
        border: '0.5px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: 11,
        cursor: 'default',
        opacity: 0.6,
      },
      carousel: {
        flex: 1,
        minHeight: 0,
        display: 'flex',
        gap: 12,
        overflowX: 'auto',
        overflowY: 'hidden',
        padding: '16px 20px',
        scrollSnapType: 'x mandatory',
      },
      cardHost: {
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        display: 'flex',
        padding: '16px 18px',
        overflow: 'hidden',
      },
      textBlock: {
        margin: 0,
        padding: '10px 12px',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '0.5px solid var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: 1.65,
        whiteSpace: 'pre-wrap',
        overflow: 'auto',
        maxHeight: 360,
      },
      aiCard: {
        width: CARD_WIDTH,
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 16,
        background: 'var(--dsw-alias-bg-layer-1)',
        overflow: 'hidden',
        scrollSnapAlign: 'start',
      },
      aiCardHead: {
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '12px 16px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
      },
      aiCardTitle: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      aiCardTop: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '14px 16px' },
      aiCardBottom: {
        flex: '0 0 46%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
      },
      chatList: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 14px' },
      chatInputRow: { flex: 'none', display: 'flex', gap: 8, padding: '10px 14px', borderTop: '0.5px solid var(--dsw-alias-border-l1)' },
      input: {
        flex: 1,
        background: 'var(--dsw-alias-bg-base)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        padding: '7px 11px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
      },
      settingsBox: { maxWidth: 780, margin: '0 auto 14px' },
      navScroll: {
        flex: 'none',
        display: 'flex',
        gap: 2,
        padding: '0 20px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
        overflowX: 'auto',
        overflowY: 'hidden',
      },
      searchWrap: {
        flex: '0 1 420px',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 160,
        padding: '5px 12px',
        borderRadius: 999,
        cornerShape: 'round',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      searchInput: {
        flex: 1,
        minWidth: 0,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        fontFamily: 'inherit',
      },
      formRow: { display: 'flex', flexDirection: 'column', gap: 5, marginBottom: 12 },
      textArea: {
        background: 'var(--dsw-alias-bg-base)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        padding: '8px 11px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        fontFamily: 'inherit',
        minHeight: 72,
        resize: 'vertical',
      },
      formActions: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' },
      chatBox: {
        marginTop: 18,
        borderTop: '0.5px solid var(--dsw-alias-border-l2)',
        paddingTop: 14,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      },
      detailActions: { display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' },
      modalBackdrop: {
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 60,
        padding: 24,
      },
      // 遵循 DSH web-styling 规范：浮层使用 elevation 阴影且不叠加中性边框
      modal: {
        width: 'min(860px, 92vw)',
        maxHeight: '86vh',
        overflowY: 'auto',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: 0,
        borderRadius: 16,
        padding: 20,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        boxShadow: 'var(--dsw-elevation-prominent, 0 14px 40px rgba(0, 0, 0, 0.3))',
      },
      modalHead: { display: 'flex', alignItems: 'center', gap: 8 },
      readingScroll: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '18px 22px' },
      agentWrap: { flex: 'none', display: 'flex', flexDirection: 'column', padding: '0 14px 12px' },
      rowHandle: {
        height: 10,
        flex: 'none',
        cursor: 'row-resize',
        touchAction: 'none',
        userSelect: 'none',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'transparent',
      },
      rowHandleLine: (active) => ({
        height: active ? 2 : 1,
        width: active ? 64 : 40,
        borderRadius: 999,
        cornerShape: 'round',
        background: active ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-border-l2)',
        transition: 'background 140ms ease, width 140ms ease',
      }),
      agentDock: {
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 14px 12px',
        borderRadius: 14,
        border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 32%, var(--dsw-alias-border-l2))',
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: 'var(--dsw-elevation-soft, 0 6px 20px -6px rgba(0, 0, 0, 0.14))',
        minHeight: 0,
      },
      detailShell: { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 },
      railPanel: {
        width: 280,
        flex: 'none',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        borderLeft: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      railHeader: {
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '10px 12px',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
      },
      railHeaderTitle: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      railCount: {
        minWidth: 18,
        padding: '0 6px',
        borderRadius: 999,
        cornerShape: 'round',
        fontSize: 11,
        lineHeight: '16px',
        textAlign: 'center',
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-primary-inverted)',
        background: 'var(--dsw-alias-state-error-primary)',
      },
      railBody: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 0' },
      railEmpty: { padding: '16px 14px', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: 1.6 },
      backupRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
      },
      backupManualRow: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 },
      accountCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '12px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
      },
      accountHead: { display: 'flex', alignItems: 'flex-start', gap: 12 },
      accountIdentity: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 },
      accountName: { fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      accountEndpoint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      accountActions: { display: 'flex', gap: 6, flex: 'none', flexWrap: 'wrap' },
      accountPasswordRow: {
        display: 'flex',
        gap: 8,
        alignItems: 'center',
        paddingTop: 8,
        borderTop: '0.5px dashed var(--dsw-alias-border-l2)',
      },
      accountNote: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      providerTabs: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: 6,
      },
      providerTab: {
        padding: '6px 12px',
        borderRadius: 999,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        fontWeight: 500,
        cursor: 'pointer',
      },
      providerTabActive: {
        padding: '6px 12px',
        borderRadius: 999,
        border: '0.5px solid var(--dsw-alias-state-info-primary)',
        background: 'var(--dsw-alias-state-info-secondary)',
        color: 'var(--dsw-alias-state-info-primary)',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
      },
      providerBadge: {
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 500,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      oauthBox: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 10,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      signaturePreview: {
        width: '100%',
        height: 170,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-base)',
      },
      composeToolbar: {
        display: 'flex',
        gap: 5,
        flexWrap: 'wrap',
        marginBottom: 6,
      },
      composeLinkPanel: {
        display: 'flex',
        gap: 8,
        alignItems: 'center',
        flexWrap: 'wrap',
        marginBottom: 6,
        padding: '8px 10px',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      composeEditor: {
        minHeight: 190,
        maxHeight: 380,
        overflowY: 'auto',
        padding: '12px 14px',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.7,
      },
      composeQuoteBox: {
        marginTop: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
      },
      composeQuoteBar: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        minHeight: 28,
      },
      composeQuoteToggle: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 9px',
        borderRadius: 999,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: '18px',
        cursor: 'pointer',
        flex: 'none',
      },
      composeQuoteDots: {
        fontWeight: 700,
        letterSpacing: 1,
        opacity: 0.85,
      },
      composeQuoteSummary: {
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        color: 'var(--dsw-alias-label-tertiary)',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      composeQuoteAction: {
        border: 0,
        background: 'transparent',
        padding: '2px 4px',
        fontSize: 12,
        color: 'var(--dsw-alias-label-tertiary)',
        cursor: 'pointer',
        flex: 'none',
      },
      composeQuotePreview: {
        maxHeight: 200,
        overflowY: 'auto',
        padding: '10px 12px',
        borderLeft: '2px solid var(--dsw-alias-border-l2)',
        borderRadius: '0 8px 8px 0',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: 1.6,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      composeRecipientsCard: {
        display: 'flex',
        flexDirection: 'column',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-base)',
      },
      recipientRow: {
        position: 'relative',
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        padding: '6px 10px',
        minHeight: 38,
      },
      recipientRowDivider: {
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
      },
      recipientLabel: {
        flex: 'none',
        width: 58,
        paddingTop: 4,
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        userSelect: 'none',
        whiteSpace: 'nowrap',
      },
      recipientChipsWrap: {
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 5,
        maxHeight: 96,
        overflowY: 'auto',
        padding: '1px 0',
        cursor: 'text',
      },
      recipientChip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        maxWidth: '100%',
        padding: '2px 4px 2px 8px',
        borderRadius: 6,
        fontSize: 12,
        lineHeight: '18px',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)',
        color: 'var(--dsw-alias-label-primary)',
        border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 30%, transparent)',
      },
      recipientChipInvalid: {
        paddingLeft: 3,
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 14%, transparent)',
        border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 45%, transparent)',
      },
      recipientChipWarn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 16,
        height: 16,
        borderRadius: 4,
        flex: 'none',
        fontSize: 11,
        fontWeight: 700,
        background: 'var(--dsw-alias-state-error-primary, #d93025)',
        color: '#ffffff',
      },
      recipientChipText: {
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        maxWidth: 220,
      },
      recipientChipBtn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 18,
        height: 18,
        padding: 0,
        border: 'none',
        borderRadius: 4,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        flex: 'none',
      },
      recipientInlineInput: {
        flex: '1 1 130px',
        minWidth: 110,
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: '22px',
        padding: '1px 4px',
      },
      recipientEditInput: {
        minWidth: 180,
        maxWidth: '100%',
        border: '0.5px solid var(--dsw-alias-state-business-primary)',
        borderRadius: 6,
        outline: 'none',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 12,
        lineHeight: '20px',
        padding: '1px 6px',
      },
      recipientRightActions: {
        flex: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        paddingTop: 3,
      },
      recipientActionLink: {
        border: 'none',
        background: 'transparent',
        padding: '2px 4px',
        fontSize: 12,
        color: 'var(--dsw-alias-state-business-primary)',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      recipientPickerBtn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 24,
        height: 24,
        padding: 0,
        border: 'none',
        borderRadius: 6,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      recipientSuggestMenu: {
        position: 'absolute',
        left: 64,
        right: 10,
        top: 'calc(100% + 2px)',
        zIndex: 40,
        maxHeight: 260,
        overflowY: 'auto',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        boxShadow: 'var(--dsw-elevation-prominent, 0 10px 28px rgba(0, 0, 0, 0.28))',
        padding: '4px 0',
      },
      recipientSuggestHint: {
        padding: '5px 12px',
        fontSize: 11,
        color: 'var(--dsw-alias-label-tertiary)',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
      },
      recipientSuggestItem: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        width: '100%',
        textAlign: 'left',
        border: 'none',
        background: 'transparent',
        padding: '7px 12px',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary)',
      },
      recipientSuggestItemActive: {
        background: 'var(--dsw-alias-interactive-bg-hover)',
      },
      recipientSuggestTag: {
        fontSize: 10,
        padding: '1px 6px',
        borderRadius: 999,
        border: '0.5px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
        flex: 'none',
      },
      contactPickerBackdrop: {
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0, 0, 0, 0.42)',
        padding: 16,
      },
      contactPickerModal: {
        width: 'min(480px, 92vw)',
        maxHeight: '76vh',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: 16,
        borderRadius: 14,
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: 'var(--dsw-elevation-prominent, 0 14px 40px rgba(0, 0, 0, 0.32))',
      },
      contactPickerList: {
        flex: 1,
        minHeight: 160,
        maxHeight: 340,
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        border: '0.5px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        padding: 6,
        background: 'var(--dsw-alias-bg-base)',
      },
      contactPickerRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '7px 8px',
        borderRadius: 8,
        cursor: 'pointer',
      },
      bodyViewBar: { display: 'flex', gap: 4, marginBottom: 10 },
      bodyViewActive: { background: 'var(--dsw-alias-interactive-bg-hover)' },
      statusBadge: {
        display: 'inline-block',
        flex: 'none',
        padding: '1px 7px',
        borderRadius: 999,
        cornerShape: 'round',
        fontSize: 11,
        fontWeight: 500,
        lineHeight: '16px',
        border: '0.5px solid transparent',
      },
      badgeApproved: {
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 34%, transparent)',
      },
      badgeRejected: {
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 34%, transparent)',
      },
      badgeExpired: {
        color: 'var(--dsw-alias-label-tertiary)',
        background: 'color-mix(in srgb, var(--dsw-alias-label-tertiary) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-label-tertiary) 32%, transparent)',
      },
      badgePending: {
        color: 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary))',
        background: 'color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)) 14%, transparent)',
        borderColor: 'color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)) 34%, transparent)',
      },
      accountSignatureBox: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        paddingTop: 8,
        borderTop: '0.5px dashed var(--dsw-alias-border-l2)',
      },
      sectionHead: {
        margin: '18px 0 8px',
        paddingTop: 14,
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
        fontSize: 13,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
      },
      formHint: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))' },
      accountRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '10px 0',
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
      },
      dangerBtn: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        padding: '4px 10px',
        borderRadius: 9,
        border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, transparent)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent)',
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 11,
        fontWeight: 500,
        cursor: 'pointer',
      },
      formGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 },
      formSubhead: {
        margin: '6px 0 0',
        paddingTop: 10,
        borderTop: '0.5px solid var(--dsw-alias-border-l1)',
        fontSize: 12,
        fontWeight: 500,
        color: 'var(--dsw-alias-label-secondary)',
      },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      textInput: {
        background: 'var(--dsw-alias-bg-base)',
        border: '0.5px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        padding: '7px 11px',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        fontFamily: 'inherit',
      },
    }

    // 作用域样式表（.dm-* 前缀）：遵循 DSH 0.2.3 web-styling.zh.md（零硬编码色值、0.5px 发丝边、无 body[data-ds-dark-theme]）
    const DSH_MAIL_CSS = [
      '.dsh-mail-select{color-scheme:inherit;}',
      '.dsh-mail-select option{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}',
      '.dsh-mail-select optgroup{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-weight:600;}',
      '.dm-ai-model-select{max-width:190px;padding:3px 7px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:11px;font-family:inherit;line-height:1.35;cursor:pointer;}',
      '.dm-ai-effort-select{max-width:110px;padding:3px 6px;border-radius:var(--dsw-radius-sm);border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:11px;font-family:inherit;line-height:1.35;cursor:pointer;}',
      '.dm-root{color-scheme:inherit;}',
      '.dm-root *{box-sizing:border-box;}',
      '.dm-root :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px;}',
      '.dm-sidebar{width:232px;flex:none;display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-layer-1);border-right:0.5px solid var(--dsw-alias-border-l1);padding:12px 10px;gap:10px;z-index:20;}',
      '.dm-sidebar-scroll{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:12px;}',
      '.dm-sidebar-footer{flex:none;display:flex;flex-direction:column;gap:6px;padding-top:10px;border-top:0.5px solid var(--dsw-alias-border-l1);}',
      '.dm-nav-group-title{font-size:11px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary);padding:2px 10px 4px;}',
      '.dm-nav-item{display:flex;align-items:center;gap:9px;width:100%;padding:7px 10px;border-radius:10px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;text-align:left;cursor:pointer;transition:background 160ms ease,color 160ms ease;}',
      '.dm-nav-item[aria-selected="true"],.dm-nav-item[aria-pressed="true"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 13%, transparent);color:var(--dsw-alias-state-business-primary);font-weight:600;}',
      '.dm-nav-badge{margin-left:auto;min-width:20px;padding:1px 7px;border-radius:999px;corner-shape:round;font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;text-align:center;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);}',
      '.dm-nav-badge-alert{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary-inverted);}',
      '.dm-btn-primary{display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:8px 14px;border-radius:11px;border:none;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted);font-size:13px;font-weight:600;cursor:pointer;transition:opacity 160ms ease,transform 160ms ease;}',
      '.dm-btn{transition:background 160ms ease,border-color 160ms ease,color 160ms ease;}',
      '.dm-segmented{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);border:0.5px solid var(--dsw-alias-border-l1);}',
      '.dm-seg-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:4px 10px;border-radius:8px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;cursor:pointer;transition:background 160ms ease,color 160ms ease;}',
      '.dm-seg-btn[aria-selected="true"],.dm-seg-btn[aria-pressed="true"]{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:var(--dsw-elevation-soft,0 1px 3px rgba(0,0,0,0.08));}',
      '.dm-card{border:0.5px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);}',
      '.dm-elevated{border:0;box-shadow:var(--dsw-elevation-prominent,0 14px 40px rgba(0,0,0,0.3));}',
      '.dm-ai-dock{border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 34%, var(--dsw-alias-border-l2));box-shadow:var(--dsw-elevation-soft,0 6px 20px -6px rgba(0,0,0,0.14));}',
      '.dm-agent-split{display:flex;flex-direction:row;flex:1;min-width:0;min-height:0;overflow:hidden;}',
      '.dm-agent-split-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;}',
      '.dm-agent-split-side{flex:none;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;border-left:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);}',
      '.dm-agent-split-side[hidden]{display:none !important;}',
      '.dm-ai-toggle{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:9px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none;}',
      '.dm-ai-toggle[aria-expanded="true"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, transparent);color:var(--dsw-alias-state-business-primary);font-weight:600;}',
      '.dm-ai-toggle-dot{width:6px;height:6px;border-radius:50%;corner-shape:round;flex:none;}',
      '.dm-ai-composer-card{display:flex;flex-direction:column;border-radius:14px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);box-shadow:var(--dsw-elevation-soft,0 4px 14px -4px rgba(0,0,0,0.14));transition:border-color 160ms ease,box-shadow 160ms ease;}',
      '.dm-ai-composer-card:focus-within{border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, var(--dsw-alias-border-l2));}',
      '.dm-ai-bubble-dock{position:absolute;left:10px;right:10px;bottom:10px;display:flex;flex-wrap:wrap;gap:6px;justify-content:center;pointer-events:none;z-index:2;}',
      '.dm-ai-bubble-dock-native{position:static;display:flex;flex-wrap:wrap;gap:6px;justify-content:center;width:100%;max-width:var(--dsh-composer-card-max-width,100%);margin:0 auto;padding:2px var(--dsh-composer-side-clearance,8px) 4px;box-sizing:border-box;pointer-events:none;}',
      '.dm-native-conv-wrap{display:flex;flex:1 1 0;width:100%;height:100%;min-width:0;min-height:0;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-base);}',
      '.dm-ai-bubble{pointer-events:auto;display:inline-flex;align-items:center;gap:5px;padding:5px 11px;border-radius:999px;corner-shape:round;border:0.5px solid var(--dsw-alias-border-l2);background:color-mix(in srgb, var(--dsw-alias-bg-layer-1) 92%, transparent);backdrop-filter:blur(8px);box-shadow:var(--dsw-elevation-soft,0 4px 14px -4px rgba(0,0,0,0.18));color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.35;cursor:pointer;transition:transform 140ms ease,background 140ms ease,border-color 140ms ease;}',
      '.dm-msg-row{position:relative;transition:background 150ms ease;}',
      '.dm-msg-row-active{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 9%, transparent) !important;}',
      '.dm-msg-row-active::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:3px;border-radius:0 3px 3px 0;background:var(--dsw-alias-state-business-primary);}',
      '.dm-avatar{display:inline-flex;align-items:center;justify-content:center;flex:none;border-radius:50%;corner-shape:round;font-weight:600;user-select:none;}',
      '.dm-bento-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px;}',
      '.dm-bento-tile{padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-base);border:0.5px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:4px;}',
      '.dm-switch{position:relative;display:inline-flex;align-items:center;width:38px;height:22px;padding:2px;border-radius:999px;corner-shape:round;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer;transition:background 180ms ease,border-color 180ms ease;flex:none;}',
      '.dm-switch[aria-checked="true"]{background:var(--dsw-alias-state-business-primary);border-color:transparent;}',
      '.dm-switch-thumb{width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-inverted);transform:translateX(0);transition:transform 180ms ease;box-shadow:0 1px 2px rgba(0,0,0,0.2);}',
      '.dm-switch[aria-checked="true"] .dm-switch-thumb{transform:translateX(16px);}',
      '.dm-kbd{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:5px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-tertiary);font-size:10px;font-family:inherit;}',
      '.dm-mobile-menu{display:none;}',
      '.dm-desktop-sidebar-toggle{display:inline-flex;}',
      '.dm-sidebar{transition:width 160ms ease,padding 160ms ease;}',
      '.dm-sidebar.dm-sidebar-collapsed{width:58px;padding:12px 6px;align-items:center;}',
      '.dm-sidebar.dm-sidebar-collapsed .dm-sidebar-scroll{width:100%;align-items:center;gap:6px;}',
      '.dm-sidebar.dm-sidebar-collapsed .dm-sidebar-footer{width:100%;align-items:center;}',
      '.dm-sidebar-rail-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:40px;height:38px;border-radius:10px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;transition:background 150ms ease,color 150ms ease;}',
      '.dm-sidebar-rail-btn[aria-selected="true"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);color:var(--dsw-alias-state-business-primary);}',
      '.dm-sidebar-rail-compose{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:50%;corner-shape:round;border:none;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted);cursor:pointer;box-shadow:var(--dsw-elevation-soft,0 4px 12px -4px rgba(0,0,0,0.22));transition:opacity 150ms ease,transform 150ms ease;flex:none;}',
      '.dm-sidebar-rail-badge{position:absolute;top:2px;right:2px;min-width:16px;height:16px;padding:0 4px;border-radius:999px;corner-shape:round;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted);font-size:10px;font-weight:600;line-height:16px;text-align:center;}',
      '.dm-sidebar-rail-divider{width:24px;height:1px;background:var(--dsw-alias-border-l1);margin:2px 0;flex:none;}',
      '.dm-kb-grid-large{display:grid;grid-template-columns:repeat(auto-fill,minmax(156px,1fr));gap:12px;padding:12px;}',
      '.dm-kb-grid-medium{display:grid;grid-template-columns:repeat(auto-fill,minmax(122px,1fr));gap:10px;padding:12px;}',
      '.dm-kb-grid-small{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:6px;padding:10px;}',
      '.dm-kb-tile{position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;padding:12px 10px;border-radius:12px;border:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);cursor:pointer;user-select:none;transition:border-color 140ms ease,background 140ms ease;}',
      '.dm-kb-tile-small{flex-direction:row;align-items:center;padding:7px 10px;gap:8px;border-radius:8px;}',
      '.dm-kb-tile-selected{border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 55%, transparent);background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, var(--dsw-alias-bg-layer-1));}',
      '.dm-kb-table{width:100%;border-collapse:collapse;font-size:12px;}',
      '.dm-kb-table th{position:sticky;top:0;text-align:left;padding:8px 10px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-1);border-bottom:0.5px solid var(--dsw-alias-border-l1);z-index:1;}',
      '.dm-kb-table td{padding:7px 10px;border-bottom:0.5px solid var(--dsw-alias-border-l1);vertical-align:middle;}',
      '.dm-kb-table tr{cursor:pointer;transition:background 130ms ease;}',
      '.dm-kb-table tr.dm-kb-row-selected{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent);}',
      '.dm-contact-card-trigger{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;padding:2px 4px;margin:-2px -4px;border-radius:6px;cursor:pointer;color:inherit;font:inherit;text-align:left;transition:background 130ms ease;}',
      '.dm-contact-card-pop{position:fixed;z-index:120;width:316px;max-width:calc(100vw - 24px);border-radius:14px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent,0 14px 36px rgba(0,0,0,0.28));overflow:hidden;color:var(--dsw-alias-label-primary);}',
      '.dm-contact-card-actions{display:grid;grid-template-columns:repeat(3,1fr);border-top:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);}',
      '.dm-contact-card-act{display:flex;align-items:center;justify-content:center;gap:4px;padding:10px 6px;border:none;background:transparent;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;cursor:pointer;transition:background 130ms ease;}',
      '.dm-contact-card-act + .dm-contact-card-act{border-left:0.5px solid var(--dsw-alias-border-l1);}',
      '.dm-settings-layout{display:flex;flex:1;min-height:0;min-width:0;overflow:hidden;background:var(--dsw-alias-bg-base);}',
      '.dm-settings-nav{width:204px;flex:none;display:flex;flex-direction:column;gap:4px;padding:14px 10px;border-right:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);overflow-y:auto;}',
      '.dm-settings-nav-item{display:flex;align-items:center;gap:9px;width:100%;padding:8px 10px;border-radius:9px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;cursor:pointer;text-align:left;transition:background 140ms ease,color 140ms ease;}',
      '.dm-settings-nav-item[aria-selected="true"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent);color:var(--dsw-alias-state-business-primary);font-weight:600;}',
      '.dm-settings-body{flex:1;min-width:0;min-height:0;overflow-y:auto;padding:18px 22px;}',
      '.dm-sidebar-backdrop{display:none;}',
      // Calendar views, invite card & reminders (100% semantic tokens)
      '.dm-cal-shell{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base);}',
      '.dm-cal-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 14px;border-bottom:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:none;}',
      '.dm-cal-sources-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 14px;border-bottom:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);flex:none;}',
      '.dm-cal-source-chip{display:inline-flex;align-items:center;gap:2px;padding:2px 8px 2px 4px;border-radius:999px;border:0.5px solid color-mix(in srgb, var(--dm-src-color,var(--dsw-alias-state-business-primary)) 42%, var(--dsw-alias-border-l1));background:color-mix(in srgb, var(--dm-src-color,var(--dsw-alias-state-business-primary)) 10%, var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;transition:opacity 140ms ease,border-color 140ms ease,background 140ms ease;}',
      '.dm-cal-source-chip[data-visible="false"]{opacity:0.45;}',
      '.dm-cal-source-swatch{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:none;border-radius:999px;background:transparent;cursor:pointer;flex:none;transition:transform 120ms ease,background 120ms ease;}',
      '.dm-cal-source-swatch:hover{background:color-mix(in srgb, var(--dm-src-color,var(--dsw-alias-state-business-primary)) 22%, transparent);transform:scale(1.12);}',
      '.dm-cal-source-swatch-dot{width:10px;height:10px;border-radius:999px;box-shadow:inset 0 0 0 1px rgba(255,255,255,0.28);}',
      '.dm-cal-source-toggle{display:inline-flex;align-items:center;gap:4px;padding:1px 3px;border:none;background:transparent;color:inherit;font:inherit;cursor:pointer;}',
      '.dm-cal-color-pop{position:fixed;z-index:160;width:256px;max-width:calc(100vw - 24px);border-radius:12px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent,0 14px 36px rgba(0,0,0,0.34));padding:12px;display:flex;flex-direction:column;gap:10px;color:var(--dsw-alias-label-primary);}',
      '.dm-cal-swatch-grid{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:6px;}',
      '.dm-cal-swatch-btn{width:24px;height:24px;border-radius:999px;border:1.5px solid rgba(255,255,255,0.16);padding:0;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:transform 120ms ease,box-shadow 120ms ease;}',
      '.dm-cal-swatch-btn:hover{transform:scale(1.1);}',
      '.dm-cal-swatch-btn[aria-pressed="true"]{box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 3.5px var(--dsw-alias-label-primary);}',
      '.dm-cal-body{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden;}',
      '.dm-cal-canvas{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden;}',
      '.dm-cal-detail-pane{width:316px;flex:none;border-left:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:12px;}',
      '.dm-cal-month-head{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border-bottom:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:none;}',
      '.dm-cal-month-head-cell{padding:6px 8px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);text-align:center;}',
      '.dm-cal-month-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));grid-auto-rows:minmax(96px,1fr);flex:1;min-height:0;overflow-y:auto;}',
      '.dm-cal-day-cell{display:flex;flex-direction:column;gap:3px;padding:5px 6px;border-right:0.5px solid var(--dsw-alias-border-l1);border-bottom:0.5px solid var(--dsw-alias-border-l1);min-width:0;overflow:hidden;cursor:pointer;background:var(--dsw-alias-bg-base);transition:background 130ms ease;}',
      '.dm-cal-day-cell:nth-child(7n){border-right:none;}',
      '.dm-cal-day-outside{opacity:0.48;background:var(--dsw-alias-bg-layer-1);}',
      '.dm-cal-day-today{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-bg-base));}',
      '.dm-cal-day-num{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:999px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;}',
      '.dm-cal-day-num-today{background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted);}',
      '.dm-cal-event-pill{display:flex;align-items:center;gap:4px;width:100%;padding:2px 6px;border-radius:5px;border:none;border-left:4px solid var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary)));background:color-mix(in srgb, var(--dm-cal-bg,var(--dsw-alias-state-business-primary)) 28%, var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-size:11px;line-height:1.35;text-align:left;cursor:pointer;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}',
      '.dm-cal-event-pill[aria-selected="true"]{box-shadow:0 0 0 1.5px var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary)));}',
      '.dm-cal-time-wrap{flex:1;min-height:0;overflow-y:auto;position:relative;}',
      '.dm-cal-time-header{display:grid;border-bottom:0.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);position:sticky;top:0;z-index:4;}',
      '.dm-cal-time-body{display:grid;position:relative;}',
      '.dm-cal-hour-label{height:48px;padding:2px 8px 0 4px;font-size:10px;color:var(--dsw-alias-label-tertiary);text-align:right;font-variant-numeric:tabular-nums;border-right:0.5px solid var(--dsw-alias-border-l1);box-sizing:border-box;}',
      '.dm-cal-time-col{position:relative;border-right:0.5px solid var(--dsw-alias-border-l1);min-width:0;}',
      '.dm-cal-time-col:last-child{border-right:none;}',
      '.dm-cal-hour-slot{height:48px;border-bottom:0.5px solid var(--dsw-alias-border-l1);box-sizing:border-box;cursor:pointer;}',
      '.dm-cal-time-block{position:absolute;border-radius:6px;padding:3px 6px;border:none;border-left:4px solid var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary)));background:color-mix(in srgb, var(--dm-cal-bg,var(--dsw-alias-state-business-primary)) 28%, var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-size:11px;text-align:left;overflow:hidden;cursor:pointer;z-index:2;box-sizing:border-box;}',
      '.dm-cal-time-block[aria-selected="true"]{box-shadow:0 0 0 1.5px var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary)));z-index:3;}',
      '.dm-cal-now-line{position:absolute;left:0;right:0;height:2px;background:var(--dsw-alias-state-error-primary);z-index:3;pointer-events:none;}',
      '.dm-cal-agenda{flex:1;min-height:0;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:14px;}',
      '.dm-cal-agenda-card{display:flex;align-items:flex-start;gap:10px;width:100%;padding:10px 12px;border-radius:10px;border:0.5px solid var(--dsw-alias-border-l1);border-left:4px solid var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary)));background:color-mix(in srgb, var(--dm-cal-bg,var(--dsw-alias-state-business-primary)) 14%, var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;transition:background 130ms ease,border-color 130ms ease;}',
      '.dm-cal-agenda-card[aria-selected="true"]{border-color:color-mix(in srgb, var(--dm-ev-accent,var(--dm-cal-bg,var(--dsw-alias-state-business-primary))) 65%, transparent);background:color-mix(in srgb, var(--dm-cal-bg,var(--dsw-alias-state-business-primary)) 22%, var(--dsw-alias-bg-layer-1));}',
      '.dm-invite-card{border-radius:12px;border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 38%, var(--dsw-alias-border-l2));background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 7%, var(--dsw-alias-bg-layer-1));padding:12px 14px;margin-bottom:14px;display:flex;flex-direction:column;gap:8px;}',
      '.dm-cal-conflict-banner{border-radius:9px;border:0.5px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-business-primary)) 55%, transparent);background:color-mix(in srgb, var(--dsw-alias-state-warning-primary,var(--dsw-alias-state-business-primary)) 12%, var(--dsw-alias-bg-layer-1));padding:8px 10px;font-size:12px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:4px;}',
      '.dm-reminder-stack{position:fixed;right:18px;bottom:18px;z-index:140;display:flex;flex-direction:column;gap:10px;width:328px;max-width:calc(100vw - 32px);pointer-events:none;}',
      '.dm-reminder-toast{pointer-events:auto;border-radius:12px;border:0.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-prominent,0 14px 36px rgba(0,0,0,0.32));padding:12px 14px;display:flex;flex-direction:column;gap:8px;color:var(--dsw-alias-label-primary);}',
      '@keyframes dm-spin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
      '.dm-spin{animation:dm-spin 900ms linear infinite;}',
      '@media (hover: hover){.dm-nav-item:hover,.dm-sidebar-rail-btn:hover,.dm-settings-nav-item:hover,.dm-contact-card-trigger:hover,.dm-contact-card-act:hover:not(:disabled),.dm-cal-day-cell:hover,.dm-cal-hour-slot:hover{background:var(--dsw-alias-interactive-bg-hover);}.dm-cal-agenda-card:hover{background:color-mix(in srgb, var(--dm-cal-bg,var(--dsw-alias-state-business-primary)) 18%, var(--dsw-alias-bg-layer-1));}.dm-nav-item[aria-selected="true"]:hover,.dm-sidebar-rail-btn[aria-selected="true"]:hover,.dm-settings-nav-item[aria-selected="true"]:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent);}.dm-btn-primary:hover,.dm-sidebar-rail-compose:hover{opacity:0.92;}.dm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}.dm-ai-toggle[aria-expanded="true"]:hover{background:color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent);}.dm-ai-bubble:hover:not(:disabled){transform:translateY(-1px);border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--dsw-alias-border-l2));background:var(--dsw-alias-bg-layer-2);}.dm-msg-row:hover,.dm-kb-table tr:hover,.dm-kb-tile:hover{background:var(--dsw-alias-interactive-bg-hover);}}',
      '@media (max-width: 768px){.dm-mobile-menu{display:inline-flex;}.dm-desktop-sidebar-toggle{display:none;}.dm-sidebar{position:fixed;top:0;left:0;bottom:0;width:232px !important;padding:12px 10px !important;align-items:stretch !important;transform:translateX(-100%);transition:transform 200ms ease;box-shadow:var(--dsw-elevation-prominent,0 14px 40px rgba(0,0,0,0.3));border-right:0;}.dm-sidebar.dm-sidebar-open{transform:translateX(0);}.dm-sidebar-backdrop{position:fixed;inset:0;background:rgba(0,0,0,0.38);z-index:15;display:block;}.dm-agent-split{flex-direction:column;}.dm-agent-split-handle{display:none !important;}.dm-agent-split-side{width:100% !important;height:48%;border-left:none;border-top:0.5px solid var(--dsw-alias-border-l2);}.dm-settings-layout{flex-direction:column;}.dm-settings-nav{width:100%;flex-direction:row;overflow-x:auto;border-right:none;border-bottom:0.5px solid var(--dsw-alias-border-l1);}.dm-cal-body{flex-direction:column;}.dm-cal-detail-pane{width:100%;border-left:none;border-top:0.5px solid var(--dsw-alias-border-l1);max-height:42%;}}',
      '@media (prefers-reduced-motion: reduce){.dm-root *,.dm-spin{animation:none !important;transition:none !important;}}',
    ].join('')

    // ---- 数据通道 ----------------------------------------------------------
    async function call(path, body, signal, extraHeaders) {
      const res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(extraHeaders || {}) },
        body: JSON.stringify(body ?? {}),
        signal,
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || json === null || json.ok === false) {
        throw new Error((json && json.message) || `HTTP ${res.status}`)
      }
      return json.value
    }

    /** 把「用户正在看什么」告诉宿主，供 Agent 的 mail_current 使用。失败无所谓。 */
    function reportUiState(state) {
      void call('/ui/state', state).catch(() => {})
    }

    // ---- 图标 --------------------------------------------------------------
    function MailIcon({ size = 16 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('rect', { x: 1.5, y: 3, width: 13, height: 10, rx: 2 }),
        h('path', { d: 'M2 4l6 4.5L14 4' }),
      )
    }

    function RefreshIcon({ size = 14, className }) {
      return h(
        'svg',
        {
          className,
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.7-3.97' }),
        h('path', { d: 'M13.5 2.5v3h-3' }),
      )
    }

    /** 时钟：与宿主「自动化任务」侧栏入口同款字形（描边圆 + 指向 12 与 4 点的指针）。 */
    function ClockIcon({ size = 14 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('circle', { cx: 8, cy: 8, r: 6.1 }),
        h('path', { d: 'M8 4.5V8l2.6 2.2' }),
      )
    }

    /** 返回：左向折角。 */
    function BackIcon({ size = 14 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M9.8 3.4L5.2 8l4.6 4.6' }),
      )
    }

    /** 统一 16px / 1.5px 描边内联 SVG 图标集（零外部图标依赖，默认 aria-hidden）。 */
    function SvgIcon({ name, size = 15, className }) {
      const props = {
        className,
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.45,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { flex: 'none' },
      }
      switch (name) {
        case 'inbox':
          return h('svg', props, h('path', { d: 'M2 9.5V4a1.5 1.5 0 0 1 1.5-1.5h9A1.5 1.5 0 0 1 14 4v5.5' }), h('path', { d: 'M2 9.5h3.5l1 1.8h3l1-1.8H14V12a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12V9.5Z' }))
        case 'sparkles':
          return h('svg', props, h('path', { d: 'M8 2l1.3 3.7L13 7l-3.7 1.3L8 12l-1.3-3.7L3 7l3.7-1.3L8 2Z' }), h('path', { d: 'M12.5 10.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6Z' }))
        case 'send':
          return h('svg', props, h('path', { d: 'M14 2L7.3 8.7' }), h('path', { d: 'M14 2L9.8 14l-2.5-5.3L2 6.2 14 2Z' }))
        case 'draft':
          return h('svg', props, h('path', { d: 'M3.5 2.5h6l3 3v8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z' }), h('path', { d: 'M9.5 2.5v3h3' }), h('path', { d: 'M5.5 8.5h5M5.5 11h3.5' }))
        case 'trash':
          return h('svg', props, h('path', { d: 'M2.5 4.2h11' }), h('path', { d: 'M6 4.2V2.8a.8.8 0 0 1 .8-.8h2.4a.8.8 0 0 1 .8.8v1.4' }), h('path', { d: 'M4 4.2l.7 8.8a1.2 1.2 0 0 0 1.2 1h4.2a1.2 1.2 0 0 0 1.2-1l.7-8.8' }))
        case 'shield':
          return h('svg', props, h('path', { d: 'M8 2L3 4.2v3.6c0 3.2 2.1 5.4 5 6.4 2.9-1 5-3.2 5-6.4V4.2L8 2Z' }), h('path', { d: 'M8 5.6v2.8M8 10.7h.01' }))
        case 'book':
          return h('svg', props, h('path', { d: 'M2.5 3.2A1.7 1.7 0 0 1 4.2 1.5H13v11H4.2a1.7 1.7 0 0 0-1.7 1.7V3.2Z' }), h('path', { d: 'M2.5 13.8a1.5 1.5 0 0 1 1.5-1.3H13' }), h('path', { d: 'M5.5 5h4.8' }))
        case 'folder':
          return h('svg', props, h('path', { d: 'M2 4.3A1.3 1.3 0 0 1 3.3 3h3l1.3 1.5h5.1A1.3 1.3 0 0 1 14 5.8v6.4a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 12.2V4.3Z' }))
        case 'users':
          return h('svg', props, h('circle', { cx: 6.2, cy: 5.5, r: 2.3 }), h('path', { d: 'M2 13.2a4.2 4.2 0 0 1 8.4 0' }), h('circle', { cx: 11.4, cy: 6.2, r: 1.7 }), h('path', { d: 'M11.6 10a3 3 0 0 1 2.7 3.2' }))
        case 'template':
          return h('svg', props, h('rect', { x: 2.2, y: 2.2, width: 11.6, height: 11.6, rx: 2 }), h('path', { d: 'M2.2 6h11.6M6.5 6v7.8' }))
        case 'settings':
          return h('svg', props, h('circle', { cx: 8, cy: 8, r: 2.2 }), h('path', { d: 'M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1' }))
        case 'pen':
          return h('svg', props, h('path', { d: 'M11.2 2.4l2.4 2.4-7.8 7.8-3 .6.6-3 7.8-7.8Z' }))
        case 'search':
          return h('svg', props, h('circle', { cx: 7.1, cy: 7.1, r: 4.4 }), h('path', { d: 'M10.4 10.4L13.8 13.8' }))
        case 'paperclip':
          return h('svg', props, h('path', { d: 'M11.8 6.8l-5 5a2.4 2.4 0 0 1-3.4-3.4l5.4-5.4a1.6 1.6 0 0 1 2.3 2.3L6 10.4a.8.8 0 0 1-1.1-1.1l4.4-4.4' }))
        case 'reply':
          return h('svg', props, h('path', { d: 'M6 4.5L2.5 8 6 11.5' }), h('path', { d: 'M2.8 8h6.7a4 4 0 0 1 4 4v.5' }))
        case 'check':
          return h('svg', props, h('path', { d: 'M3.2 8.4l3.1 3.1 6.5-6.8' }))
        case 'chevronDown':
          return h('svg', props, h('path', { d: 'M4.2 6.2L8 10l3.8-3.8' }))
        case 'chevronRight':
          return h('svg', props, h('path', { d: 'M6.2 4.2L10 8l-3.8 3.8' }))
        case 'close':
          return h('svg', props, h('path', { d: 'M4 4l8 8M12 4l-8 8' }))
        case 'copy':
          return h('svg', props, h('rect', { x: 5.2, y: 5.2, width: 8, height: 8, rx: 1.5 }), h('path', { d: 'M3.2 10.8H2.8a1 1 0 0 1-1-1V2.8a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.4' }))
        case 'menu':
          return h('svg', props, h('path', { d: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11' }))
        case 'external':
          return h('svg', props, h('path', { d: 'M9.5 2.5h4v4' }), h('path', { d: 'M13.3 2.7L7.5 8.5' }), h('path', { d: 'M12.5 9.2v3.3a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.3' }))
        case 'panelRight':
          return h('svg', props, h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 1.8 }), h('path', { d: 'M10 2.5v11' }))
        case 'sidebarCollapse':
          return h('svg', props, h('path', { d: 'M2.5 4.2h6.5M2.5 8h5M2.5 11.8h6.5' }), h('path', { d: 'M12.5 5.4L9.8 8l2.7 2.6' }))
        case 'sidebarExpand':
          return h('svg', props, h('path', { d: 'M2.5 4.2h6.5M2.5 8h5M2.5 11.8h6.5' }), h('path', { d: 'M10.2 5.4L12.9 8l-2.7 2.6' }))
        case 'plus':
          return h('svg', props, h('path', { d: 'M8 3.2v9.6M3.2 8h9.6' }))
        case 'listView':
          return h('svg', props, h('path', { d: 'M5.5 4.2h8M5.5 8h8M5.5 11.8h8' }), h('circle', { cx: 3, cy: 4.2, r: 0.7 }), h('circle', { cx: 3, cy: 8, r: 0.7 }), h('circle', { cx: 3, cy: 11.8, r: 0.7 }))
        case 'gridLarge':
          return h('svg', props, h('rect', { x: 2.2, y: 2.2, width: 4.8, height: 4.8, rx: 1 }), h('rect', { x: 9, y: 2.2, width: 4.8, height: 4.8, rx: 1 }), h('rect', { x: 2.2, y: 9, width: 4.8, height: 4.8, rx: 1 }), h('rect', { x: 9, y: 9, width: 4.8, height: 4.8, rx: 1 }))
        case 'gridMedium':
          return h('svg', props, h('rect', { x: 2, y: 2, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 6.45, y: 2, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 10.9, y: 2, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 2, y: 6.45, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 6.45, y: 6.45, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 10.9, y: 6.45, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 2, y: 10.9, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 6.45, y: 10.9, width: 3.1, height: 3.1, rx: 0.7 }), h('rect', { x: 10.9, y: 10.9, width: 3.1, height: 3.1, rx: 0.7 }))
        case 'gridSmall':
          return h('svg', props, h('rect', { x: 2.2, y: 3, width: 3, height: 3, rx: 0.7 }), h('path', { d: 'M7 4.5h6.8' }), h('rect', { x: 2.2, y: 10, width: 3, height: 3, rx: 0.7 }), h('path', { d: 'M7 11.5h6.8' }))
        case 'file':
          return h('svg', props, h('path', { d: 'M4 2h5.5L13 5.5V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z' }), h('path', { d: 'M9.5 2v3.5H13' }))
        case 'image':
          return h('svg', props, h('rect', { x: 2.2, y: 2.8, width: 11.6, height: 10.4, rx: 1.5 }), h('circle', { cx: 5.5, cy: 6, r: 1.1 }), h('path', { d: 'M3 11.8l3.2-3.2 2.4 2.4 2-2 2.4 2.8' }))
        case 'table':
          return h('svg', props, h('rect', { x: 2.2, y: 2.5, width: 11.6, height: 11, rx: 1.5 }), h('path', { d: 'M2.2 6.2h11.6M2.2 9.8h11.6M6.5 6.2v7.3' }))
        case 'calendar':
          return h('svg', props, h('rect', { x: 2.2, y: 3.2, width: 11.6, height: 10.5, rx: 1.5 }), h('path', { d: 'M5.2 2v2.4M10.8 2v2.4M2.2 6.6h11.6' }))
        case 'archive':
          return h('svg', props, h('rect', { x: 2, y: 2.6, width: 12, height: 3, rx: 0.8 }), h('path', { d: 'M3 5.6v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7' }), h('path', { d: 'M6.5 8.8h3' }))
        case 'video':
          return h('svg', props, h('rect', { x: 2, y: 3.4, width: 8.6, height: 9.2, rx: 1.4 }), h('path', { d: 'M10.6 6.4l3.4-2v7.2l-3.4-2' }))
        case 'ban':
          return h('svg', props, h('circle', { cx: 8, cy: 8, r: 5.8 }), h('path', { d: 'M3.9 3.9l8.2 8.2' }))
        case 'userPlus':
          return h('svg', props, h('circle', { cx: 6.4, cy: 5.4, r: 2.4 }), h('path', { d: 'M2.2 13.4a4.2 4.2 0 0 1 8.4 0' }), h('path', { d: 'M12.2 5.4v4M10.2 7.4h4' }))
        case 'download':
          return h('svg', props, h('path', { d: 'M8 2.5v7.5M5 7.4L8 10.4l3-3' }), h('path', { d: 'M2.8 12.8h10.4' }))
        case 'sliders':
          return h('svg', props, h('path', { d: 'M2.5 4.2h11M2.5 8h11M2.5 11.8h11' }), h('circle', { cx: 5.5, cy: 4.2, r: 1.3, fill: 'var(--dsw-alias-bg-layer-1)' }), h('circle', { cx: 10.5, cy: 8, r: 1.3, fill: 'var(--dsw-alias-bg-layer-1)' }), h('circle', { cx: 6.5, cy: 11.8, r: 1.3, fill: 'var(--dsw-alias-bg-layer-1)' }))
        case 'database':
          return h('svg', props, h('ellipse', { cx: 8, cy: 4, rx: 5, ry: 1.8 }), h('path', { d: 'M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4' }), h('path', { d: 'M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8' }))
        case 'activity':
          return h('svg', props, h('path', { d: 'M2 8.5h2.8l1.7-4.5 2.6 8 1.8-3.5H14' }))
        default:
          return h(MailIcon, { size })
      }
    }

    /** 从 "Alice Chen <alice@example.com>" 提取易读发件人名；若仅有纯邮箱地址则完整保留。 */
    function extractSenderName(raw) {
      const text = String(raw || '').trim()
      if (!text) return '?'
      const angle = text.indexOf('<')
      if (angle > 0) {
        const name = text.slice(0, angle).replace(/^["'\s]+|["'\s]+$/g, '')
        if (name) return name
      }
      return text.replace(/^<|>$/g, '')
    }

    /** 基于发件人哈希映射 5 组低饱和 DSH 语义色标头像（零十六进制色值，深浅主题自适应）。 */
    const AVATAR_TONES = [
      'var(--dsw-alias-state-business-primary)',
      'var(--dsw-alias-state-info-primary, var(--dsw-alias-state-business-primary))',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary))',
      'var(--dsw-alias-state-error-primary)',
    ]

    function AvatarBadge({ label, size = 28 }) {
      const name = extractSenderName(label)
      const shortName = name.includes('@') ? name.slice(0, name.indexOf('@')) : name
      let hash = 0
      for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
      const tone = AVATAR_TONES[hash % AVATAR_TONES.length]
      const first = shortName.slice(0, 1)
      const isCjk = /[\u4e00-\u9fff]/.test(first)
      const initials = isCjk
        ? first
        : shortName
            .split(/[\s._-]+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((part) => part[0].toUpperCase())
            .join('') || '?'
      return h(
        'span',
        {
          className: 'dm-avatar',
          'aria-hidden': true,
          style: {
            width: size,
            height: size,
            fontSize: Math.max(10, Math.round(size * 0.42)),
            color: tone,
            background: `color-mix(in srgb, ${tone} 15%, transparent)`,
            border: `0.5px solid color-mix(in srgb, ${tone} 28%, transparent)`,
          },
        },
        initials,
      )
    }

    /** 人性化相对时间格式化（支持中英双语）：今天 HH:mm / 昨天 / N天前 / M/D / YYYY/M/D。 */
    function formatRelativeDate(raw, t) {
      if (!raw) return ''
      const ts = Date.parse(raw)
      if (!Number.isFinite(ts)) return String(raw)
      const d = new Date(ts)
      const now = new Date()
      const sameDay =
        d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
      if (sameDay) {
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }
      const startNow = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
      const startD = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
      const diffDays = Math.round((startNow - startD) / 86_400_000)
      if (diffDays === 1) return t ? t('dateYesterday') : '昨天'
      if (diffDays > 1 && diffDays < 7) return `${diffDays}${t ? t('dateDaysAgo') : '天前'}`
      if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`
      return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
    }

    // ---- 基础块 ------------------------------------------------------------
    function Empty({ title, hint }) {
      return h(
        'div',
        { style: styles.empty },
        h('div', { style: styles.emptyIcon }, h(MailIcon, { size: 18 })),
        h('p', { style: styles.emptyTitle }, title),
        h('p', { style: styles.emptyHint }, hint),
      )
    }

    function Row({ label, value }) {
      return h(
        'div',
        { style: styles.row },
        h('span', { style: styles.rowKey }, label),
        h('span', { style: styles.rowVal }, value),
      )
    }

    function EmptyPane({ title, hint }) {
      return h(
        'div',
        { style: { ...styles.reading, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
        h(Empty, { title, hint }),
      )
    }

    /** 两栏布局：左列宽度可拖动，右列吃掉剩余空间。 */
    function SplitPane({ storageKey, spec, minRight = DETAIL_MIN, label, left, right }) {
      const containerRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const [width, setWidth] = React.useState(() => storedWidth(storageKey, spec))
      const [dragging, setDragging] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)

      React.useEffect(() => {
        if (!dragging) storeWidth(storageKey, width)
      }, [width, dragging, storageKey])

      // 挂载后按实际容器宽度收一次，避免从宽窗口切到窄窗口时挤掉右侧
      React.useEffect(() => {
        const total = containerRef.current ? containerRef.current.clientWidth : 0
        if (!total) return
        setWidth((prev) => clampPane(prev, spec, minRight, total))
      }, [])

      const down = (event) => {
        if (typeof event.button === 'number' && event.button !== 0) return
        event.preventDefault()
        dragRef.current = {
          startX: event.clientX,
          startWidth: width,
          total: containerRef.current ? containerRef.current.clientWidth : 0,
        }
        setDragging(true)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // 捕获失败不影响基本拖动
          }
        }
      }

      const move = (event) => {
        const session = dragRef.current
        if (!session) return
        const next = clampPane(session.startWidth + (event.clientX - session.startX), spec, minRight, session.total)
        setWidth((prev) => (prev === next ? prev : next))
      }

      const up = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(false)
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // 同上
          }
        }
      }

      const nudge = (event) => {
        const step = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0
        if (step === 0) return
        event.preventDefault()
        const total = containerRef.current ? containerRef.current.clientWidth : 0
        setWidth((prev) => clampPane(prev + step, spec, minRight, total))
      }

      return h(
        'div',
        {
          ref: containerRef,
          style: { display: 'flex', flex: 1, minHeight: 0, userSelect: dragging ? 'none' : undefined },
        },
        h('div', { style: { ...styles.column, width } }, left),
        h(
          'div',
          {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': label,
            'aria-valuenow': width,
            tabIndex: 0,
            title: label,
            style: styles.handle,
            onPointerDown: down,
            onPointerMove: move,
            onPointerUp: up,
            onPointerCancel: up,
            onPointerEnter: () => setHovered(true),
            onPointerLeave: () => setHovered(false),
            onDoubleClick: () => setWidth(spec.initial),
            onKeyDown: nudge,
          },
          h('div', { style: styles.handleLine(dragging || hovered) }),
        ),
        h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } }, right),
      )
    }

    /** 左列：分组列表。groups = [{ id, title, items: [{ id, title, meta }] }] */
    function GroupList({ t, groups, selectedId, onSelect, headerActions, selection, toolbar, overrideBar }) {
      const allIds = groups.flatMap((group) => group.items.map((item) => item.id))
      return h(
        'div',
        { style: styles.listColumn },
        groups.map((group, index) =>
          h(
            'div',
            { key: group.id },
            h(
              'div',
              {
                style:
                  index > 0
                    ? { ...styles.listHead, borderTop: '1px solid var(--dsw-alias-border-l2)' }
                    : styles.listHead,
              },
              group.title,
              index === 0 && selection
                ? h('span', { style: styles.spacer })
                : h('span', { style: styles.listCount }, group.items.length),
              index === 0 && selection ? selectionTop({ t, selection, allIds }) : null,
              index === 0 && !selection ? headerActions : null,
            ),
            index === 0 && selection
              ? selectionButtons({ t, selection, actions: toolbar, extra: headerActions, overrideBar })
              : null,
            group.items.length === 0
              ? h('p', { style: { ...styles.muted, padding: '8px 16px', margin: 0 } }, t('emptyList'))
              : group.items.map((item) =>
                  h(
                    'div',
                    { key: item.id, style: { display: 'flex', alignItems: 'stretch' } },
                    selection
                      ? h(
                          'span',
                          { style: styles.selectCell },
                          h('input', {
                            type: 'checkbox',
                            checked: selection.has(item.id),
                            onChange: () => selection.toggle(item.id),
                            'aria-label': t('selectAll'),
                          }),
                        )
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        'aria-pressed': selectedId === item.id,
                        onClick: () => onSelect && onSelect(item.id),
                        style:
                          selectedId === item.id
                            ? { ...styles.listItem, flex: 1, background: 'var(--dsw-alias-interactive-bg-hover)' }
                            : { ...styles.listItem, flex: 1 },
                      },
                      h('span', null, item.title),
                      item.meta ? h('span', { style: styles.listItemMeta }, item.meta) : null,
                    ),
                  ),
                ),
          ),
        ),
      )
    }

    function DetailPane({ t, titleKey, hintKey }) {
      return h(
        'div',
        { style: { ...styles.detail, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
        h(Empty, { title: t(titleKey), hint: t(hintKey) }),
      )
    }

    // ---- 正文：把引用历史拆成对话气泡 ---------------------------------------
    const HEADER_FIELD_MAP = {
      from: 'from',
      发件人: 'from',
      寄件人: 'from',
      sent: 'date',
      sendtime: 'date',
      date: 'date',
      发送时间: 'date',
      时间: 'date',
      日期: 'date',
      寄件日期: 'date',
      to: 'to',
      收件人: 'to',
      cc: 'cc',
      抄送: 'cc',
      副本: 'cc',
      subject: 'subject',
      主题: 'subject',
      主旨: 'subject',
    }

    /** 显式带语义词的分隔线（不强制行尾，以兼容同行紧跟 From: 的客户端）。 */
    const NAMED_DIVIDER_LINE =
      /^[-_=—－─~*]{2,}\s*(原始邮件|原邮件|转发邮件|邮件原件|Original Message|Forwarded Message|Original Appointment|元のメッセージ|Ursprüngliche Nachricht|Message d'origine)\s*[-_=—－─~*]{0,}\s*(.*)$/i

    const BEGIN_FORWARDED_LINE = /^Begin forwarded message\s*[:：]?\s*$/i

    /** 纯视觉横线 / 下划线，仅在紧邻语义邮件头块之前才会被吸收，绝不单独触发切分。 */
    const PURE_VISUAL_RULE = /^[-_=—－─~*·•]{3,}\s*$/

    /** 短客户端标签 + 长横线（如「阿里邮箱------」），同样只在邮件头块前吸收。 */
    const LABELED_VISUAL_RULE = /^[^\r\n:：]{1,20}[-_=—－─]{5,}\s*$/

    const ATTRIBUTION_START = /^(?:On|在|Am|Le)\s+/i

    /** 按行记录 `>` 引用嵌套层级，并产出剥离前缀后的视图用于语义匹配。 */
    function parseLineQuoteMeta(rawLine) {
      let rest = rawLine
      let quoteDepth = 0
      while (true) {
        const match = /^\s*>/.exec(rest)
        if (!match) break
        quoteDepth += 1
        rest = rest.slice(match[0].length)
        if (rest.startsWith(' ')) rest = rest.slice(1)
      }
      return {
        raw: rawLine,
        quoteDepth,
        stripped: rest,
        trimmed: rest.trim(),
      }
    }

    /** 匹配单行邮件头，兼容全角空格对齐（日　期）与 Markdown 粗体（*From:*）。 */
    function matchHeaderLine(line) {
      const trimmed = String(line || '').trim()
      if (!trimmed) return null
      const match =
        /^[*_]{0,2}([A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff \t\u3000\u00a0]{0,18}?)[*_]{0,2}\s*[:：][*_]{0,2}\s*(.*)$/.exec(
          trimmed,
        )
      if (!match) return null
      const compactKey = match[1].replace(/[\s\u3000\u00a0]+/g, '').toLowerCase()
      const field = HEADER_FIELD_MAP[compactKey]
      if (!field) return null
      return { field, value: match[2].trim() }
    }

    /** 从归因行（On ... wrote: / 在 ... 写道：等）中提取发件人与日期。 */
    function parseAttributionText(text) {
      const normalized = String(text || '')
        .replace(/[\u00a0\u202f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!normalized || normalized.length > 280) return null

      // 英文：On <date>, <sender> wrote:  或美式无逗号 On <date> at <time> <sender> wrote:
      const enMatch = /^On\s+(.+?)\s+wrote\s*[:：]\s*$/i.exec(normalized)
      if (enMatch) {
        const inner = enMatch[1].trim()
        if (inner.length < 4) return null
        const atTime = /^(.+?\bat\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)(?:,\s*|\s+)(.+)$/i.exec(inner)
        if (atTime) {
          return { date: atTime[1].trim(), from: atTime[2].trim() }
        }
        const bareTime = /^(.+?\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)(?:,\s*|\s+)(.+)$/i.exec(inner)
        if (bareTime) {
          return { date: bareTime[1].trim(), from: bareTime[2].trim() }
        }
        const commaIdx = inner.lastIndexOf(',')
        if (commaIdx > 0 && commaIdx < inner.length - 1) {
          return { date: inner.slice(0, commaIdx).trim(), from: inner.slice(commaIdx + 1).trim() }
        }
        return { from: inner }
      }

      // 中文：在 <date>，<sender> 写道：
      const zhMatch = /^在\s+(.+?)\s*写道\s*[:：]\s*$/.exec(normalized)
      if (zhMatch) {
        const inner = zhMatch[1].trim()
        if (inner.length < 4) return null
        const sep = /^(.+?)[，,]\s*(.+)$/.exec(inner)
        if (sep) {
          return { date: sep[1].trim(), from: sep[2].trim() }
        }
        const zhTime = /^(.+?\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(inner)
        if (zhTime) {
          return { date: zhTime[1].trim(), from: zhTime[2].trim() }
        }
        return { from: inner }
      }

      // 德文：Am <date> schrieb <sender>:
      const deMatch = /^Am\s+(.+?)\s+schrieb\s+(.+?)\s*[:：]\s*$/i.exec(normalized)
      if (deMatch) {
        return { date: deMatch[1].trim(), from: deMatch[2].trim() }
      }

      // 法文：Le <date>, <sender> a écrit :
      const frMatch = /^Le\s+(.+?),\s*(.+?)\s+a\s+écrit\s*[:：]\s*$/i.exec(normalized)
      if (frMatch) {
        return { date: frMatch[1].trim(), from: frMatch[2].trim() }
      }

      return null
    }

    /** 尝试匹配单行或最多 3 行折行的归因句（要求相同引用层级）。 */
    function tryMatchAttribution(lines, startIndex) {
      const first = lines[startIndex]
      if (!first || !ATTRIBUTION_START.test(first.trimmed) || first.trimmed.length > 260) return null
      const depth = first.quoteDepth
      let joined = first.trimmed
      for (let span = 1; span <= 3 && startIndex + span - 1 < lines.length; span += 1) {
        if (span > 1) {
          const next = lines[startIndex + span - 1]
          if (next.quoteDepth !== depth || !next.trimmed) break
          joined = `${joined} ${next.trimmed}`
          if (joined.length > 280) break
        }
        const parsed = parseAttributionText(joined)
        if (parsed) {
          return { endIndex: startIndex + span - 1, header: parsed }
        }
      }
      return null
    }

    /** 从被压成单行的内联抬头（如 Samsung Mail）里安全拆出 From/Date/To/Cc/Subject。 */
    function parseInlineHeaders(line, hasMoreBodyLines) {
      const text = String(line || '').trim()
      if (!text) return null
      const tokenRe =
        /(?:^|\s)(From|发件人|Send Time|Sent|Date|发送时间|时间|日期|To|收件人|Cc|抄送|Subject|主题)\s*[:：]\s*/gi
      const prefix = text.slice(0, 600)
      const hits = []
      const seen = new Set()
      let match = tokenRe.exec(prefix)
      while (match !== null) {
        const compactKey = match[1].replace(/[\s\u3000\u00a0]+/g, '').toLowerCase()
        const field = HEADER_FIELD_MAP[compactKey]
        if (field && !seen.has(field)) {
          const labelOffset = match[0].length - match[0].trimStart().length
          hits.push({
            field,
            start: match.index + labelOffset,
            valueStart: match.index + match[0].length,
          })
          seen.add(field)
        }
        match = tokenRe.exec(prefix)
      }
      if (hits.length < 2 || hits[0].start !== 0 || hits[0].field !== 'from') return null

      const header = {}
      for (let i = 0; i < hits.length - 1; i += 1) {
        const value = text.slice(hits[i].valueStart, hits[i + 1].start).trim()
        if (value) header[hits[i].field] = header[hits[i].field] || value
      }

      const last = hits[hits.length - 1]
      const tailValue = text.slice(last.valueStart).trim()
      // 若最后一个字段（常见 Subject:）后面把整封正文也粘在同一行里，不吞掉正文，保留从该字段起的内容
      if (hasMoreBodyLines && tailValue.length <= 120) {
        if (tailValue) header[last.field] = header[last.field] || tailValue
        return { header, restLine: '' }
      }
      return { header, restLine: text.slice(last.start).trim() }
    }

    /** 检查第 startIndex 行是否开启了一个语义邮件头块（From/发件人 + 至少 1 个辅助头）。 */
    function detectHeaderBlock(lines, startIndex) {
      const firstLine = lines[startIndex]
      if (!firstLine) return null
      const firstHeader = matchHeaderLine(firstLine.trimmed)
      if (!firstHeader || firstHeader.field !== 'from') return null

      const depth = firstLine.quoteDepth
      const fields = new Set(['from'])
      let cursor = startIndex + 1
      let nonEmptyChecked = 0
      while (cursor < lines.length && nonEmptyChecked < 6) {
        const entry = lines[cursor]
        if (!entry.trimmed) {
          // 抬头块之间通常不空行，最多允许 1 行空行后再看是否继续
          if (fields.size >= 2) break
          cursor += 1
          continue
        }
        if (entry.quoteDepth !== depth) break
        const parsed = matchHeaderLine(entry.trimmed)
        if (parsed) {
          fields.add(parsed.field)
          nonEmptyChecked += 1
          cursor += 1
          continue
        }
        // 允许极长收件人/主题行缩进续行
        if (/^\s+/.test(entry.stripped) && entry.trimmed.length <= 200) {
          nonEmptyChecked += 1
          cursor += 1
          continue
        }
        break
      }
      if (fields.size < 2) return null
      return { endIndex: cursor - 1 }
    }

    /** 向上查找紧邻邮件头块的可吸收视觉分隔线（横线/下划线/短标签+横线）。 */
    function findPrecedingDivider(lines, headerStart, minLine, depth) {
      let idx = headerStart - 1
      let blanks = 0
      while (idx >= minLine && blanks <= 2) {
        const entry = lines[idx]
        if (!entry.trimmed) {
          blanks += 1
          idx -= 1
          continue
        }
        if (
          entry.quoteDepth === depth &&
          (PURE_VISUAL_RULE.test(entry.trimmed) || LABELED_VISUAL_RULE.test(entry.trimmed))
        ) {
          return idx
        }
        break
      }
      return -1
    }

    /** 从一段引用行数组里剥出 From/To/Cc/Subject/Date 抬头，剩下的算正文行。 */
    function parseQuoteHeaderLines(lineObjects, presetHeader) {
      const header = { ...(presetHeader || {}) }
      let index = 0
      while (index < lineObjects.length && !lineObjects[index].trimmed) {
        index += 1
      }
      if (index < lineObjects.length) {
        const hasMore = lineObjects.slice(index + 1).some((entry) => entry.trimmed.length > 0)
        const inline = parseInlineHeaders(lineObjects[index].trimmed, hasMore)
        if (inline) {
          Object.assign(header, { ...inline.header, ...header })
          for (const [k, v] of Object.entries(inline.header)) {
            if (!header[k] && v) header[k] = v
          }
          const rest = []
          if (inline.restLine) rest.push(inline.restLine)
          for (let j = index + 1; j < lineObjects.length; j += 1) {
            rest.push(lineObjects[j].stripped)
          }
          return { header, rest: rest.join('\n') }
        }
      }

      let lastField = null
      let parsedCount = 0
      while (index < lineObjects.length) {
        const entry = lineObjects[index]
        if (!entry.trimmed) break
        const match = matchHeaderLine(entry.trimmed)
        if (match) {
          if (match.value) header[match.field] = header[match.field] || match.value
          lastField = match.field
          parsedCount += 1
          index += 1
          continue
        }
        if (
          parsedCount > 0 &&
          (lastField === 'to' || lastField === 'cc' || lastField === 'subject') &&
          /^\s+/.test(entry.stripped) &&
          entry.trimmed.length <= 200
        ) {
          header[lastField] = `${header[lastField] || ''} ${entry.trimmed}`.trim()
          index += 1
          continue
        }
        break
      }
      return {
        header,
        rest: lineObjects
          .slice(index)
          .map((entry) => entry.stripped)
          .join('\n'),
      }
    }

    /** 兼容字符串入参的辅助封装。 */
    function parseQuoteHeaders(block) {
      const lineObjects = String(block || '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(parseLineQuoteMeta)
      return parseQuoteHeaderLines(lineObjects, null)
    }

    /**
     * 两阶段语义拆分纯文本邮件正文：
     * - 正常回复：第 0 段为当前邮件（quoted: false），后续为历史引用（quoted: true）；
     * - 纯转发（第 0 行即分隔线或引用抬头）：第 0 段即带 parsed header 的引用段（quoted: true）。
     */
    function splitQuoted(text) {
      const source = String(text || '').replace(/\r\n?/g, '\n')
      if (!source.trim()) return []

      const lines = source.split('\n').map(parseLineQuoteMeta)
      const boundaries = []
      let minDividerLine = 0
      let i = 0

      while (i < lines.length) {
        const entry = lines[i]
        if (!entry.trimmed) {
          i += 1
          continue
        }

        // 1. 显式命名分隔行（原始邮件 / 原邮件 / Original Message / Forwarded message / Begin forwarded message）
        const namedMatch = NAMED_DIVIDER_LINE.exec(entry.trimmed)
        if (namedMatch || BEGIN_FORWARDED_LINE.test(entry.trimmed)) {
          const trailing = namedMatch ? namedMatch[2].trim() : ''
          boundaries.push({
            cutLine: i,
            contentStart: i + 1,
            trailingLine: trailing ? parseLineQuoteMeta(trailing) : null,
            presetHeader: null,
          })
          // 跳过紧随命名分隔线的邮件头块，避免规则 3 对其重复切分
          let nextIdx = i + 1
          while (nextIdx < lines.length && !lines[nextIdx].trimmed) nextIdx += 1
          const followedBlock = detectHeaderBlock(lines, nextIdx)
          i = followedBlock ? followedBlock.endIndex + 1 : i + 1
          minDividerLine = i
          continue
        }

        // 2. 单行或折行归因行（On ... wrote: / 在 ... 写道：），同时提取发件人与日期
        const attribution = tryMatchAttribution(lines, i)
        if (attribution) {
          boundaries.push({
            cutLine: i,
            contentStart: attribution.endIndex + 1,
            trailingLine: null,
            presetHeader: attribution.header,
          })
          i = attribution.endIndex + 1
          minDividerLine = i
          continue
        }

        // 3. 语义邮件头块（From/发件人 + 辅助头），并吸收紧邻的前导视觉分隔线
        const block = detectHeaderBlock(lines, i)
        if (block) {
          const dividerIdx = findPrecedingDivider(lines, i, minDividerLine, entry.quoteDepth)
          boundaries.push({
            cutLine: dividerIdx >= 0 ? dividerIdx : i,
            contentStart: i,
            trailingLine: null,
            presetHeader: null,
          })
          i = block.endIndex + 1
          minDividerLine = i
          continue
        }

        i += 1
      }

      const rawSegments = []
      const firstCut = boundaries.length > 0 ? boundaries[0].cutLine : lines.length
      if (firstCut > 0) {
        rawSegments.push({
          lineObjects: lines.slice(0, firstCut),
          presetHeader: null,
          quoted: false,
        })
      }

      for (let b = 0; b < boundaries.length; b += 1) {
        const current = boundaries[b]
        const nextCut = b + 1 < boundaries.length ? boundaries[b + 1].cutLine : lines.length
        const slice = lines.slice(current.contentStart, nextCut)
        const lineObjects = current.trailingLine ? [current.trailingLine, ...slice] : slice
        rawSegments.push({
          lineObjects,
          presetHeader: current.presetHeader,
          quoted: true,
        })
      }

      const result = []
      for (const seg of rawSegments) {
        if (!seg.quoted) {
          const body = seg.lineObjects
            .map((entry) => entry.stripped)
            .join('\n')
            .replace(/^\s+|\s+$/g, '')
          if (body.length > 0) {
            result.push({ header: {}, body, quoted: false })
          }
          continue
        }
        const { header, rest } = parseQuoteHeaderLines(seg.lineObjects, seg.presetHeader)
        const body = rest.replace(/^\s+|\s+$/g, '')
        if (body.length > 0) {
          result.push({ header, body, quoted: true })
        }
      }
      return result
    }

    function isMine(header, accountAddress) {
      if (!header || !header.from || !accountAddress) return false
      return String(header.from).toLowerCase().includes(String(accountAddress).toLowerCase())
    }

    /** 解码 HTML 属性中常见实体（如 &#58;、&amp;），便于可靠识别图片协议与链接。 */
    function decodeHtmlAttrValue(raw) {
      return String(raw || '')
        .replace(/&amp;/gi, '&')
        .replace(/&#(\d+);?/g, (_, n) => {
          const code = Number(n)
          return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCharCode(code) : ''
        })
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
          const code = parseInt(hex, 16)
          return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCharCode(code) : ''
        })
        .trim()
    }

    /** 粗略清理邮件 HTML：去掉脚本、内联框架、事件属性与 javascript: 链接，补全协议相对链接与 <base href> 相对图片链接（srcDoc 基准为 about:srcdoc）。 */
    function sanitizeEmailHtml(html) {
      const stripBackgrounds = (css) =>
        String(css).replace(/(?:background(?:-color|-image)?|bgcolor)\s*:\s*(?:"[^"]*"|'[^']*'|[^;])*;?/gi, '')
      const source = String(html || '')
      let baseHref = ''
      const baseMatch = source.match(/<\s*base\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i)
      if (baseMatch) {
        const candidate = decodeHtmlAttrValue(baseMatch[1] || baseMatch[2] || baseMatch[3] || '')
        if (/^https?:\/\//i.test(candidate)) baseHref = candidate
      }
      let out = source
        .replace(/<\s*(script|iframe|object|embed|link|meta|base)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
        .replace(/<\s*(script|iframe|object|embed|link|meta|base)\b[^>]*\/?>/gi, '')
        .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/javascript\s*:/gi, '')
        .replace(/\sbgcolor\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/(\b(?:src|srcset|background|poster)\s*=\s*)(["'])\s*(\/\/[^\s"']+)/gi, '$1$2https:$3')
        .replace(/(\b(?:src|srcset|background|poster)\s*=\s*)(\/\/[^\s>"']+)/gi, '$1https:$2')
        .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (match, css) => `<style>${stripBackgrounds(css)}</style>`)
        .replace(/style\s*=\s*"([^"]*)"/gi, (match, css) => `style="${stripBackgrounds(css)}"`)
        .replace(/style\s*=\s*'([^']*)'/gi, (match, css) => `style="${stripBackgrounds(css)}"`)
      if (baseHref) {
        out = out.replace(
          /(\b(?:src|background|poster)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi,
          (match, prefix, dVal, sVal, uVal) => {
            const rawVal = dVal ?? sVal ?? uVal ?? ''
            const val = decodeHtmlAttrValue(rawVal)
            if (!val || /^(?:https?:|data:|cid:|mailto:|#|\/\/)/i.test(val)) return match
            try {
              const resolved = new URL(val, baseHref).href
              return `${prefix}"${resolved}"`
            } catch {
              return match
            }
          },
        )
      }
      return out.trim()
    }

    /** 检测邮件 HTML 中是否包含外部远程图片（支持 http/https、协议相对 //、<base href> 相对地址、srcset、background、VML、SVG <image> 及实体编码）。 */
    function hasRemoteImages(html) {
      const source = sanitizeEmailHtml(html)
      if (!source) return false
      const tagRe = /<\s*(img|source|video|input|table|td|th|tr|body|v:imagedata|v:fill|image)\b((?:[^>"']|"[^"]*"|'[^']*'|['"])*?)>/gi
      const attrRe = /\b(src|srcset|background|poster|xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi
      let tagMatch
      while ((tagMatch = tagRe.exec(source)) !== null) {
        const tagName = String(tagMatch[1] || '').toLowerCase()
        const attrs = tagMatch[2] || ''
        attrRe.lastIndex = 0
        let attrMatch
        while ((attrMatch = attrRe.exec(attrs)) !== null) {
          const attrName = String(attrMatch[1] || '').toLowerCase()
          if ((attrName === 'href' || attrName === 'xlink:href') && tagName !== 'image') continue
          const val = decodeHtmlAttrValue(attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '')
          if (/^(?:https?:)?\/\//i.test(val) || /(?:^|[\s,])(?:https?:)?\/\//i.test(val)) {
            return true
          }
        }
      }
      return false
    }

    /** 检测邮件 HTML 中是否仍残留尚未内联的 cid: 图片引用。 */
    function hasCidImages(html) {
      return /\b(?:src|background)\s*=\s*["']?\s*cid:/i.test(String(html || ''))
    }

    /** 检测邮件 HTML 中是否残留尚未内联的 cid: 或相对路径 Content-Location 内嵌图片引用。 */
    function hasUnresolvedInlineImages(html) {
      const source = String(html || '')
      if (!source) return false
      if (hasCidImages(source)) return true
      const sanitized = sanitizeEmailHtml(source)
      const imgRe = /<\s*(?:img|v:imagedata|v:fill)\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+))/gi
      let match
      while ((match = imgRe.exec(sanitized)) !== null) {
        const val = decodeHtmlAttrValue(match[1] ?? match[2] ?? match[3] ?? '')
        if (!val) continue
        if (/^(?:https?:|data:|cid:|mailto:|#|\/\/)/i.test(val)) continue
        return true
      }
      return false
    }

    /** 把邮件 HTML 包成可直接放进 sandbox iframe 的文档（严格 CSP、no-referrer 防防盗链 403、随 DSH 深浅主题适配、图片自适应）。 */
    function emailHtmlDocument(html, { allowRemoteImages = false, theme = 'dark' } = {}) {
      const imgPolicy = allowRemoteImages ? 'img-src data: https: http:' : 'img-src data:'
      const csp = `default-src 'none'; style-src 'unsafe-inline'; ${imgPolicy}; font-src data:`
      const isLight = theme === 'light'
      const themeCss = isLight
        ? `
        html, html body{margin:0;padding:0;background:#ffffff !important;background-color:#ffffff !important;color:#1f2329 !important;
          font-family:-apple-system,"Segoe UI",Arial,sans-serif;font-size:13px;line-height:1.6}
        html body a, html body a *{color:#1a73e8 !important}
        html body blockquote{border-left:2px solid #d0d7de !important;margin:12px 0 0;padding-left:10px}`
        : `
        html, html body{margin:0;padding:0;background:#0f1115 !important;background-color:#0f1115 !important;color:#e6e6e6 !important;
          font-family:-apple-system,"Segoe UI",Arial,sans-serif;font-size:13px;line-height:1.6}
        html, body, html body *, html body *::before, html body *::after{background-color:transparent !important;color:#e6e6e6 !important;border-color:#3a3d42 !important}
        html body a, html body a *{color:#4c9aff !important}
        html body blockquote{border-left:2px solid #444 !important;margin:12px 0 0;padding-left:10px}
        html body *[class]{background-color:transparent !important;background-image:none !important}`
      return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>${themeCss}
        html body img, html body svg, html body video, html body picture, html body canvas{
          max-width:100%;height:auto;background:transparent !important;filter:none !important}
        html body table{max-width:100%!important}
        html body pre, html body code{white-space:pre-wrap;word-break:break-word}
      </style></head><body>${sanitizeEmailHtml(html)}</body></html>`
    }

    // 记录本次会话中已尝试补拉但后端仍返回 resolved=0 的邮件 ID，避免每次点开重复全量拉取 IMAP 原文
    const inlineHydrateUnresolved = new Set()
    const markInlineHydrateUnresolved = (id) => {
      if (!id) return
      if (inlineHydrateUnresolved.size >= 500) {
        const first = inlineHydrateUnresolved.values().next().value
        if (first) inlineHydrateUnresolved.delete(first)
      }
      inlineHydrateUnresolved.add(id)
    }

    /** 只读渲染邮件 HTML：sandbox iframe + 严格 CSP（默认拦截远程追踪图），按内容自适应高度与主题；历史 cid:/Content-Location 内嵌图自动补拉并回写本地缓存。 */
    function MessageHtml({ t, html, messageId = '' }) {
      const theme = React.useContext(ThemeModeContext)
      const [height, setHeight] = React.useState(240)
      const [allowRemoteImages, setAllowRemoteImages] = React.useState(false)
      const [domRemoteImgs, setDomRemoteImgs] = React.useState(false)
      const [hydrated, setHydrated] = React.useState(null)
      const [inlineFailed, setInlineFailed] = React.useState(false)
      const [inlineRetryTick, setInlineRetryTick] = React.useState(0)
      const renderedHtml = hydrated && hydrated.source === html ? hydrated.html : html
      const staticRemoteImgs = React.useMemo(() => hasRemoteImages(renderedHtml), [renderedHtml])
      const remoteImgs = staticRemoteImgs || domRemoteImgs
      const remainingCid = React.useMemo(() => hasCidImages(renderedHtml), [renderedHtml])

      React.useEffect(() => {
        setAllowRemoteImages(false)
        setDomRemoteImgs(false)
        setHydrated(null)
        setInlineFailed(Boolean(messageId && inlineHydrateUnresolved.has(messageId) && hasCidImages(html)))
      }, [html, messageId])

      // 历史已同步邮件若残留 cid: 或相对路径 Content-Location 内嵌图，后台按需补拉一次并回写 SQLite，无需整箱重同步
      React.useEffect(() => {
        if (!messageId || !hasUnresolvedInlineImages(html)) return undefined
        if (inlineHydrateUnresolved.has(messageId)) {
          if (hasCidImages(html)) setInlineFailed(true)
          return undefined
        }
        let cancelled = false
        void call('/message/inline', { id: messageId })
          .then((value) => {
            if (cancelled) return
            const resolved = Number((value && value.resolved) || 0)
            if (value && value.html && resolved > 0) {
              inlineHydrateUnresolved.delete(messageId)
              setHydrated({ source: html, html: value.html })
              setInlineFailed(hasCidImages(value.html))
            } else {
              markInlineHydrateUnresolved(messageId)
              if (hasCidImages(html)) setInlineFailed(true)
            }
          })
          .catch(() => {
            if (!cancelled && hasCidImages(html)) setInlineFailed(true)
          })
        return () => {
          cancelled = true
        }
      }, [html, messageId, inlineRetryTick])

      const retryInline = () => {
        if (!messageId) return
        inlineHydrateUnresolved.delete(messageId)
        setInlineFailed(false)
        setInlineRetryTick((n) => n + 1)
      }

      const measureDoc = (doc) => {
        try {
          if (!doc || !doc.documentElement) return
          const next = Math.min(8000, Math.max(120, doc.documentElement.scrollHeight + 8))
          setHeight(next)
        } catch {
          // 读不到内容高度就保持默认
        }
      }

      const resize = (event) => {
        try {
          const doc = event.currentTarget.contentDocument
          if (!doc) return
          measureDoc(doc)
          const imgs = doc.querySelectorAll ? doc.querySelectorAll('img, image') : []
          let foundRemoteInDom = false
          for (const img of imgs) {
            const rawSrc =
              (typeof img.getAttribute === 'function' && (img.getAttribute('src') || img.getAttribute('href') || img.getAttribute('xlink:href'))) ||
              ''
            const resolvedSrc = typeof img.src === 'string' ? img.src : ''
            if (/^(?:https?:)?\/\//i.test(rawSrc.trim()) || /^https?:\/\//i.test(resolvedSrc)) {
              foundRemoteInDom = true
            }
            if (!img.complete && typeof img.addEventListener === 'function') {
              img.addEventListener('load', () => measureDoc(doc), { once: true })
              img.addEventListener('error', () => measureDoc(doc), { once: true })
            }
          }
          if (foundRemoteInDom) setDomRemoteImgs(true)
        } catch {
          // 读不到内容高度就保持默认
        }
      }
      return h(
        'div',
        { style: { width: '100%' } },
        remoteImgs && !allowRemoteImages
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 12px',
                  marginBottom: 10,
                  borderRadius: 10,
                  border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)) 32%, transparent)',
                  background: 'color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary)) 10%, transparent)',
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: 7 } },
                h(SvgIcon, { name: 'shield', size: 15 }),
                t('remoteImagesBlocked'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  onClick: () => setAllowRemoteImages(true),
                },
                t('showRemoteImages'),
              ),
            )
          : null,
        inlineFailed && remainingCid
          ? h(
              'div',
              {
                'data-mail-inline-failed': 'true',
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '8px 12px',
                  marginBottom: 10,
                  borderRadius: 10,
                  border: '0.5px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary)',
                },
              },
              h('span', null, t('inlineImagesFailed')),
              messageId
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn',
                      style: styles.btnSmall,
                      onClick: retryInline,
                    },
                    t('inlineImagesRetry'),
                  )
                : null,
            )
          : null,
        h('iframe', {
          title: t('bodyViewHtml'),
          sandbox: 'allow-same-origin',
          srcDoc: emailHtmlDocument(renderedHtml, { allowRemoteImages, theme }),
          onLoad: resize,
          style: { width: '100%', height, border: 'none', background: 'transparent', display: 'block' },
        }),
      )
    }

    /** 对话气泡：最新一封在最上方且常显，历史引用排在下面、默认折叠。 */
    function ThreadBubbles({ t, message, accountAddress }) {
      const segments = React.useMemo(() => splitQuoted(message.text), [message.text])
      const [expanded, setExpanded] = React.useState({})
      const ordered = segments.map((segment, index) => ({ segment, latest: index === 0 }))

      return h(
        'div',
        { style: styles.thread },
        ordered.map(({ segment, latest }, position) => {
          const key = `seg-${position}`
          const open = latest || expanded[key] === true
          const pureForwardTop = latest && segment.quoted && Boolean(segment.header && segment.header.from)
          const header = latest
            ? pureForwardTop
              ? { from: segment.header.from, date: segment.header.date || message.date }
              : { from: message.fromAddr, date: message.date }
            : segment.header
          const mine = isMine(header, accountAddress)
          const displayName = pureForwardTop
            ? `${t('forwardedFrom')} ${header.from}`
            : header.from || (latest ? t('selectMessage') : t('earlierMail'))
          return h(
            'div',
            { key, style: { ...styles.bubble, ...(mine ? styles.bubbleMine : styles.bubbleTheirs) } },
            h(
              'div',
              { style: styles.bubbleHead },
              h('span', { style: styles.bubbleName }, displayName),
              h('span', null, header.date || ''),
            ),
            open ? h('pre', { style: styles.bubbleBody }, segment.body) : null,
            latest
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    style: styles.bubbleToggle,
                    'aria-expanded': open,
                    onClick: () => setExpanded((prev) => ({ ...prev, [key]: !prev[key] })),
                  },
                  open
                    ? t('clickToCollapse')
                    : `${t('clickToExpand')} · ${(segment.body.split('\n').find((line) => line.trim().length > 0) || '').slice(0, 40)}`,
                ),
          )
        }),
      )
    }

    // ---- 撰写 / Agent 区 ----------------------------------------------------
    function buildCompose(mode, message, t) {
      const subject = message.subject || ''
      const prefixed = (prefix) => (/^re[:：]/i.test(subject) ? subject : `${prefix}${subject}`)
      const quoted = [
        '',
        '------------------ 原邮件 ------------------',
        `发件人: ${message.fromAddr || ''}`,
        `时间: ${message.date || ''}`,
        `主题: ${subject}`,
        '',
        message.text || '',
      ].join('\n')

      if (mode === 'forward') {
        return { mode, to: '', cc: '', subject: prefixed('Fwd: '), body: quoted }
      }
      if (mode === 'replyAll') {
        const cc = [message.toAddr, message.ccAddr].filter(Boolean).join(', ')
        return { mode, to: message.fromAddr || '', cc, subject: prefixed('Re: '), body: quoted }
      }
      if (mode === 'reply') {
        return { mode, to: message.fromAddr || '', cc: '', subject: prefixed('Re: '), body: quoted }
      }
      // 草稿/模板的“发送”：沿用原邮件的收件人与正文
      return {
        mode: 'send',
        to: message.toAddr || '',
        cc: message.ccAddr || '',
        subject,
        body: message.text || '',
      }
    }

    /** 回复/转发/发送共用的编辑页。发送未接通（Phase 5 需审批），先提供复制。 */
    /** HTML 文本转义。 */
    function escapeHtmlText(text) {
      return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
    }

    /** 把 cid: 图片换成可直接显示的本机地址（编辑/预览用）。 */
    function cidToDisplay(html) {
      return String(html || '').replace(/cid:(sig_[A-Za-z0-9]+)/g, (match, cid) =>
        `${API}/accounts/signature/image/raw?id=${cid.slice(4)}`,
      )
    }

    /** 反向转换：把本机图片地址还原成 cid:，保存草稿时必须用 cid。 */
    function displayToCid(html) {
      const prefix = `${API}/accounts/signature/image/raw?id=`
      return String(html || '').split(prefix).join('cid:sig_')
    }

    /** 纯文本邮件转成初始 HTML：引用原文包成 blockquote，签名插在引用之前。 */
    function htmlFromPlainDraft(body, signatureHtml) {
      const text = String(body || '')
      const signature = String(signatureHtml || '').trim()
      const quoteMark = '------------------ 原邮件 ------------------'
      const quoteAt = text.indexOf(quoteMark)
      const head = (quoteAt >= 0 ? text.slice(0, quoteAt) : text).replace(/\s+$/, '')
      const quoted = quoteAt >= 0 ? text.slice(quoteAt + quoteMark.length).replace(/^\s+/, '') : ''
      const parts = []
      if (head) parts.push(escapeHtmlText(head).replace(/\n/g, '<br>'))
      // 预载签名上方留三行空行，方便直接写信
      if (signature) parts.push(`${'<br>'.repeat(3)}${signature}`)
      if (quoted) parts.push(`<blockquote style="margin:12px 0 0;padding-left:10px;border-left:2px solid #555;color:#9aa0a6">${escapeHtmlText(quoted).replace(/\n/g, '<br>')}</blockquote>`)
      return parts.join('') || '<br><br><br>'
    }

    /** 从 HTML 提取纯文本（草稿的 body 字段、列表预览用）。 */
    function plainFromHtml(html) {
      const source = String(html || '')
      if (typeof document === 'undefined') return htmlToText(source)
      try {
        const holder = document.createElement('div')
        holder.innerHTML = source
        return (holder.innerText || holder.textContent || '').trim()
      } catch {
        return htmlToText(source)
      }
    }

    const COMPOSE_QUOTE_MARK = '------------------ 原邮件 ------------------'

    /** 把撰写初始正文按标准引用分隔线拆为“上方用户回复”和“下方引用原邮件”及精简元信息。 */
    function splitComposeQuote(body) {
      const text = String(body || '')
      const quoteAt = text.indexOf(COMPOSE_QUOTE_MARK)
      if (quoteAt < 0) {
        return { replyText: text, quotedText: '', quoteMeta: { from: '', date: '', subject: '' } }
      }
      const replyText = text.slice(0, quoteAt).replace(/\s+$/, '')
      const quotedText = text.slice(quoteAt + COMPOSE_QUOTE_MARK.length).replace(/^\s+/, '')
      const quoteMeta = { from: '', date: '', subject: '' }
      const lines = quotedText.split(/\r?\n/)
      for (let i = 0; i < lines.length && i < 8; i += 1) {
        const line = lines[i].trim()
        if (!line) break
        const fromMatch = line.match(/^(?:发件人|From)\s*[:：]\s*(.+)$/i)
        if (fromMatch && !quoteMeta.from) {
          quoteMeta.from = fromMatch[1].trim()
          continue
        }
        const dateMatch = line.match(/^(?:时间|日期|发送时间|Date|Sent)\s*[:：]\s*(.+)$/i)
        if (dateMatch && !quoteMeta.date) {
          quoteMeta.date = dateMatch[1].trim()
          continue
        }
        const subjectMatch = line.match(/^(?:主题|Subject)\s*[:：]\s*(.+)$/i)
        if (subjectMatch && !quoteMeta.subject) {
          quoteMeta.subject = subjectMatch[1].trim()
        }
      }
      return { replyText, quotedText, quoteMeta }
    }

    /** 构造上方回复编辑框的干净初始 HTML：仅包含用户回复与可选签名，绝不混入引用原邮件。 */
    function buildReplyEditorHtml(replyText, signatureHtml) {
      const head = String(replyText || '').replace(/\s+$/, '')
      const signature = String(signatureHtml || '').trim()
      if (!head && !signature) return ''
      if (head && !signature) return escapeHtmlText(head).replace(/\n/g, '<br>')
      if (!head && signature) return `<div><br></div><div><br></div>${signature}`
      return `${escapeHtmlText(head).replace(/\n/g, '<br>')}<br><br><br>${signature}`
    }

    /** 发送、保存草稿与复制时，将上方回复内容与下方可选引用原邮件合成为标准纯文本 + 富文本载荷。 */
    function composeFinalDraftPayload({ replyHtml = '', replyText = null, quotedText = '', includeQuote = true } = {}) {
      const rawHtml = String(replyHtml || '').trim()
      const cleanReplyText = (replyText != null ? String(replyText) : plainFromHtml(rawHtml)).replace(/\s+$/, '')
      const cleanQuoted = includeQuote ? String(quotedText || '').replace(/^\s+/, '') : ''
      const body = cleanQuoted
        ? cleanReplyText
          ? `${cleanReplyText}\n\n${COMPOSE_QUOTE_MARK}\n${cleanQuoted}`
          : `\n${COMPOSE_QUOTE_MARK}\n${cleanQuoted}`
        : cleanReplyText
      const replyPartHtml = rawHtml || (cleanReplyText ? escapeHtmlText(cleanReplyText).replace(/\n/g, '<br>') : '')
      const quotePartHtml = cleanQuoted
        ? `<blockquote style="margin:12px 0 0;padding-left:10px;border-left:2px solid #555;color:#9aa0a6">${escapeHtmlText(cleanQuoted).replace(/\n/g, '<br>')}</blockquote>`
        : ''
      return {
        body,
        bodyHtml: `${replyPartHtml}${quotePartHtml}`,
      }
    }

    /** 基础邮箱地址格式校验（用于收件人芯片红标提示与发前拦截）。 */
    function isValidEmailAddress(email) {
      const value = String(email || '').trim()
      if (!value || value.length > 254 || /\s/.test(value)) return false
      return /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]{2,}$/.test(value)
    }

    /** 按逗号/分号/换行拆分多人收件列表，同时尊重双引号包裹的显示名（如 "Song, Serena" <...>）。 */
    function splitRawRecipientList(text) {
      const source = String(text || '')
      const parts = []
      let current = ''
      let inQuotes = false
      let angleDepth = 0
      for (let i = 0; i < source.length; i += 1) {
        const ch = source[i]
        if (ch === '"' && source[i - 1] !== '\\') {
          inQuotes = !inQuotes
          current += ch
          continue
        }
        if (!inQuotes) {
          if (ch === '<') angleDepth += 1
          else if (ch === '>' && angleDepth > 0) angleDepth -= 1
          if (angleDepth === 0 && (ch === ',' || ch === ';' || ch === '，' || ch === '；' || ch === '\n' || ch === '\r')) {
            const trimmed = current.trim()
            if (trimmed) parts.push(trimmed)
            current = ''
            continue
          }
        }
        current += ch
      }
      const tail = current.trim()
      if (tail) parts.push(tail)
      return parts
    }

    /** 解析单个收件人片段为结构化芯片对象 { name, email, label, raw, valid }。 */
    function parseSingleRecipient(rawToken) {
      const token = String(rawToken || '').trim()
      if (!token) return null
      const angleMatch = /^(.*?)<([^<>]+)>$/.exec(token)
      let name = ''
      let email = ''
      if (angleMatch) {
        name = angleMatch[1].trim().replace(/^["']+|["']+$/g, '').trim()
        email = angleMatch[2].trim()
      } else {
        email = token
      }
      const valid = isValidEmailAddress(email)
      const displayName = valid ? name : ''
      const formattedName = displayName && /[,;]/.test(displayName) ? `"${displayName.replace(/"/g, '\\"')}"` : displayName
      const raw = displayName && email ? `${formattedName} <${email}>` : email || token
      return {
        name: displayName,
        email: valid ? email : token,
        label: displayName || email || token,
        raw,
        valid,
      }
    }

    /** 将逗号/分号分隔的收件人字符串解析为去重后的芯片数组。 */
    function parseRecipientTokens(text) {
      const seen = new Set()
      const chips = []
      for (const part of splitRawRecipientList(text)) {
        const item = parseSingleRecipient(part)
        if (!item) continue
        const dedupeKey = item.valid ? item.email.toLowerCase() : `raw:${item.raw.toLowerCase()}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        chips.push(item)
      }
      return chips
    }

    /** 合并新收件人芯片到已有列表（按有效邮箱小写去重）。 */
    function mergeRecipientChips(existing, incoming) {
      const result = Array.isArray(existing) ? [...existing] : []
      const seen = new Set(result.map((c) => (c.valid ? c.email.toLowerCase() : `raw:${c.raw.toLowerCase()}`)))
      for (const item of incoming || []) {
        if (!item) continue
        const key = item.valid ? item.email.toLowerCase() : `raw:${item.raw.toLowerCase()}`
        if (seen.has(key)) continue
        seen.add(key)
        result.push(item)
      }
      return result
    }

    /** 将收件人芯片数组序列化回标准逗号分隔的邮件头字符串。 */
    function formatRecipients(chips) {
      return (Array.isArray(chips) ? chips : [])
        .map((chip) => (chip && chip.raw ? String(chip.raw).trim() : ''))
        .filter(Boolean)
        .join(', ')
    }

    /** 过滤掉当前收件栏已存在的邮箱并按查询关键字本地匹配通讯录候选。 */
    function filterRecipientSuggestions(items, existingChips, query = '') {
      const existingSet = new Set(
        (Array.isArray(existingChips) ? existingChips : [])
          .filter((chip) => chip && chip.valid && chip.email)
          .map((chip) => chip.email.toLowerCase()),
      )
      const needle = String(query || '').trim().toLowerCase()
      const seen = new Set()
      const out = []
      for (const item of Array.isArray(items) ? items : []) {
        if (!item || !item.email) continue
        const email = String(item.email).trim()
        const key = email.toLowerCase()
        if (!isValidEmailAddress(email) || existingSet.has(key) || seen.has(key)) continue
        const name = String(item.name || '').trim()
        const company = String(item.company || '').trim()
        if (
          needle &&
          !key.includes(needle) &&
          !name.toLowerCase().includes(needle) &&
          !company.toLowerCase().includes(needle)
        ) {
          continue
        }
        seen.add(key)
        out.push({
          email,
          name,
          company,
          groupName: String(item.groupName || '').trim(),
          source: item.source === 'history' ? 'history' : 'contact',
        })
      }
      return out
    }

    /** 高亮展示联想候选里命中的查询子串。 */
    function renderHighlightedMatch(text, query) {
      const source = String(text || '')
      const needle = String(query || '').trim()
      if (!needle || !source) return source
      const lower = source.toLowerCase()
      const target = needle.toLowerCase()
      const parts = []
      let cursor = 0
      let idx = lower.indexOf(target, cursor)
      let seq = 0
      while (idx >= 0) {
        if (idx > cursor) parts.push(source.slice(cursor, idx))
        parts.push(
          h(
            'span',
            {
              key: `hl-${seq++}`,
              style: { color: 'var(--dsw-alias-state-error-primary, #e05252)', fontWeight: 600 },
            },
            source.slice(idx, idx + needle.length),
          ),
        )
        cursor = idx + needle.length
        idx = lower.indexOf(target, cursor)
      }
      if (cursor < source.length) parts.push(source.slice(cursor))
      return parts.length > 0 ? parts : source
    }

    /** 写信弹窗内的通讯录多选器：支持搜索、分组筛选与批量勾选填入收件人/抄送/密送。 */
    function ContactPickerModal({ t, targetLabel, contacts, groups, initialEmails, onApply, onClose }) {
      const [query, setQuery] = React.useState('')
      const [activeGroup, setActiveGroup] = React.useState('__all__')
      const [selected, setSelected] = React.useState(() => {
        const set = new Set()
        for (const email of initialEmails || []) {
          const clean = String(email || '').trim().toLowerCase()
          if (clean) set.add(clean)
        }
        return set
      })

      const eligibleContacts = React.useMemo(
        () =>
          (Array.isArray(contacts) ? contacts : []).filter(
            (c) => c && c.groupId !== '__blacklist__' && isValidEmailAddress(c.email),
          ),
        [contacts],
      )

      const groupNameById = React.useMemo(() => {
        const map = {}
        for (const g of Array.isArray(groups) ? groups : []) {
          if (g && g.id) map[g.id] = g.name || ''
        }
        return map
      }, [groups])

      const visibleContacts = React.useMemo(() => {
        const needle = query.trim().toLowerCase()
        return eligibleContacts.filter((c) => {
          const gid = c.groupId || ''
          if (activeGroup === '__uncategorized__' && gid !== '') return false
          if (activeGroup !== '__all__' && activeGroup !== '__uncategorized__' && gid !== activeGroup) return false
          if (!needle) return true
          return (
            String(c.name || '').toLowerCase().includes(needle) ||
            String(c.email || '').toLowerCase().includes(needle) ||
            String(c.company || '').toLowerCase().includes(needle)
          )
        })
      }, [eligibleContacts, activeGroup, query])

      const toggleEmail = (email) => {
        const key = String(email || '').trim().toLowerCase()
        if (!key) return
        setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const handleApply = () => {
        const picked = eligibleContacts.filter((c) => selected.has(String(c.email || '').trim().toLowerCase()))
        onApply(picked, eligibleContacts)
      }

      const filterPills = [
        { id: '__all__', name: t('composeContactPickerAll') },
        ...(Array.isArray(groups) ? groups : [])
          .filter((g) => g && g.id && g.id !== '__blacklist__' && g.id !== '__uncategorized__')
          .map((g) => ({ id: g.id, name: g.name })),
        { id: '__uncategorized__', name: t('composeContactPickerUncategorized') },
      ]

      return h(
        'div',
        {
          style: styles.contactPickerBackdrop,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('composeContactPickerTitle'),
          'data-contact-picker': 'true',
          onClick: (event) => {
            if (event.target === event.currentTarget) onClose()
          },
        },
        h(
          'div',
          { className: 'dm-elevated', style: styles.contactPickerModal },
          h(
            'div',
            { style: styles.modalHead },
            h(
              'span',
              { style: { ...styles.sectionTitle, margin: 0, display: 'inline-flex', alignItems: 'center', gap: 6 } },
              h(SvgIcon, { name: 'users', size: 15 }),
              targetLabel ? `${t('composeContactPickerTitle')} · ${targetLabel}` : t('composeContactPickerTitle'),
            ),
            h('span', { style: styles.spacer }),
            h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.iconBtn, onClick: onClose, 'aria-label': t('composeClose') },
              h(SvgIcon, { name: 'close', size: 14 }),
            ),
          ),
          h('input', {
            type: 'text',
            style: styles.textInput,
            value: query,
            placeholder: t('composeContactPickerSearch'),
            onChange: (event) => setQuery(event.target.value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            filterPills.map((pill) => {
              const active = activeGroup === pill.id
              return h(
                'button',
                {
                  key: pill.id,
                  type: 'button',
                  className: 'dm-btn',
                  style: {
                    ...styles.btnSmall,
                    padding: '2px 9px',
                    fontSize: 11,
                    ...(active
                      ? {
                          background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent)',
                          borderColor: 'var(--dsw-alias-state-business-primary)',
                          color: 'var(--dsw-alias-label-primary)',
                        }
                      : null),
                  },
                  onClick: () => setActiveGroup(pill.id),
                },
                pill.name,
              )
            }),
          ),
          h(
            'div',
            { style: styles.contactPickerList },
            visibleContacts.length === 0
              ? h('p', { style: { ...styles.muted, textAlign: 'center', padding: '24px 8px', margin: 0 } }, t('composeContactPickerEmpty'))
              : visibleContacts.map((c) => {
                  const key = String(c.email || '').trim().toLowerCase()
                  const checked = selected.has(key)
                  const groupLabel = c.groupId ? groupNameById[c.groupId] || '' : ''
                  return h(
                    'label',
                    {
                      key: c.id || key,
                      style: {
                        ...styles.contactPickerRow,
                        ...(checked ? styles.recipientSuggestItemActive : null),
                      },
                    },
                    h('input', {
                      type: 'checkbox',
                      checked,
                      onChange: () => toggleEmail(c.email),
                    }),
                    h(AvatarBadge, { label: c.name || c.email, size: 26 }),
                    h(
                      'div',
                      { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                        h(
                          'span',
                          {
                            style: {
                              fontSize: 12,
                              fontWeight: 500,
                              color: 'var(--dsw-alias-label-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            },
                          },
                          c.name || c.email,
                        ),
                        groupLabel ? h('span', { style: styles.recipientSuggestTag }, groupLabel) : null,
                      ),
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 11,
                            color: 'var(--dsw-alias-label-secondary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        c.company ? `${c.email} · ${c.company}` : c.email,
                      ),
                    ),
                  )
                }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { ...styles.muted, margin: 0 } }, `${selected.size}`),
            h('span', { style: styles.spacer }),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: onClose }, t('cancel')),
            h(
              'button',
              { type: 'button', className: 'dm-btn-primary', style: styles.btnPrimary, onClick: handleApply },
              t('composeContactPickerApply'),
            ),
          ),
        ),
      )
    }

    /**
     * 全宽单行芯片式收件人输入栏：
     * - 输完回车/逗号/分号/Tab/失焦立即缩成紧凑芯片，超行自动换行并限高滚动；
     * - 支持实时联想通讯录 + 邮件历史往来地址（带关键字高亮与键盘上下键选择）；
     * - 非法邮箱前置红色 `!` 警示；点击铅笔图标或双击芯片原地回改；
     * - 末尾支持通讯录直选按钮及 rightActions 槽位（供密送与分别发送接入）。
     */
    function RecipientField({
      t,
      label,
      chips,
      onChangeChips,
      placeholder = '',
      rightActions = null,
      divider = false,
      fieldId = '',
      pendingTextRef = null,
      accountId = '',
      localContacts = [],
      onOpenContactPicker = null,
      disabled = false,
    }) {
      const [inputText, setInputText] = React.useState('')
      const [editingIndex, setEditingIndex] = React.useState(-1)
      const [editingText, setEditingText] = React.useState('')
      const [suggestions, setSuggestions] = React.useState([])
      const [suggestOpen, setSuggestOpen] = React.useState(false)
      const [activeSuggestIdx, setActiveSuggestIdx] = React.useState(0)
      const inputRef = React.useRef(null)
      const editInputRef = React.useRef(null)
      const suggestSeqRef = React.useRef(0)

      if (pendingTextRef) pendingTextRef.current = inputText

      // 本地通讯录即时匹配 + 防抖拉取后端邮件历史往来联想
      React.useEffect(() => {
        const trimmed = inputText.trim()
        if (!trimmed || disabled) {
          setSuggestions([])
          setSuggestOpen(false)
          setActiveSuggestIdx(0)
          return undefined
        }
        const localSeed = filterRecipientSuggestions(
          (Array.isArray(localContacts) ? localContacts : [])
            .filter((c) => c && c.groupId !== '__blacklist__')
            .map((c) => ({
              email: c.email,
              name: c.name,
              company: c.company,
              groupName: c.groupName || '',
              source: 'contact',
            })),
          chips,
          trimmed,
        ).slice(0, 12)
        if (localSeed.length > 0) {
          setSuggestions(localSeed)
          setSuggestOpen(true)
          setActiveSuggestIdx(0)
        }

        const seq = ++suggestSeqRef.current
        const timer = setTimeout(async () => {
          try {
            const res = await call('/contacts/suggest', {
              query: trimmed,
              accountId: accountId || undefined,
              limit: 12,
            })
            if (seq !== suggestSeqRef.current) return
            const remoteItems = filterRecipientSuggestions((res && res.items) || [], chips, trimmed)
            const merged = filterRecipientSuggestions([...remoteItems, ...localSeed], chips, trimmed).slice(0, 12)
            setSuggestions(merged)
            setSuggestOpen(merged.length > 0)
            setActiveSuggestIdx(0)
          } catch {
            if (seq !== suggestSeqRef.current) return
            setSuggestions(localSeed)
            setSuggestOpen(localSeed.length > 0)
            setActiveSuggestIdx(0)
          }
        }, 120)

        return () => clearTimeout(timer)
      }, [inputText, accountId, disabled, chips, localContacts])

      const commitText = (rawText) => {
        const trimmed = String(rawText || '').trim()
        if (!trimmed) return chips
        const parsed = parseRecipientTokens(trimmed)
        if (parsed.length === 0) return chips
        const next = mergeRecipientChips(chips, parsed)
        onChangeChips(next)
        setInputText('')
        setSuggestions([])
        setSuggestOpen(false)
        if (pendingTextRef) pendingTextRef.current = ''
        return next
      }

      const pickSuggestion = (item) => {
        if (!item || !item.email) return
        const formatted = item.name ? `${item.name} <${item.email}>` : item.email
        const parsed = parseRecipientTokens(formatted)
        if (parsed.length > 0) {
          onChangeChips(mergeRecipientChips(chips, parsed))
        }
        setInputText('')
        setSuggestions([])
        setSuggestOpen(false)
        setActiveSuggestIdx(0)
        if (pendingTextRef) pendingTextRef.current = ''
        if (inputRef.current) inputRef.current.focus()
      }

      const removeAt = (idx) => {
        const next = chips.filter((_, i) => i !== idx)
        onChangeChips(next)
        if (editingIndex === idx) {
          setEditingIndex(-1)
          setEditingText('')
        }
      }

      const startEdit = (idx) => {
        if (disabled) return
        const target = chips[idx]
        if (!target) return
        setSuggestOpen(false)
        setEditingIndex(idx)
        setEditingText(target.raw || target.email || '')
        setTimeout(() => {
          if (editInputRef.current) {
            editInputRef.current.focus()
            editInputRef.current.select()
          }
        }, 0)
      }

      const commitEdit = (idx, rawValue) => {
        const trimmed = String(rawValue || '').trim()
        setEditingIndex(-1)
        setEditingText('')
        if (!trimmed) {
          removeAt(idx)
          return
        }
        const replacement = parseRecipientTokens(trimmed)
        const before = chips.slice(0, idx)
        const after = chips.slice(idx + 1)
        const next = mergeRecipientChips(mergeRecipientChips(before, replacement), after)
        onChangeChips(next)
      }

      const handleInputKeyDown = (event) => {
        if (disabled) return
        if (suggestOpen && suggestions.length > 0) {
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setActiveSuggestIdx((prev) => (prev + 1) % suggestions.length)
            return
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActiveSuggestIdx((prev) => (prev - 1 + suggestions.length) % suggestions.length)
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            setSuggestOpen(false)
            return
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            const chosen = suggestions[activeSuggestIdx] || suggestions[0]
            if (chosen) {
              pickSuggestion(chosen)
              return
            }
          }
        }
        if (
          event.key === 'Enter' ||
          event.key === ',' ||
          event.key === ';' ||
          event.key === '，' ||
          event.key === '；' ||
          (event.key === 'Tab' && inputText.trim().length > 0)
        ) {
          if (inputText.trim().length > 0) {
            event.preventDefault()
            commitText(inputText)
          } else if (event.key !== 'Tab') {
            event.preventDefault()
          }
          return
        }
        if (event.key === 'Backspace' && inputText === '' && chips.length > 0) {
          event.preventDefault()
          removeAt(chips.length - 1)
        }
      }

      const handlePaste = (event) => {
        if (disabled) return
        const pasted = event.clipboardData ? event.clipboardData.getData('text') : ''
        if (pasted && /[,;，；\r\n]/.test(pasted)) {
          event.preventDefault()
          commitText(`${inputText} ${pasted}`)
        }
      }

      const pickerButton =
        typeof onOpenContactPicker === 'function'
          ? h(
              'button',
              {
                key: 'contact-picker-btn',
                type: 'button',
                className: 'dm-btn',
                style: styles.recipientPickerBtn,
                title: t('composePickContacts'),
                'aria-label': t('composePickContacts'),
                'data-contact-picker-trigger': fieldId || 'true',
                disabled,
                onClick: onOpenContactPicker,
              },
              h(SvgIcon, { name: 'users', size: 14 }),
            )
          : null

      return h(
        'div',
        {
          style: { ...styles.recipientRow, ...(divider ? styles.recipientRowDivider : null) },
          'data-recipient-field': fieldId || undefined,
        },
        h('span', { style: styles.recipientLabel }, label),
        h(
          'div',
          {
            style: styles.recipientChipsWrap,
            onClick: (event) => {
              if (event.target === event.currentTarget && inputRef.current) {
                inputRef.current.focus()
              }
            },
          },
          chips.map((chip, idx) => {
            if (editingIndex === idx) {
              return h('input', {
                key: `edit-${idx}`,
                ref: editInputRef,
                type: 'text',
                style: styles.recipientEditInput,
                value: editingText,
                onChange: (event) => setEditingText(event.target.value),
                onBlur: () => commitEdit(idx, editingText),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === 'Tab') {
                    event.preventDefault()
                    commitEdit(idx, editingText)
                    if (inputRef.current) inputRef.current.focus()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    setEditingIndex(-1)
                    setEditingText('')
                  }
                },
              })
            }
            const chipTitle = chip.valid ? chip.raw || chip.email : `${chip.raw} · ${t('composeInvalidRecipient')}`
            return h(
              'span',
              {
                key: `${chip.raw}-${idx}`,
                'data-recipient-chip': 'true',
                'data-recipient-valid': chip.valid ? 'true' : 'false',
                title: chipTitle,
                style: {
                  ...styles.recipientChip,
                  ...(chip.valid ? null : styles.recipientChipInvalid),
                },
                onDoubleClick: () => startEdit(idx),
              },
              chip.valid ? null : h('span', { style: styles.recipientChipWarn, 'aria-hidden': 'true' }, '!'),
              h('span', { style: styles.recipientChipText }, chip.label),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.recipientChipBtn,
                  title: t('composeEditRecipient'),
                  'aria-label': t('composeEditRecipient'),
                  onClick: (event) => {
                    event.stopPropagation()
                    startEdit(idx)
                  },
                },
                h(SvgIcon, { name: 'pen', size: 11 }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: styles.recipientChipBtn,
                  title: t('composeRemoveRecipient'),
                  'aria-label': t('composeRemoveRecipient'),
                  onClick: (event) => {
                    event.stopPropagation()
                    removeAt(idx)
                  },
                },
                h(SvgIcon, { name: 'close', size: 10 }),
              ),
            )
          }),
          h('input', {
            ref: inputRef,
            type: 'text',
            disabled,
            style: styles.recipientInlineInput,
            value: inputText,
            placeholder: chips.length === 0 ? placeholder : '',
            'aria-label': label,
            onChange: (event) => {
              const nextVal = event.target.value
              setInputText(nextVal)
              if (pendingTextRef) pendingTextRef.current = nextVal
            },
            onFocus: () => {
              if (inputText.trim() && suggestions.length > 0) setSuggestOpen(true)
            },
            onKeyDown: handleInputKeyDown,
            onPaste: handlePaste,
            onBlur: () => {
              setSuggestOpen(false)
              if (inputText.trim()) commitText(inputText)
            },
          }),
        ),
        rightActions || pickerButton
          ? h('div', { style: styles.recipientRightActions }, rightActions, pickerButton)
          : null,
        suggestOpen && suggestions.length > 0
          ? h(
              'div',
              {
                style: styles.recipientSuggestMenu,
                role: 'listbox',
                'data-recipient-suggest': fieldId || 'true',
              },
              h('div', { style: styles.recipientSuggestHint }, t('composeSuggestEscHint')),
              suggestions.map((item, idx) => {
                const active = idx === activeSuggestIdx
                const sourceText =
                  item.source === 'contact'
                    ? item.groupName || t('composeSuggestSourceContact')
                    : t('composeSuggestSourceHistory')
                return h(
                  'button',
                  {
                    key: item.email,
                    type: 'button',
                    role: 'option',
                    'aria-selected': active,
                    style: {
                      ...styles.recipientSuggestItem,
                      ...(active ? styles.recipientSuggestItemActive : null),
                    },
                    onMouseEnter: () => setActiveSuggestIdx(idx),
                    onMouseDown: (event) => {
                      event.preventDefault()
                      pickSuggestion(item)
                    },
                  },
                  h(AvatarBadge, { label: item.name || item.email, size: 28 }),
                  h(
                    'div',
                    { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 12,
                            fontWeight: 500,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        renderHighlightedMatch(item.name || item.email, inputText),
                      ),
                      h('span', { style: styles.recipientSuggestTag }, sourceText),
                    ),
                    h(
                      'span',
                      {
                        style: {
                          fontSize: 11,
                          color: 'var(--dsw-alias-label-secondary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        },
                      },
                      renderHighlightedMatch(item.email, inputText),
                    ),
                  ),
                )
              }),
            )
          : null,
      )
    }

    /**
     * 分别发送执行器：逐个收件人独立发送；中途若某位失败不中断其余收件人，
     * 返回 { total, succeeded, failed }，便于界面汇总成功数并将失败收件人留回输入栏重试。
     */
    async function runSeparateSend(recipients, sendOne) {
      const list = Array.isArray(recipients) ? recipients : []
      const succeeded = []
      const failed = []
      for (let i = 0; i < list.length; i += 1) {
        const recipient = list[i]
        try {
          await sendOne(recipient, i, list.length)
          succeeded.push(recipient)
        } catch (error) {
          failed.push({
            recipient,
            error: error && error.message ? String(error.message) : String(error || 'send failed'),
          })
        }
      }
      return { total: list.length, succeeded, failed }
    }

    function ComposeModal({ t, initial, onClose, accountId, onSubmitted }) {
      const initialQuote = React.useMemo(() => splitComposeQuote(initial && initial.body), [initial])
      const hasInitialQuote = Boolean(initialQuote.quotedText)
      const [draft, setDraft] = React.useState(initial)
      const [toChips, setToChips] = React.useState(() => parseRecipientTokens(initial && initial.to))
      const [ccChips, setCcChips] = React.useState(() => parseRecipientTokens(initial && initial.cc))
      const [bccChips, setBccChips] = React.useState(() => parseRecipientTokens(initial && initial.bcc))
      const [bccOpen, setBccOpen] = React.useState(() => parseRecipientTokens(initial && initial.bcc).length > 0)
      const [separateSend, setSeparateSend] = React.useState(false)
      const [quoteExpanded, setQuoteExpanded] = React.useState(false)
      const [includeQuote, setIncludeQuote] = React.useState(() => Boolean(splitComposeQuote(initial && initial.body).quotedText))
      const [copied, setCopied] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const [sourceMode, setSourceMode] = React.useState(false)
      const [savedDraftId, setSavedDraftId] = React.useState('')
      const [signatureHtml, setSignatureHtml] = React.useState('')
      const [linkOpen, setLinkOpen] = React.useState(false)
      const [linkUrl, setLinkUrl] = React.useState('https://')
      const [linkText, setLinkText] = React.useState('')
      const [contacts, setContacts] = React.useState([])
      const [contactGroups, setContactGroups] = React.useState([])
      const [pickerTarget, setPickerTarget] = React.useState(null)
      const linkRangeRef = React.useRef(null)
      const toPendingRef = React.useRef('')
      const ccPendingRef = React.useRef('')
      const bccPendingRef = React.useRef('')
      const editorRef = React.useRef(null)
      const sourceRef = React.useRef(null)
      const readyRef = React.useRef(false)

      const focusEditorStart = () => {
        if (!editorRef.current) return
        try {
          editorRef.current.focus()
          const selection = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
          if (selection && typeof document !== 'undefined' && document.createRange) {
            const range = document.createRange()
            range.setStart(editorRef.current, 0)
            range.collapse(true)
            selection.removeAllRanges()
            selection.addRange(range)
          }
        } catch {
          // 聚焦失败不影响正常编辑
        }
      }

      const updateToChips = (next) => {
        setToChips(next)
        setDraft((prev) => ({ ...prev, to: formatRecipients(next) }))
      }

      const updateCcChips = (next) => {
        setCcChips(next)
        setDraft((prev) => ({ ...prev, cc: formatRecipients(next) }))
      }

      const updateBccChips = (next) => {
        setBccChips(next)
        setDraft((prev) => ({ ...prev, bcc: formatRecipients(next) }))
      }

      const toggleBccRow = () => {
        if (bccOpen) {
          bccPendingRef.current = ''
          updateBccChips([])
          setBccOpen(false)
        } else {
          setBccOpen(true)
        }
      }

      const applyContactPicker = (pickedContacts, allBookContacts) => {
        const bookEmails = new Set(
          (Array.isArray(allBookContacts) ? allBookContacts : [])
            .map((c) => String((c && c.email) || '').trim().toLowerCase())
            .filter(Boolean),
        )
        const pickedChips = (Array.isArray(pickedContacts) ? pickedContacts : [])
          .map((c) => parseSingleRecipient(c.name ? `${c.name} <${c.email}>` : c.email))
          .filter(Boolean)
        const mergeTarget = (current) => {
          const manualOnly = current.filter((chip) => !chip.valid || !bookEmails.has(chip.email.toLowerCase()))
          return mergeRecipientChips(manualOnly, pickedChips)
        }
        if (pickerTarget === 'to') updateToChips(mergeTarget(toChips))
        else if (pickerTarget === 'cc') updateCcChips(mergeTarget(ccChips))
        else if (pickerTarget === 'bcc') updateBccChips(mergeTarget(bccChips))
        setPickerTarget(null)
      }

      /** 发送/保存/复制前先冲刷输入框里尚未回车的尾部文本，避免漏掉最后一个刚打完的地址。 */
      const flushPendingRecipients = () => {
        const nextTo = toPendingRef.current.trim()
          ? mergeRecipientChips(toChips, parseRecipientTokens(toPendingRef.current))
          : toChips
        const nextCc =
          !separateSend && ccPendingRef.current.trim()
            ? mergeRecipientChips(ccChips, parseRecipientTokens(ccPendingRef.current))
            : ccChips
        const nextBcc =
          !separateSend && bccOpen && bccPendingRef.current.trim()
            ? mergeRecipientChips(bccChips, parseRecipientTokens(bccPendingRef.current))
            : bccChips
        if (nextTo !== toChips) updateToChips(nextTo)
        if (nextCc !== ccChips) updateCcChips(nextCc)
        if (nextBcc !== bccChips) updateBccChips(nextBcc)
        const effectiveCc = separateSend ? [] : nextCc
        const effectiveBcc = separateSend || !bccOpen ? [] : nextBcc
        return {
          toList: nextTo,
          ccList: effectiveCc,
          bccList: effectiveBcc,
          toStr: formatRecipients(nextTo),
          ccStr: formatRecipients(effectiveCc),
          bccStr: formatRecipients(effectiveBcc),
        }
      }

      // 挂载时立即初始化干净的回复正文区并自动将光标定位到首行
      React.useEffect(() => {
        readyRef.current = false
        setQuoteExpanded(false)
        setIncludeQuote(Boolean(initialQuote.quotedText))
        if (editorRef.current) {
          editorRef.current.innerHTML = cidToDisplay(buildReplyEditorHtml(initialQuote.replyText, ''))
          if (initial && (initial.mode === 'reply' || initial.mode === 'replyAll')) {
            focusEditorStart()
          }
        }
      }, [initial, initialQuote])

      // 取账户签名（HTML 版）并预加载通讯录及分组（供联想与行末通讯录直选按钮使用）
      React.useEffect(() => {
        let cancelled = false
        const run = async () => {
          let signature = ''
          try {
            const value = await call('/accounts', {})
            const account = ((value && value.accounts) || []).find((item) => item.id === accountId)
            signature = (account && account.signatureHtml) || ''
          } catch {
            signature = ''
          }
          if (cancelled) return
          setSignatureHtml(signature)
          if (signature && !readyRef.current && editorRef.current) {
            readyRef.current = true
            const initialBaseHtml = cidToDisplay(buildReplyEditorHtml(initialQuote.replyText, ''))
            const current = editorRef.current.innerHTML
            if (!current || current === initialBaseHtml) {
              editorRef.current.innerHTML = cidToDisplay(buildReplyEditorHtml(initialQuote.replyText, signature))
              if (initial && (initial.mode === 'reply' || initial.mode === 'replyAll')) {
                focusEditorStart()
              }
            }
          }
        }
        const loadBook = async () => {
          try {
            const [cRes, gRes] = await Promise.all([
              call('/contacts', {}).catch(() => null),
              call('/contacts/groups', {}).catch(() => null),
            ])
            if (cancelled) return
            const groupList = (gRes && gRes.groups) || []
            const groupMap = {}
            for (const g of groupList) {
              if (g && g.id) groupMap[g.id] = g.name || ''
            }
            const contactList = ((cRes && cRes.contacts) || []).map((c) => ({
              ...c,
              groupName: c && c.groupId ? groupMap[c.groupId] || '' : '',
            }))
            setContactGroups(groupList)
            setContacts(contactList)
          } catch {
            // 通讯录加载失败不影响手动输入收件人
          }
        }
        void run()
        void loadBook()
        return () => {
          cancelled = true
        }
      }, [accountId, initial, initialQuote])

      const exec = (command, value) => {
        if (typeof document === 'undefined') return
        if (sourceMode) return
        try {
          document.execCommand(command, false, value)
          editorRef.current && editorRef.current.focus()
        } catch {
          // 命令不支持就算了
        }
      }

      const insertSignature = () => {
        if (!signatureHtml) {
          setNote(t('composeNoSignature'))
          return
        }
        exec('insertHTML', cidToDisplay(signatureHtml))
      }

      /** 打开内联链接面板；记住当前选区，确认时恢复。 */
      const insertLink = () => {
        if (sourceMode) return
        try {
          const selection = window.getSelection()
          const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null
          linkRangeRef.current = range
          setLinkText(range && !range.collapsed ? range.toString() : '')
        } catch {
          linkRangeRef.current = null
          setLinkText('')
        }
        setLinkUrl('https://')
        setLinkOpen(true)
      }

      const applyLink = () => {
        const url = String(linkUrl || '').trim()
        if (!url || !editorRef.current) return
        const label = String(linkText || '').trim() || url
        const href = url
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
        const anchor = `<a href="${href}">${escapeHtmlText(label)}</a>`
        const editor = editorRef.current
        editor.focus()
        try {
          const selection = window.getSelection()
          const range = linkRangeRef.current
          if (selection && range) {
            selection.removeAllRanges()
            selection.addRange(range)
          }
        } catch {
          // 恢复选区失败就插入到光标处
        }
        try {
          document.execCommand('insertHTML', false, anchor)
        } catch {
          // 极端情况下退回到追加 HTML
          editor.innerHTML += anchor
        }
        linkRangeRef.current = null
        setLinkOpen(false)
        setLinkUrl('https://')
        setLinkText('')
      }

      const cancelLink = () => {
        linkRangeRef.current = null
        setLinkOpen(false)
        setLinkUrl('https://')
        setLinkText('')
      }

      const currentHtml = () => {
        if (sourceMode) return displayToCid(String((sourceRef.current && sourceRef.current.value) || ''))
        return displayToCid(String((editorRef.current && editorRef.current.innerHTML) || ''))
      }

      const currentText = () => {
        if (sourceMode) return plainFromHtml(String((sourceRef.current && sourceRef.current.value) || ''))
        return plainFromHtml(String((editorRef.current && editorRef.current.innerHTML) || ''))
      }

      const buildFinalPayload = () =>
        composeFinalDraftPayload({
          replyHtml: currentHtml(),
          replyText: currentText(),
          quotedText: initialQuote.quotedText,
          includeQuote,
        })

      const toggleSource = () => {
        if (!sourceMode) {
          const html = String((editorRef.current && editorRef.current.innerHTML) || '')
          setSourceMode(true)
          setTimeout(() => {
            if (sourceRef.current) sourceRef.current.value = displayToCid(html)
          }, 0)
          return
        }
        const html = displayToCid(String((sourceRef.current && sourceRef.current.value) || ''))
        setSourceMode(false)
        setTimeout(() => {
          if (editorRef.current) editorRef.current.innerHTML = cidToDisplay(html)
        }, 0)
      }

      const submit = async () => {
        if (busy) return
        if (!accountId) {
          setNote(t('accountNoCredential'))
          return
        }
        const { toList, ccList, bccList, toStr, ccStr, bccStr } = flushPendingRecipients()
        if (separateSend) {
          if (toList.length === 0) {
            setNote(t('composeRecipientRequired'))
            return
          }
          if (toList.some((chip) => !chip.valid)) {
            setNote(t('composeInvalidRecipientError'))
            return
          }
          setBusy(true)
          setNote(null)
          try {
            const { body, bodyHtml } = buildFinalPayload()
            const summary = await runSeparateSend(toList, async (chip, idx, total) => {
              setNote(`${t('composeSeparateSending')} ${idx + 1} / ${total}…`)
              const saved = await call('/drafts/save', {
                accountId,
                to: chip.raw || chip.email,
                cc: '',
                bcc: '',
                subject: draft.subject,
                body,
                bodyHtml,
              })
              await call('/drafts/send', { draftId: saved.id, accountId }, undefined, { 'X-DSH-Mail-UI': '1' })
            })
            if (summary.failed.length === 0) {
              setNote(`${t('composeSeparateSentAll')} (${summary.succeeded.length}/${summary.total})`)
              if (onSubmitted) onSubmitted()
            } else {
              // 仅保留失败收件人在收件栏，方便用户直接重发
              updateToChips(summary.failed.map((entry) => entry.recipient))
              const failedLabels = summary.failed
                .map((entry) => `${entry.recipient.label || entry.recipient.email}: ${entry.error}`)
                .join('；')
              setNote(
                `${summary.succeeded.length}/${summary.total} ${t('composeSeparateSentAll')} · ${t('composeSeparatePartial')} (${failedLabels})`,
              )
            }
          } catch (error) {
            setNote(error.message)
          } finally {
            setBusy(false)
          }
          return
        }

        if (toList.length === 0 && bccList.length === 0) {
          setNote(t('composeRecipientRequired'))
          return
        }
        if ([...toList, ...ccList, ...bccList].some((chip) => !chip.valid)) {
          setNote(t('composeInvalidRecipientError'))
          return
        }
        setBusy(true)
        setNote(null)
        try {
          const { body, bodyHtml } = buildFinalPayload()
          const saved = await call('/drafts/save', {
            accountId,
            draftId: savedDraftId || undefined,
            to: toStr,
            cc: ccStr,
            bcc: bccStr,
            subject: draft.subject,
            body,
            bodyHtml,
          })
          setSavedDraftId(saved.id)
          await call('/drafts/send', { draftId: saved.id, accountId }, undefined, { 'X-DSH-Mail-UI': '1' })
          setNote(t('composeSentDirect'))
          if (onSubmitted) onSubmitted()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      /** 只存草稿，不直接发送。 */
      const saveDraft = async () => {
        if (busy) return
        if (!accountId) {
          setNote(t('accountNoCredential'))
          return
        }
        const { toStr, ccStr, bccStr } = flushPendingRecipients()
        setBusy(true)
        setNote(null)
        try {
          const { body, bodyHtml } = buildFinalPayload()
          const saved = await call('/drafts/save', {
            accountId,
            draftId: savedDraftId || undefined,
            to: toStr,
            cc: ccStr,
            bcc: bccStr,
            subject: draft.subject,
            body,
            bodyHtml,
          })
          setSavedDraftId(saved.id)
          setNote(t('composeDraftSaved'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const field = (labelKey, key, extra) =>
        h(
          'label',
          { style: styles.formRow },
          h('span', { style: styles.label }, t(labelKey)),
          h('input', {
            style: styles.textInput,
            value: draft[key],
            onChange: (event) => setDraft((prev) => ({ ...prev, [key]: event.target.value })),
            ...extra,
          }),
        )

      const copy = async () => {
        const { toStr, ccStr, bccStr } = flushPendingRecipients()
        const headerLines = [`收件人: ${toStr}`]
        if (ccStr) headerLines.push(`抄送: ${ccStr}`)
        if (bccStr) headerLines.push(`密送: ${bccStr}`)
        headerLines.push(`主题: ${draft.subject}`)
        const { body } = buildFinalPayload()
        const text = `${headerLines.join('\n')}\n\n${body}`
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(text)
          setCopied(true)
        } catch {
          setCopied(false)
        }
      }

      const RICH_EDITOR_CSS = `
        .dsh-mail-rich-editor, .dsh-mail-rich-editor * {
          color: inherit !important;
          background-color: transparent !important;
          font-family: inherit !important;
        }
        .dsh-mail-rich-editor:empty::before {
          content: attr(data-placeholder);
          color: var(--dsw-alias-label-tertiary);
          pointer-events: none;
          display: block;
        }
        .dsh-mail-rich-editor a { color: var(--dsw-alias-state-business-primary) !important; }
        .dsh-mail-rich-editor blockquote {
          margin: 12px 0 0; padding-left: 10px;
          border-left: 2px solid var(--dsw-alias-border-l2);
        }
        .dsh-mail-rich-editor img { max-width: 100%; height: auto; }
      `

      const quoteSummary =
        [initialQuote.quoteMeta.from, initialQuote.quoteMeta.date].filter(Boolean).join(' · ') ||
        initialQuote.quoteMeta.subject

      const toolbarButton = (key, label, onClick, title) =>
        h('button', { key, type: 'button', className: 'dm-btn', style: styles.btnSmall, title: title || label, onClick }, label)

      return h(
        'div',
        { style: styles.modalBackdrop, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('composeTitle') },
        h(
          'div',
          { className: 'dm-elevated', style: styles.modal },
          h('style', { dangerouslySetInnerHTML: { __html: RICH_EDITOR_CSS } }),
          h(
            'div',
            { style: styles.modalHead },
            h(
              'span',
              { style: { ...styles.sectionTitle, margin: 0, display: 'inline-flex', alignItems: 'center', gap: 7 } },
              h(SvgIcon, { name: 'pen', size: 15 }),
              t('composeTitle'),
            ),
            h('span', { style: styles.spacer }),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: styles.iconBtn,
                title: t('composeClose'),
                'aria-label': t('composeClose'),
                onClick: onClose,
              },
              h(SvgIcon, { name: 'close', size: 14 }),
            ),
          ),
          h(
            'div',
            { style: styles.composeRecipientsCard, 'data-compose-recipients': 'true' },
            h(RecipientField, {
              t,
              fieldId: 'to',
              label: separateSend ? t('composeSeparateSend') : t('composeTo'),
              chips: toChips,
              onChangeChips: updateToChips,
              placeholder: t('composeToPlaceholder'),
              pendingTextRef: toPendingRef,
              accountId,
              localContacts: contacts,
              onOpenContactPicker: () => setPickerTarget('to'),
              rightActions: h(
                'button',
                {
                  type: 'button',
                  style: styles.recipientActionLink,
                  'data-separate-send-toggle': 'true',
                  'aria-pressed': separateSend,
                  disabled: busy,
                  onClick: () => setSeparateSend((prev) => !prev),
                },
                separateSend ? t('composeCancelSeparateSend') : t('composeSeparateSend'),
              ),
            }),
            separateSend
              ? h(
                  'div',
                  {
                    style: {
                      ...styles.recipientRowDivider,
                      padding: '5px 12px',
                      fontSize: 11,
                      color: 'var(--dsw-alias-label-tertiary)',
                    },
                    'data-separate-send-hint': 'true',
                  },
                  t('composeSeparateSendHint'),
                )
              : h(RecipientField, {
                  t,
                  fieldId: 'cc',
                  label: t('composeCc'),
                  chips: ccChips,
                  onChangeChips: updateCcChips,
                  placeholder: t('composeCcPlaceholder'),
                  divider: true,
                  pendingTextRef: ccPendingRef,
                  accountId,
                  localContacts: contacts,
                  onOpenContactPicker: () => setPickerTarget('cc'),
                  rightActions: h(
                    'button',
                    {
                      type: 'button',
                      style: styles.recipientActionLink,
                      'data-bcc-toggle': 'true',
                      'aria-expanded': bccOpen,
                      disabled: busy,
                      onClick: toggleBccRow,
                    },
                    bccOpen ? t('composeRemoveBcc') : t('composeAddBcc'),
                  ),
                }),
            !separateSend && bccOpen
              ? h(RecipientField, {
                  t,
                  fieldId: 'bcc',
                  label: t('composeBcc'),
                  chips: bccChips,
                  onChangeChips: updateBccChips,
                  placeholder: t('composeBccPlaceholder'),
                  divider: true,
                  pendingTextRef: bccPendingRef,
                  accountId,
                  localContacts: contacts,
                  onOpenContactPicker: () => setPickerTarget('bcc'),
                })
              : null,
          ),
          field('composeSubject', 'subject'),
          h(
            'div',
            { style: styles.formRow },
            h('span', { style: styles.label }, t('composeBody')),
            h(
              'div',
              { style: styles.composeToolbar },
              toolbarButton('bold', 'B', () => exec('bold')),
              toolbarButton('italic', 'I', () => exec('italic')),
              toolbarButton('underline', 'U', () => exec('underline')),
              toolbarButton('ul', '• 列表', () => exec('insertUnorderedList')),
              toolbarButton('ol', '1. 列表', () => exec('insertOrderedList')),
              toolbarButton('link', t('composeLink'), insertLink),
              toolbarButton('clear', t('composeClearFormat'), () => exec('removeFormat')),
              toolbarButton('signature', t('composeInsertSignature'), insertSignature),
              toolbarButton('source', sourceMode ? t('composeSourceOff') : t('composeSourceOn'), toggleSource),
            ),
            linkOpen
              ? h(
                  'div',
                  { style: styles.composeLinkPanel },
                  h('input', {
                    style: { ...styles.textInput, flex: 1, minWidth: 120 },
                    value: linkText,
                    placeholder: t('composeLinkText'),
                    onChange: (event) => setLinkText(event.target.value),
                  }),
                  h('input', {
                    style: { ...styles.textInput, flex: 2, minWidth: 160 },
                    value: linkUrl,
                    placeholder: t('composeLinkUrl'),
                    onChange: (event) => setLinkUrl(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        applyLink()
                      }
                      if (event.key === 'Escape') cancelLink()
                    },
                  }),
                  h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: applyLink }, t('composeLinkApply')),
                  h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: cancelLink }, t('cancel')),
                )
              : null,
            sourceMode
              ? h('textarea', {
                  ref: sourceRef,
                  style: { ...styles.textArea, minHeight: 190, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
                  defaultValue: '',
                })
              : h('div', {
                  ref: editorRef,
                  contentEditable: true,
                  suppressContentEditableWarning: true,
                  className: 'dsh-mail-rich-editor',
                  'data-placeholder': hasInitialQuote ? t('composeReplyPlaceholder') : t('composeBodyPlaceholder'),
                  style: styles.composeEditor,
                }),
            hasInitialQuote
              ? h(
                  'div',
                  { style: styles.composeQuoteBox, 'data-compose-quote-box': 'true' },
                  h(
                    'div',
                    { style: styles.composeQuoteBar },
                    includeQuote
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'dm-btn',
                            style: styles.composeQuoteToggle,
                            'data-compose-quote-toggle': 'true',
                            'aria-expanded': quoteExpanded,
                            onClick: () => setQuoteExpanded((prev) => !prev),
                          },
                          h('span', { style: styles.composeQuoteDots }, '···'),
                          quoteExpanded ? t('composeHideQuote') : t('composeShowQuote'),
                        )
                      : h(
                          'span',
                          { style: styles.composeQuoteSummary, 'data-compose-quote-removed': 'true' },
                          t('composeQuoteRemoved'),
                        ),
                    includeQuote && quoteSummary
                      ? h('span', { style: styles.composeQuoteSummary, title: quoteSummary }, quoteSummary)
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        style: styles.composeQuoteAction,
                        'data-compose-quote-remove': 'true',
                        onClick: () => {
                          if (includeQuote) {
                            setIncludeQuote(false)
                            setQuoteExpanded(false)
                          } else {
                            setIncludeQuote(true)
                          }
                        },
                      },
                      includeQuote ? t('composeRemoveQuote') : t('composeRestoreQuote'),
                    ),
                  ),
                  includeQuote && quoteExpanded
                    ? h(
                        'div',
                        { style: styles.composeQuotePreview, 'data-compose-quote-preview': 'true' },
                        initialQuote.quotedText,
                      )
                    : null,
                )
              : null,
          ),
          note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
          h(
            'div',
            { style: styles.formActions },
            h(
              'button',
              { type: 'button', className: 'dm-btn-primary', style: styles.btnPrimary, disabled: busy, onClick: submit },
              h(SvgIcon, { name: 'send', size: 13 }),
              t('composeSubmit'),
            ),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: saveDraft }, t('composeSaveDraft')),
            h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: copy },
              h(SvgIcon, { name: 'copy', size: 12 }),
              t('composeCopyBody'),
            ),
            copied ? h('span', { style: styles.muted }, t('composeCopied')) : null,
            h('span', { style: styles.spacer }),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: onClose }, t('composeClose')),
          ),
        ),
        pickerTarget
          ? h(ContactPickerModal, {
              t,
              targetLabel:
                pickerTarget === 'cc'
                  ? t('composeCc')
                  : pickerTarget === 'bcc'
                    ? t('composeBcc')
                    : separateSend
                      ? t('composeSeparateSend')
                      : t('composeTo'),
              contacts,
              groups: contactGroups,
              initialEmails: (pickerTarget === 'cc' ? ccChips : pickerTarget === 'bcc' ? bccChips : toChips)
                .filter((chip) => chip.valid)
                .map((chip) => chip.email),
              onApply: applyContactPicker,
              onClose: () => setPickerTarget(null),
            })
          : null,
      )
    }

    /** 从 DSH SessionEventWindow 与 SessionSnapshot 提取内联对话列表、流式文本与工具调用胶囊。 */
    function extractInlineSessionState(eventWindow, sessionSnapshot) {
      let rawEntries = []
      if (Array.isArray(eventWindow)) {
        rawEntries = eventWindow
      } else if (eventWindow && typeof eventWindow.toArray === 'function') {
        rawEntries = eventWindow.toArray()
      } else if (eventWindow && Array.isArray(eventWindow.entries)) {
        rawEntries = eventWindow.entries
      } else if (eventWindow && typeof eventWindow[Symbol.iterator] === 'function') {
        rawEntries = Array.from(eventWindow)
      }

      const textFromBlocks = (blocks) => {
        if (typeof blocks === 'string') return blocks
        if (!Array.isArray(blocks)) return ''
        return blocks
          .filter((b) => b && (b.type === 'text' || typeof b === 'string'))
          .map((b) => (typeof b === 'string' ? b : b.text || ''))
          .join('\n')
          .trim()
      }

      const items = []
      let pendingTools = []
      const toolByCallId = new Map()
      let liveText = ''
      let liveAttempt = ''

      for (let i = 0; i < rawEntries.length; i += 1) {
        const entry = rawEntries[i]
        const ev = entry && entry.event ? entry.event : entry
        if (!ev || typeof ev !== 'object') continue
        const type = ev.type || ''
        const data = ev.data || {}
        const key = String(ev.seq ?? i)

        if (type === 'user/message') {
          const msg = data.message || data
          const text = textFromBlocks(msg.content ?? msg.text)
          if (text) {
            items.push({ id: `u_${key}`, role: 'user', text, time: ev.time || 0 })
          }
        } else if (type === 'tool/call') {
          const callId = data.callId || `tc_${key}`
          const toolEntry = { callId, name: data.name || 'tool', done: false, isError: false }
          pendingTools.push(toolEntry)
          toolByCallId.set(callId, toolEntry)
        } else if (type === 'tool/result') {
          const msg = data.message || {}
          const callId = msg.toolCallId || data.callId || ''
          const existing = callId ? toolByCallId.get(callId) : null
          if (existing) {
            existing.done = true
            existing.isError = Boolean(msg.isError)
          }
        } else if (type === 'assistant/live-chunk') {
          const attempt = String(data.attemptId || '')
          if (attempt && attempt !== liveAttempt) {
            liveAttempt = attempt
            liveText = ''
          }
          const chunk = data.chunk || {}
          const delta =
            chunk.type === 'text-delta' || chunk.type === 'text' || chunk.type === 'content_block_delta'
              ? chunk.delta || chunk.text || ''
              : typeof chunk.text === 'string' && chunk.type !== 'reasoning' && chunk.type !== 'reasoning-delta'
                ? chunk.text
                : ''
          if (delta) liveText += delta
        } else if (type === 'assistant/message') {
          const msg = data.message || data
          const text = textFromBlocks(msg.content ?? msg.text)
          if (text || pendingTools.length > 0) {
            items.push({
              id: `a_${key}`,
              role: 'assistant',
              text,
              tools: pendingTools.map((tl) => ({ ...tl })),
              time: ev.time || 0,
            })
            pendingTools = []
          }
          liveText = ''
          liveAttempt = ''
        }
      }

      // 若有尚未落盘的乐观发送回显，立即展示，确保 0ms 交互反馈
      const pendingSubs = (sessionSnapshot && Array.isArray(sessionSnapshot.pendingSubmissions) && sessionSnapshot.pendingSubmissions) || []
      for (const sub of pendingSubs) {
        if (sub && sub.text) {
          items.push({ id: `p_${sub.requestId || sub.time}`, role: 'user', text: sub.text, pending: true, time: sub.time || 0 })
        }
      }

      const running = Boolean(sessionSnapshot && sessionSnapshot.running)
      const promptError =
        sessionSnapshot && sessionSnapshot.promptError && sessionSnapshot.promptError.error
          ? sessionSnapshot.promptError.error.message || String(sessionSnapshot.promptError.error)
          : ''

      return {
        items: items.slice(-24),
        liveText: liveText.trim(),
        activeTools: pendingTools.map((tl) => ({ ...tl })),
        running,
        openState: (sessionSnapshot && sessionSnapshot.openState) || 'open',
        promptError,
      }
    }

    /** 构造按提供方分组的模型 <option>/<optgroup> 列表，供设置页与 AI 协作区共用。 */
    function renderModelOptions(catalog, t, currentSelection) {
      const options = []
      const dshDefault = catalog && normalizeModelSelection(catalog.default)
      const dshDefaultLabel = dshDefault ? formatModelLabel(catalog, dshDefault) : ''
      options.push(
        h(
          'option',
          { key: '__dsh_default__', value: '' },
          dshDefaultLabel
            ? `${t('defaultModelFollowDsh')} (${t('defaultModelCurrent')}: ${dshDefaultLabel})`
            : t('defaultModelFollowDsh'),
        ),
      )
      const groups = (catalog && Array.isArray(catalog.groups) && catalog.groups) || []
      const knownKeys = new Set()
      for (const group of groups) {
        if (!group || !group.id || !Array.isArray(group.models) || group.models.length === 0) continue
        const groupOptions = []
        for (const model of group.models) {
          if (!model || !model.id) continue
          const key = encodeModelKey({ provider: group.id, model: model.id })
          if (!key || knownKeys.has(key)) continue
          knownKeys.add(key)
          const label = model.badge ? `${model.name || model.id} · ${model.badge}` : model.name || model.id
          groupOptions.push(h('option', { key, value: key }, label))
        }
        if (groupOptions.length > 0) {
          options.push(h('optgroup', { key: `grp_${group.id}`, label: group.name || group.id }, groupOptions))
        }
      }
      const currentKey = encodeModelKey(currentSelection)
      if (currentKey && !knownKeys.has(currentKey)) {
        options.push(
          h(
            'option',
            { key: `saved_${currentKey}`, value: currentKey },
            `${formatModelLabel(catalog, currentSelection)} · ${t('defaultModelCustomMissing')}`,
          ),
        )
      }
      return options
    }

    const AGENT_SIDE_SPEC = { initial: 380, min: 280, max: 640 }
    const AGENT_PANE_OPEN_KEY = 'dsh-mail:agentPaneOpen'
    const AGENT_PANE_EVENT = 'dsh-mail:agent-pane-open'

    /** 读取并跨页面同步 AI 协作侧栏的展开/收起状态（默认展开，关闭后持久化记忆）。 */
    function useAgentPaneOpen() {
      const readStored = () => {
        try {
          if (typeof localStorage === 'undefined') return true
          return localStorage.getItem(AGENT_PANE_OPEN_KEY) !== '0'
        } catch {
          return true
        }
      }
      const [open, setOpenState] = React.useState(readStored)

      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onSync = (event) => {
          if (event && event.detail && typeof event.detail.open === 'boolean') {
            setOpenState(event.detail.open)
          }
        }
        window.addEventListener(AGENT_PANE_EVENT, onSync)
        return () => window.removeEventListener(AGENT_PANE_EVENT, onSync)
      }, [])

      const setOpen = React.useCallback((next) => {
        setOpenState((prev) => {
          const resolved = typeof next === 'function' ? Boolean(next(prev)) : Boolean(next)
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.setItem(AGENT_PANE_OPEN_KEY, resolved ? '1' : '0')
            }
          } catch {
            // 存不下也不影响当次切换
          }
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            try {
              window.dispatchEvent(new CustomEvent(AGENT_PANE_EVENT, { detail: { open: resolved } }))
            } catch {
              // ignore
            }
          }
          return resolved
        })
      }, [])

      const toggle = React.useCallback(() => setOpen((prev) => !prev), [setOpen])
      return [open, setOpen, toggle]
    }

    /** 统一的「AI 协作」展开/收起按钮：收起时若当前条目已有会话或正在思考，显示语义状态点提示。 */
    function AgentPaneToggleButton({ t, open, onToggle, active = false, running = false }) {
      const showDot = !open && (running || active)
      return h(
        'button',
        {
          type: 'button',
          className: 'dm-btn dm-ai-toggle',
          'data-mail-agent-toggle': 'true',
          'aria-expanded': open ? 'true' : 'false',
          'aria-pressed': open ? 'true' : 'false',
          title: open ? t('agentPaneCollapse') : t('agentPaneExpand'),
          onClick: onToggle,
        },
        h(SvgIcon, { name: 'sparkles', size: 13 }),
        h('span', null, t('agentPaneToggle')),
        showDot
          ? h('span', {
              className: 'dm-ai-toggle-dot',
              'aria-hidden': true,
              style: {
                background: running
                  ? 'var(--dsw-alias-state-business-primary)'
                  : 'var(--dsw-alias-state-success-primary)',
              },
            })
          : null,
      )
    }

    /** 左右分屏容器：左侧主内容区 + 中间可拖动分隔条 + 右侧可展开/收起的 AI 协作侧栏（收起时隐藏但保活状态）。 */
    function AgentSplitPane({
      t,
      open = true,
      storageKey = 'agentSideWidth',
      spec = AGENT_SIDE_SPEC,
      minLeft = 280,
      main,
      agent,
    }) {
      const containerRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const [width, setWidth] = React.useState(() => storedWidth(storageKey, spec))
      const [dragging, setDragging] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)

      React.useEffect(() => {
        if (!dragging) storeWidth(storageKey, width)
      }, [width, dragging, storageKey])

      React.useEffect(() => {
        if (!open) return
        const total = containerRef.current ? containerRef.current.clientWidth : 0
        if (!total) return
        const maxSide = Math.max(spec.min, Math.min(spec.max, total - minLeft))
        setWidth((prev) => Math.round(clamp(prev, spec.min, maxSide)))
      }, [open, spec.min, spec.max, minLeft])

      const clampSide = (raw) => {
        const total = containerRef.current ? containerRef.current.clientWidth : 0
        const maxSide = total > 0 ? Math.max(spec.min, Math.min(spec.max, total - minLeft)) : spec.max
        return Math.round(clamp(raw, spec.min, maxSide))
      }

      const down = (event) => {
        if (typeof event.button === 'number' && event.button !== 0) return
        event.preventDefault()
        dragRef.current = { startX: event.clientX, startWidth: width }
        setDragging(true)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // 捕获失败不影响基本拖动
          }
        }
      }

      const move = (event) => {
        const session = dragRef.current
        if (!session) return
        // 往左拖变宽，往右拖变窄
        const next = clampSide(session.startWidth + (session.startX - event.clientX))
        setWidth((prev) => (prev === next ? prev : next))
      }

      const up = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(false)
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // ignore
          }
        }
      }

      const nudge = (event) => {
        const step = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0
        if (step === 0) return
        event.preventDefault()
        setWidth((prev) => clampSide(prev + step))
      }

      const showSide = Boolean(agent && open)
      return h(
        'div',
        {
          ref: containerRef,
          className: 'dm-agent-split',
          'data-mail-agent-split': 'true',
          'data-mail-agent-open': showSide ? 'true' : 'false',
          style: { userSelect: dragging ? 'none' : undefined },
        },
        h('div', { className: 'dm-agent-split-main' }, main),
        showSide
          ? h(
              'div',
              {
                role: 'separator',
                'aria-orientation': 'vertical',
                'aria-label': t('agentChatResize'),
                'aria-valuenow': width,
                tabIndex: 0,
                title: t('agentChatResize'),
                className: 'dm-agent-split-handle',
                style: styles.handle,
                onPointerDown: down,
                onPointerMove: move,
                onPointerUp: up,
                onPointerCancel: up,
                onPointerEnter: () => setHovered(true),
                onPointerLeave: () => setHovered(false),
                onDoubleClick: () => setWidth(clampSide(spec.initial)),
                onKeyDown: nudge,
              },
              h('div', { style: styles.handleLine(dragging || hovered) }),
            )
          : null,
        agent
          ? h(
              'div',
              {
                className: 'dm-agent-split-side',
                'data-mail-agent-side': 'true',
                'aria-hidden': showSide ? undefined : 'true',
                hidden: !showSide,
                style: showSide ? { width } : undefined,
              },
              agent,
            )
          : null,
      )
    }

    /** 静态固定视图组件（不随状态重建引用，防止空白→活跃切换时卸载草稿持久化）。 */
    function FixedMailChatView(props) {
      const { isBlank, emptyHint } = React.useContext(MailNativeViewContext)
      return h(
        React.Fragment,
        null,
        props.renderSlot('conversation.session', { view: 'chat' }),
        isBlank
          ? h(
              'div',
              {
                className: 'dm-native-blank-spacer',
                'data-mail-native-blank': 'true',
                style: {
                  flex: '1 1 0',
                  minHeight: 24,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                  padding: '20px 18px',
                  color: 'var(--dsw-alias-label-tertiary)',
                  fontSize: 12,
                  lineHeight: 1.6,
                  textAlign: 'center',
                },
              },
              h(SvgIcon, { name: 'sparkles', size: 20 }),
              emptyHint ? h('p', { style: { margin: 0, maxWidth: 260 } }, emptyHint) : null,
            )
          : null,
      )
    }

    /** 挂载在 mail.agent.conversation（session scope）内：渲染 DSH 原生嵌入式 conversation.content。 */
    function MailNativeConversationPanel({
      sessionId,
      useSession,
      useConversation,
      useSessions,
      renderFactorySlot,
      onSessionEngaged,
      onStatusUpdate,
      emptyHint,
      openWorkspace,
    }) {
      const session = typeof useSession === 'function' ? useSession((value) => value) : null
      const conversation = typeof useConversation === 'function' ? useConversation((value) => value) : null
      const summaryBlank =
        typeof useSessions === 'function'
          ? useSessions((state) => (state && state.byId && state.byId[sessionId] ? state.byId[sessionId].blank : undefined))
          : undefined
      const active = Boolean(
        (conversation && conversation.activeTargets && conversation.activeTargets.size > 0) ||
          (session && !session.blank && !session.awaitingFirstTurn) ||
          (session && session.running),
      )
      const engaged = Boolean(active || (session && session.promptAttempted))
      const isBlank = !engaged && (summaryBlank === true || (session && session.blank === true))
      const settling = Boolean(!engaged && session && session.openState === 'loading' && summaryBlank !== true)

      const onEngagedRef = React.useRef(onSessionEngaged)
      onEngagedRef.current = onSessionEngaged
      React.useEffect(() => {
        if (engaged && sessionId && typeof onEngagedRef.current === 'function') {
          onEngagedRef.current(sessionId)
        }
      }, [engaged, sessionId])

      const onStatusRef = React.useRef(onStatusUpdate)
      onStatusRef.current = onStatusUpdate
      const runningBool = Boolean(session && session.running)
      React.useEffect(() => {
        if (typeof onStatusRef.current === 'function') {
          onStatusRef.current({ hasSession: Boolean(sessionId), hasContent: engaged, running: runningBool })
        }
      }, [sessionId, engaged, runningBool])

      const viewCtxValue = React.useMemo(() => ({ isBlank, emptyHint: emptyHint || '' }), [isBlank, emptyHint])
      const fallbackWorkspace = React.useCallback(() => Promise.resolve(), [])

      if (typeof renderFactorySlot !== 'function') return null
      return h(
        MailNativeViewContext.Provider,
        { value: viewCtxValue },
        renderFactorySlot(
          'conversation.content',
          {
            variant: 'embedded',
            phase: settling ? 'settling' : 'active',
            hero: false,
            onWorkspaceSelected: openWorkspace || fallbackWorkspace,
          },
          {
            slots: { views: FixedMailChatView },
          },
        ),
      )
    }

    /** 挂载在 mail.agent.host（root scope）内：用 SessionProvider 绑定明确 SessionReference 并渲染子会话槽位。 */
    function MailNativeAgentHost({ SessionProvider, renderSlot, sessionRef, onSessionEngaged, onStatusUpdate, emptyHint }) {
      if (typeof SessionProvider !== 'function' || typeof renderSlot !== 'function' || !sessionRef) return null
      return h(
        'div',
        {
          className: 'dm-native-conv-wrap',
          'data-mail-native-conversation': 'true',
        },
        h(
          SessionProvider,
          { session: sessionRef },
          renderSlot('mail.agent.conversation', {
            onSessionEngaged,
            onStatusUpdate,
            emptyHint,
          }),
        ),
      )
    }

    /** 规范化单条快捷建议泡泡，兼容纯字符串或 { label, prompt } 对象。 */
    function normalizeSuggestionChip(chip) {
      if (chip && typeof chip === 'object') {
        const label = String(chip.label || chip.prompt || '').trim()
        const prompt = String(chip.prompt || chip.label || '').trim()
        return label ? { label, prompt: prompt || label } : null
      }
      const text = String(chip || '').trim()
      return text ? { label: text, prompt: text } : null
    }

    /** 发件箱/草稿箱优先以收件人首地址作为对手方邮箱，收件箱沿用发件人。 */
    function extractMessageCounterpartyEmail(message, folderRole = '', fallbackEmail = '') {
      if (folderRole === 'sent' || folderRole === 'drafts') {
        const firstRecipient = String((message && message.toAddr) || '')
          .split(',')[0]
          .trim()
        const toEmail = extractEmail(firstRecipient)
        if (toEmail) return toEmail
      }
      return extractEmail((message && message.fromAddr) || fallbackEmail)
    }

    /** 构造邮件 AI 协作快捷建议泡泡：按分区（收件箱 / 发件箱 / 草稿箱）给出对应高频场景，带附件时自动追加附件核对/解析。 */
    function buildMailSuggestionChips(t, message, customChips, folderRole = '') {
      if (Array.isArray(customChips) && customChips.length > 0) {
        return customChips.map(normalizeSuggestionChip).filter(Boolean)
      }
      const hasAttachments = Boolean(
        message &&
          ((Array.isArray(message.attachments) && message.attachments.length > 0) || Number(message.attachmentCount || 0) > 0),
      )
      if (folderRole === 'sent') {
        const list = [
          { label: t('agentChipSentCheckProgress'), prompt: t('agentChipSentCheckProgressPrompt') },
          { label: t('agentChipSentFollowUp'), prompt: t('agentChipSentFollowUpPrompt') },
          { label: t('agentChipSentCommitments'), prompt: t('agentChipSentCommitmentsPrompt') },
          { label: t('agentChipSentToTemplate'), prompt: t('agentChipSentToTemplatePrompt') },
        ]
        if (hasAttachments) {
          list.push({ label: t('agentChipSentAttachments'), prompt: t('agentChipSentAttachmentsPrompt') })
        }
        return list
      }
      if (folderRole === 'drafts') {
        const list = [
          { label: t('agentChipDraftPolish'), prompt: t('agentChipDraftPolishPrompt') },
          { label: t('agentChipDraftPrecheck'), prompt: t('agentChipDraftPrecheckPrompt') },
          { label: t('agentChipDraftComplete'), prompt: t('agentChipDraftCompletePrompt') },
          { label: t('agentChipDraftTranslate'), prompt: t('agentChipDraftTranslatePrompt') },
        ]
        if (hasAttachments) {
          list.push({ label: t('agentChipDraftAttachments'), prompt: t('agentChipDraftAttachmentsPrompt') })
        }
        return list
      }
      const list = [
        { label: t('agentChipSummarize'), prompt: t('agentChipSummarizePrompt') },
        { label: t('agentChipDraftReply'), prompt: t('agentChipDraftReplyPrompt') },
        { label: t('agentChipActionItems'), prompt: t('agentChipActionItemsPrompt') },
        { label: t('agentChipHistory'), prompt: t('agentChipHistoryPrompt') },
      ]
      if (hasAttachments) {
        list.push({ label: t('agentChipAttachments'), prompt: t('agentChipAttachmentsPrompt') })
      }
      return list
    }

    /** 挂载在 DSH 原生 conversation.input.dock（session scope）：仅为未发首条消息的邮件会话在输入栏上方浮现快捷建议泡泡。 */
    function MailSuggestionDock({ sessionId, useSession, useConversation, useMailDock }) {
      const entry = typeof useMailDock === 'function' ? useMailDock((map) => (map && sessionId ? map[sessionId] || null : null)) : null
      const session = typeof useSession === 'function' ? useSession((value) => value) : null
      const conversation = typeof useConversation === 'function' ? useConversation((value) => value) : null
      if (!entry || !entry.visible || !Array.isArray(entry.chips) || entry.chips.length === 0) return null
      const engaged = Boolean(
        (conversation && conversation.activeTargets && conversation.activeTargets.size > 0) ||
          (session && (!session.blank || session.promptAttempted || session.running)),
      )
      if (engaged) return null
      return h(
        'div',
        {
          className: 'dm-ai-bubble-dock-native',
          'data-mail-agent-bubbles': 'true',
          'data-mail-native-bubbles': 'true',
        },
        entry.chips.map((rawChip) => {
          const item = normalizeSuggestionChip(rawChip)
          if (!item) return null
          return h(
            'button',
            {
              key: item.label,
              type: 'button',
              className: 'dm-ai-bubble',
              disabled: Boolean(entry.busy),
              onClick: () => {
                if (typeof entry.onPick === 'function') entry.onPick(item.prompt)
              },
            },
            item.label,
          )
        }),
      )
    }

    /** DSH 原生嵌入式 AI 协作面板：按邮箱账户复用隐藏空白槽位，发首条消息后晋升绑定并由宿主 systemPrompt.context 自动注入邮件/知识库/模板/联系人上下文。 */
    function NativeMailAgentPane({
      t,
      message,
      folderRole = '',
      contactEmail = '',
      contactName = '',
      contactNotes = '',
      contactGroup = '',
      isNewContact = false,
      contextKind = '',
      kbItems = null,
      kbAttachNonce = 0,
      onFilesAttached = null,
      templateContext = null,
      calendarContext = null,
      contextKey = '',
      accountId = '',
      sessionId: externalSessionId = '',
      title,
      chips: customChips,
      onCollapse,
      onStatusChange,
      ...fallbackRest
    }) {
      const hostActions = React.useContext(HostActionsContext)
      const nativeSlotCtx = React.useContext(NativeSlotContext)
      const modelCtx = React.useContext(ModelCatalogContext)

      const senderEmail = extractMessageCounterpartyEmail(message, folderRole, contactEmail)
      const messageKey = contextKey || (message && (message.id || message.messageId || message.subject)) || ''
      const effectiveAccountId = (message && message.accountId) || accountId || ''
      const pluginDefaultModel = React.useMemo(
        () => normalizeModelSelection(modelCtx && modelCtx.defaultModel),
        [modelCtx && modelCtx.defaultModel],
      )

      const messageAttachmentCount =
        message && Array.isArray(message.attachments)
          ? message.attachments.length
          : Number((message && message.attachmentCount) || 0)
      const chips = React.useMemo(
        () => buildMailSuggestionChips(t, message, customChips, folderRole),
        [customChips, folderRole, t, message && message.id, messageAttachmentCount],
      )

      const mailContextPayload = React.useMemo(() => {
        if (contextKind === 'calendar') {
          const cal = calendarContext || {}
          return {
            kind: 'calendar',
            accountId: effectiveAccountId,
            calendarView: cal.calendarView || '',
            rangeStart: cal.rangeStart || '',
            rangeEnd: cal.rangeEnd || '',
            selectedEventId: cal.selectedEventId || '',
            selectedEventTitle: cal.selectedEventTitle || '',
            selectedEventTime: cal.selectedEventTime || '',
            selectedEventLocation: cal.selectedEventLocation || '',
            selectedEventAttendees: cal.selectedEventAttendees || '',
            todayAgenda: String(cal.todayAgenda || '').slice(0, 2400),
            snippet: String(cal.snippet || '').slice(0, 2000),
          }
        }
        if (contextKind === 'knowledge') {
          return {
            kind: 'knowledge',
            accountId: effectiveAccountId,
            kbItems: Array.isArray(kbItems) ? kbItems : [],
          }
        }
        if (contextKind === 'template') {
          const tpl = templateContext || {}
          return {
            kind: 'template',
            accountId: effectiveAccountId,
            templateId: tpl.id || '',
            templateName: tpl.name || '',
            templateSubject: tpl.subject || '',
            templateBody: String(tpl.body || '').slice(0, 3000),
          }
        }
        if (message && (message.id || message.subject || message.fromAddr || message.toAddr)) {
          return {
            kind: 'message',
            folderRole: folderRole || '',
            messageId: message.id || '',
            accountId: effectiveAccountId,
            subject: message.subject || '',
            fromAddr: message.fromAddr || '',
            toAddr: message.toAddr || '',
            date: message.date || '',
            snippet: String(message.text || '').slice(0, 2000),
          }
        }
        return {
          kind: 'contact',
          isNew: Boolean(isNewContact),
          contactEmail: senderEmail || contactEmail || '',
          contactName: contactName || '',
          contactGroup: contactGroup || '',
          accountId: effectiveAccountId,
          snippet: String(contactNotes || '').slice(0, 2000),
        }
      }, [
        contextKind,
        folderRole,
        kbItems,
        templateContext && templateContext.id,
        templateContext && templateContext.name,
        templateContext && templateContext.subject,
        templateContext && templateContext.body,
        calendarContext && calendarContext.calendarView,
        calendarContext && calendarContext.rangeStart,
        calendarContext && calendarContext.rangeEnd,
        calendarContext && calendarContext.selectedEventId,
        calendarContext && calendarContext.selectedEventTitle,
        calendarContext && calendarContext.selectedEventTime,
        calendarContext && calendarContext.selectedEventLocation,
        calendarContext && calendarContext.selectedEventAttendees,
        calendarContext && calendarContext.todayAgenda,
        calendarContext && calendarContext.snippet,
        isNewContact,
        contactGroup,
        message && message.id,
        message && message.subject,
        message && message.fromAddr,
        message && message.toAddr,
        message && message.date,
        message && message.text,
        effectiveAccountId,
        senderEmail,
        contactEmail,
        contactName,
        contactNotes,
      ])

      const sessionTitle = React.useMemo(() => {
        if (contextKind === 'calendar') {
          const evTitle = calendarContext && calendarContext.selectedEventTitle ? `日程：${calendarContext.selectedEventTitle}` : '日程协作'
          return evTitle.slice(0, 80)
        }
        if (contextKind === 'knowledge') return '知识库协作'
        if (contextKind === 'template') {
          const tplName = templateContext && templateContext.name ? `模板：${templateContext.name}` : '模板协作'
          return tplName.slice(0, 80)
        }
        if (message && message.subject) {
          const prefix = folderRole === 'drafts' ? '草稿' : folderRole === 'sent' ? '已发' : '邮件'
          return `${prefix}：${message.subject}`.slice(0, 80)
        }
        if (isNewContact) return '新建联系人'
        if (contactName || senderEmail) return `联系人：${contactName || senderEmail}`.slice(0, 80)
        return '邮件协作'
      }, [
        contextKind,
        folderRole,
        templateContext && templateContext.name,
        calendarContext && calendarContext.selectedEventTitle,
        message && message.subject,
        isNewContact,
        contactName,
        senderEmail,
      ])

      const [nativeTarget, setNativeTarget] = React.useState({ sessionId: '', ref: null, isBlank: false })
      const [nativeStatus, setNativeStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const [nativeLoading, setNativeLoading] = React.useState(true)
      const [nativeFailed, setNativeFailed] = React.useState(false)
      const [chipBusy, setChipBusy] = React.useState(false)

      const nativeTargetRef = React.useRef(nativeTarget)
      nativeTargetRef.current = nativeTarget
      const nativeHandleRef = React.useRef(null)
      const promotedRef = React.useRef(new Set())
      const dockOwnerTokenRef = React.useRef(Symbol('mail-dock'))
      const mailContextRef = React.useRef(mailContextPayload)
      mailContextRef.current = mailContextPayload
      const lastAttachedNonceRef = React.useRef(0)

      const releaseWarmHandle = React.useCallback(() => {
        if (nativeHandleRef.current && typeof nativeHandleRef.current.release === 'function') {
          try {
            nativeHandleRef.current.release()
          } catch {
            // ignore
          }
        }
        nativeHandleRef.current = null
      }, [])

      // 切换邮件/联系人时：已有会话直连热引用（0ms），未对话邮件复用该邮箱账户独立工作区的隐藏空白槽位
      React.useEffect(() => {
        let cancelled = false
        releaseWarmHandle()
        setNativeFailed(false)
        setChipBusy(false)

        const mountExisting = (sid) => {
          if (!sid || !hostActions || typeof hostActions.acquireNativeSession !== 'function') return false
          const handle = hostActions.acquireNativeSession(sid)
          if (!handle || !handle.ref) return false
          nativeHandleRef.current = handle
          setNativeTarget({ sessionId: sid, ref: handle.ref, isBlank: false })
          setNativeStatus({ hasSession: true, hasContent: true, running: false })
          setNativeLoading(false)
          return true
        }

        const existing =
          externalSessionId ||
          (hostActions && typeof hostActions.getRememberedSession === 'function'
            ? hostActions.getRememberedSession({ messageKey, email: senderEmail, accountId: effectiveAccountId }) || ''
            : '')

        if (existing && mountExisting(existing)) {
          return () => {
            cancelled = true
            releaseWarmHandle()
          }
        }

        setNativeLoading(true)
        void (async () => {
          if (senderEmail && hostActions && typeof hostActions.lookupContactSession === 'function') {
            try {
              const bound = await hostActions.lookupContactSession(senderEmail, effectiveAccountId)
              if (cancelled) return
              if (bound) {
                if (typeof hostActions.rememberSession === 'function') {
                  hostActions.rememberSession({ messageKey, email: senderEmail, accountId: effectiveAccountId, sessionId: bound })
                }
                if (mountExisting(bound)) return
              }
            } catch {
              // 查不到则复用空白槽位
            }
          }
          if (cancelled) return
          if (!hostActions || typeof hostActions.acquireBlankSession !== 'function') {
            setNativeFailed(true)
            setNativeLoading(false)
            return
          }
          try {
            const blank = await hostActions.acquireBlankSession({
              accountId: effectiveAccountId,
              defaultModel: pluginDefaultModel,
            })
            if (cancelled) return
            if (blank && blank.sessionId && blank.ref) {
              setNativeTarget({ sessionId: blank.sessionId, ref: blank.ref, isBlank: true })
              setNativeStatus({ hasSession: true, hasContent: false, running: false })
              setNativeLoading(false)
            } else {
              setNativeFailed(true)
              setNativeLoading(false)
            }
          } catch {
            if (!cancelled) {
              setNativeFailed(true)
              setNativeLoading(false)
            }
          }
        })()

        return () => {
          cancelled = true
          releaseWarmHandle()
        }
      }, [messageKey, senderEmail, effectiveAccountId, externalSessionId, hostActions, pluginDefaultModel, releaseWarmHandle])

      // 只要当前会话或邮件上下文变化，就立即同步到宿主 systemPrompt.context
      React.useEffect(() => {
        if (!nativeTarget.sessionId || !hostActions || typeof hostActions.syncSessionContext !== 'function') return
        void hostActions.syncSessionContext(nativeTarget.sessionId, mailContextPayload)
      }, [nativeTarget.sessionId, mailContextPayload, hostActions])

      // 知识库选中文件后点「AI 协作」：会话就绪后立即将选中文件写入 DSH 原生输入框
      React.useEffect(() => {
        if (contextKind !== 'knowledge' || !nativeTarget.sessionId || !kbAttachNonce) return
        if (lastAttachedNonceRef.current === kbAttachNonce) return
        if (!Array.isArray(kbItems) || kbItems.length === 0) return
        if (!hostActions || typeof hostActions.attachFilesToNativeInput !== 'function') return
        lastAttachedNonceRef.current = kbAttachNonce
        const sid = nativeTarget.sessionId
        const timer = setTimeout(() => {
          void hostActions
            .attachFilesToNativeInput(sid, kbItems)
            .then((res) => {
              if (typeof onFilesAttached === 'function') onFilesAttached(res)
            })
            .catch(() => {})
        }, 60)
        return () => clearTimeout(timer)
      }, [contextKind, nativeTarget.sessionId, kbAttachNonce, kbItems, hostActions, onFilesAttached])

      // 空白槽位收到首条消息（无论来自原生输入框还是快捷泡泡）→ 晋升为永久绑定会话
      const handleSessionEngaged = React.useCallback(
        (engagedSid) => {
          if (!engagedSid || promotedRef.current.has(engagedSid)) return
          const cur = nativeTargetRef.current
          if (!cur || !cur.isBlank || cur.sessionId !== engagedSid) return
          promotedRef.current.add(engagedSid)
          if (!hostActions || typeof hostActions.promoteBlankSession !== 'function') return
          void hostActions
            .promoteBlankSession(engagedSid, {
              messageKey,
              email: senderEmail,
              accountId: effectiveAccountId,
              title: sessionTitle,
            })
            .then((handle) => {
              if (!handle || !handle.ref) return
              if (nativeTargetRef.current && nativeTargetRef.current.sessionId === engagedSid) {
                releaseWarmHandle()
                nativeHandleRef.current = handle
                setNativeTarget({ sessionId: engagedSid, ref: handle.ref, isBlank: false })
              } else if (typeof handle.release === 'function') {
                handle.release()
              }
            })
            .catch(() => {})
        },
        [hostActions, messageKey, senderEmail, effectiveAccountId, sessionTitle, releaseWarmHandle],
      )

      const handleChipPick = React.useCallback(
        (chipPrompt) => {
          const cur = nativeTargetRef.current
          if (!cur || !cur.sessionId || chipBusy) return
          const normalized = normalizeSuggestionChip(chipPrompt)
          if (!normalized || !normalized.prompt) return
          const sid = cur.sessionId
          setChipBusy(true)
          void (async () => {
            try {
              if (hostActions && typeof hostActions.syncSessionContext === 'function') {
                await hostActions.syncSessionContext(sid, mailContextRef.current)
              }
              if (cur.isBlank) handleSessionEngaged(sid)
              if (hostActions && typeof hostActions.sendNativeChipPrompt === 'function') {
                await hostActions.sendNativeChipPrompt({
                  sessionId: sid,
                  prompt: normalized.prompt,
                  messageId: (message && message.id) || '',
                })
              }
            } finally {
              setChipBusy(false)
            }
          })()
        },
        [chipBusy, hostActions, handleSessionEngaged, message && message.id],
      )

      // 把快捷建议泡泡同步到 DSH 原生 conversation.input.dock（发首条消息后自动消失）
      React.useEffect(() => {
        const sid = nativeTarget.sessionId
        const ownerToken = dockOwnerTokenRef.current
        if (!sid || !hostActions || typeof hostActions.setMailDockEntry !== 'function') return undefined
        hostActions.setMailDockEntry(sid, {
          ownerToken,
          visible: Boolean(nativeTarget.isBlank && !nativeStatus.hasContent),
          chips,
          busy: chipBusy,
          onPick: handleChipPick,
        })
        return () => {
          if (typeof hostActions.clearMailDockEntry === 'function') {
            hostActions.clearMailDockEntry(sid, ownerToken)
          }
        }
      }, [nativeTarget.sessionId, nativeTarget.isBlank, nativeStatus.hasContent, chips, chipBusy, handleChipPick, hostActions])

      const onStatusChangeRef = React.useRef(onStatusChange)
      onStatusChangeRef.current = onStatusChange
      const handleNativeStatusUpdate = React.useCallback((next) => {
        setNativeStatus((prev) =>
          prev.hasSession === next.hasSession && prev.hasContent === next.hasContent && prev.running === next.running ? prev : next,
        )
        if (typeof onStatusChangeRef.current === 'function') {
          onStatusChangeRef.current({
            hasSession: Boolean(next.hasContent || !nativeTargetRef.current.isBlank),
            hasContent: Boolean(next.hasContent),
            running: Boolean(next.running),
          })
        }
      }, [])

      if (nativeFailed) {
        return h(BuiltInAgentMailComposer, {
          t,
          message,
          folderRole,
          contactEmail,
          contextKey,
          accountId,
          sessionId: externalSessionId,
          title,
          chips: customChips,
          layout: 'side',
          onCollapse,
          onStatusChange,
          ...fallbackRest,
        })
      }

      const showLiveStatus = Boolean(nativeStatus.hasContent || nativeStatus.running || (!nativeTarget.isBlank && nativeTarget.sessionId))
      const statusPillNode = showLiveStatus
        ? h(
            'span',
            {
              style: {
                fontSize: 11,
                padding: '1px 8px',
                borderRadius: 999,
                cornerShape: 'round',
                whiteSpace: 'nowrap',
                flex: 'none',
                background: nativeStatus.running
                  ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)'
                  : 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)',
                color: nativeStatus.running ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-state-success-primary)',
              },
            },
            nativeStatus.running ? t('agentInlineThinking') : t('agentInlineLive'),
          )
        : null

      // 仅对已发出消息的正式会话显示「在完整会话中打开」，避免把隐藏空白槽位暴露给 mainView
      const canOpenFull = Boolean(
        nativeTarget.sessionId &&
          !nativeTarget.isBlank &&
          hostActions &&
          typeof hostActions.openSessionInDsh === 'function',
      )

      const builtInFallback = h(BuiltInAgentMailComposer, {
        t,
        message,
        folderRole,
        contactEmail,
        contextKey,
        accountId,
        sessionId: externalSessionId,
        title,
        chips: customChips,
        layout: 'side',
        onCollapse,
        onStatusChange,
        ...fallbackRest,
      })

      return h(
        'div',
        {
          'data-mail-agent-dock': 'true',
          'data-mail-agent-layout': 'side',
          'data-mail-agent-mode': 'native',
          style: {
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
        h(
          'div',
          {
            style: {
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '9px 12px',
              borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
              minWidth: 0,
            },
          },
          h(
            'span',
            {
              style: {
                ...styles.sectionTitle,
                margin: 0,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
              title: title || t('agentChatTitle'),
            },
            h(SvgIcon, { name: 'sparkles', size: 15 }),
            title || t('agentChatTitle'),
          ),
          statusPillNode,
          h('span', { style: styles.spacer }),
          canOpenFull
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  title: t('agentInlineOpenFull'),
                  onClick: () => hostActions.openSessionInDsh(nativeTarget.sessionId),
                },
                h(SvgIcon, { name: 'external', size: 12 }),
                t('agentInlineOpenFull'),
              )
            : null,
          typeof onCollapse === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  'data-mail-agent-collapse': 'true',
                  style: { ...styles.iconBtn, width: 26, height: 26 },
                  title: t('agentPaneCollapse'),
                  'aria-label': t('agentPaneCollapse'),
                  onClick: onCollapse,
                },
                h(SvgIcon, { name: 'chevronRight', size: 14 }),
              )
            : null,
        ),
        h(
          'div',
          {
            style: {
              flex: '1 1 0',
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              background: 'var(--dsw-alias-bg-base)',
            },
          },
          nativeTarget.ref && nativeSlotCtx && typeof nativeSlotCtx.renderAgentHost === 'function'
            ? nativeSlotCtx.renderAgentHost(
                {
                  sessionRef: nativeTarget.ref,
                  onSessionEngaged: handleSessionEngaged,
                  onStatusUpdate: handleNativeStatusUpdate,
                  emptyHint: t('agentInlineEmpty'),
                },
                builtInFallback,
              )
            : nativeLoading
              ? h(
                  'div',
                  {
                    style: {
                      flex: 1,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      padding: 20,
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-tertiary)',
                    },
                  },
                  t('loading'),
                )
              : builtInFallback,
        ),
      )
    }

    /** Agent 内联协作区入口：宿主支持 DSH 原生嵌入式对话时自动使用原生输入框，否则无缝降级为内置类 DSH 底栏。 */
    function AgentMailComposer(props) {
      const hostActions = React.useContext(HostActionsContext)
      const nativeSlotCtx = React.useContext(NativeSlotContext)
      const [, setNativeTick] = React.useState(0)
      React.useEffect(() => {
        if (!hostActions || typeof hostActions.subscribeNativeReady !== 'function') return undefined
        return hostActions.subscribeNativeReady(() => setNativeTick((n) => n + 1))
      }, [hostActions])
      const useNative = Boolean(
        (props.layout || 'side') === 'side' &&
          hostActions &&
          hostActions.canNativeConversation &&
          nativeSlotCtx &&
          typeof nativeSlotCtx.renderAgentHost === 'function',
      )
      if (useNative) {
        return h(NativeMailAgentPane, props)
      }
      return h(BuiltInAgentMailComposer, props)
    }

    /** 内置降级版 Agent 内联协作区（旧版 DSH 宿主或无原生对话槽位时使用）。 */
    function BuiltInAgentMailComposer({
      t,
      message,
      folderRole = '',
      contactEmail = '',
      contextKey = '',
      accountId = '',
      onSend,
      sending,
      storageKey = 'agentDock',
      dockSpec,
      sessionId: externalSessionId = '',
      title,
      placeholder,
      copyLabel,
      chips: customChips,
      buildCopyPrompt,
      layout = 'side',
      onCollapse,
      onStatusChange,
    }) {
      const hostActions = React.useContext(HostActionsContext)
      const modelCtx = React.useContext(ModelCatalogContext)
      const emptyChatState = () => ({
        items: [],
        liveText: '',
        activeTools: [],
        running: false,
        openState: 'cold',
        promptError: '',
        currentModel: null,
      })
      const senderEmail = extractMessageCounterpartyEmail(message, folderRole, contactEmail)
      const messageKey = contextKey || (message && (message.id || message.messageId || message.subject)) || ''
      const effectiveAccountId = (message && message.accountId) || accountId || ''

      const resolveRemembered = () => {
        if (externalSessionId) return externalSessionId
        if (hostActions && typeof hostActions.getRememberedSession === 'function') {
          return hostActions.getRememberedSession({ messageKey, email: senderEmail, accountId: effectiveAccountId }) || ''
        }
        return ''
      }
      const resolveCachedState = (sid) => {
        if (sid && hostActions && typeof hostActions.getCachedSessionState === 'function') {
          const cached = hostActions.getCachedSessionState(sid)
          if (cached) return cached
        }
        return emptyChatState()
      }

      const [text, setText] = React.useState('')
      const [copied, setCopied] = React.useState(false)
      const [sessionId, setSessionId] = React.useState(() => resolveRemembered())
      const [chatState, setChatState] = React.useState(() => resolveCachedState(resolveRemembered()))
      // undefined = 跟随会话当前模型或插件默认模型；null = 明确选回「跟随 DSH 全局默认」；对象 = 用户在本协作区手动指定的模型
      const [manualModel, setManualModel] = React.useState(undefined)
      const [switchingModel, setSwitchingModel] = React.useState(false)
      const [modelError, setModelError] = React.useState('')
      const [hasSubmitted, setHasSubmitted] = React.useState(false)
      const [expanded, setExpanded] = React.useState(true)
      const DOCK_SPEC = dockSpec || { initial: 156, min: 92, max: 520 }
      const [height, setHeight] = React.useState(() => storedWidth(storageKey, DOCK_SPEC))
      const [dragging, setDragging] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const dragRef = React.useRef(null)
      const retainRef = React.useRef(null)
      const feedRef = React.useRef(null)
      const sentForMsgRef = React.useRef('')

      React.useEffect(() => {
        if (externalSessionId) setSessionId(externalSessionId)
      }, [externalSessionId])

      // 切换邮件或联系人时重置本次手动模型覆盖与首次发送标记，回落到该会话当前模型或插件默认模型
      React.useEffect(() => {
        setManualModel(undefined)
        setModelError('')
        setHasSubmitted(false)
      }, [senderEmail, messageKey])

      // 切换邮件/发件人时优先从本地热缓存同步恢复（0ms 无闪烁），再回退查询后端持久化绑定
      React.useEffect(() => {
        let cancelled = false
        if (externalSessionId) {
          setSessionId(externalSessionId)
          setChatState(resolveCachedState(externalSessionId))
          return undefined
        }
        const remembered =
          hostActions && typeof hostActions.getRememberedSession === 'function'
            ? hostActions.getRememberedSession({ messageKey, email: senderEmail, accountId: effectiveAccountId }) || ''
            : ''
        if (remembered) {
          setSessionId(remembered)
          const cached = resolveCachedState(remembered)
          setChatState(cached)
          if (
            hostActions &&
            typeof hostActions.hasSentMessageContext === 'function' &&
            hostActions.hasSentMessageContext(remembered, messageKey)
          ) {
            sentForMsgRef.current = messageKey
          }
          if (cached.items.length > 0 || cached.liveText || cached.running) {
            setExpanded(true)
          }
          return undefined
        }
        setSessionId('')
        setChatState(emptyChatState())
        if (!senderEmail || !hostActions || typeof hostActions.lookupContactSession !== 'function') return undefined
        void hostActions
          .lookupContactSession(senderEmail, effectiveAccountId)
          .then((found) => {
            if (!cancelled && found) {
              if (typeof hostActions.rememberSession === 'function') {
                hostActions.rememberSession({ messageKey, email: senderEmail, accountId: effectiveAccountId, sessionId: found })
              }
              setSessionId(found)
            }
          })
          .catch(() => {})
        return () => {
          cancelled = true
        }
      }, [messageKey, senderEmail, effectiveAccountId, externalSessionId, hostActions])

      // 留存并实时订阅绑定的 DSH Session 事件流（keepWarm: 切换邮件时不销毁连接，切回即刻续聊）
      React.useEffect(() => {
        if (retainRef.current) {
          retainRef.current.release()
          retainRef.current = null
        }
        if (!sessionId || !hostActions || typeof hostActions.retainSession !== 'function') return undefined
        const handle = hostActions.retainSession(
          sessionId,
          (next) => {
            setChatState(next)
            if (next.items.length > 0 || next.liveText || next.running) {
              setExpanded(true)
            }
          },
          { keepWarm: true },
        )
        retainRef.current = handle
        return () => {
          if (retainRef.current === handle) retainRef.current = null
          if (handle && typeof handle.release === 'function') handle.release()
        }
      }, [sessionId, hostActions])

      // 有新流式分片或新消息时自动滚到底部
      React.useEffect(() => {
        const el = feedRef.current
        if (el) el.scrollTop = el.scrollHeight
      }, [chatState.items.length, chatState.liveText, chatState.activeTools.length])

      React.useEffect(() => {
        storeWidth(storageKey, height)
      }, [storageKey, height])

      const catalog = modelCtx && modelCtx.catalog
      const catalogGroups = (catalog && Array.isArray(catalog.groups) && catalog.groups) || []
      const hasCatalogModels = catalogGroups.some((g) => g && Array.isArray(g.models) && g.models.length > 0)
      const pluginDefaultModel = normalizeModelSelection(modelCtx && modelCtx.defaultModel)
      const sessionModel = normalizeModelSelection(chatState && chatState.currentModel)
      const activeModel = manualModel !== undefined ? manualModel : sessionModel || pluginDefaultModel
      const selectedModelKey = encodeModelKey(activeModel)
      const activeCatalogEntry = findCatalogModel(catalog, activeModel)
      const activeEfforts =
        (activeCatalogEntry &&
          activeCatalogEntry.model &&
          activeCatalogEntry.model.reasoning &&
          Array.isArray(activeCatalogEntry.model.reasoning.efforts) &&
          activeCatalogEntry.model.reasoning.efforts) ||
        []
      const canPickModel = Boolean(hostActions && hostActions.canSelectModel)
      const showModelPicker =
        hasCatalogModels || Boolean(activeModel) || (canPickModel && !Boolean(modelCtx && modelCtx.unavailable))

      const applySessionModelSwitch = async (nextSelection) => {
        if (!sessionId || !hostActions || typeof hostActions.selectSessionModel !== 'function') return
        const target = nextSelection || (catalog && normalizeModelSelection(catalog.default))
        if (!target) return
        setSwitchingModel(true)
        setModelError('')
        try {
          const res = await hostActions.selectSessionModel(sessionId, target)
          if (!res || !res.ok) {
            const msg = (res && res.error && (res.error.message || String(res.error))) || ''
            setModelError(msg ? `${t('agentModelSwitchFailed')}: ${msg}` : t('agentModelSwitchFailed'))
          }
        } catch (error) {
          setModelError(`${t('agentModelSwitchFailed')}: ${error && error.message ? error.message : String(error)}`)
        } finally {
          setSwitchingModel(false)
        }
      }

      const onModelChange = (event) => {
        const raw = event.target.value
        setModelError('')
        if (!raw) {
          setManualModel(null)
          void applySessionModelSwitch(null)
          return
        }
        const decoded = decodeModelKey(raw)
        if (!decoded) return
        const entry = findCatalogModel(catalog, decoded)
        const efforts =
          (entry && entry.model && entry.model.reasoning && Array.isArray(entry.model.reasoning.efforts) && entry.model.reasoning.efforts) || []
        const keepEffort =
          activeModel && activeModel.reasoningEffort && efforts.some((ef) => ef && ef.id === activeModel.reasoningEffort)
            ? activeModel.reasoningEffort
            : ''
        const nextSelection = normalizeModelSelection({ ...decoded, reasoningEffort: keepEffort })
        setManualModel(nextSelection)
        void applySessionModelSwitch(nextSelection)
      }

      const onEffortChange = (event) => {
        if (!activeModel) return
        const effort = String(event.target.value || '').trim()
        const nextSelection = normalizeModelSelection({ ...activeModel, reasoningEffort: effort })
        setManualModel(nextSelection)
        setModelError('')
        void applySessionModelSwitch(nextSelection)
      }

      const down = (event) => {
        if (typeof event.button === 'number' && event.button !== 0) return
        event.preventDefault()
        dragRef.current = { startY: event.clientY, startHeight: height }
        setDragging(true)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // 捕获失败不影响基本拖动
          }
        }
      }

      const move = (event) => {
        const session = dragRef.current
        if (!session) return
        // 往上拖变高
        const next = Math.round(clamp(session.startHeight + (session.startY - event.clientY), DOCK_SPEC.min, DOCK_SPEC.max))
        setHeight((prev) => (prev === next ? prev : next))
      }

      const up = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(false)
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // 同上
          }
        }
      }

      const prompt =
        typeof buildCopyPrompt === 'function'
          ? buildCopyPrompt(text)
          : [
              `邮件主题：${(message && message.subject) || ''}`,
              `发件人：${(message && message.fromAddr) || ''}`,
              `时间：${(message && message.date) || ''}`,
              '',
              ((message && message.text) || '').slice(0, 2000),
              '',
              `请基于以上邮件：${text.trim() || '帮我起草一封回复。'}`,
            ].join('\n')

      const copy = async () => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(prompt)
          setCopied(true)
        } catch {
          setCopied(false)
        }
      }

      const submit = async (overrideText) => {
        if (!onSend || sending === true) return
        const custom = typeof overrideText === 'string' ? overrideText.trim() : text.trim()
        const alreadySentThisMsg = Boolean(
          sessionId &&
            messageKey &&
            (sentForMsgRef.current === messageKey ||
              (hostActions &&
                typeof hostActions.hasSentMessageContext === 'function' &&
                hostActions.hasSentMessageContext(sessionId, messageKey))),
        )
        const isFollowUp = Boolean(alreadySentThisMsg && custom)
        const modelToUse =
          activeModel || (manualModel === null && catalog && catalog.default ? normalizeModelSelection(catalog.default) : null)
        setText('')
        setCopied(false)
        setExpanded(true)
        setHasSubmitted(true)
        const res = await onSend(custom, { isFollowUp, sessionId, model: modelToUse })
        if (res && res.sessionId) {
          sentForMsgRef.current = messageKey
          if (hostActions && typeof hostActions.rememberSession === 'function') {
            hostActions.rememberSession({
              messageKey,
              email: senderEmail,
              accountId: effectiveAccountId,
              sessionId: res.sessionId,
              sent: true,
            })
          }
          setSessionId(res.sessionId)
          setHeight((prev) => Math.max(prev, 260))
        }
      }

      const hasFeedContent =
        chatState.items.length > 0 || Boolean(chatState.liveText) || chatState.activeTools.length > 0 || chatState.running || Boolean(chatState.promptError)
      const chips = buildMailSuggestionChips(t, message, customChips, folderRole)

      const onStatusChangeRef = React.useRef(onStatusChange)
      onStatusChangeRef.current = onStatusChange
      const hasSessionBool = Boolean(sessionId)
      const runningBool = Boolean(chatState.running)
      React.useEffect(() => {
        if (typeof onStatusChangeRef.current === 'function') {
          onStatusChangeRef.current({ hasSession: hasSessionBool, hasContent: hasFeedContent, running: runningBool })
        }
      }, [hasSessionBool, hasFeedContent, runningBool])

      const renderToolPill = (tl, idx) =>
        h(
          'span',
          {
            key: `${tl.callId || tl.name}_${idx}`,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '1px 7px',
              borderRadius: 6,
              fontSize: 11,
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l1)',
              color: tl.isError ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
            },
          },
          tl.isError ? '!' : tl.done ? '✓' : '…',
          ' ',
          tl.name,
        )

      const statusPillNode = sessionId
        ? h(
            'span',
            {
              style: {
                fontSize: 11,
                padding: '1px 8px',
                borderRadius: 999,
                cornerShape: 'round',
                whiteSpace: 'nowrap',
                flex: 'none',
                background: chatState.running
                  ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent)'
                  : 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent)',
                color: chatState.running ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-state-success-primary)',
              },
            },
            chatState.running ? t('agentInlineThinking') : t('agentInlineLive'),
          )
        : null

      const modelSelectNode = showModelPicker
        ? h(
            'select',
            {
              className: 'dsh-mail-select dm-ai-model-select',
              'data-mail-agent-model-select': 'true',
              'aria-label': t('agentModelLabel'),
              title: switchingModel ? t('agentModelSwitching') : t('agentModelLabel'),
              style:
                layout === 'side'
                  ? { flex: '0 1 168px', minWidth: 0, maxWidth: 180, height: 26, fontSize: 12, padding: '2px 24px 2px 8px', borderRadius: 8 }
                  : undefined,
              value: selectedModelKey,
              disabled: switchingModel || sending === true,
              onChange: onModelChange,
            },
            renderModelOptions(catalog, t, activeModel),
          )
        : null

      const effortSelectNode =
        showModelPicker && activeModel && activeEfforts.length > 0
          ? h(
              'select',
              {
                className: 'dsh-mail-select dm-ai-effort-select',
                'data-mail-agent-reasoning-select': 'true',
                'aria-label': t('defaultModelReasoning'),
                title: t('defaultModelReasoning'),
                style:
                  layout === 'side'
                    ? { flex: '0 1 auto', minWidth: 68, maxWidth: 110, height: 26, fontSize: 12, padding: '2px 22px 2px 8px', borderRadius: 8 }
                    : undefined,
                value: activeModel.reasoningEffort || '',
                disabled: switchingModel || sending === true,
                onChange: onEffortChange,
              },
              h('option', { key: '__effort_auto__', value: '' }, t('defaultModelReasoningAuto')),
              activeEfforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
            )
          : null

      const stopBtnNode =
        chatState.running && retainRef.current && typeof retainRef.current.stop === 'function'
          ? h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.dangerBtn, onClick: () => retainRef.current && retainRef.current.stop() },
              t('agentInlineStop'),
            )
          : null

      const openFullBtnNode =
        sessionId && hostActions && typeof hostActions.openSessionInDsh === 'function'
          ? h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: styles.btnSmall,
                title: t('agentInlineOpenFull'),
                onClick: () => hostActions.openSessionInDsh(sessionId),
              },
              h(SvgIcon, { name: 'external', size: 12 }),
              t('agentInlineOpenFull'),
            )
          : null

      const copyBtnNode = h(
        'button',
        { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: copy },
        h(SvgIcon, { name: 'copy', size: 12 }),
        copyLabel || t('agentChatCopy'),
      )

      const sendBtnNode = h(
        'button',
        {
          type: 'button',
          className: 'dm-btn-primary',
          style: { ...styles.btnPrimary, padding: '5px 12px', fontSize: 12 },
          disabled: sending === true,
          onClick: () => void submit(),
        },
        h(SvgIcon, { name: 'send', size: 12 }),
        t('agentChatSend'),
      )

      const renderFeedChildren = () => [
        ...chatState.items.map((item) =>
          item.role === 'user'
            ? h(
                'div',
                {
                  key: item.id,
                  style: {
                    alignSelf: 'flex-end',
                    maxWidth: '88%',
                    padding: '7px 11px',
                    borderRadius: 'var(--dsw-radius-md)',
                    background: 'var(--dsw-alias-state-business-primary)',
                    color: 'var(--dsw-alias-label-primary-inverted)',
                    fontSize: 12,
                    lineHeight: 1.55,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    opacity: item.pending ? 0.78 : 1,
                  },
                },
                item.text,
              )
            : h(
                'div',
                {
                  key: item.id,
                  style: {
                    alignSelf: 'flex-start',
                    maxWidth: '95%',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  },
                },
                item.tools && item.tools.length > 0
                  ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } }, item.tools.map(renderToolPill))
                  : null,
                item.text
                  ? h(
                      'div',
                      {
                        style: {
                          padding: '7px 11px',
                          borderRadius: 'var(--dsw-radius-md)',
                          background: 'var(--dsw-alias-bg-layer-2)',
                          color: 'var(--dsw-alias-label-primary)',
                          fontSize: 12,
                          lineHeight: 1.6,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        },
                      },
                      item.text,
                    )
                  : null,
              ),
        ),
        chatState.activeTools.length > 0 || chatState.liveText || chatState.running
          ? h(
              'div',
              { key: '__live__', style: { alignSelf: 'flex-start', maxWidth: '95%', display: 'flex', flexDirection: 'column', gap: 4 } },
              chatState.activeTools.length > 0
                ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } }, chatState.activeTools.map(renderToolPill))
                : null,
              chatState.liveText
                ? h(
                    'div',
                    {
                      style: {
                        padding: '7px 11px',
                        borderRadius: 'var(--dsw-radius-md)',
                        background: 'var(--dsw-alias-bg-layer-2)',
                        color: 'var(--dsw-alias-label-primary)',
                        fontSize: 12,
                        lineHeight: 1.6,
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                      },
                    },
                    chatState.liveText,
                  )
                : chatState.running
                  ? h('span', { style: { ...styles.muted, margin: 0 } }, t('agentInlineThinking'))
                  : null,
            )
          : null,
        chatState.promptError
          ? h('p', { key: '__err__', style: { ...styles.error, margin: 0, fontSize: 12 } }, chatState.promptError)
          : null,
      ]

      const chipsNode = h(
        'div',
        { style: { display: 'flex', gap: 6, flexWrap: 'wrap', flex: 'none' } },
        chips.map((chip) => {
          const item = normalizeSuggestionChip(chip)
          if (!item) return null
          return h(
            'button',
            {
              key: item.label,
              type: 'button',
              className: 'dm-btn',
              style: { ...styles.btnSmall, borderRadius: 999 },
              disabled: sending === true,
              onClick: () => void submit(item.prompt),
            },
            item.label,
          )
        }),
      )

      const textareaNode = (extraStyle) =>
        h('textarea', {
          style: { ...styles.textArea, resize: 'none', ...extraStyle },
          value: text,
          placeholder: placeholder || t('agentChatPlaceholder'),
          onChange: (event) => {
            setText(event.target.value)
            setCopied(false)
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              void submit()
            }
          },
        })

      if (layout === 'side') {
        const hasStartedChat = Boolean(sessionId || hasFeedContent || hasSubmitted)
        const showSuggestionBubbles = !hasStartedChat && chips.length > 0
        return h(
          'div',
          {
            'data-mail-agent-dock': 'true',
            'data-mail-agent-layout': 'side',
            style: {
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--dsw-alias-bg-layer-1)',
            },
          },
          // 顶部：精简标题栏（标题、实时状态、打开完整会话、复制提示词、收起按钮）
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '10px 12px',
                borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
              h(
                'span',
                {
                  style: {
                    ...styles.sectionTitle,
                    margin: 0,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                  title: title || t('agentChatTitle'),
                },
                h(SvgIcon, { name: 'sparkles', size: 15 }),
                title || t('agentChatTitle'),
              ),
              statusPillNode,
              h('span', { style: styles.spacer }),
              typeof onCollapse === 'function'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn',
                      'data-mail-agent-collapse': 'true',
                      style: { ...styles.iconBtn, width: 26, height: 26 },
                      title: t('agentPaneCollapse'),
                      'aria-label': t('agentPaneCollapse'),
                      onClick: onCollapse,
                    },
                    h(SvgIcon, { name: 'chevronRight', size: 14 }),
                  )
                : null,
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              openFullBtnNode,
              copyBtnNode,
              copied ? h('span', { style: { ...styles.muted, margin: 0, fontSize: 11 } }, t('composeCopied')) : null,
            ),
          ),
          // 中部：撑满剩余高度的对话区 + 首次发送前悬浮在输入栏上方的快捷建议泡泡
          h(
            'div',
            {
              style: {
                position: 'relative',
                flex: '1 1 0',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
                background: 'var(--dsw-alias-bg-base)',
              },
            },
            hasFeedContent
              ? h(
                  'div',
                  {
                    ref: feedRef,
                    'data-mail-inline-feed': 'true',
                    style: {
                      flex: '1 1 0',
                      minHeight: 0,
                      overflowY: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                      padding: showSuggestionBubbles ? '12px 12px 58px' : '12px',
                    },
                  },
                  ...renderFeedChildren(),
                )
              : h(
                  'div',
                  {
                    style: {
                      flex: '1 1 0',
                      minHeight: 0,
                      overflowY: 'auto',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      textAlign: 'center',
                      gap: 8,
                      padding: showSuggestionBubbles ? '20px 18px 64px' : '20px 18px',
                      color: 'var(--dsw-alias-label-tertiary)',
                    },
                  },
                  h(SvgIcon, { name: 'sparkles', size: 22 }),
                  h('p', { style: { ...styles.muted, margin: 0, maxWidth: 260, lineHeight: 1.6 } }, t('agentInlineEmpty')),
                ),
            showSuggestionBubbles
              ? h(
                  'div',
                  {
                    className: 'dm-ai-bubble-dock',
                    'data-mail-agent-bubbles': 'true',
                  },
                  chips.map((chip) => {
                    const item = normalizeSuggestionChip(chip)
                    if (!item) return null
                    return h(
                      'button',
                      {
                        key: item.label,
                        type: 'button',
                        className: 'dm-ai-bubble',
                        disabled: sending === true,
                        onClick: () => void submit(item.prompt),
                      },
                      item.label,
                    )
                  }),
                )
              : null,
          ),
          // 底部：类 DSH 原生一体式输入栏（上方输入区 + 下方模型/推理深度选择与发送/停止按钮）
          h(
            'div',
            {
              style: {
                flex: 'none',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '10px 12px 12px',
                borderTop: '0.5px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-layer-1)',
              },
            },
            h(
              'div',
              { className: 'dm-ai-composer-card', 'data-mail-agent-input-bar': 'true' },
              textareaNode({
                flex: 'none',
                minHeight: 54,
                maxHeight: 140,
                width: '100%',
                boxSizing: 'border-box',
                border: 'none',
                outline: 'none',
                background: 'transparent',
                padding: '10px 12px 4px',
              }),
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap',
                    padding: '4px 8px 8px',
                  },
                },
                modelSelectNode,
                effortSelectNode,
                h('span', { style: styles.spacer }),
                stopBtnNode,
                sendBtnNode,
              ),
            ),
            modelError ? h('p', { style: { ...styles.error, margin: 0, fontSize: 11 } }, modelError) : null,
          ),
        )
      }

      return h(
        'div',
        { style: styles.agentWrap, 'data-mail-agent-dock': 'true', 'data-mail-agent-layout': 'dock' },
        h(
          'div',
          {
            role: 'separator',
            'aria-orientation': 'horizontal',
            'aria-label': t('agentChatResize'),
            title: t('agentChatResize'),
            style: styles.rowHandle,
            onPointerDown: down,
            onPointerMove: move,
            onPointerUp: up,
            onPointerCancel: up,
            onPointerEnter: () => setHovered(true),
            onPointerLeave: () => setHovered(false),
            onDoubleClick: () => setHeight(hasFeedContent ? 280 : DOCK_SPEC.initial),
          },
          h('div', { style: styles.rowHandleLine(dragging || hovered) }),
        ),
        h(
          'div',
          { className: 'dm-ai-dock', style: { ...styles.agentDock, height } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 'none', flexWrap: 'wrap' } },
            h(
              'span',
              {
                style: {
                  ...styles.sectionTitle,
                  margin: 0,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                },
              },
              h(SvgIcon, { name: 'sparkles', size: 15 }),
              title || t('agentChatTitle'),
            ),
            statusPillNode,
            modelSelectNode,
            effortSelectNode,
            h('span', { style: styles.spacer }),
            copied ? h('span', { style: { ...styles.muted, margin: 0 } }, t('composeCopied')) : null,
            stopBtnNode,
            hasFeedContent
              ? h(
                  'button',
                  { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setExpanded((prev) => !prev) },
                  expanded ? t('agentInlineCollapse') : t('agentInlineExpand'),
                )
              : null,
            openFullBtnNode,
            copyBtnNode,
            sendBtnNode,
          ),
          modelError ? h('p', { style: { ...styles.error, margin: 0, fontSize: 11 } }, modelError) : null,
          hasFeedContent && expanded
            ? h(
                'div',
                {
                  ref: feedRef,
                  'data-mail-inline-feed': 'true',
                  style: {
                    flex: '1 1 0',
                    minHeight: 56,
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    padding: '8px 10px',
                    borderRadius: 'var(--dsw-radius-sm)',
                    border: '1px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-base)',
                  },
                },
                ...renderFeedChildren(),
              )
            : null,
          chipsNode,
          textareaNode({ flex: hasFeedContent && expanded ? '0 0 54px' : 1, minHeight: 42 }),
        ),
      )
    }

    /** 账户栏：收件箱与待跟进共用；null 表示「全部账户」。 */
    function AccountRail({ t, accounts, accountId, onSelect }) {
      const label = (account) => (account.displayName ? account.displayName : account.address)
      const row = (key, text, withIcon) =>
        h(
          'button',
          {
            key,
            type: 'button',
            onClick: () => onSelect(key === 'all' ? null : key),
            'aria-pressed': key === 'all' ? accountId === null : accountId === key,
            style: {
              ...styles.railItem,
              width: '100%',
              border: 'none',
              textAlign: 'left',
              cursor: 'pointer',
              background:
                (key === 'all' ? accountId === null : accountId === key)
                  ? 'var(--dsw-alias-interactive-bg-hover)'
                  : 'transparent',
            },
          },
          withIcon ? h(MailIcon, { size: 14 }) : null,
          text,
        )

      return h(
        'div',
        { style: { ...styles.rail, width: '100%', boxSizing: 'border-box' }, 'aria-label': t('accounts') },
        h('div', { style: styles.railTitle }, t('accounts')),
        accounts.length === 0
          ? h(
              'div',
              { style: { padding: '4px 8px' } },
              h('div', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, t('noAccount')),
              h('p', { style: styles.muted }, t('noAccountHint')),
            )
          : [
              row('all', t('allAccounts'), false),
              ...accounts.map((account) => row(account.id, label(account), true)),
            ],
      )
    }

    // ---- 收件箱 ------------------------------------------------------------
    /** 中间栏：本地索引的邮件列表（按时间倒序），支持全部/未读筛选、头像圆标与相对时间。 */
    function MessageList({
      t,
      messages,
      selectedId,
      onSelect,
      onSync,
      syncing,
      onLoadOlder,
      loadingOlder,
      notice,
      selection,
      actions,
      filterMode: controlledFilter,
      onFilterModeChange,
      totalCount,
      totalUnread,
      onMarkAllRead,
      markingAllRead,
      overrideBar,
    }) {
      const [localFilterMode, setLocalFilterMode] = React.useState('all')
      const filterMode = controlledFilter === 'unread' || controlledFilter === 'all' ? controlledFilter : localFilterMode
      const setFilterMode = (next) => {
        if (typeof onFilterModeChange === 'function') onFilterModeChange(next)
        else setLocalFilterMode(next)
      }
      const visibleMessages = filterMode === 'unread' ? messages.filter((m) => m.seen === false) : messages
      const localUnreadCount = messages.filter((m) => m.seen === false).length
      const unreadCount = typeof totalUnread === 'number' ? totalUnread : localUnreadCount
      const allCount = typeof totalCount === 'number' ? Math.max(totalCount, filterMode === 'all' ? messages.length : 0) : messages.length
      const markAllButton =
        typeof onMarkAllRead === 'function' && unreadCount > 0
          ? h(
              'button',
              {
                key: 'markAllRead',
                type: 'button',
                className: 'dm-btn',
                style: styles.btnSmall,
                'data-mail-mark-all-read': 'true',
                disabled: markingAllRead === true,
                onClick: onMarkAllRead,
              },
              t('markAllRead'),
            )
          : null
      const syncButton = onSync
        ? h(
            'button',
            {
              key: 'sync',
              type: 'button',
              className: 'dm-btn',
              style: styles.iconBtn,
              title: t('syncNow'),
              'aria-label': t('syncNow'),
              disabled: syncing,
              onClick: onSync,
            },
            h(RefreshIcon, { className: syncing ? 'dm-spin' : undefined }),
          )
        : null
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
        h(
          'div',
          { style: styles.listHead },
          h(
            'div',
            { className: 'dm-segmented', role: 'tablist', 'aria-label': t('messages') },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-seg-btn',
                'aria-selected': filterMode === 'all',
                onClick: () => setFilterMode('all'),
              },
              t('filterAll'),
              h('span', { style: styles.listCount }, String(allCount)),
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-seg-btn',
                'aria-selected': filterMode === 'unread',
                onClick: () => setFilterMode('unread'),
              },
              t('filterUnread'),
              unreadCount > 0 ? h('span', { style: styles.listCount }, String(unreadCount)) : null,
            ),
          ),
          markAllButton,
          h('span', { style: styles.spacer }),
          selection
            ? selectionTop({ t, selection, allIds: visibleMessages.map((item) => item.id) })
            : null,
          selection ? null : syncButton,
        ),
        selection ? selectionButtons({ t, selection, actions, extra: syncButton, overrideBar }) : null,
        visibleMessages.length === 0
          ? h(Empty, { title: t('noMessages'), hint: t('noMessagesHint') })
          : h(
              'div',
              { style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
              visibleMessages.map((message) => {
                const isSelected = selectedId === message.id
                const isUnread = message.seen === false
                const senderName = extractSenderName(message.fromAddr)
                const relDate = formatRelativeDate(message.date, t)
                return h(
                  'div',
                  {
                    key: message.id,
                    className: isSelected ? 'dm-msg-row dm-msg-row-active' : 'dm-msg-row',
                    'data-unread': isUnread ? 'true' : undefined,
                    style: { display: 'flex', alignItems: 'stretch', borderBottom: '0.5px solid var(--dsw-alias-border-l1)' },
                  },
                  selection
                    ? h(
                        'span',
                        { style: styles.selectCell },
                        h('input', {
                          type: 'checkbox',
                          checked: selection.has(message.id),
                          onChange: () => selection.toggle(message.id),
                          'aria-label': t('selectAll'),
                        }),
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      'aria-pressed': isSelected,
                      onClick: () => onSelect && onSelect(message.id),
                      style: {
                        ...styles.msgItem,
                        borderBottom: 'none',
                        flex: 1,
                        minWidth: 0,
                        flexDirection: 'row',
                        alignItems: 'flex-start',
                        gap: 10,
                      },
                    },
                    h(AvatarBadge, { label: message.fromAddr || message.subject || '?', size: 30 }),
                    h(
                      'div',
                      { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                        isUnread ? h('span', { style: styles.unreadDot, 'aria-label': t('filterUnread') }) : null,
                        h(
                          'span',
                          {
                            style: {
                              flex: 1,
                              minWidth: 0,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              fontSize: 12,
                              fontWeight: isUnread ? 600 : 500,
                              color: isUnread ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
                            },
                          },
                          senderName,
                        ),
                        h(
                          'span',
                          {
                            style: {
                              flex: 'none',
                              fontSize: 11,
                              fontVariantNumeric: 'tabular-nums',
                              color: isUnread ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-tertiary)',
                            },
                            title: message.date || '',
                          },
                          relDate,
                        ),
                      ),
                      h(
                        'span',
                        {
                          style: isUnread
                            ? { ...styles.msgTitle, fontWeight: 600, fontSize: 13, color: 'var(--dsw-alias-label-primary)' }
                            : { ...styles.msgTitle, fontSize: 13, color: 'var(--dsw-alias-label-primary)' },
                        },
                        message.subject || t('noSubject'),
                      ),
                      message.snippet
                        ? h(
                            'span',
                            { style: styles.msgMeta },
                            message.snippet,
                          )
                        : null,
                    ),
                  ),
                )
              }),
            ),
        onLoadOlder
          ? h(
              'div',
              { style: { padding: '8px 10px', flex: 'none', borderTop: '0.5px solid var(--dsw-alias-border-l1)' } },
              notice ? h('p', { style: { ...styles.muted, margin: '0 0 4px' } }, notice) : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  style: { ...styles.btnSmall, width: '100%' },
                  disabled: loadingOlder === true || messages.length === 0,
                  onClick: onLoadOlder,
                },
                t('loadOlder'),
              ),
            )
          : null,
      )
    }

    /** 多选状态：已选 id 列表 + 切换 / 全选 / 清空。 */
    function useSelection() {
      const [selected, setSelected] = React.useState([])
      const has = (id) => selected.includes(id)
      const toggle = (id) =>
        setSelected((prev) => (prev.includes(id) ? prev.filter((value) => value !== id) : [...prev, id]))
      const toggleAll = (ids) =>
        setSelected((prev) => (prev.length === ids.length && ids.length > 0 ? [] : [...ids]))
      const clear = () => setSelected([])
      const reset = (keep) => setSelected((prev) => prev.filter((id) => keep.includes(id)))
      return { selected, has, toggle, toggleAll, clear, reset, count: selected.length }
    }

    /** 多选工具条：全选 + 已选数量 + 各视图自己的批量动作 + 取消。 */
    /** 多选第一排：全选 + 已选数量。 */
    function selectionTop({ t, selection, allIds }) {
      const allSelected = allIds.length > 0 && selection.count === allIds.length
      return h(
        'span',
        { style: styles.selectionTopRow },
        h(
          'label',
          { style: styles.selectionAll },
          h('input', {
            type: 'checkbox',
            checked: allSelected,
            onChange: () => selection.toggleAll(allIds),
            'aria-label': t('selectAll'),
          }),
          h('span', null, t('selectAll')),
        ),
        h('span', { style: styles.selectionCount }, String(selection.count)),
      )
    }

    /** 从 /folders 响应中提取可移动的目标文件夹名称数组（兼容字符串与 { name, flags } 对象，过滤 \Noselect 容器目录）。 */
    function extractFolderNames(rawFolders) {
      const list = Array.isArray(rawFolders) ? rawFolders : []
      const seen = new Set()
      const names = []
      for (const item of list) {
        if (typeof item === 'string') {
          const name = item.trim()
          if (name && !seen.has(name)) {
            seen.add(name)
            names.push(name)
          }
          continue
        }
        if (!item || typeof item !== 'object') continue
        const flags = Array.isArray(item.flags) ? item.flags : []
        if (flags.some((f) => /^\\?noselect$/i.test(String(f || '').trim()))) continue
        const name = String(item.name || '').trim()
        if (name && !seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
      return names
    }

    const SYSTEM_FOLDER_SPECS = [
      { id: 'inbox', flag: '', pattern: /^INBOX$/i },
      { id: 'sent', flag: '\\sent', pattern: /sent|已发送|发件箱/i },
      { id: 'draftsMail', flag: '\\drafts', pattern: /draft|草稿/i },
      { id: 'deleted', flag: '\\trash', pattern: /deleted|trash|已删除|废纸/i },
      { id: 'junk', flag: '\\junk', pattern: /junk|spam|垃圾/i },
    ]
    const ALL_MAIL_FOLDER_RE = /^(?:\[gmail\]\/)?(?:all mail|所有邮件|全部邮件)$/i

    function folderHasFlag(folder, flagName) {
      if (!folder || !Array.isArray(folder.flags) || !flagName) return false
      const target = String(flagName).toLowerCase()
      return folder.flags.some((f) => String(f || '').trim().toLowerCase() === target)
    }

    function folderIconForFlags(flags) {
      const list = Array.isArray(flags) ? flags.map((f) => String(f || '').trim().toLowerCase()) : []
      if (list.includes('\\archive')) return 'archive'
      if (list.includes('\\flagged') || list.includes('\\important')) return 'sparkles'
      return 'folder'
    }

    /** 将单个账户的 IMAP 文件夹列表归类为 5 个默认系统槽位与「其它文件夹」（自动隐藏 \All 聚合目录）。 */
    function classifyMailboxFolders(rawFolders) {
      const list = Array.isArray(rawFolders) ? rawFolders : []
      const normalized = []
      const seen = new Set()
      for (const item of list) {
        if (typeof item === 'string') {
          const name = item.trim()
          if (name && !seen.has(name)) {
            seen.add(name)
            normalized.push({ name, delimiter: '', flags: [] })
          }
          continue
        }
        if (!item || typeof item !== 'object') continue
        const name = String(item.name || '').trim()
        if (!name || seen.has(name)) continue
        seen.add(name)
        normalized.push({
          name,
          delimiter: typeof item.delimiter === 'string' ? item.delimiter : '',
          flags: Array.isArray(item.flags) ? item.flags.map((f) => String(f || '').trim()).filter(Boolean) : [],
        })
      }

      const system = {}
      const systemNames = new Set()
      for (const spec of SYSTEM_FOLDER_SPECS) {
        const selectable = normalized.filter((f) => !folderHasFlag(f, '\\noselect'))
        const hit =
          (spec.flag ? selectable.find((f) => folderHasFlag(f, spec.flag)) : null) ||
          selectable.find((f) => spec.pattern.test(f.name))
        if (hit) {
          system[spec.id] = hit.name
          systemNames.add(hit.name)
        }
      }

      const customFolders = normalized.filter((folder) => {
        if (systemNames.has(folder.name)) return false
        if (folderHasFlag(folder, '\\noselect')) return false
        if (folderHasFlag(folder, '\\all') || ALL_MAIL_FOLDER_RE.test(folder.name)) return false
        return true
      })

      return { system, customFolders }
    }

    /** 按 IMAP delimiter 将「其它文件夹」构造成嵌套树，并裁剪无可选子节点的 \Noselect 空容器。 */
    function buildMailboxFolderTree(customFolders) {
      const list = Array.isArray(customFolders) ? customFolders : []
      const roots = []
      const byPath = new Map()

      const ensureNode = (fullPath, label, meta) => {
        const existing = byPath.get(fullPath)
        if (existing) {
          if (meta) {
            existing.flags = meta.flags
            existing.selectable = !folderHasFlag(meta, '\\noselect')
            existing.icon = folderIconForFlags(meta.flags)
          }
          return existing
        }
        const node = {
          id: fullPath,
          fullName: fullPath,
          label,
          flags: meta ? meta.flags : [],
          selectable: meta ? !folderHasFlag(meta, '\\noselect') : false,
          icon: meta ? folderIconForFlags(meta.flags) : 'folder',
          children: [],
        }
        byPath.set(fullPath, node)
        return node
      }

      for (const folder of list) {
        const name = String(folder && folder.name ? folder.name : '').trim()
        if (!name) continue
        const delim = typeof folder.delimiter === 'string' && folder.delimiter.length > 0 ? folder.delimiter : ''
        const parts = delim && name.includes(delim) ? name.split(delim).filter(Boolean) : [name]
        let parentNode = null
        let accPath = ''
        for (let i = 0; i < parts.length; i += 1) {
          const seg = parts[i]
          accPath = i === 0 ? seg : `${accPath}${delim}${seg}`
          const isLeaf = i === parts.length - 1
          const existed = byPath.has(accPath)
          const node = ensureNode(accPath, seg, isLeaf ? folder : null)
          if (!existed) {
            if (parentNode) parentNode.children.push(node)
            else roots.push(node)
          }
          parentNode = node
        }
      }

      const prune = (nodes) => {
        const kept = []
        for (const node of nodes) {
          const children = prune(node.children)
          if (!node.selectable && children.length === 0) continue
          kept.push({ ...node, children })
        }
        return kept
      }

      return prune(roots)
    }

    /** 拉取指定账户（或全部账户 / 选中邮件所属账户）的可移动 IMAP 文件夹名称列表。 */
    function useAccountFolders(accountId, accounts, preferredAccountId = '') {
      const [folders, setFolders] = React.useState([])
      const targetIds = React.useMemo(() => {
        if (accountId) return [accountId]
        if (preferredAccountId) return [preferredAccountId]
        const list = Array.isArray(accounts) ? accounts : []
        const folderCapableIds = list.filter((a) => a && a.id && a.protocol !== 'pop3').map((a) => a.id)
        if (folderCapableIds.length > 0) return folderCapableIds
        return list.filter((a) => a && a.id).map((a) => a.id)
      }, [accountId, preferredAccountId, accounts])
      const targetKey = targetIds.join(',')

      React.useEffect(() => {
        if (!targetKey) {
          setFolders([])
          return undefined
        }
        let cancelled = false
        const ids = targetKey.split(',').filter(Boolean)
        const load = async () => {
          const merged = []
          const seen = new Set()
          for (const id of ids) {
            try {
              const value = await call('/folders', { accountId: id })
              for (const name of extractFolderNames(value && value.folders)) {
                if (!seen.has(name)) {
                  seen.add(name)
                  merged.push(name)
                }
              }
            } catch {
              // 单个账户失败不影响其它账户
            }
          }
          if (!cancelled) setFolders(merged)
        }
        void load()
        return () => {
          cancelled = true
        }
      }, [targetKey])

      return folders
    }

    /** 多选第二排：正常批量动作 + 取消选择；进入移动模式时由 overrideBar 整排替换为「文件夹下拉框 + 移动 + 取消」。 */
    function selectionButtons({ t, selection, actions, extra, overrideBar }) {
      if (overrideBar) {
        return h('div', { style: styles.selectionRow, 'data-mail-move-bar': 'true' }, overrideBar, extra || null)
      }
      return h(
        'div',
        { style: styles.selectionRow },
        ...(actions || []),
        h(
          'button',
          {
            key: 'cancel',
            type: 'button',
            className: 'dm-btn',
            style: styles.btnSmall,
            disabled: selection.count === 0,
            onClick: selection.clear,
          },
          t('cancel'),
        ),
        extra || null,
      )
    }

    /** 移动模式工具栏控制器：点击「移动到…」后整排切换为「文件夹下拉菜单 + 移动 + 取消（返回正常菜单）」，避免双取消按钮混乱。 */
    function useMoveToolbar({ t, folders, busy, selectionCount, onMove }) {
      const [moving, setMoving] = React.useState(false)
      const [target, setTarget] = React.useState('')
      const folderNames = React.useMemo(() => extractFolderNames(folders), [folders])

      React.useEffect(() => {
        if (selectionCount === 0 && moving) {
          setMoving(false)
          setTarget('')
        }
      }, [selectionCount, moving])

      const closeMove = () => {
        setMoving(false)
        setTarget('')
      }

      const confirmMove = () => {
        if (!target || busy) return
        onMove(target)
        setTarget('')
        setMoving(false)
      }

      const moveButton = h(
        'button',
        {
          key: 'move',
          type: 'button',
          className: 'dm-btn',
          style: styles.btnSmall,
          'data-mail-move-trigger': 'true',
          disabled: busy,
          onClick: () => setMoving(true),
        },
        t('moveTo'),
      )

      const moveBar = moving
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0, flexWrap: 'wrap' } },
            h(
              'select',
              {
                className: 'dsh-mail-select',
                'data-mail-move-select': 'true',
                'aria-label': t('movePick'),
                style: { ...styles.textInput, padding: '2px 24px 2px 8px', flex: '1 1 130px', minWidth: 120 },
                value: target,
                onChange: (event) => setTarget(event.target.value),
              },
              h('option', { value: '' }, t('movePick')),
              folderNames.map((name) => h('option', { key: name, value: name }, name)),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn-primary',
                'data-mail-move-confirm': 'true',
                style: { ...styles.btnPrimary, padding: '4px 10px', fontSize: 12 },
                disabled: busy || !target,
                onClick: confirmMove,
              },
              t('moveConfirm'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                'data-mail-move-cancel': 'true',
                style: styles.btnSmall,
                onClick: closeMove,
              },
              t('cancel'),
            ),
          )
        : null

      return { moving, moveButton, moveBar, closeMove }
    }

    /** 移动目标文件夹选择框（保留兼容导出，列表来自 /folders）。 */
    function MoveMenu({ t, folders, busy, onMove }) {
      const [open, setOpen] = React.useState(false)
      const [target, setTarget] = React.useState('')
      const folderNames = React.useMemo(() => extractFolderNames(folders), [folders])
      if (!open) {
        return h(
          'button',
          { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => setOpen(true) },
          t('moveTo'),
        )
      }
      return h(
        'span',
        { style: { display: 'flex', gap: 6, alignItems: 'center' } },
        h(
          'select',
          {
            className: 'dsh-mail-select',
            style: { ...styles.textInput, padding: '2px 6px', minWidth: 140 },
            value: target,
            onChange: (event) => setTarget(event.target.value),
          },
          h('option', { value: '' }, t('movePick')),
          folderNames.map((name) => h('option', { key: name, value: name }, name)),
        ),
        h(
          'button',
          {
            type: 'button',
            style: styles.btnSmall,
            disabled: busy || !target,
            onClick: () => {
              onMove(target)
              setTarget('')
              setOpen(false)
            },
          },
          t('moveConfirm'),
        ),
        h('button', { type: 'button', style: styles.btnSmall, onClick: () => setOpen(false) }, t('cancel')),
      )
    }
    /** 通用二次确认弹窗（删除等破坏性操作）。 */
    function ConfirmDialog({ t, title, body, confirmLabel, onConfirm, onCancel, busy }) {
      return h(
        'div',
        { style: styles.modalBackdrop, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h(
          'div',
          { className: 'dm-elevated', style: styles.modal },
          h('div', { style: styles.modalHead }, h('h2', { style: styles.msgSubject }, title)),
          h('p', { style: styles.muted }, body),
          h(
            'div',
            { style: styles.formActions },
            h('span', { style: styles.spacer }),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: onCancel, disabled: busy }, t('cancel')),
            h('button', { type: 'button', className: 'dm-btn', style: styles.dangerBtn, onClick: onConfirm, disabled: busy }, confirmLabel),
          ),
        ),
      )
    }

    /** 右栏：选中邮件的正文（带发件人头像、分段 HTML/纯文本切换器、图标操作条与可展开/收起的右侧 AI 协作分屏）。 */
    /** 发件人/收件人快捷名片浮窗（对标参考图：头像/姓名/邮箱复制/外部提示/往来邮件 + 底部写信/拉黑/添加联系人）。 */
    function ContactCardPopover({ t, rawAddress, accountAddress = '', accountId = '', anchorRect, onClose }) {
      const mailActions = React.useContext(MailActionsContext)
      const email = extractEmail(rawAddress)
      const displayName = extractSenderName(rawAddress) || email || '?'
      const [copied, setCopied] = React.useState(false)
      const [contact, setContact] = React.useState(null)
      const [blocked, setBlocked] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [feedback, setFeedback] = React.useState('')
      const popRef = React.useRef(null)

      const senderDomain = email && email.includes('@') ? email.split('@').pop().toLowerCase() : ''
      const myEmail = extractEmail(accountAddress)
      const myDomain = myEmail && myEmail.includes('@') ? myEmail.split('@').pop().toLowerCase() : ''
      const isExternal = Boolean(senderDomain && myDomain && senderDomain !== myDomain)

      React.useEffect(() => {
        if (!email) return undefined
        let cancelled = false
        void Promise.all([
          call('/contacts', {}).catch(() => null),
          call('/blocklist', {}).catch(() => null),
        ]).then(([cVal, bVal]) => {
          if (cancelled) return
          const contacts = (cVal && cVal.contacts) || []
          const found = contacts.find((c) => extractEmail(c && c.email) === email) || null
          setContact(found)
          const blkList = (bVal && bVal.blocked) || []
          const isBlk =
            blkList.some((b) => String((b && b.email) || '').toLowerCase() === email) ||
            Boolean(found && found.groupId === '__blacklist__')
          setBlocked(isBlk)
        })
        return () => {
          cancelled = true
        }
      }, [email])

      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const onDocDown = (event) => {
          if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(event.target)) return
          if (typeof onClose === 'function') onClose()
        }
        const onKey = (event) => {
          if (event.key === 'Escape' && typeof onClose === 'function') onClose()
        }
        document.addEventListener('mousedown', onDocDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDocDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768
      const rawLeft = anchorRect ? anchorRect.left : 80
      const rawTop = anchorRect ? anchorRect.bottom + 8 : 80
      const left = Math.max(12, Math.min(rawLeft, vw - 332))
      const top = Math.max(12, Math.min(rawTop, vh - 240))

      const doCopy = async () => {
        const text = email || displayName
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(text)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        } catch {
          setCopied(false)
        }
      }

      const doToggleBlock = async () => {
        if (!email || busy) return
        setBusy(true)
        setFeedback('')
        try {
          if (blocked) {
            await call('/blocklist/remove', { email })
            setBlocked(false)
            setContact((prev) => (prev ? { ...prev, groupId: '' } : prev))
            setFeedback(t('cardUnblockedDone'))
          } else {
            const res = await call('/blocklist/add', { email, name: displayName, accountId })
            setBlocked(true)
            setContact((prev) => prev || { id: (res && res.contactId) || '', name: displayName, email, groupId: '__blacklist__' })
            setFeedback(t('cardBlockedDone'))
          }
          if (mailActions && typeof mailActions.refreshStatus === 'function') mailActions.refreshStatus()
        } catch (error) {
          setFeedback(error.message)
        } finally {
          setBusy(false)
        }
      }

      const doAddContact = async () => {
        if (!email || busy) return
        if (contact && contact.id) {
          if (mailActions && typeof mailActions.openContacts === 'function') mailActions.openContacts(contact.id)
          if (typeof onClose === 'function') onClose()
          return
        }
        setBusy(true)
        setFeedback('')
        try {
          const res = await call('/contacts/add', { name: displayName || email.split('@')[0], email, groupId: '' })
          setContact({ id: (res && res.id) || '', name: displayName, email, groupId: '' })
          setFeedback(t('cardContactAdded'))
        } catch (error) {
          setFeedback(error.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        {
          ref: popRef,
          className: 'dm-contact-card-pop',
          role: 'dialog',
          'aria-label': displayName,
          'data-contact-card-popover': 'true',
          style: { top, left },
        },
        h(
          'div',
          { style: { padding: '16px 16px 12px', display: 'flex', flexDirection: 'column', gap: 10 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 12 } },
            h(AvatarBadge, { label: rawAddress || displayName, size: 42 }),
            h(
              'div',
              { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                h(
                  'span',
                  {
                    style: {
                      fontSize: 15,
                      fontWeight: 600,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                    title: displayName,
                  },
                  displayName,
                ),
                blocked
                  ? h(
                      'span',
                      {
                        style: {
                          fontSize: 10,
                          padding: '1px 6px',
                          borderRadius: 999,
                          cornerShape: 'round',
                          background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent)',
                          color: 'var(--dsw-alias-state-error-primary)',
                          flex: 'none',
                        },
                      },
                      t('cardBlockedBadge'),
                    )
                  : null,
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                h(
                  'span',
                  {
                    style: {
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                    title: email || rawAddress,
                  },
                  email || rawAddress,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: doCopy,
                    style: {
                      border: 'none',
                      background: 'transparent',
                      color: 'var(--dsw-alias-state-business-primary)',
                      fontSize: 12,
                      cursor: 'pointer',
                      padding: '1px 4px',
                      flex: 'none',
                    },
                  },
                  copied ? t('cardCopied') : t('cardCopy'),
                ),
              ),
            ),
          ),
          isExternal
            ? h(
                'div',
                {
                  style: {
                    fontSize: 12,
                    color: 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-business-primary))',
                    lineHeight: 1.4,
                  },
                },
                t('cardExternalWarning'),
              )
            : null,
          email
            ? h(
                'button',
                {
                  type: 'button',
                  onClick: () => {
                    if (mailActions && typeof mailActions.searchCorrespondence === 'function') {
                      mailActions.searchCorrespondence(email)
                    }
                    if (typeof onClose === 'function') onClose()
                  },
                  style: {
                    alignSelf: 'flex-start',
                    border: 'none',
                    background: 'transparent',
                    padding: 0,
                    color: 'var(--dsw-alias-state-business-primary)',
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: 'pointer',
                  },
                },
                t('cardViewHistory'),
              )
            : null,
          feedback ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, feedback) : null,
        ),
        h(
          'div',
          { className: 'dm-contact-card-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dm-contact-card-act',
              disabled: !email,
              onClick: () => {
                if (mailActions && typeof mailActions.openComposeTo === 'function') mailActions.openComposeTo(email)
                if (typeof onClose === 'function') onClose()
              },
            },
            h(SvgIcon, { name: 'pen', size: 12 }),
            t('cardCompose'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-contact-card-act',
              disabled: !email || busy,
              style: blocked ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined,
              onClick: doToggleBlock,
            },
            h(SvgIcon, { name: 'ban', size: 12 }),
            blocked ? t('cardUnblock') : t('cardBlock'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-contact-card-act',
              disabled: !email || busy,
              onClick: doAddContact,
            },
            h(SvgIcon, { name: contact ? 'check' : 'userPlus', size: 12 }),
            contact ? t('cardInContacts') : t('cardAddContact'),
          ),
        ),
      )
    }

    // ---- 日历工具函数（周一起始、本地时区转换、RRULE 构造/解析、.ics 下载） ----
    const CAL_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#64748b']
    const CAL_SOURCE_PALETTE = [
      '#3b82f6',
      '#10b981',
      '#ec4899',
      '#f59e0b',
      '#8b5cf6',
      '#06b6d4',
      '#f43f5e',
      '#14b8a6',
      '#6366f1',
      '#f97316',
      '#22c55e',
      '#a855f7',
      '#0ea5e9',
      '#ef4444',
      '#64748b',
      '#78716c',
    ]

    function calNormalizeHexColor(raw, fallback = '') {
      const text = String(raw || '').trim()
      if (!text) return fallback
      if (/^#[0-9a-fA-F]{6}$/.test(text)) return text.toLowerCase()
      if (/^#[0-9a-fA-F]{3}$/.test(text)) {
        return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase()
      }
      return fallback
    }

    function calPickDistinctSourceColor(existingSources = [], extraUsed = []) {
      const used = new Set()
      for (const s of Array.isArray(existingSources) ? existingSources : []) {
        const c = calNormalizeHexColor(s && s.color, '')
        if (c) used.add(c)
      }
      for (const raw of Array.isArray(extraUsed) ? extraUsed : []) {
        const c = calNormalizeHexColor(raw, '')
        if (c) used.add(c)
      }
      for (const candidate of CAL_SOURCE_PALETTE) {
        if (!used.has(candidate)) return candidate
      }
      return CAL_SOURCE_PALETTE[used.size % CAL_SOURCE_PALETTE.length]
    }

    function calPad2(n) {
      return String(Math.floor(Math.abs(Number(n) || 0))).padStart(2, '0')
    }

    function calDetectUserTimezone() {
      try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        return tz || 'Asia/Shanghai'
      } catch {
        return 'Asia/Shanghai'
      }
    }

    function calStartOfDay(dateLike) {
      const d = dateLike instanceof Date ? new Date(dateLike.getTime()) : new Date(dateLike)
      if (Number.isNaN(d.getTime())) return new Date()
      d.setHours(0, 0, 0, 0)
      return d
    }

    function calEndOfDay(dateLike) {
      const d = calStartOfDay(dateLike)
      d.setHours(23, 59, 59, 999)
      return d
    }

    function calAddDays(dateLike, days) {
      const d = new Date(dateLike instanceof Date ? dateLike.getTime() : dateLike)
      d.setDate(d.getDate() + Number(days || 0))
      return d
    }

    function calStartOfWeekMonday(dateLike) {
      const d = calStartOfDay(dateLike)
      const day = d.getDay() // 0=Sun..6=Sat
      const diff = day === 0 ? -6 : 1 - day
      return calAddDays(d, diff)
    }

    function calDayKey(dateLike) {
      const d = dateLike instanceof Date ? dateLike : new Date(dateLike)
      if (Number.isNaN(d.getTime())) return ''
      return `${d.getFullYear()}-${calPad2(d.getMonth() + 1)}-${calPad2(d.getDate())}`
    }

    /** 返回月视图 6×7 (42天) 网格起止日期与单元格列表（周一起始）。 */
    function calMonthGridRange(anchorDate) {
      const base = calStartOfDay(anchorDate || new Date())
      const firstOfMonth = new Date(base.getFullYear(), base.getMonth(), 1)
      const gridStart = calStartOfWeekMonday(firstOfMonth)
      const days = []
      for (let i = 0; i < 42; i += 1) {
        const d = calAddDays(gridStart, i)
        days.push({
          date: d,
          key: calDayKey(d),
          inMonth: d.getMonth() === base.getMonth(),
        })
      }
      const gridEnd = calEndOfDay(calAddDays(gridStart, 41))
      return { start: gridStart, end: gridEnd, days, year: base.getFullYear(), month: base.getMonth() }
    }

    function calToLocalInputValue(isoString, allDay = false) {
      const d = isoString ? new Date(isoString) : new Date()
      if (Number.isNaN(d.getTime())) return ''
      const datePart = `${d.getFullYear()}-${calPad2(d.getMonth() + 1)}-${calPad2(d.getDate())}`
      if (allDay) return datePart
      return `${datePart}T${calPad2(d.getHours())}:${calPad2(d.getMinutes())}`
    }

    function calFromLocalInputValue(value, allDay = false, isEnd = false) {
      const raw = String(value || '').trim()
      if (!raw) return ''
      if (allDay) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw)
        if (!m) return ''
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0)
        return d.toISOString()
      }
      const d = new Date(raw)
      return Number.isNaN(d.getTime()) ? '' : d.toISOString()
    }

    function calFormatTimeShort(isoString) {
      const d = new Date(isoString)
      if (Number.isNaN(d.getTime())) return ''
      return `${calPad2(d.getHours())}:${calPad2(d.getMinutes())}`
    }

    function calFormatDateShort(isoString) {
      const d = new Date(isoString)
      if (Number.isNaN(d.getTime())) return ''
      return `${d.getFullYear()}-${calPad2(d.getMonth() + 1)}-${calPad2(d.getDate())}`
    }

    function calFormatEventRange(event, t) {
      if (!event || !event.startAt) return ''
      const start = new Date(event.startAt)
      const end = event.endAt ? new Date(event.endAt) : null
      if (Number.isNaN(start.getTime())) return String(event.startAt)
      const startDate = calFormatDateShort(start)
      if (event.allDay) {
        const endDate = end && !Number.isNaN(end.getTime()) ? calFormatDateShort(end) : ''
        const allDayLabel = typeof t === 'function' ? t('calAllDay') : 'All day'
        return endDate && endDate !== startDate ? `${startDate} – ${endDate} · ${allDayLabel}` : `${startDate} · ${allDayLabel}`
      }
      const startTime = calFormatTimeShort(start)
      if (!end || Number.isNaN(end.getTime())) return `${startDate} ${startTime}`
      const endDate = calFormatDateShort(end)
      const endTime = calFormatTimeShort(end)
      if (startDate === endDate) return `${startDate} ${startTime} – ${endTime}`
      return `${startDate} ${startTime} – ${endDate} ${endTime}`
    }

    function calBuildRrule({ preset = 'none', endMode = 'never', count = 10, until = '' } = {}) {
      if (!preset || preset === 'none') return ''
      let base = ''
      if (preset === 'daily') base = 'FREQ=DAILY'
      else if (preset === 'weekly') base = 'FREQ=WEEKLY'
      else if (preset === 'weekdays') base = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'
      else if (preset === 'monthly') base = 'FREQ=MONTHLY'
      else if (preset === 'yearly') base = 'FREQ=YEARLY'
      else return ''
      if (endMode === 'count') {
        const n = Math.max(1, Math.min(365, Math.floor(Number(count) || 1)))
        base += `;COUNT=${n}`
      } else if (endMode === 'until' && until) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(until).trim())
        if (m) base += `;UNTIL=${m[1]}${m[2]}${m[3]}T235959Z`
      }
      return base
    }

    function calParseRrule(rrule) {
      const raw = String(rrule || '').trim().toUpperCase().replace(/^RRULE:/, '')
      if (!raw) return { preset: 'none', endMode: 'never', count: 10, until: '' }
      const parts = {}
      for (const piece of raw.split(';')) {
        const idx = piece.indexOf('=')
        if (idx > 0) parts[piece.slice(0, idx)] = piece.slice(idx + 1)
      }
      let preset = 'none'
      if (parts.FREQ === 'DAILY') preset = 'daily'
      else if (parts.FREQ === 'WEEKLY') preset = parts.BYDAY === 'MO,TU,WE,TH,FR' ? 'weekdays' : 'weekly'
      else if (parts.FREQ === 'MONTHLY') preset = 'monthly'
      else if (parts.FREQ === 'YEARLY') preset = 'yearly'
      let endMode = 'never'
      let count = 10
      let until = ''
      if (parts.COUNT && Number(parts.COUNT) > 0) {
        endMode = 'count'
        count = Number(parts.COUNT)
      } else if (parts.UNTIL && /^(\d{4})(\d{2})(\d{2})/.test(parts.UNTIL)) {
        const m = /^(\d{4})(\d{2})(\d{2})/.exec(parts.UNTIL)
        endMode = 'until'
        until = `${m[1]}-${m[2]}-${m[3]}`
      }
      return { preset, endMode, count, until }
    }

    function calDownloadTextFile(filename, text, mime = 'text/calendar;charset=utf-8') {
      if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return false
      try {
        const blob = new Blob([text], { type: mime })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename || 'calendar.ics'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        setTimeout(() => URL.revokeObjectURL(url), 1000)
        return true
      } catch {
        return false
      }
    }

    /** 邮件详情页顶部的会议邀请卡片：支持一键加入日历、Accept/Tentative/Decline 直发 RSVP、历史邮件按需解析 .ics。 */
    function MeetingInviteCard({ t, message, initialInvites = null }) {
      const mailActions = React.useContext(MailActionsContext)
      const [invites, setInvites] = React.useState(() => (Array.isArray(initialInvites) ? initialInvites : []))
      const [busyId, setBusyId] = React.useState('')
      const [hydrating, setHydrating] = React.useState(false)
      const [feedback, setFeedback] = React.useState('')
      const [errText, setErrText] = React.useState('')

      const hasIcsHint = React.useMemo(() => {
        if (!message) return false
        const atts = Array.isArray(message.attachments) ? message.attachments : []
        return atts.some((a) => {
          const fn = String((a && a.filename) || '').toLowerCase()
          const mime = String((a && a.mime) || '').toLowerCase()
          return fn.endsWith('.ics') || mime.includes('text/calendar')
        })
      }, [message])

      React.useEffect(() => {
        if (Array.isArray(initialInvites)) {
          setInvites(initialInvites)
          return undefined
        }
        if (!message || !message.id) {
          setInvites([])
          return undefined
        }
        let cancelled = false
        setFeedback('')
        setErrText('')
        void call('/calendar/invites', { messageId: message.id, hydrate: false })
          .then((res) => {
            if (!cancelled) setInvites((res && res.invites) || [])
          })
          .catch(() => {
            if (!cancelled) setInvites([])
          })
        return () => {
          cancelled = true
        }
      }, [message && message.id, initialInvites])

      const hydrateInvites = async () => {
        if (!message || !message.id || hydrating) return
        setHydrating(true)
        setErrText('')
        try {
          const res = await call('/calendar/invites', { messageId: message.id, hydrate: true })
          setInvites((res && res.invites) || [])
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setHydrating(false)
        }
      }

      const handleImport = async (invite) => {
        if (!invite || !invite.id || busyId) return
        setBusyId(invite.id)
        setErrText('')
        setFeedback('')
        try {
          const res = await call('/calendar/invites/import', { inviteId: invite.id })
          const linkedId = (res && res.event && res.event.id) || invite.linkedEventId || ''
          setInvites((prev) =>
            prev.map((it) => (it.id === invite.id ? { ...it, linkedEventId: linkedId, rsvpStatus: it.rsvpStatus || 'imported' } : it)),
          )
          setFeedback(t('calInviteImportSuccess'))
          if (mailActions && typeof mailActions.refreshStatus === 'function') mailActions.refreshStatus()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setBusyId('')
        }
      }

      const handleRsvp = async (invite, status) => {
        if (!invite || !invite.id || busyId) return
        setBusyId(`${invite.id}:${status}`)
        setErrText('')
        setFeedback('')
        try {
          const res = await call(
            '/calendar/invites/rsvp',
            { inviteId: invite.id, status, sendReply: true },
            undefined,
            { 'X-DSH-Mail-UI': '1' },
          )
          const linkedId = (res && res.event && res.event.id) || invite.linkedEventId || ''
          setInvites((prev) =>
            prev.map((it) => (it.id === invite.id ? { ...it, rsvpStatus: status, linkedEventId: linkedId } : it)),
          )
          setFeedback(t('calInviteRsvpSuccess'))
          if (mailActions && typeof mailActions.refreshStatus === 'function') mailActions.refreshStatus()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setBusyId('')
        }
      }

      if (invites.length === 0) {
        if (!hasIcsHint) return null
        return h(
          'div',
          { className: 'dm-invite-card', 'data-mail-invite-hydrate': 'true' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 } },
              h(SvgIcon, { name: 'calendar', size: 14 }),
              t('calInviteCardTitle'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn-primary',
                style: { ...styles.btnSmall, border: 'none' },
                disabled: hydrating,
                onClick: hydrateInvites,
              },
              hydrating ? t('calSyncing') : t('calInviteHydrate'),
            ),
          ),
          errText ? h('div', { style: { ...styles.error, margin: 0 } }, errText) : null,
        )
      }

      const methodLabel = (m) => {
        const up = String(m || 'REQUEST').toUpperCase()
        if (up === 'CANCEL') return t('calInviteMethodCancel')
        if (up === 'REPLY') return t('calInviteMethodReply')
        return t('calInviteMethodRequest')
      }

      const rsvpLabel = (st) => {
        const low = String(st || '').toLowerCase()
        if (low === 'accepted') return t('calRsvpAccepted')
        if (low === 'tentative') return t('calRsvpTentative')
        if (low === 'declined') return t('calRsvpDeclined')
        if (low === 'imported') return t('calInviteStatusImported')
        return ''
      }

      return h(
        'div',
        { 'data-mail-invite-list': 'true' },
        invites.map((invite) => {
          const method = String(invite.method || 'REQUEST').toUpperCase()
          const isCancel = method === 'CANCEL'
          const isReply = method === 'REPLY'
          const attendees = Array.isArray(invite.attendees) ? invite.attendees : []
          const statusText = rsvpLabel(invite.rsvpStatus)
          return h(
            'div',
            { key: invite.id || invite.uid, className: 'dm-invite-card', 'data-mail-invite-card': 'true' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h(SvgIcon, { name: 'calendar', size: 15 }),
              h('strong', { style: { fontSize: 13, flex: '1 1 160px' } }, invite.title || t('calInviteCardTitle')),
              h(
                'span',
                {
                  style: {
                    fontSize: 11,
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: isCancel
                      ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent)'
                      : 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)',
                    color: isCancel ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-business-primary)',
                    fontWeight: 600,
                  },
                },
                methodLabel(method),
              ),
              statusText
                ? h(
                    'span',
                    {
                      style: {
                        fontSize: 11,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: 'var(--dsw-alias-bg-base)',
                        border: '0.5px solid var(--dsw-alias-border-l1)',
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    statusText,
                  )
                : null,
            ),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
              invite.startAt ? h('div', null, calFormatEventRange(invite, t)) : null,
              invite.location ? h('div', null, `${t('calLocation')}: ${invite.location}`) : null,
              invite.organizerEmail
                ? h('div', null, `${t('calOrganizer')}: ${invite.organizerName ? `${invite.organizerName} <${invite.organizerEmail}>` : invite.organizerEmail}`)
                : null,
              attendees.length > 0 ? h('div', null, `${t('calAttendees')}: ${attendees.length}`) : null,
              isCancel ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary)', fontWeight: 500 } }, t('calInviteCancelledNotice')) : null,
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              !isCancel && !isReply
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn-primary',
                        style: { ...styles.btnSmall, border: 'none' },
                        disabled: Boolean(busyId),
                        onClick: () => handleRsvp(invite, 'accepted'),
                      },
                      h(SvgIcon, { name: 'check', size: 12 }),
                      t('calInviteAccept'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: styles.btnSmall,
                        disabled: Boolean(busyId),
                        onClick: () => handleRsvp(invite, 'tentative'),
                      },
                      t('calInviteTentative'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: styles.dangerBtn,
                        disabled: Boolean(busyId),
                        onClick: () => handleRsvp(invite, 'declined'),
                      },
                      t('calInviteDecline'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: styles.btnSmall,
                        disabled: Boolean(busyId),
                        onClick: () => handleImport(invite),
                      },
                      t('calInviteImportOnly'),
                    ),
                  )
                : null,
              invite.meetingUrl
                ? h(
                    'a',
                    {
                      href: invite.meetingUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      className: 'dm-btn',
                      style: { ...styles.btnSmall, textDecoration: 'none' },
                    },
                    h(SvgIcon, { name: 'video', size: 12 }),
                    t('calJoinMeeting'),
                  )
                : null,
              invite.linkedEventId && mailActions && typeof mailActions.openCalendarEvent === 'function'
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn',
                      style: styles.btnSmall,
                      onClick: () => mailActions.openCalendarEvent(invite.linkedEventId),
                    },
                    h(SvgIcon, { name: 'calendar', size: 12 }),
                    t('calInviteViewInCal'),
                  )
                : null,
            ),
            feedback ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-state-success-primary)' } }, feedback) : null,
            errText ? h('div', { style: { ...styles.error, margin: 0 } }, errText) : null,
          )
        }),
      )
    }

    function MessageDetail({
      t,
      message,
      accountAddress,
      accountId = '',
      actions,
      agentChat,
      folderRole = '',
      agentStorageKey = 'agentSideInbox',
      onAgentSend,
      agentBusy,
    }) {
      const mailActions = React.useContext(MailActionsContext)
      const hasHtml = Boolean(message && message.html && String(message.html).trim())
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const [agentStatus, setAgentStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const [cardAnchor, setCardAnchor] = React.useState(null)
      const [bodyView, setBodyView] = React.useState(() => {
        try {
          return localStorage.getItem('dsh-mail:bodyView') === 'text' ? 'text' : 'html'
        } catch {
          return 'html'
        }
      })
      React.useEffect(() => {
        setCardAnchor(null)
      }, [message && message.id])
      const switchBodyView = (next) => {
        setBodyView(next)
        try {
          localStorage.setItem('dsh-mail:bodyView', next)
        } catch {
          // 存不下也不影响本次切换
        }
      }
      const openContactCard = (rawAddress, event) => {
        const email = extractEmail(rawAddress)
        if (!email && !rawAddress) return
        const rect = event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
          ? event.currentTarget.getBoundingClientRect()
          : { left: 100, bottom: 100 }
        setCardAnchor({ rawAddress, rect })
      }
      if (!message) {
        return h(
          'div',
          { style: styles.reading, 'aria-label': t('selectMessage') },
          h(Empty, { title: t('selectMessage'), hint: t('selectMessageHint') }),
          h(
            'div',
            { className: 'dm-card', style: styles.card },
            h(
              'p',
              { style: { ...styles.sectionTitle, display: 'inline-flex', alignItems: 'center', gap: 6 } },
              h(SvgIcon, { name: 'sparkles', size: 15 }),
              t('aiPanel'),
            ),
            h('p', { style: styles.muted }, t('aiPanelHint')),
          ),
        )
      }
      const actionIconFor = (key) => {
        if (key === 'reply' || key === 'replyAll') return 'reply'
        if (key === 'forward' || key === 'send') return 'send'
        if (key === 'delete' || key === 'deletePermanent') return 'trash'
        if (key === 'toCalendar') return 'calendar'
        return null
      }
      const toList = String(message.toAddr || '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
      const readingNode = h(
        'div',
        { style: styles.readingScroll, 'data-mail-scroll': 'true' },
        h(
          'div',
          {
            className: 'dm-card',
            style: { ...styles.card, padding: '14px 16px', marginBottom: 14, display: 'flex', flexDirection: 'column', gap: 10 },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'flex-start', gap: 10, justifyContent: 'space-between', flexWrap: 'wrap' } },
            h('h2', { style: { ...styles.msgSubject, margin: 0, flex: '1 1 200px' } }, message.subject || t('noSubject')),
            hasHtml || agentChat
              ? h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 'none' } },
                  hasHtml
                    ? h(
                        'div',
                        { className: 'dm-segmented', role: 'tablist', 'aria-label': t('bodyViewHtml') },
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'tab',
                            className: 'dm-seg-btn',
                            'aria-selected': bodyView === 'html',
                            onClick: () => switchBodyView('html'),
                          },
                          t('bodyViewHtml'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            role: 'tab',
                            className: 'dm-seg-btn',
                            'aria-selected': bodyView === 'text',
                            onClick: () => switchBodyView('text'),
                          },
                          t('bodyViewText'),
                        ),
                      )
                    : null,
                  agentChat
                    ? h(AgentPaneToggleButton, {
                        t,
                        open: agentOpen,
                        onToggle: toggleAgentOpen,
                        active: agentStatus.hasSession || agentStatus.hasContent,
                        running: agentStatus.running,
                      })
                    : null,
                )
              : null,
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                className: 'dm-contact-card-trigger',
                'data-sender-card-trigger': 'true',
                onClick: (event) => openContactCard(message.fromAddr || '', event),
                title: message.fromAddr || '?',
                style: { flex: '0 1 auto', minWidth: 0, maxWidth: '100%' },
              },
              h(AvatarBadge, { label: message.fromAddr || '?', size: 32 }),
              h(
                'div',
                { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                h(
                  'span',
                  {
                    style: {
                      fontSize: 13,
                      fontWeight: 500,
                      color: 'var(--dsw-alias-label-primary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  message.fromAddr || '?',
                ),
                h('span', { style: { ...styles.muted, margin: 0 } }, message.date || '?'),
              ),
            ),
            h('span', { style: styles.spacer }),
            h(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
              (actions || []).map((action) => {
                const icon = actionIconFor(action.key)
                const isDanger = action.key === 'delete' || action.key === 'deletePermanent'
                return h(
                  'button',
                  {
                    key: action.key,
                    type: 'button',
                    className: 'dm-btn',
                    style: isDanger ? styles.dangerBtn : styles.btnSmall,
                    onClick: action.onClick,
                  },
                  icon ? h(SvgIcon, { name: icon, size: 12 }) : null,
                  action.label,
                )
              }),
              message && message.id
                ? h(
                    'button',
                    {
                      key: 'toCalendar',
                      type: 'button',
                      className: 'dm-btn',
                      'data-mail-to-calendar': 'true',
                      style: styles.btnSmall,
                      onClick: () => {
                        if (mailActions && typeof mailActions.createEventFromMessage === 'function') {
                          mailActions.createEventFromMessage(message)
                        }
                      },
                    },
                    h(SvgIcon, { name: 'calendar', size: 12 }),
                    t('calConvertFromEmail'),
                  )
                : null,
            ),
          ),
          toList.length > 0
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } },
                h('span', null, `${t('to')}:`),
                toList.slice(0, 6).map((addr, idx) =>
                  h(
                    'button',
                    {
                      key: `${addr}-${idx}`,
                      type: 'button',
                      className: 'dm-contact-card-trigger',
                      style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', padding: '1px 5px', margin: 0 },
                      onClick: (event) => openContactCard(addr, event),
                    },
                    addr,
                  ),
                ),
              )
            : null,
        ),
        h(MeetingInviteCard, { t, message }),
        hasHtml && bodyView === 'html'
          ? h(MessageHtml, { t, html: message.html, messageId: message.id })
          : h(ThreadBubbles, { t, message, accountAddress }),
        cardAnchor
          ? h(ContactCardPopover, {
              t,
              rawAddress: cardAnchor.rawAddress,
              accountAddress,
              accountId: accountId || message.accountId || '',
              anchorRect: cardAnchor.rect,
              onClose: () => setCardAnchor(null),
            })
          : null,
      )
      if (!agentChat) {
        return h('div', { style: styles.detailShell }, readingNode)
      }
      return h(
        'div',
        { style: styles.detailShell },
        h(AgentSplitPane, {
          t,
          open: agentOpen,
          storageKey: agentStorageKey || 'agentSideInbox',
          main: readingNode,
          agent: h(AgentMailComposer, {
            t,
            message,
            folderRole,
            accountId,
            onSend: onAgentSend,
            sending: agentBusy,
            layout: 'side',
            onCollapse: () => setAgentOpen(false),
            onStatusChange: setAgentStatus,
          }),
        }),
      )
    }
    function InboxView({ t, status, onRefresh, onAdjustUnread, onSyncUnread, syncTick = 0, accountId, onSelectAccount }) {
      const accounts = (status && status.accounts) || []
      const bodyRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const [layout, setLayout] = React.useState(() => ({
        rail: storedWidth('rail', RAIL_SPEC),
        list: storedWidth('list', LIST_SPEC),
      }))
      const [dragging, setDragging] = React.useState(null)
      const [hovered, setHovered] = React.useState(null)
      const [messages, setMessages] = React.useState([])
      const [filterMode, setFilterMode] = React.useState('all')
      const [listLimit, setListLimit] = React.useState(100)
      const [totalCount, setTotalCount] = React.useState(null)
      const [dbUnreadCount, setDbUnreadCount] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState(null)
      const [detail, setDetail] = React.useState(null)
      const [syncing, setSyncing] = React.useState(false)
      const [compose, setCompose] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const [markingAllRead, setMarkingAllRead] = React.useState(false)
      const selection = useSelection()

      React.useEffect(() => {
        setListLimit(100)
        setTotalCount(null)
        setDbUnreadCount(null)
      }, [accountId])

      const firstSelectedMsg = selection.count > 0 ? messages.find((item) => item.id === selection.selected[0]) : null
      const folders = useAccountFolders(accountId, accounts, (firstSelectedMsg && firstSelectedMsg.accountId) || '')

      const bulkMark = async (seen) => {
        if (selection.count === 0 || bulkBusy) return
        const pickedIds = [...selection.selected]
        const pickedSet = new Set(pickedIds)
        const delta = messages.reduce((acc, item) => {
          if (!pickedSet.has(item.id)) return acc
          if (seen && item.seen === false) return acc - 1
          if (!seen && item.seen !== false) return acc + 1
          return acc
        }, 0)
        setBulkBusy(true)
        if (delta !== 0) {
          setMessages((prev) => prev.map((item) => (pickedSet.has(item.id) ? { ...item, seen } : item)))
          if (detail && pickedSet.has(detail.id)) setDetail((prev) => (prev ? { ...prev, seen } : prev))
          setDbUnreadCount((prev) => (typeof prev === 'number' ? Math.max(0, prev + delta) : prev))
          if (onAdjustUnread) onAdjustUnread(delta, accountId)
        }
        try {
          await call('/messages/seen', { ids: pickedIds, seen })
          selection.clear()
          await loadMessages()
          if (onRefresh) await onRefresh()
        } catch (error) {
          setNote(error.message)
          if (delta !== 0) {
            await loadMessages()
            if (onRefresh) void onRefresh()
          }
        } finally {
          setBulkBusy(false)
        }
      }

      const bulkMove = async (folder) => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          await call('/messages/move', { ids: selection.selected, folder })
          selection.clear()
          await loadMessages()
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const moveToolbar = useMoveToolbar({
        t,
        folders,
        busy: bulkBusy || selection.count === 0,
        selectionCount: selection.count,
        onMove: bulkMove,
      })

      const bulkDelete = async () => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const id of [...selection.selected]) {
            try {
              await call('/messages/delete', { id })
            } catch {
              // 单封失败继续处理其余
            }
          }
          selection.clear()
          await loadMessages()
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const openCompose = (mode) => {
        if (detail) setCompose(buildCompose(mode, detail, t))
      }

      const hostActions = React.useContext(HostActionsContext)
      const [agentBusy, setAgentBusy] = React.useState(false)

      /** 把当前邮件交给 Agent（优先内联对话，无需跳离收件箱）：自定义提问可选，默认按「分析这封邮件」处理。 */
      const startAgent = async (custom, options) => {
        if (!detail || agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const triageToolHint =
            status && status.toolMode === 'full' ? 'mail_triage_context' : 'mail_call({ action: "triage_context", params: { messageId } })'
          const base = [
            `请基于这封邮件帮我处理（messageId: ${detail.id}，主题：${detail.subject || '(无主题)'}，发件人：${detail.fromAddr || '未知'}）。`,
            '',
            `先调用 ${triageToolHint} 拉取上下文（同线程、相关邮件、历史总结、附件），再按下面的要求处理。`,
          ].join('\n')
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const prompt = isFollowUp ? custom : custom ? `${base}\n\n我的要求：${custom}` : base
          const email = extractEmail(detail.fromAddr)
          const targetAccountId = detail.accountId || accountId || (accounts[0] && accounts[0].id) || ''
          const title = email || detail.fromAddr || detail.subject || '邮件会话'
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          const result = await send({
            prompt,
            email,
            title,
            messageId: isFollowUp ? '' : detail.id,
            contextKey: detail.id,
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: targetAccountId,
            model: options && options.model ? options.model : null,
          })
          if (!result.ok) {
            const fallback = await hostActions.fallbackToDraft(prompt, result.error)
            setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
          }
          return result
        } finally {
          setAgentBusy(false)
        }
      }

      const loadMessages = React.useCallback(
        async (overrideLimit) => {
          try {
            // 必须限定文件夹：不带 folder 会把这个账号所有邮件（含已发送）都列出来
            const effectiveLimit =
              filterMode === 'unread'
                ? 200
                : typeof overrideLimit === 'number' && overrideLimit > 0
                  ? overrideLimit
                  : listLimit
            const params = { folder: 'INBOX', limit: effectiveLimit }
            if (filterMode === 'unread') params.unreadOnly = true
            if (accountId) params.accountId = accountId
            const value = await call('/messages', params)
            setMessages(value && value.messages ? value.messages : [])
            if (filterMode === 'all' && value && typeof value.total === 'number') {
              setTotalCount(value.total)
            }
            if (value && typeof value.unread === 'number') {
              setDbUnreadCount(value.unread)
              if (onSyncUnread) onSyncUnread(value.unread, accountId)
            }
          } catch (error) {
            // 同步或瞬时超时期间保留当前已加载列表，绝不清空导致邮件暂时消失
            if (error && error.message) setNote(error.message)
          }
        },
        [accountId, filterMode, listLimit, onSyncUnread],
      )

      React.useEffect(() => {
        void loadMessages()
      }, [loadMessages, syncTick])

      const markAllRead = async () => {
        if (markingAllRead) return
        setMarkingAllRead(true)
        setMessages((prev) => prev.map((item) => (item.seen === false ? { ...item, seen: true } : item)))
        setDetail((prev) => (prev && prev.seen === false ? { ...prev, seen: true } : prev))
        setDbUnreadCount(0)
        if (onSyncUnread) onSyncUnread(0, accountId)
        try {
          const params = { folder: 'INBOX' }
          if (accountId) params.accountId = accountId
          await call('/messages/mark-all-read', params)
          selection.clear()
          await loadMessages()
          if (onRefresh) await onRefresh()
        } catch (error) {
          setNote(error.message)
          await loadMessages()
          if (onRefresh) void onRefresh()
        } finally {
          setMarkingAllRead(false)
        }
      }

      const [loadingOlder, setLoadingOlder] = React.useState(false)
      const [pendingDelete, setPendingDelete] = React.useState(null)
      const [deleting, setDeleting] = React.useState(false)

      const doDelete = async () => {
        if (!pendingDelete || deleting) return
        setDeleting(true)
        try {
          const value = await call('/messages/delete', { id: pendingDelete.id, permanent: false })
          setPendingDelete(null)
          setSelectedId(null)
          setDetail(null)
          await loadMessages()
          if (onRefresh) void onRefresh()
          if (value && value.localOnly) setNote(t('deleteLocalOnly'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setDeleting(false)
        }
      }

      /** 收件箱加载更早邮件：优先展开本地 SQLite 已同步但超过当前页限额的邮件，再向服务器回溯。 */
      const loadOlder = async () => {
        if (loadingOlder) return
        if (filterMode === 'all' && typeof totalCount === 'number' && messages.length < totalCount && listLimit < 500) {
          const nextLimit = Math.min(500, listLimit + 100)
          setListLimit(nextLimit)
          setLoadingOlder(true)
          try {
            await loadMessages(nextLimit)
          } finally {
            setLoadingOlder(false)
          }
          return
        }
        const target = accountId || (accounts[0] && accounts[0].id)
        if (!target || messages.length === 0) return
        const oldest = messages.reduce((acc, message) => {
          const date = message.date || ''
          return date && (!acc || date < acc) ? date : acc
        }, '')
        if (!oldest) return
        setLoadingOlder(true)
        try {
          await call('/history/backfill', { accountId: target, folder: 'INBOX', before: oldest, limit: 50 })
          const nextLimit = Math.min(500, listLimit + 50)
          setListLimit(nextLimit)
          await loadMessages(nextLimit)
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setLoadingOlder(false)
        }
      }

      const selectSeqRef = React.useRef(0)

      const selectMessage = async (id) => {
        const seq = ++selectSeqRef.current
        setSelectedId(id)
        const known = messages.find((item) => item.id === id)
        reportUiState({
          messageId: id,
          accountId: (known && known.accountId) || accountId || (accounts[0] && accounts[0].id) || '',
          folder: 'INBOX',
          tab: 'inbox',
        })
        let optimisticRead = false
        if (known && known.seen === false) {
          optimisticRead = true
          setMessages((prev) => prev.map((item) => (item.id === id ? { ...item, seen: true } : item)))
          setDbUnreadCount((prev) => (typeof prev === 'number' ? Math.max(0, prev - 1) : prev))
          if (onAdjustUnread) onAdjustUnread(-1, accountId)
        }
        try {
          const value = await call('/message', { id })
          if (seq !== selectSeqRef.current) return
          setDetail(value && optimisticRead ? { ...value, seen: true } : value)
          // 打开即视为已读：本地置 1，IMAP 账户顺带通知服务器
          if (optimisticRead || (value && value.seen === false)) {
            if (!optimisticRead) {
              setMessages((prev) => prev.map((item) => (item.id === id ? { ...item, seen: true } : item)))
              setDbUnreadCount((prev) => (typeof prev === 'number' ? Math.max(0, prev - 1) : prev))
              if (onAdjustUnread) onAdjustUnread(-1, accountId)
            }
            try {
              await call('/messages/read', { id })
            } catch {
              // 标记失败不影响阅读
            } finally {
              if (onRefresh) void onRefresh()
            }
          }
        } catch {
          if (seq !== selectSeqRef.current) return
          setDetail(null)
          if (optimisticRead && onRefresh) void onRefresh()
        }
      }

      const syncNow = async () => {
        if (syncing) return
        const targets = accountId ? accounts.filter((account) => account.id === accountId) : accounts
        if (targets.length === 0) return
        setSyncing(true)
        try {
          for (const account of targets) {
            await call('/sync', { accountId: account.id, folder: 'INBOX', limit: 50 })
          }
          await loadMessages()
          if (onRefresh) void onRefresh()
        } catch {
          // 同步失败保留原列表；错误由顶栏的 Core 状态反映
        } finally {
          setSyncing(false)
        }
      }

      React.useEffect(() => {
        if (dragging === null) {
          storeWidth('rail', layout.rail)
          storeWidth('list', layout.list)
        }
      }, [layout, dragging])

      React.useEffect(() => {
        const total = bodyRef.current ? bodyRef.current.clientWidth : 0
        if (!total) return
        setLayout((prev) => {
          const rail = clampWidth('rail', prev.rail, prev.list, total)
          const list = clampWidth('list', prev.list, rail, total)
          return rail === prev.rail && list === prev.list ? prev : { rail, list }
        })
      }, [])

      const beginDrag = (which) => (event) => {
        if (typeof event.button === 'number' && event.button !== 0) return
        event.preventDefault()
        dragRef.current = {
          which,
          startX: event.clientX,
          startWidth: layout[which],
          otherWidth: which === 'rail' ? layout.list : layout.rail,
          total: bodyRef.current ? bodyRef.current.clientWidth : 0,
        }
        setDragging(which)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // 捕获失败不影响基本拖动
          }
        }
      }

      const moveDrag = (event) => {
        const session = dragRef.current
        if (!session) return
        const delta = event.clientX - session.startX
        const next = clampWidth(session.which, session.startWidth + delta, session.otherWidth, session.total)
        setLayout((prev) => (prev[session.which] === next ? prev : { ...prev, [session.which]: next }))
      }

      const endDrag = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(null)
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // 同上
          }
        }
      }

      const nudge = (which) => (event) => {
        const step = event.key === 'ArrowRight' ? 16 : event.key === 'ArrowLeft' ? -16 : 0
        if (step === 0) return
        event.preventDefault()
        setLayout((prev) => {
          const other = which === 'rail' ? prev.list : prev.rail
          const total = bodyRef.current ? bodyRef.current.clientWidth : 0
          const next = clampWidth(which, prev[which] + step, other, total)
          return next === prev[which] ? prev : { ...prev, [which]: next }
        })
      }

      const handle = (which) => {
        const active = dragging === which || (dragging === null && hovered === which)
        return h(
          'div',
          {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': t('resize'),
            'aria-valuenow': layout[which],
            tabIndex: 0,
            title: t('resizeHint'),
            style: styles.handle,
            onPointerDown: beginDrag(which),
            onPointerMove: moveDrag,
            onPointerUp: endDrag,
            onPointerCancel: endDrag,
            onPointerEnter: () => setHovered(which),
            onPointerLeave: () => setHovered(null),
            onDoubleClick: () => setLayout((prev) => ({ ...prev, [which]: which === 'rail' ? RAIL_DEFAULT : LIST_DEFAULT })),
            onKeyDown: nudge(which),
          },
          h('div', { style: styles.handleLine(active) }),
        )
      }

      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onNav = (event) => {
          const delta = event && event.detail && event.detail.delta
          if (!delta || messages.length === 0) return
          const idx = messages.findIndex((m) => m.id === selectedId)
          const nextIdx = idx < 0 ? (delta > 0 ? 0 : messages.length - 1) : Math.max(0, Math.min(messages.length - 1, idx + delta))
          const target = messages[nextIdx]
          if (target && target.id !== selectedId) void selectMessage(target.id)
        }
        window.addEventListener('dsh-mail:nav', onNav)
        return () => window.removeEventListener('dsh-mail:nav', onNav)
      }, [messages, selectedId])

      return h(
        'div',
        {
          ref: bodyRef,
          style: { display: 'flex', flex: 1, minHeight: 0, userSelect: dragging ? 'none' : undefined },
        },
        h(
          'section',
          { style: { ...styles.list, width: layout.list }, 'aria-label': t('messages') },
          h(MessageList, {
            t,
            messages,
            selectedId,
            onSelect: selectMessage,
            onSync: syncNow,
            syncing,
            onLoadOlder: loadOlder,
            loadingOlder,
            notice: note,
            selection,
            filterMode,
            onFilterModeChange: setFilterMode,
            totalCount,
            totalUnread: dbUnreadCount,
            onMarkAllRead: markAllRead,
            markingAllRead,
            overrideBar: moveToolbar.moveBar,
            actions: [
              h(
                'button',
                {
                  key: 'read',
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  disabled: bulkBusy || selection.count === 0,
                  onClick: () => bulkMark(true),
                },
                t('markRead'),
              ),
              h(
                'button',
                {
                  key: 'unread',
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  disabled: bulkBusy || selection.count === 0,
                  onClick: () => bulkMark(false),
                },
                t('markUnread'),
              ),
              moveToolbar.moveButton,
              h(
                'button',
                {
                  key: 'delete',
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.dangerBtn,
                  disabled: bulkBusy || selection.count === 0,
                  onClick: bulkDelete,
                },
                t('deleteMail'),
              ),
            ],
          }),
        ),
        handle('list'),
        h(MessageDetail, {
          t,
          message: detail,
          accountAddress: (accountId ? accounts.find((account) => account.id === accountId) : accounts[0] || {})
            .address || '',
          accountId: (detail && detail.accountId) || accountId || (accounts[0] && accounts[0].id) || '',
          actions: detail
            ? [
                { key: 'reply', label: t('reply'), onClick: () => openCompose('reply') },
                { key: 'replyAll', label: t('replyAll'), onClick: () => openCompose('replyAll') },
                { key: 'forward', label: t('forward'), onClick: () => openCompose('forward') },
                { key: 'delete', label: t('deleteMail'), onClick: () => setPendingDelete(detail) },
              ]
            : [],
          agentChat: true,
          onAgentSend: startAgent,
          agentBusy,
        }),
        compose
          ? h(ComposeModal, {
              t,
              initial: compose,
              accountId: accounts.length > 0 ? accounts[0].id : undefined,
              onSubmitted: () => {
                setCompose(null)
                if (onRefresh) onRefresh()
              },
              onClose: () => setCompose(null),
            })
          : null,
        pendingDelete
          ? h(ConfirmDialog, {
              t,
              title: t('confirmDeleteTitle'),
              body: `${pendingDelete.subject || t('noSubject')} · ${t('confirmDeleteToTrash')}`,
              confirmLabel: t('deleteConfirm'),
              busy: deleting,
              onCancel: () => setPendingDelete(null),
              onConfirm: doDelete,
            })
          : null,
      )
    }

    // ---- 待跟进 / 草稿箱 / 审批中心 / 知识库 --------------------------------
    /**
     * 在 apply(ctx) 闭包中构造宿主动作集（不在模块级缓存 ctx，遵循 DSH Slots 隔离与 HMR 规范）。
     * 附件上传优先走 DSH 0.2.3 的 ctx.fileUpload.upload，并回退到文档相对路径 api/session/uploadFileBinary。
     */
    function createHostActions(ctx, badgeStore, mailDockStore) {
      let nativeReady = false
      const nativeReadyListeners = new Set()
      const markNativeReady = (next) => {
        const flag = Boolean(next)
        if (flag === nativeReady) return
        nativeReady = flag
        for (const fn of [...nativeReadyListeners]) {
          try {
            fn()
          } catch {
            // ignore
          }
        }
      }
      const subscribeNativeReady = (listener) => {
        if (typeof listener !== 'function') return () => {}
        nativeReadyListeners.add(listener)
        return () => nativeReadyListeners.delete(listener)
      }

      const getService = (key) => {
        if (!ctx) return undefined
        try {
          return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]
        } catch {
          return undefined
        }
      }
      // 必须先走 ctx.get('remote.models') / ctx.get('remote.session')：
      // 直接在 Cordis 代理对象上读 remote.session 会触发 "cannot get property 'remote.session' without inject"。
      const getRemoteModels = () => {
        const direct = getService('remote.models')
        if (direct) return direct
        try {
          const remote = getService('remote')
          return (remote && remote.models) || null
        } catch {
          return null
        }
      }
      const getRemoteSession = () => {
        const direct = getService('remote.session')
        if (direct) return direct
        try {
          const remote = getService('remote')
          return (remote && remote.session) || null
        } catch {
          return null
        }
      }

      const catalogReadyListeners = new Set()
      const notifyModelCatalogReady = () => {
        for (const fn of [...catalogReadyListeners]) {
          try {
            fn()
          } catch {
            // ignore
          }
        }
      }

      const getModelFace = (binding) => {
        const projections = binding && binding.session && binding.session.projections
        if (projections && typeof projections.faceOf === 'function') {
          try {
            return projections.faceOf('modelSelection') || null
          } catch {
            return null
          }
        }
        return null
      }

      const readProjectedModel = (binding) => {
        const face = getModelFace(binding)
        if (!face || typeof face.getSnapshot !== 'function') return null
        try {
          const snap = face.getSnapshot()
          return normalizeModelSelection((snap && (snap.next || snap.selected || snap)) || null)
        } catch {
          return null
        }
      }

      async function loadModelCatalog() {
        const remoteModels = getRemoteModels()
        const remoteSession = getRemoteSession()
        // DSH >= 0.2.3-alpha.4 使用 remote.models.catalog()；旧版 0.2.3-alpha.2/3 回退 remote.session.modelCatalog()
        const invoke =
          remoteModels && typeof remoteModels.catalog === 'function'
            ? () => remoteModels.catalog()
            : remoteSession && typeof remoteSession.modelCatalog === 'function'
              ? () => remoteSession.modelCatalog()
              : null
        if (!invoke) {
          return { ok: false, unavailable: true, error: 'model catalog unavailable' }
        }
        try {
          const res = await invoke()
          if (res && typeof res === 'object' && 'ok' in res) {
            if (!res.ok) {
              const err = res.error
              return { ok: false, error: (err && (err.message || err.code)) || String(err || 'modelCatalog failed') }
            }
            return { ok: true, catalog: res.value || null }
          }
          return { ok: true, catalog: res || null }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      function subscribeModelCatalog(listener) {
        if (typeof listener !== 'function') return () => {}
        const offs = []
        catalogReadyListeners.add(listener)
        offs.push(() => catalogReadyListeners.delete(listener))

        const remote = getService('remote')
        if (remote && typeof remote.$on === 'function') {
          const events = [
            'llm/models-updated',
            'llm/adapters-updated',
            'settings/document-updated',
            'credentials/record-updated',
            'credentials/reference-updated',
          ]
          for (const ev of events) {
            try {
              const off = remote.$on(ev, listener)
              if (typeof off === 'function') offs.push(off)
            } catch {
              // 忽略宿主未广播的事件
            }
          }
        }
        if (ctx && typeof ctx.on === 'function') {
          try {
            const off = ctx.on('connection/reset', listener)
            if (typeof off === 'function') offs.push(off)
          } catch {
            // ignore
          }
        }
        return () => {
          while (offs.length > 0) {
            const off = offs.pop()
            try {
              off()
            } catch {
              // ignore
            }
          }
        }
      }

      async function selectSessionModel(sessionId, selection) {
        const normalized = normalizeModelSelection(selection)
        if (!sessionId || !normalized) return { ok: false, error: 'invalid model selection' }
        const remoteSession = getRemoteSession()
        if (!remoteSession || typeof remoteSession.selectModel !== 'function') {
          return { ok: false, unavailable: true, error: 'model selection unavailable' }
        }
        const payload = {
          sessionId,
          provider: normalized.provider,
          model: normalized.model,
        }
        if (normalized.reasoningEffort) payload.reasoningEffort = normalized.reasoningEffort
        try {
          const res = await remoteSession.selectModel(payload)
          if (res && typeof res === 'object' && 'ok' in res) {
            if (!res.ok) {
              const err = res.error
              return { ok: false, error: (err && (err.message || err.code)) || String(err || 'selectModel failed') }
            }
            return { ok: true, selected: (res.value && res.value.selected) || normalized }
          }
          return { ok: true, selected: (res && res.selected) || normalized }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      const isSessionAlive = (sessions, id) => {
        if (!id || !sessions) return false
        const snapshot = sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null
        if (!snapshot || !snapshot.byId) return true
        // DSH 0.2.3 会话列表首包到达前 phase 为 'pending'，此时 byId 为空对象，绝不能误判会话已销毁
        if (snapshot.phase === 'pending') return true
        return Boolean(snapshot.byId[id])
      }

      // ---- 邮件/联系人会话记忆 + 热会话留存池（切换邮件再切回 0ms 续聊）-------
      const SESSION_STORAGE_KEY = 'dsh-mail:mailSessions:v1'
      const MAX_REMEMBERED_KEYS = 100
      const MAX_WARM_SESSIONS = 6
      const rememberedSessions = new Map()
      const sentContexts = new Set()
      const warmSessions = new Map()

      const loadPersistedSessions = () => {
        try {
          if (typeof localStorage === 'undefined') return
          const raw = localStorage.getItem(SESSION_STORAGE_KEY)
          if (!raw) return
          const entries = JSON.parse(raw)
          if (Array.isArray(entries)) {
            for (const pair of entries) {
              if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' && pair[0] && pair[1]) {
                rememberedSessions.set(pair[0], pair[1])
              }
            }
          }
        } catch {
          // ignore storage errors
        }
      }
      loadPersistedSessions()

      const persistRememberedSessions = () => {
        try {
          if (typeof localStorage === 'undefined') return
          while (rememberedSessions.size > MAX_REMEMBERED_KEYS) {
            const oldestKey = rememberedSessions.keys().next().value
            if (oldestKey === undefined) break
            rememberedSessions.delete(oldestKey)
          }
          localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify([...rememberedSessions.entries()]))
        } catch {
          // ignore storage errors
        }
      }

      const setRememberedKey = (k, sid) => {
        if (!k || !sid) return
        rememberedSessions.delete(k)
        rememberedSessions.set(k, sid)
      }

      function rememberSession({ messageKey = '', email = '', accountId = '', sessionId = '', sent = false } = {}) {
        const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
        if (!sid) return
        const normEmail = extractEmail(email)
        const normAcc = typeof accountId === 'string' ? accountId.trim() : ''
        const normMsg = typeof messageKey === 'string' ? messageKey.trim() : ''
        if (normMsg) setRememberedKey(`msg:${normMsg}`, sid)
        if (normEmail) {
          if (normAcc) setRememberedKey(`sender:${normAcc}:${normEmail}`, sid)
          setRememberedKey(`sender::${normEmail}`, sid)
        }
        if (sent && normMsg) sentContexts.add(`${sid}::${normMsg}`)
        persistRememberedSessions()
      }

      function getRememberedSession({ messageKey = '', email = '', accountId = '' } = {}) {
        const sessions = getService('sessions')
        const normMsg = typeof messageKey === 'string' ? messageKey.trim() : ''
        const normEmail = extractEmail(email)
        const normAcc = typeof accountId === 'string' ? accountId.trim() : ''
        const candidates = []
        if (normMsg) candidates.push(`msg:${normMsg}`)
        if (normEmail && normAcc) candidates.push(`sender:${normAcc}:${normEmail}`)
        if (normEmail) candidates.push(`sender::${normEmail}`)
        for (const key of candidates) {
          const found = rememberedSessions.get(key)
          if (found && (!sessions || isSessionAlive(sessions, found))) {
            return found
          }
        }
        return ''
      }

      function hasSentMessageContext(sessionId, messageKey) {
        if (!sessionId || !messageKey) return false
        return sentContexts.has(`${sessionId}::${String(messageKey).trim()}`)
      }

      function getCachedSessionState(sessionId) {
        if (!sessionId) return null
        const entry = warmSessions.get(sessionId)
        return entry && entry.state ? entry.state : null
      }

      const teardownWarmEntry = (entry) => {
        if (!entry || entry.disposed) return
        entry.disposed = true
        warmSessions.delete(entry.sessionId)
        entry.subscribers.clear()
        while (entry.unsubs.length > 0) {
          const fn = entry.unsubs.pop()
          try {
            if (typeof fn === 'function') fn()
          } catch {
            // ignore
          }
        }
        entry.binding = null
        try {
          if (entry.ref && typeof entry.ref.release === 'function') entry.ref.release()
        } catch {
          // ignore
        }
      }

      const evictWarmPoolIfNeeded = () => {
        while (warmSessions.size > MAX_WARM_SESSIONS) {
          let victim = null
          for (const candidate of warmSessions.values()) {
            if (candidate.subscribers.size === 0 && !(candidate.state && candidate.state.running)) {
              if (!victim || candidate.lastUsedAt < victim.lastUsedAt) victim = candidate
            }
          }
          if (!victim) break
          teardownWarmEntry(victim)
        }
      }

      /** 按邮箱账户工作区隔离的可复用隐藏空白槽位（每工作区最多 1 个，source: 'dsh-mail-blank'，不进左侧边栏/搜索）。 */
      const blankSlots = new Map()
      const blankSlotPromises = new Map()
      const workspacePromises = new Map()

      const releaseBlankSlotKey = (slotKey) => {
        const slot = blankSlots.get(slotKey)
        blankSlots.delete(slotKey)
        if (slot && slot.ref && typeof slot.ref.release === 'function') {
          try {
            slot.ref.release()
          } catch {
            // ignore
          }
        }
      }

      const releaseAllBlankSlots = () => {
        for (const key of [...blankSlots.keys()]) {
          releaseBlankSlotKey(key)
        }
      }

      const isBlankSlotUsable = (sessions, slot) => {
        if (!slot || !slot.sessionId || !slot.ref) return false
        if (!isSessionAlive(sessions, slot.sessionId)) return false
        try {
          const listSnap = sessions.list && typeof sessions.list.getSnapshot === 'function' ? sessions.list.getSnapshot() : null
          if (listSnap && listSnap.byId && listSnap.byId[slot.sessionId] && listSnap.byId[slot.sessionId].blank === false) {
            return false
          }
        } catch {
          // ignore
        }
        try {
          const binding = slot.ref.binding
          const snap = binding && binding.session && typeof binding.session.getSnapshot === 'function' ? binding.session.getSnapshot() : null
          if (snap && (snap.blank === false || snap.promptAttempted || snap.running || snap.removed)) {
            return false
          }
        } catch {
          return false
        }
        return true
      }

      function dispose() {
        releaseAllBlankSlots()
        if (mailDockStore && typeof mailDockStore.clear === 'function') mailDockStore.clear()
        for (const entry of [...warmSessions.values()]) {
          teardownWarmEntry(entry)
        }
      }

      async function lookupContactSession(email, accountId = '') {
        if (!email) return ''
        const sessions = getService('sessions')
        if (!sessions) return ''
        try {
          const bound = (await call('/sessions/lookup', { email, accountId })).sessionId || ''
          return isSessionAlive(sessions, bound) ? bound : ''
        } catch {
          return ''
        }
      }

      const isWorkspaceAlive = (workspaces, id) => {
        if (!id) return false
        if (!workspaces || !workspaces.list || typeof workspaces.list.getSnapshot !== 'function') return true
        try {
          const snap = workspaces.list.getSnapshot()
          if (!snap || snap.phase !== 'ready' || !Array.isArray(snap.items)) return true
          return snap.items.some((item) => item && (item.workspaceId === id || item.id === id))
        } catch {
          return true
        }
      }

      /** 为指定邮箱账户确保独立 DSH 工作区（位于邮件工作区根目录下的 <email> 子目录，默认名称为邮箱地址）。 */
      async function ensureMailWorkspace(accountId = '') {
        const normAccountId = typeof accountId === 'string' ? accountId.trim() : ''
        const inflightKey = normAccountId || '__root__'
        if (workspacePromises.has(inflightKey)) {
          return workspacePromises.get(inflightKey)
        }
        const task = (async () => {
          const workspaces = getService('workspaces')
          let workspaceId = ''
          let workspacePath = ''
          let workspaceTitle = ''
          try {
            const config = await call('/config/workspace', normAccountId ? { accountId: normAccountId } : {})
            workspaceId = (config && config.workspaceId) || ''
            workspacePath = (config && config.path) || ''
            workspaceTitle = (config && (config.title || config.address)) || ''
          } catch {
            workspaceId = ''
          }
          if (workspaceId && !isWorkspaceAlive(workspaces, workspaceId)) {
            workspaceId = ''
          }
          if (!workspaceId && workspaces && typeof workspaces.create === 'function' && workspacePath) {
            try {
              const created = await workspaces.create({ path: workspacePath })
              workspaceId = created ? created.workspaceId || created.id || '' : ''
              if (workspaceId) {
                if (workspaceTitle && typeof workspaces.rename === 'function' && created.title !== workspaceTitle) {
                  try {
                    await workspaces.rename(workspaceId, workspaceTitle)
                  } catch {
                    // 重命名失败不影响使用工作区
                  }
                }
                try {
                  await call(
                    '/config/workspace/set',
                    normAccountId ? { accountId: normAccountId, workspaceId } : { workspaceId },
                  )
                } catch {
                  // 写不回去不影响本次使用
                }
              }
            } catch {
              // 工作区建不了就退回默认会话
            }
          }
          return workspaceId
        })()
        workspacePromises.set(inflightKey, task)
        try {
          return await task
        } finally {
          if (workspacePromises.get(inflightKey) === task) workspacePromises.delete(inflightKey)
        }
      }

      async function dispatchPromptToSession({
        sessions,
        fileUpload,
        sessionId,
        prompt,
        messageId = '',
        title = '',
        rename = false,
        model = null,
      }) {
        const runWithRef = async (reference) => {
          const binding = reference && (reference.binding || (reference.ready ? await reference.ready : null))
          if (!binding || !binding.session) return
          if (rename && title && typeof binding.session.rename === 'function') {
            try {
              await binding.session.rename(title)
            } catch {
              // 重命名失败不影响使用
            }
          }
          const desiredModel = normalizeModelSelection(model)
          if (desiredModel) {
            const current = readProjectedModel(binding)
            if (!current || !sameModelSelection(current, desiredModel)) {
              try {
                await selectSessionModel(sessionId, desiredModel)
              } catch {
                // 切换模型失败时仍继续发送消息，由宿主默认模型兜底
              }
            }
          }
          if (!prompt) return
          const parts = [{ type: 'text', text: prompt }]
          if (messageId) {
            try {
              const all = (await call('/attachments', { messageId })).attachments || []
              const downloaded = all.filter((attachment) => attachment.fetchedAt && attachment.id).slice(0, 5)
              for (const attachment of downloaded) {
                try {
                  const bytes = await fetch(`${API}/attachments/raw?id=${encodeURIComponent(attachment.id)}`)
                  if (!bytes.ok) continue
                  const blob = await bytes.blob()
                  if (!blob.size || blob.size > 25 * 1024 * 1024) continue
                  let receiptId = ''
                  if (fileUpload && typeof fileUpload.upload === 'function') {
                    const res = await fileUpload.upload(sessionId, blob, attachment.filename || 'attachment')
                    receiptId = res && res.ok && res.value ? res.value.receiptId || '' : ''
                  } else {
                    const uploadUrl = `api/session/uploadFileBinary?sessionId=${encodeURIComponent(
                      sessionId,
                    )}&name=${encodeURIComponent(attachment.filename || 'attachment')}`
                    const uploaded = await fetch(uploadUrl, {
                      method: 'POST',
                      headers: { 'content-type': 'application/octet-stream' },
                      body: blob,
                    })
                    const json = await uploaded.json().catch(() => null)
                    receiptId = json && json.ok && json.value ? json.value.receiptId : ''
                  }
                  if (receiptId) parts.push({ type: 'file', receiptId })
                } catch {
                  // 单个附件失败不影响其余
                }
              }
            } catch {
              // 取附件列表失败就只发文字
            }
          }
          await binding.session.prompt(parts, 'queue')
        }

        if (typeof sessions.using === 'function') {
          await sessions.using(sessionId, { source: 'controllerOperation' }, runWithRef)
          return
        }
        if (typeof sessions.retain === 'function') {
          const ref = sessions.retain(sessionId, { source: 'controllerOperation', connection: true })
          try {
            await runWithRef(ref)
          } finally {
            if (ref && typeof ref.release === 'function') ref.release()
          }
        }
      }

      async function resolveOrCreateSession({
        prompt,
        email = '',
        title = '',
        messageId = '',
        contextKey = '',
        sessionId: explicitSessionId = '',
        accountId = '',
        model = null,
      }) {
        const sessions = getService('sessions')
        if (!sessions) return { ok: false, error: 'session services unavailable' }
        const fileUpload = getService('fileUpload')
        const effectiveKey = contextKey || messageId
        try {
          // 0) 调用方已持有当前邮件的存活会话 → 直接复用
          if (explicitSessionId && isSessionAlive(sessions, explicitSessionId)) {
            rememberSession({ messageKey: effectiveKey, email, accountId, sessionId: explicitSessionId, sent: Boolean(prompt) })
            if (prompt) {
              await dispatchPromptToSession({
                sessions,
                fileUpload,
                sessionId: explicitSessionId,
                prompt,
                messageId,
                title,
                rename: false,
                model,
              })
            }
            return { ok: true, sessionId: explicitSessionId, reused: true }
          }

          // 1) 同一联系人已绑定的会话 → 直接复用，同时把本次 prompt 与附件派发进该会话
          if (email) {
            try {
              const bound = (await call('/sessions/lookup', { email, accountId })).sessionId || ''
              if (isSessionAlive(sessions, bound)) {
                rememberSession({ messageKey: effectiveKey, email, accountId, sessionId: bound, sent: Boolean(prompt) })
                if (prompt) {
                  await dispatchPromptToSession({ sessions, fileUpload, sessionId: bound, prompt, messageId, title, rename: false, model })
                }
                return { ok: true, sessionId: bound, reused: true }
              }
            } catch {
              // 查不到就继续新建
            }
          }

          // 2) 确保当前邮箱账户对应的独立 DSH 工作区存在
          const workspaceId = await ensureMailWorkspace(accountId)

          // 3) 建会话后立即落库并记入本地记忆（不等 prompt 返回），确保切换邮件也能立即可见并续聊
          const sessionId = await sessions.create(workspaceId ? { workspaceId } : {})
          rememberSession({ messageKey: effectiveKey, email, accountId, sessionId, sent: Boolean(prompt) })
          if (email && accountId) {
            try {
              await call('/sessions/bind', { accountId, email, sessionId, workspaceId, title })
            } catch {
              // 绑定失败仍有本地记忆兜底，不影响本次
            }
          }

          await dispatchPromptToSession({ sessions, fileUpload, sessionId, prompt, messageId, title, rename: true, model })
          return { ok: true, sessionId, reused: false }
        } catch (error) {
          return { ok: false, error }
        }
      }

      async function openAgentSession({
        prompt,
        email = '',
        title = '',
        messageId = '',
        contextKey = '',
        sessionId = '',
        accountId = '',
        model = null,
      }) {
        const sessions = getService('sessions')
        const uiWorkspace = getService('uiWorkspace')
        if (!sessions || !uiWorkspace) return { ok: false, error: 'session services unavailable' }
        const res = await resolveOrCreateSession({ prompt, email, title, messageId, contextKey, sessionId, accountId, model })
        if (!res.ok) return res
        uiWorkspace.openSession(res.sessionId)
        return { ok: true, sessionId: res.sessionId, reused: res.reused }
      }

      async function sendInlineAgentMessage({
        prompt,
        email = '',
        title = '',
        messageId = '',
        contextKey = '',
        sessionId = '',
        accountId = '',
        model = null,
      }) {
        const sessions = getService('sessions')
        if (!sessions) return { ok: false, error: 'session services unavailable' }
        const res = await resolveOrCreateSession({ prompt, email, title, messageId, contextKey, sessionId, accountId, model })
        if (!res.ok) return res
        // 若宿主不支持 sessions.retain（旧版 DSH），降级为跳转到完整会话，避免用户看不到回复
        if (typeof sessions.retain !== 'function') {
          const uiWorkspace = getService('uiWorkspace')
          if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
            uiWorkspace.openSession(res.sessionId)
          }
        }
        return { ok: true, sessionId: res.sessionId, reused: res.reused }
      }

      function retainSession(sessionId, onUpdate, options = {}) {
        const sessions = getService('sessions')
        if (!sessionId || !sessions || typeof sessions.retain !== 'function') {
          return { ref: null, release() {}, stop() {} }
        }
        const keepWarm = Boolean(options && options.keepWarm)

        let entry = warmSessions.get(sessionId)
        if (!entry || entry.disposed) {
          const ref = sessions.retain(sessionId, { source: 'dsh-mail-inline', connection: true, facets: { conversation: true } })
          entry = {
            sessionId,
            ref,
            binding: null,
            state: null,
            subscribers: new Set(),
            unsubs: [],
            disposed: false,
            lastUsedAt: Date.now(),
          }
          warmSessions.set(sessionId, entry)

          const push = () => {
            if (entry.disposed || !entry.binding) return
            const eventWindow =
              entry.binding.eventSource && typeof entry.binding.eventSource.getSnapshot === 'function'
                ? entry.binding.eventSource.getSnapshot()
                : null
            const sessionSnap =
              entry.binding.session && typeof entry.binding.session.getSnapshot === 'function'
                ? entry.binding.session.getSnapshot()
                : null
            const nextState = extractInlineSessionState(eventWindow, sessionSnap)
            nextState.currentModel = readProjectedModel(entry.binding)
            entry.state = nextState
            entry.lastUsedAt = Date.now()
            for (const sub of [...entry.subscribers]) {
              try {
                sub(nextState)
              } catch {
                // ignore subscriber errors
              }
            }
          }

          const attach = (binding) => {
            if (entry.disposed || !binding) return
            entry.binding = binding
            push()
            if (binding.eventSource && typeof binding.eventSource.subscribe === 'function') {
              entry.unsubs.push(binding.eventSource.subscribe(push))
            }
            if (binding.session && typeof binding.session.subscribe === 'function') {
              entry.unsubs.push(binding.session.subscribe(push))
            }
            const modelFace = getModelFace(binding)
            if (modelFace && typeof modelFace.subscribe === 'function') {
              entry.unsubs.push(modelFace.subscribe(push))
            }
          }

          if (ref && ref.binding) {
            attach(ref.binding)
          }
          if (ref && ref.ready && typeof ref.ready.then === 'function') {
            ref.ready
              .then((binding) => {
                if (!entry.binding && binding) attach(binding)
                else push()
              })
              .catch((error) => {
                if (entry.disposed) return
                const errState = {
                  items: [],
                  liveText: '',
                  activeTools: [],
                  running: false,
                  openState: 'error',
                  promptError: error && error.message ? error.message : String(error || ''),
                  currentModel: null,
                }
                entry.state = errState
                for (const sub of [...entry.subscribers]) {
                  try {
                    sub(errState)
                  } catch {
                    // ignore
                  }
                }
              })
          }
          evictWarmPoolIfNeeded()
        } else {
          entry.lastUsedAt = Date.now()
        }

        if (typeof onUpdate === 'function') {
          entry.subscribers.add(onUpdate)
          if (entry.state) {
            try {
              onUpdate(entry.state)
            } catch {
              // ignore
            }
          }
        }

        let released = false
        return {
          ref: entry.ref,
          release(releaseOpts) {
            if (released) return
            released = true
            if (typeof onUpdate === 'function') entry.subscribers.delete(onUpdate)
            entry.lastUsedAt = Date.now()
            const force = Boolean(releaseOpts && releaseOpts.force)
            if ((!keepWarm || force) && entry.subscribers.size === 0) {
              teardownWarmEntry(entry)
            } else {
              evictWarmPoolIfNeeded()
            }
          },
          stop() {
            try {
              if (entry.binding && entry.binding.session && typeof entry.binding.session.stop === 'function') {
                void entry.binding.session.stop()
              }
            } catch {
              // ignore
            }
          },
        }
      }

      /** 为原生 SessionProvider 获取热引用，期间阻止 LRU 淘汰该会话。 */
      function acquireNativeSession(sessionId) {
        if (!sessionId) return null
        const noop = () => {}
        const handle = retainSession(sessionId, noop, { keepWarm: true })
        if (!handle || !handle.ref) return null
        return handle
      }

      /** 获取或复用当前邮箱账户工作区的单一隐藏空白会话槽位（source: 'dsh-mail-blank'，不污染侧边栏）。 */
      async function acquireBlankSession(options = null) {
        const sessions = getService('sessions')
        if (!sessions || typeof sessions.create !== 'function' || typeof sessions.retain !== 'function') return null
        // 兼容旧签名 acquireBlankSession(defaultModel) 与新签名 acquireBlankSession({ accountId, defaultModel })
        const opts =
          options && typeof options === 'object' && ('accountId' in options || 'defaultModel' in options)
            ? options
            : { accountId: '', defaultModel: options }
        const accountId = typeof opts.accountId === 'string' ? opts.accountId.trim() : ''
        const defaultModel = opts.defaultModel || null
        const workspaceId = await ensureMailWorkspace(accountId)
        const slotKey = workspaceId || (accountId ? `acc:${accountId}` : '__default__')

        const existing = blankSlots.get(slotKey)
        if (isBlankSlotUsable(sessions, existing)) {
          return existing
        }
        if (existing) {
          releaseBlankSlotKey(slotKey)
        }
        if (blankSlotPromises.has(slotKey)) {
          return blankSlotPromises.get(slotKey)
        }
        const task = (async () => {
          const sessionId = await sessions.create(workspaceId ? { workspaceId } : {})
          const ref = sessions.retain(sessionId, {
            source: 'dsh-mail-blank',
            connection: true,
            facets: { conversation: true },
          })
          const desiredModel = normalizeModelSelection(defaultModel)
          if (desiredModel) {
            // 仅切换空白会话的预选模型，不会清除 blank: true 标记
            void selectSessionModel(sessionId, desiredModel).catch(() => {})
          }
          const created = { sessionId, ref, workspaceId, accountId, slotKey }
          blankSlots.set(slotKey, created)
          return created
        })()
        blankSlotPromises.set(slotKey, task)
        try {
          return await task
        } finally {
          if (blankSlotPromises.get(slotKey) === task) blankSlotPromises.delete(slotKey)
        }
      }

      /** 空白槽位收到首条消息后晋升：先转入热池保留会话作用域不断链，再释放空白引用并持久绑定与命名。 */
      async function promoteBlankSession(sessionId, { messageKey = '', email = '', accountId = '', title = '' } = {}) {
        if (!sessionId) return null
        const warmHandle = acquireNativeSession(sessionId)
        let prevWorkspaceId = ''
        for (const [slotKey, slot] of [...blankSlots.entries()]) {
          if (slot && slot.sessionId === sessionId) {
            prevWorkspaceId = slot.workspaceId || ''
            releaseBlankSlotKey(slotKey)
          }
        }
        rememberSession({ messageKey, email, accountId, sessionId, sent: true })
        if (email && accountId) {
          void call('/sessions/bind', {
            accountId,
            email,
            sessionId,
            workspaceId: prevWorkspaceId,
            title,
          }).catch(() => {})
        }
        if (title && warmHandle && warmHandle.ref) {
          void Promise.resolve(warmHandle.ref.binding || (warmHandle.ref.ready ? warmHandle.ref.ready.catch(() => null) : null))
            .then((binding) => {
              if (binding && binding.session && typeof binding.session.rename === 'function') {
                return binding.session.rename(title)
              }
              return undefined
            })
            .catch(() => {})
        }
        return warmHandle
      }

      /** 把当前正在查看的邮件/联系人上下文同步给宿主，供 systemPrompt.context 按 Session 自动注入。 */
      async function syncSessionContext(sessionId, payload) {
        if (!sessionId) return { ok: false }
        try {
          const value = await call('/sessions/context', { ...(payload || {}), sessionId })
          return { ok: true, value }
        } catch {
          return { ok: false }
        }
      }

      /** 原生悬浮建议泡泡点击：附带已下载邮件附件直接发送简洁用户指令（邮件元数据已由宿主 systemPrompt.context 注入）。 */
      async function sendNativeChipPrompt({ sessionId, prompt, messageId = '' } = {}) {
        const sessions = getService('sessions')
        if (!sessions || !sessionId || !prompt) return { ok: false }
        const fileUpload = getService('fileUpload')
        try {
          await dispatchPromptToSession({
            sessions,
            fileUpload,
            sessionId,
            prompt,
            messageId,
            rename: false,
            model: null,
          })
          return { ok: true, sessionId }
        } catch (error) {
          return { ok: false, error }
        }
      }

      function setMailDockEntry(sessionId, entry) {
        if (mailDockStore && typeof mailDockStore.setEntry === 'function') {
          mailDockStore.setEntry(sessionId, entry)
        }
      }

      function clearMailDockEntry(sessionId, ownerToken) {
        if (mailDockStore && typeof mailDockStore.deleteEntry === 'function') {
          mailDockStore.deleteEntry(sessionId, ownerToken)
        }
      }

      function openSessionInDsh(sessionId) {
        const uiWorkspace = getService('uiWorkspace')
        if (sessionId && uiWorkspace && typeof uiWorkspace.openSession === 'function') {
          uiWorkspace.openSession(sessionId)
        }
      }

      async function fallbackToDraft(prompt, error) {
        let opened = false
        try {
          const uiWorkspace = getService('uiWorkspace')
          if (uiWorkspace && typeof uiWorkspace.startSession === 'function') {
            uiWorkspace.startSession(undefined, { prompt, whenDraftExists: 'append' })
            opened = true
          }
        } catch {
          opened = false
        }
        try {
          if (!opened && typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(prompt)
        } catch {
          // 剪贴板也不可用时只能靠调用方的提示
        }
        try {
          // eslint-disable-next-line no-console
          console.warn('[dsh-mail] 打开会话失败:', error)
        } catch {
          // ignore
        }
        return { opened, message: error && error.message ? `: ${error.message}` : '' }
      }

      /** 将知识库选中的本地文件/摘要自动注入 DSH 原生输入框（对齐 DSH 拖入芯片行为）。 */
      async function attachFilesToNativeInput(sessionId, items) {
        if (!sessionId || !Array.isArray(items) || items.length === 0) return { ok: false, count: 0 }
        const sessions = getService('sessions')
        const conversation = getService('conversation')
        if (!sessions || !conversation || typeof sessions.scope !== 'function') {
          return { ok: false, count: 0, error: 'native conversation input unavailable' }
        }
        let actx = null
        try {
          actx = sessions.scope(sessionId)
        } catch {
          actx = null
        }
        const input = actx && conversation.input && typeof conversation.input.for === 'function' ? conversation.input.for(actx) : null
        if (!input) return { ok: false, count: 0, error: 'session input handle unavailable' }

        const formatMention = (rawPath) => {
          const clean = String(rawPath || '').trim()
          if (!clean) return ''
          return /\s/.test(clean) ? `@"${clean.replace(/"/g, '\\"')}"` : `@${clean}`
        }

        const references = []
        const webOnlyFiles = []
        const summaryQuotes = []
        for (const item of items) {
          if (!item || typeof item !== 'object') continue
          if (item.kind === 'summary') {
            const label = String(item.name || item.subject || item.id || '').trim()
            const snippet = String(item.summary || '').trim().slice(0, 280)
            if (label || snippet) summaryQuotes.push(`[AI 摘要] ${label}${snippet ? `: ${snippet}` : ''}`)
            continue
          }
          const path = String(item.path || '').trim()
          const label = String(item.name || item.filename || path.split(/[\\/]/).pop() || item.id || 'file').trim()
          if (path && typeof input.addReferences === 'function') {
            const ref = formatMention(path)
            references.push({
              source: 'reference',
              ref,
              label,
              appearance: 'file',
              clipboardText: ref,
            })
          } else if (item.id) {
            webOnlyFiles.push({ id: item.id, name: label, mime: item.mime || 'application/octet-stream' })
          }
        }

        let attachedCount = 0
        if (references.length > 0 && typeof input.addReferences === 'function') {
          try {
            input.addReferences(references)
            attachedCount += references.length
          } catch {
            // fallback below if needed
          }
        }
        if (
          webOnlyFiles.length > 0 &&
          typeof conversation.createDrafts === 'function' &&
          typeof input.addAttachments === 'function' &&
          typeof fetch === 'function' &&
          typeof File !== 'undefined'
        ) {
          const fetched = []
          for (const entry of webOnlyFiles) {
            try {
              const res = await fetch(`${API}/attachments/raw?id=${encodeURIComponent(entry.id)}`)
              if (!res.ok) continue
              const blob = await res.blob()
              fetched.push(new File([blob], entry.name, { type: entry.mime || blob.type || 'application/octet-stream' }))
            } catch {
              // ignore single fetch failure
            }
          }
          if (fetched.length > 0) {
            try {
              const drafts = await conversation.createDrafts(actx, fetched)
              if (Array.isArray(drafts) && drafts.length > 0) {
                input.addAttachments(drafts)
                attachedCount += drafts.length
              }
            } catch {
              // ignore draft error
            }
          }
        }
        if (summaryQuotes.length > 0 && typeof input.insertQuote === 'function') {
          try {
            input.insertQuote(summaryQuotes.join('\n'))
            attachedCount += summaryQuotes.length
          } catch {
            // ignore
          }
        }
        if (attachedCount > 0 && typeof input.focus === 'function') {
          try {
            input.focus()
          } catch {
            // ignore
          }
        }
        return { ok: attachedCount > 0, count: attachedCount }
      }

      /** 通过 DSH 宿主 remote.officeKit 将 Office 文档转为 PDF 字节流供右侧分栏预览。 */
      async function renderOfficePreview(sessionId, filePath) {
        const cleanPath = String(filePath || '').trim()
        if (!cleanPath) return { ok: false, error: 'missing file path' }
        const officeKit = getService('remote.officeKit') || (getService('remote') && getService('remote').officeKit) || null
        if (!officeKit || typeof officeKit.render !== 'function') {
          return { ok: false, unavailable: true, error: 'officeKit unavailable' }
        }
        try {
          const res = await officeKit.render(sessionId || '', cleanPath)
          if (res && typeof res === 'object' && 'ok' in res) {
            if (!res.ok) return { ok: false, error: (res.error && (res.error.message || String(res.error))) || 'render failed' }
            return { ok: true, data: res.value }
          }
          return { ok: true, data: res }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      /** 通过 DSH 宿主 remote.desktopFiles 用系统默认应用打开文件或在文件夹中定位。 */
      async function openDesktopFile(filePath, action = 'open') {
        const cleanPath = String(filePath || '').trim()
        if (!cleanPath) return { ok: false, error: 'missing file path' }
        const desktopFiles = getService('remote.desktopFiles') || (getService('remote') && getService('remote').desktopFiles) || null
        if (!desktopFiles || typeof desktopFiles.open !== 'function') {
          return { ok: false, unavailable: true, error: 'desktopFiles unavailable' }
        }
        try {
          const res = await desktopFiles.open({ path: cleanPath, action: action === 'reveal' ? 'reveal' : 'open' })
          if (res && typeof res === 'object' && 'ok' in res && !res.ok) {
            return { ok: false, error: (res.error && (res.error.message || String(res.error))) || 'open failed' }
          }
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      return {
        openAgentSession,
        sendInlineAgentMessage,
        lookupContactSession,
        getRememberedSession,
        rememberSession,
        getCachedSessionState,
        hasSentMessageContext,
        retainSession,
        acquireNativeSession,
        acquireBlankSession,
        promoteBlankSession,
        syncSessionContext,
        sendNativeChipPrompt,
        attachFilesToNativeInput,
        renderOfficePreview,
        openDesktopFile,
        setMailDockEntry,
        clearMailDockEntry,
        markNativeReady,
        subscribeNativeReady,
        openSessionInDsh,
        loadModelCatalog,
        subscribeModelCatalog,
        notifyModelCatalogReady,
        selectSessionModel,
        dispose,
        fallbackToDraft,
        get canInlineChat() {
          const sessions = getService('sessions')
          return Boolean(sessions && typeof sessions.retain === 'function')
        },
        get canNativeConversation() {
          if (!nativeReady) return false
          const sessions = getService('sessions')
          return Boolean(sessions && typeof sessions.create === 'function' && typeof sessions.retain === 'function')
        },
        get canSelectModel() {
          const remoteModels = getRemoteModels()
          if (remoteModels && typeof remoteModels.catalog === 'function') return true
          const remoteSession = getRemoteSession()
          return Boolean(remoteSession && typeof remoteSession.modelCatalog === 'function')
        },
        get canPickDirectory() {
          const uiWorkspace = getService('uiWorkspace')
          return Boolean(uiWorkspace && typeof uiWorkspace.pickDirectory === 'function')
        },
        async pickDirectory() {
          const uiWorkspace = getService('uiWorkspace')
          if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== 'function') return null
          return uiWorkspace.pickDirectory()
        },
        selectPanel() {
          const layout = getService('layout')
          if (layout && typeof layout.selectPanel === 'function') layout.selectPanel(PANEL_ID)
        },
        setBadgeCount(next) {
          if (badgeStore) badgeStore.setCount(next)
        },
      }
    }

    /** 从 "Name <a@b.com>" 里取出邮箱地址。 */
    function extractEmail(value) {
      const text = String(value || '')
      const match = text.match(/[<\s]([^<>\s]+@[^<>\s]+)[>\s]?$/) || text.match(/([^<>\s]+@[^<>\s]+)/)
      return match ? match[1].toLowerCase() : ''
    }

    /** 和截图一致的名片模板：左侧 logo、橙色竖线、姓名/职位/联系方式。 */
    function signatureCardTemplate(cid) {
      const src = cid ? `cid:${cid}` : 'cid:REPLACE_WITH_UPLOADED_IMAGE'
      return [
        '<table cellpadding="0" cellspacing="0" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#333;line-height:1.55">',
        '<tr>',
        `<td style="padding-right:14px;vertical-align:middle"><img src="${src}" width="120" alt="logo" style="display:block;border:0"></td>`,
        '<td style="border-left:3px solid #f2a33c;padding-left:14px;vertical-align:middle">',
        '<div style="font-size:15px;font-weight:bold">Your Name | 你的名字</div>',
        '<div style="color:#f2a33c">Your Title</div>',
        '<div>Your Company</div>',
        '<div style="margin-top:6px">Tel: +86 000 0000 0000<br>Fax: +86 000 0000 0000<br>Mob: +86 000 0000 0000</div>',
        '<div style="margin-top:4px">Web: <a href="https://example.com" style="color:#1a73c8;text-decoration:none">example.com</a></div>',
        '</td>',
        '</tr>',
        '</table>',
      ].join('')
    }

    /** 把签名纯文本插进正文：回复/转发放在引用原文之前，新邮件放末尾。 */
    function withSignature(body, plain) {
      const text = String(body || '')
      const signature = String(plain || '').trim()
      if (!signature) return text
      if (text.includes(signature.slice(0, 40))) return text
      const quoteMark = '------------------ 原邮件 ------------------'
      const quoteAt = text.indexOf(quoteMark)
      if (quoteAt >= 0) {
        const head = text.slice(0, quoteAt).replace(/\s+$/, '')
        const tail = text.slice(quoteAt)
        return `${head}\n\n${signature}\n\n${tail}`
      }
      return `${text.replace(/\s+$/, '')}\n\n${signature}\n`
    }
    /** 把签名 HTML 里的 cid: 换成可访问的图片地址（优先使用父窗口预拉取的 data: URL，兼容 sandbox="" + auth: required）。 */
    function signaturePreviewDoc(html, resolvedImages = null) {
      const body = String(html || '').replace(/cid:([A-Za-z0-9_\-]+)/g, (match, cid) => {
        if (resolvedImages && resolvedImages[cid]) return resolvedImages[cid]
        const id = cid.replace(/^sig_/, '')
        return `${API}/accounts/signature/image/raw?id=${encodeURIComponent(id)}`
      })
      return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:"></head><body style="margin:0;padding:8px;background:transparent">${body}</body></html>`
    }

    /** 把简单的 HTML 签名转成纯文本，用于在纯文本编辑器里展示。 */
    function htmlToText(html) {
      return String(html || '')
        .replace(/<\s*br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    }

    /** 附件事项卡片：显示来源与大小，确认后才下载；也可以直接标为已处理。 */
    function AttachmentCard({ t, item, fetching, result, onFetch, onDone, busy }) {
      return h(
        'article',
        { style: { ...styles.aiCard, width: '100%', height: '100%' }, 'aria-label': item.title },
        h('p', { style: styles.sectionTitle }, t('attachmentTitle')),
        h('h3', { style: styles.msgSubject }, item.title),
        h('p', { style: styles.muted }, `${t('attachmentFrom')}: ${item.subject}`),
        h('p', { style: styles.muted }, `${t('attachmentSize')}: ${formatBytes(item.size)} · ${item.contentType || '—'}`),
        h(
          'div',
          { style: styles.formActions },
          h('button', { type: 'button', style: styles.btn, disabled: fetching, onClick: onFetch }, t('attachmentAnalyze')),
          h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: onDone }, t('todoDone')),
        ),
        result
          ? h(
              'p',
              { style: result.error ? styles.error : styles.muted },
              result.error ? result.error : `${t('attachmentFetched')}: ${result.path || ''} (${formatBytes(result.size)})`,
            )
          : null,
        h('p', { style: styles.muted }, t('attachmentHint')),
      )
    }

    /** 邮件事项卡片：左侧是待处理邮件正文与附件，右侧是可展开/收起的 AI 协作分屏。 */
    function MailTodoCard({ t, item, onSummary, onDone, busy, onFetchAttachment, onDismissAttachment, fetchingId, results, onAgentSend, agentBusy }) {
      const attachments = item.attachments || []
      const body = String(item.bodyExcerpt || item.snippet || '').trim()
      const [expanded, setExpanded] = React.useState(false)
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const [agentStatus, setAgentStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const long = body.length > 600
      const shown = expanded || !long ? body : `${body.slice(0, 600)}…`
      const mainNode = h(
        'div',
        { style: styles.todoScroll },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
          h('p', { style: { ...styles.sectionTitle, margin: 0 } }, t('aiQueue')),
          onAgentSend
            ? h(AgentPaneToggleButton, {
                t,
                open: agentOpen,
                onToggle: toggleAgentOpen,
                active: agentStatus.hasSession || agentStatus.hasContent,
                running: agentStatus.running,
              })
            : null,
        ),
        h('h3', { style: styles.msgSubject }, item.subject || t('noSubject')),
        h('p', { style: styles.muted }, `${item.fromAddr || ''} · ${item.date || ''}`),
        item.hasSummary ? h('p', { style: styles.muted }, t('todoSummarized')) : null,
        body
          ? h(
              'div',
              { style: styles.todoBody },
              h('pre', { style: styles.todoBodyText }, shown),
              long
                ? h(
                    'button',
                    { type: 'button', style: styles.btnSmall, onClick: () => setExpanded((prev) => !prev) },
                    expanded ? t('todoShowLess') : t('todoShowMore'),
                  )
                : null,
            )
          : null,
        h(
          'div',
          { style: styles.formActions },
          h('button', { type: 'button', style: styles.btn, disabled: busy, onClick: onSummary }, t('todoSummary')),
          h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: onDone }, t('todoDone')),
        ),
        attachments.length > 0
          ? h(
              'div',
              { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
              h('p', { style: { ...styles.sectionTitle, margin: 0 } }, t('attachmentTitle')),
              attachments.map((attachment) =>
                h(
                  'div',
                  { key: attachment.id, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: 13 } }, `${attachment.filename} · ${formatBytes(attachment.size)}`),
                  attachment.fetchedAt
                    ? h('span', { style: styles.muted }, t('attachmentFetched'))
                    : h(
                        'button',
                        {
                          type: 'button',
                          style: styles.btnSmall,
                          disabled: fetchingId === attachment.id,
                          onClick: () => onFetchAttachment(attachment, item),
                        },
                        t('attachmentAnalyze'),
                      ),
                  h(
                    'button',
                    { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => onDismissAttachment(attachment) },
                    t('todoDone'),
                  ),
                  results && results[attachment.id]
                    ? h('span', { style: styles.muted }, results[attachment.id].error || t('attachmentFetched'))
                    : null,
                ),
              ),
            )
          : null,
        h('p', { style: styles.muted }, t('todoSummaryHint')),
      )
      return h(
        'article',
        {
          style: { ...styles.aiCard, width: '100%', height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 },
          'aria-label': item.subject || item.messageId,
        },
        onAgentSend
          ? h(AgentSplitPane, {
              t,
              open: agentOpen,
              storageKey: 'agentSideTodo',
              main: mainNode,
              agent: h(AgentMailComposer, {
                t,
                message: {
                  id: item.messageId || '',
                  subject: item.subject || '',
                  fromAddr: item.fromAddr || '',
                  date: item.date || '',
                  text: item.bodyExcerpt || item.snippet || '',
                },
                accountId: item.accountId || '',
                onSend: onAgentSend,
                sending: agentBusy,
                layout: 'side',
                onCollapse: () => setAgentOpen(false),
                onStatusChange: setAgentStatus,
              }),
            })
          : mainNode,
      )
    }

    /** 待跟进：账户栏 + 待处理/已处理列表 + 右侧卡片工作台（原 AI 工作台）。 */
    function TodoView({ t, status, accountId, onSelectAccount, onRefresh }) {
      const accounts = (status && status.accounts) || []
      const ai = (status && status.ai) || { pending: [], done: [] }
      const [items, setItems] = React.useState({ pending: ai.pending || [], done: ai.done || [] })
      const [selectedId, setSelectedId] = React.useState(null)

      // status 刷新后同步一次（AI 结果目前是内存态，Phase 4 接后端后会改成持久化）
      React.useEffect(() => {
        setItems({ pending: ai.pending || [], done: ai.done || [] })
      }, [status])

      const label = (account) => (account.displayName ? account.displayName : account.address)
      const visible = accountId ? accounts.filter((account) => account.id === accountId) : accounts
      const toItem = (item) => ({
        id: item.id,
        title: item.title || item.subject || t('noSubject'),
        meta: item.accountId ? item.accountId : '',
      })

      // 附件按所属邮件归并：附件不再单独成项，而是挂在它那封邮件下面
      const attachmentsByMessage = new Map()
      for (const item of (status && status.attachments && status.attachments.pending) || []) {
        const key = item.messageId || ''
        if (!key) continue
        const list = attachmentsByMessage.get(key) || []
        list.push({
          id: item.id,
          filename: item.filename || '(未命名附件)',
          contentType: item.contentType || '',
          size: Number(item.size) || 0,
          fetchedAt: item.fetchedAt || '',
        })
        attachmentsByMessage.set(key, list)
        if (!attachmentsByMessage.meta) attachmentsByMessage.meta = new Map()
        if (!attachmentsByMessage.meta.has(key)) {
          attachmentsByMessage.meta.set(key, {
            subject: item.subject || '',
            fromAddr: item.fromAddr || '',
            accountId: item.accountId || '',
          })
        }
      }

      // 邮件事项：同步进来的新邮件自动登记为待处理（只来自收件箱）
      const mailTodos = ((status && status.todos && status.todos.pending) || []).map((item) => ({
        id: `todo_${item.messageId}`,
        messageId: item.messageId,
        kind: 'mail',
        accountId: item.accountId || '',
        subject: item.subject || '',
        fromAddr: item.fromAddr || '',
        date: item.date || '',
        hasSummary: Boolean(item.hasSummary),
        snippet: item.snippet || '',
        bodyExcerpt: item.bodyExcerpt || '',
        attachments: attachmentsByMessage.get(item.messageId) || [],
        title: item.subject || t('noSubject'),
        meta: `${item.fromAddr || ''} · ${item.date || ''}`,
      }))

      // 有待处理附件、但邮件本身不在待办里的，也要作为同一事项出现（附件挂在邮件下）
      const seenMessages = new Set(mailTodos.map((item) => item.messageId))
      for (const [messageId, list] of attachmentsByMessage) {
        if (seenMessages.has(messageId)) continue
        const meta = (attachmentsByMessage.meta && attachmentsByMessage.meta.get(messageId)) || {}
        mailTodos.push({
          id: `todo_${messageId}`,
          messageId,
          kind: 'mail',
          accountId: meta.accountId || '',
          subject: meta.subject || '',
          fromAddr: meta.fromAddr || '',
          date: '',
          hasSummary: false,
          attachments: list,
          title: meta.subject || t('noSubject'),
          meta: meta.fromAddr || '',
        })
      }

      const groups = [
        ...visible.map((account) => ({
          id: `${account.id}-pending`,
          title: `${label(account)} · ${t('aiQueue')}`,
          items: [
            ...mailTodos.filter((item) => !item.accountId || item.accountId === account.id),
            ...(items.pending || [])
              .filter((item) => !item.accountId || item.accountId === account.id)
              .map(toItem),
          ],
        })),
        { id: 'done', title: t('aiDone'), items: (items.done || []).map(toItem) },
      ]

      const selected =
        mailTodos.find((item) => item.id === selectedId) ||
        [...(items.pending || []), ...(items.done || [])].find((item) => item.id === selectedId) ||
        null

      const [fetchingId, setFetchingId] = React.useState('')
      const [results, setResults] = React.useState({})
      const [todoBusy, setTodoBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const selection = useSelection()

      const firstSelectedTodo =
        selection.count > 0 ? mailTodos.find((item) => item.id === selection.selected[0]) : null
      const folders = useAccountFolders(accountId, accounts, (firstSelectedTodo && firstSelectedTodo.accountId) || '')

      /** 选中项里属于邮件事项的 messageId 列表。 */
      const selectedMessageIds = () =>
        selection.selected.filter((id) => id.startsWith('todo_')).map((id) => id.slice('todo_'.length))

      const bulkDone = async () => {
        const picked = [...selection.selected]
        const ids = selectedMessageIds()
        if ((picked.length === 0 && ids.length === 0) || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const messageId of ids) {
            try {
              await call('/todo/set', { messageId, state: 'done' })
            } catch {
              // 该邮件可能仅由待处理附件带入待办列表，继续清理其附件
            }
            const pendingAttachments = attachmentsByMessage.get(messageId) || []
            for (const attachment of pendingAttachments) {
              try {
                await call('/attachments/dismiss', { id: attachment.id })
              } catch {
                // 单个附件失败继续
              }
            }
          }
          const nonMailPicked = picked.filter((id) => !id.startsWith('todo_'))
          if (nonMailPicked.length > 0) {
            const pickSet = new Set(nonMailPicked)
            setItems((previous) => {
              const moved = (previous.pending || []).filter((entry) => pickSet.has(entry.id)).map((entry) => ({ ...entry, status: 'done' }))
              const remaining = (previous.pending || []).filter((entry) => !pickSet.has(entry.id))
              return { pending: remaining, done: [...moved, ...(previous.done || [])] }
            })
          }
          if (selectedId && picked.includes(selectedId)) setSelectedId(null)
          selection.clear()
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const bulkDelete = async () => {
        const picked = [...selection.selected]
        const ids = selectedMessageIds()
        if (ids.length === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const id of ids) {
            try {
              await call('/messages/delete', { id })
            } catch {
              // 单封失败继续
            }
          }
          if (selectedId && picked.includes(selectedId)) setSelectedId(null)
          selection.clear()
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const bulkMove = async (target) => {
        const ids = selectedMessageIds()
        if (ids.length === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          await call('/messages/move', { ids, folder: target })
          selection.clear()
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const moveToolbar = useMoveToolbar({
        t,
        folders,
        busy: bulkBusy || selection.count === 0,
        selectionCount: selection.count,
        onMove: bulkMove,
      })

      const hostActions = React.useContext(HostActionsContext)
      const [agentBusy, setAgentBusy] = React.useState(false)

      /** 待跟进卡片里的 Agent 对话框（优先内联对话）：自定义提问，留空按「处理这封邮件」。 */
      const startAgent = async (custom, options) => {
        if (!selected || agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const isFullMode = Boolean(status && status.toolMode === 'full')
          const triageHint = isFullMode ? 'mail_triage_context' : 'mail_call({ action: "triage_context", params: { messageId } })'
          const base = [
            `请基于这封邮件帮我处理（messageId: ${selected.messageId}，主题：${selected.subject || '(无主题)'}，发件人：${selected.fromAddr || '未知'}）。`,
            '',
            `先调用 ${triageHint} 拉取上下文（同线程、相关邮件、历史总结、附件），再按下面的要求处理。`,
          ].join('\n')
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const prompt = isFollowUp ? custom : custom ? `${base}\n\n我的要求：${custom}` : base
          const email = extractEmail(selected.fromAddr)
          const targetAccountId = selected.accountId || (accounts[0] && accounts[0].id) || ''
          const title = email || selected.fromAddr || selected.subject || '邮件会话'
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          const result = await send({
            prompt,
            email,
            title,
            messageId: isFollowUp ? '' : selected.messageId,
            contextKey: selected.messageId,
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: targetAccountId,
            model: options && options.model ? options.model : null,
          })
          if (!result.ok) {
            const fallback = await hostActions.fallbackToDraft(prompt, result.error)
            setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
          }
          return result
        } finally {
          setAgentBusy(false)
        }
      }

      /** 把邮件交给 Agent：先按发件人复用会话，否则在专用工作区新建。 */
      const openSummarySession = async (item) => {
        const isFullMode = Boolean(status && status.toolMode === 'full')
        const ref = (action) => (isFullMode ? `mail_${action}` : `mail_call({ action: "${action}", ... })`)
        const prompt = [
          `请总结这封邮件（messageId: ${item.messageId}，主题：${item.subject || '(无主题)'}，发件人：${item.fromAddr || '未知'}）。`,
          '',
          '步骤：',
          `1. 先调用 ${ref('triage_context')} 拉取上下文（同线程、相关邮件、历史总结、附件）。`,
          '2. 若 hasHistory 为 true：先把历史总结列出来，并询问我如何处理（合并 / 覆盖 / 保留旧版），等我回答后再继续。',
          `3. 总结完成后调用 ${ref('summary_save')}，category 只能从【报价询价/合同协议/会议安排/项目进展/发票付款/人事招聘/通知公告/其他】中选择。`,
          `4. 我确认处理完毕后，调用 ${ref('mark_done')}。`,
        ].join('\n')

        const email = extractEmail(item.fromAddr)
        const targetAccountId = item.accountId || (accounts[0] && accounts[0].id) || ''
        const title = item.contactName || email || item.fromAddr || item.subject || '邮件会话'
        const defaultModel = normalizeModelSelection(status && status.defaultModel)
        const result = await hostActions.openAgentSession({
          prompt,
          email,
          title,
          messageId: item.messageId,
          accountId: targetAccountId,
          model: defaultModel,
        })
        if (result.ok) return
        const fallback = await hostActions.fallbackToDraft(prompt, result.error)
        setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
      }

      /** 当前待处理列表（按显示顺序），用于处理完一条后跳下一条。 */
      const flatPending = () => groups.filter((group) => group.id !== 'done').flatMap((group) => group.items)

      const nextAfter = (id) => {
        const list = flatPending()
        const index = list.findIndex((item) => item.id === id)
        if (index < 0) return ''
        const next = list[index + 1] || list[index - 1]
        return next ? next.id : ''
      }

      const markDone = async (item) => {
        if (todoBusy) return
        const nextId = nextAfter(item.id)
        setTodoBusy(true)
        try {
          // 邮件标为已处理，同时把它名下未处理的附件一并处理掉
          try {
            await call('/todo/set', { messageId: item.messageId, state: 'done' })
          } catch {
            // 该邮件不在待办表里也允许继续清理附件
          }
          for (const attachment of item.attachments || []) {
            try {
              await call('/attachments/dismiss', { id: attachment.id })
            } catch {
              // 单个附件失败不影响其它
            }
          }
          setSelectedId(nextId || null)
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setTodoBusy(false)
        }
      }

      const dismissAttachment = async (attachment) => {
        if (!attachment || todoBusy) return
        setTodoBusy(true)
        try {
          await call('/attachments/dismiss', { id: attachment.id })
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setTodoBusy(false)
        }
      }

      /** 下载这封邮件下面的某个附件；下载完直接进入总结流程。 */
      const fetchAttachment = async (attachment, item) => {
        if (!attachment || fetchingId) return
        setFetchingId(attachment.id)
        try {
          const value = await call('/attachments/fetch', { id: attachment.id })
          setResults((prev) => ({ ...prev, [attachment.id]: value || {} }))
          if (onRefresh) onRefresh()
          if (item && item.messageId) await openSummarySession(item)
        } catch (error) {
          setResults((prev) => ({ ...prev, [attachment.id]: { error: error.message } }))
        } finally {
          setFetchingId('')
        }
      }

      const act = (action, item) => {
        setItems((previous) => {
          const pending = (previous.pending || []).filter((entry) => entry.id !== item.id)
          if (action === 'done') return { pending, done: [{ ...item, status: 'done' }, ...(previous.done || [])] }
          if (action === 'delete') return { pending, done: previous.done || [] }
          if (action === 'later') return { pending: [...pending, item], done: previous.done || [] }
          return previous
        })
        if (action !== 'later') setSelectedId(null)
      }

      return h(SplitPane, {
        storageKey: 'todo',
        spec: PANE_SPEC,
        label: t('resize'),
        left: h(GroupList, {
          t,
          groups,
          selectedId,
          onSelect: setSelectedId,
          selection,
          overrideBar: moveToolbar.moveBar,
          toolbar: [
            h(
              'button',
              {
                key: 'done',
                type: 'button',
                className: 'dm-btn',
                style: styles.btnSmall,
                disabled: bulkBusy || selection.count === 0,
                onClick: bulkDone,
              },
              t('todoDone'),
            ),
            moveToolbar.moveButton,
            h(
              'button',
              {
                key: 'delete',
                type: 'button',
                className: 'dm-btn',
                style: styles.dangerBtn,
                disabled: bulkBusy || selection.count === 0,
                onClick: bulkDelete,
              },
              t('deleteMail'),
            ),
          ],
        }),
        right: selected
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
              h(
                'div',
                { style: styles.cardHost },
                selected.kind === 'attachment'
                  ? h(AttachmentCard, {
                      t,
                      item: selected,
                      fetching: Boolean(fetchingId),
                      result: fetched,
                      onFetch: () => fetchAttachment({ id: selected.attachmentId }),
                      onDone: () => dismissAttachment({ id: selected.attachmentId }),
                      busy: todoBusy,
                    })
                  : selected.kind === 'mail'
                    ? h(MailTodoCard, {
                        t,
                        item: selected,
                        busy: todoBusy,
                        onSummary: () => openSummarySession(selected),
                        onDone: () => markDone(selected),
                        onFetchAttachment: fetchAttachment,
                        onDismissAttachment: dismissAttachment,
                        fetchingId,
                        results,
                        onAgentSend: startAgent,
                        agentBusy,
                      })
                    : h(AiCard, { t, item: selected, onAct: act, fluid: true }),
              ),
              note ? h('p', { style: { ...styles.muted, padding: '0 20px 12px' } }, note) : null,
            )
          : h(EmptyPane, { title: t('aiEmptyTitle'), hint: note || t('aiEmptyHint') }),
      })
    }

    function DraftsView({ t }) {
      const [selected, setSelected] = React.useState(null)
      const groups = [{ id: 'drafts', title: t('drafts'), items: [] }]
      return h(SplitPane, {
        storageKey: 'drafts',
        spec: PANE_SPEC,
        label: t('resize'),
        left: h(GroupList, { t, groups, selectedId: selected, onSelect: setSelected }),
        right: h(DetailPane, { t, titleKey: 'draftDetailTitle', hintKey: 'draftDetailHint' }),
      })
    }

    /** 通用文件夹视图：左侧邮件标题，右侧正文；文件夹名从服务器解码结果里按模式找。 */
    const FOLDER_AUTO_SYNC_COOLDOWN_MS = 30_000
    const folderAutoSyncAt = new Map()

    function MailFolderView({
      t,
      status,
      storageKey,
      folderFlag = '',
      folderPattern,
      exactFolder = '',
      fixedAccountId = '',
      titleKey,
      emptyHintKey,
      composeMode,
      agentChat,
      folderRole = '',
      agentStorageKey = '',
      onRefresh,
      syncTick = 0,
      accountId,
      onSelectAccount,
    }) {
      const accounts = (status && status.accounts) || []
      const effectiveAccountId = fixedAccountId || accountId || ''
      // 跟着账户栏或指定自定义文件夹所属账户走；否则退回第一个
      const account = (effectiveAccountId ? accounts.find((item) => item.id === effectiveAccountId) : null) || accounts[0] || null
      const hostActions = React.useContext(HostActionsContext)
      const [folder, setFolder] = React.useState(() => exactFolder || null)
      const [messages, setMessages] = React.useState([])
      const [selectedId, setSelectedId] = React.useState(null)
      const [detail, setDetail] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [agentBusy, setAgentBusy] = React.useState(false)
      const [compose, setCompose] = React.useState(null)
      const [loadingOlder, setLoadingOlder] = React.useState(false)
      const [pendingDelete, setPendingDelete] = React.useState(null)
      const [deleting, setDeleting] = React.useState(false)
      const [restoring, setRestoring] = React.useState(false)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const selection = useSelection()
      const folders = useAccountFolders(effectiveAccountId || (account && account.id) || '', accounts)

      /** 发件箱/草稿箱降级内联会话发送处理器（使用收件人作为对手方邮箱并注明分区身份）。 */
      const startAgent = async (custom, options) => {
        if (!detail || agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const triageToolHint =
            status && status.toolMode === 'full' ? 'mail_triage_context' : 'mail_call({ action: "triage_context", params: { messageId } })'
          const roleIntro =
            folderRole === 'sent'
              ? `请基于这封我已发出的邮件帮我处理（messageId: ${detail.id}，主题：${detail.subject || '(无主题)'}，收件人：${detail.toAddr || '未知'}）。`
              : folderRole === 'drafts'
                ? `请基于这封尚未发送的草稿帮我处理（messageId: ${detail.id}，主题：${detail.subject || '(无主题)'}，收件人：${detail.toAddr || '未填'}）。`
                : `请基于这封邮件帮我处理（messageId: ${detail.id}，主题：${detail.subject || '(无主题)'}，发件人：${detail.fromAddr || '未知'}）。`
          const base = [
            roleIntro,
            '',
            `可按需先调用 ${triageToolHint} 拉取同线程、相关往来与附件上下文，再按下面的要求处理。`,
          ].join('\n')
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const prompt = isFollowUp ? custom : custom ? `${base}\n\n我的要求：${custom}` : base
          const email = extractMessageCounterpartyEmail(detail, folderRole)
          const targetAccountId = detail.accountId || effectiveAccountId || (account ? account.id : '') || ''
          const title = email || detail.toAddr || detail.fromAddr || detail.subject || '邮件会话'
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          const result = await send({
            prompt,
            email,
            title,
            messageId: isFollowUp ? '' : detail.id,
            contextKey: detail.id,
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: targetAccountId,
            model: options && options.model ? options.model : null,
          })
          if (!result.ok) {
            const fallback = await hostActions.fallbackToDraft(prompt, result.error)
            setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
          }
          return result
        } finally {
          setAgentBusy(false)
        }
      }

      const bulkDelete = async () => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const id of [...selection.selected]) {
            try {
              await call('/messages/delete', { id })
            } catch {
              // 单封失败继续
            }
          }
          selection.clear()
          await load(folder)
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const bulkMove = async (target) => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          await call('/messages/move', { ids: selection.selected, folder: target })
          selection.clear()
          await load(folder)
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const moveToolbar = useMoveToolbar({
        t,
        folders,
        busy: bulkBusy || selection.count === 0,
        selectionCount: selection.count,
        onMove: bulkMove,
      })

      const accountAddress = account ? account.address : ''

      /** 把「已删除」里的邮件恢复到收件箱。 */
      const doRestore = async (message) => {
        if (!message || restoring) return
        setRestoring(true)
        try {
          const value = await call('/messages/restore', { id: message.id })
          setSelectedId(null)
          setDetail(null)
          await load(folder)
          if (onRefresh) onRefresh()
          setNote(`${t('restoredOk')} ${(value && value.folder) || 'INBOX'}`)
        } catch (error) {
          setNote(error.message)
        } finally {
          setRestoring(false)
        }
      }

      /** 已删除文件夹里是永久删除，其它文件夹移到「已删除」。 */
      const deletePermanent = storageKey === 'deleted'

      const doDelete = async () => {
        if (!pendingDelete || deleting) return
        setDeleting(true)
        try {
          const value = await call('/messages/delete', { id: pendingDelete.id, permanent: deletePermanent })
          setPendingDelete(null)
          setSelectedId(null)
          setDetail(null)
          await load(folder)
          if (onRefresh) void onRefresh()
          if (value && value.localOnly) setNote(t('deleteLocalOnly'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setDeleting(false)
        }
      }

      const folderActions = (message) => {
        if (!message) return []
        const remove = { key: 'delete', label: t('deleteMail'), onClick: () => setPendingDelete(message) }
        const restore = { key: 'restore', label: t('restoreMail'), onClick: () => doRestore(message) }
        const tail = storageKey === 'deleted' ? [restore, remove] : [remove]
        if (composeMode === 'send') {
          return [{ key: 'send', label: t('send'), onClick: () => setCompose(buildCompose('send', message, t)) }, ...tail]
        }
        if (composeMode === 'reply') {
          return [
            { key: 'reply', label: t('reply'), onClick: () => setCompose(buildCompose('reply', message, t)) },
            { key: 'replyAll', label: t('replyAll'), onClick: () => setCompose(buildCompose('replyAll', message, t)) },
            { key: 'forward', label: t('forward'), onClick: () => setCompose(buildCompose('forward', message, t)) },
            ...tail,
          ]
        }
        return tail
      }

      const load = React.useCallback(
        async (targetFolder) => {
          if (!account || !targetFolder) return
          try {
            const params = { folder: targetFolder, limit: 100 }
            if (effectiveAccountId) params.accountId = effectiveAccountId
            const value = await call('/messages', params)
            setMessages((value && value.messages) || [])
          } catch (error) {
            setNote(error.message)
          }
        },
        [account, effectiveAccountId],
      )

      React.useEffect(() => {
        let cancelled = false
        async function boot() {
          if (!account) {
            setNote(t('folderMissing'))
            return
          }
          if (exactFolder) {
            setNote(null)
            setFolder(exactFolder)
            return
          }
          try {
            const value = await call('/folders', { accountId: account.id })
            const list = value.folders || []
            const targetFlag = String(folderFlag || '').toLowerCase()
            const found =
              (targetFlag
                ? list.find((item) => Array.isArray(item.flags) && item.flags.some((f) => String(f || '').toLowerCase() === targetFlag))
                : null) || (folderPattern ? list.find((item) => folderPattern.test(item.name || '')) : null)
            if (cancelled) return
            if (!found) {
              setNote(t('folderMissing'))
              return
            }
            setNote(null)
            setFolder(found.name)
          } catch (error) {
            if (!cancelled) setNote(error.message)
          }
        }
        void boot()
        return () => {
          cancelled = true
        }
      }, [account, folderFlag, exactFolder])

      React.useEffect(() => {
        if (folder) void load(folder)
      }, [folder, load, syncTick])

      // 切入已发送/草稿/已删除/垃圾邮件页签时，先秒开本地列表并在后台静默增量同步（30 秒内不重复拉取），
      // 让其它客户端刚发出或刚变更的邮件第一时间出现。
      React.useEffect(() => {
        if (!account || !folder) return undefined
        const cacheKey = `${account.id}:${folder}`
        const now = Date.now()
        const last = folderAutoSyncAt.get(cacheKey) || 0
        if (now - last < FOLDER_AUTO_SYNC_COOLDOWN_MS) return undefined
        folderAutoSyncAt.set(cacheKey, now)
        let cancelled = false
        call('/sync', { accountId: account.id, folder, limit: 50 })
          .then((res) => {
            if (cancelled) return
            if ((Number(res && res.stored) || 0) > 0 || (Number(res && res.fetched) || 0) > 0) {
              void load(folder)
              if (onRefresh) void onRefresh()
            }
          })
          .catch(() => {
            // 后台静默同步失败不打扰阅读，下次进入或手动点刷新可重试
          })
        return () => {
          cancelled = true
        }
      }, [account, folder, load, onRefresh])

      const select = async (id) => {
        setSelectedId(id)
        setDetail(null)
        reportUiState({
          messageId: id,
          accountId: accountId || (account && account.id) || '',
          folder: folder || '',
          tab: storageKey,
        })
        try {
          const value = await call('/message', { id })
          setDetail(value)
          if (value && value.seen === false) {
            try {
              await call('/messages/read', { id })
              setMessages((prev) => prev.map((item) => (item.id === id ? { ...item, seen: true } : item)))
            } catch {
              // 标记失败不影响阅读
            } finally {
              if (onRefresh) void onRefresh()
            }
          }
        } catch {
          setDetail(null)
        }
      }

      const syncNow = async () => {
        if (!account || !folder || busy) return
        setBusy(true)
        folderAutoSyncAt.set(`${account.id}:${folder}`, Date.now())
        try {
          await call('/sync', { accountId: account.id, folder, limit: 50 })
          await load(folder)
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      /** 往更早的方向继续拉，用于 30 天以外的历史邮件。 */
      const loadOlder = async () => {
        if (!account || !folder || loadingOlder || messages.length === 0) return
        const oldest = messages.reduce((acc, message) => {
          const date = message.date || ''
          return date && (!acc || date < acc) ? date : acc
        }, '')
        if (!oldest) return
        setLoadingOlder(true)
        try {
          await call('/history/backfill', {
            accountId: accountId || account.id,
            folder,
            before: oldest,
            limit: 50,
          })
          await load(folder)
          if (onRefresh) void onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setLoadingOlder(false)
        }
      }

      const isOutgoingFolder = storageKey === 'sent' || storageKey === 'draftsMail'
      const items = messages.map((message) => {
        const party = isOutgoingFolder ? message.toAddr || message.fromAddr || '' : message.fromAddr || message.toAddr || ''
        return {
          id: message.id,
          title: message.subject || t('noSubject'),
          meta: `${party} · ${message.date || ''}`,
          unread: message.seen === false,
        }
      })
      const groups = [{ id: storageKey, title: folder || t(titleKey), items }]

      const content = h(SplitPane, {
        storageKey,
        spec: PANE_SPEC,
        label: t('resize'),
        left: h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
          h(GroupList, {
            t,
            groups,
            selectedId,
            onSelect: select,
            selection,
            overrideBar: moveToolbar.moveBar,
            toolbar: [
              moveToolbar.moveButton,
              h(
                'button',
                {
                  key: 'delete',
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.dangerBtn,
                  disabled: bulkBusy || selection.count === 0,
                  onClick: bulkDelete,
                },
                t('deleteMail'),
              ),
            ],
            headerActions: h(
              'button',
              {
                type: 'button',
                style: styles.iconBtn,
                title: t('syncNow'),
                'aria-label': t('syncNow'),
                disabled: busy || !folder,
                onClick: syncNow,
              },
              h(RefreshIcon, {}),
            ),
          }),
          h(
            'div',
            { style: { padding: '6px 8px', flex: 'none' } },
            h(
              'button',
              {
                type: 'button',
                style: { ...styles.btnSmall, width: '100%' },
                disabled: loadingOlder || !folder || messages.length === 0,
                onClick: loadOlder,
              },
              t('loadOlder'),
            ),
          ),
        ),
        right: note
          ? h('div', { style: styles.detail }, h('p', { style: styles.muted }, note))
          : h(MessageDetail, {
              t,
              message: detail,
              accountAddress,
              accountId: accountId || (account ? account.id : ''),
              actions: folderActions(detail),
              agentChat: agentChat === true,
              folderRole,
              agentStorageKey: agentStorageKey || 'agentSideInbox',
              onAgentSend: agentChat === true ? startAgent : undefined,
              agentBusy,
            }),
      })
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onNav = (event) => {
          const delta = event && event.detail && event.detail.delta
          if (!delta || messages.length === 0) return
          const idx = messages.findIndex((m) => m.id === selectedId)
          const nextIdx = idx < 0 ? (delta > 0 ? 0 : messages.length - 1) : Math.max(0, Math.min(messages.length - 1, idx + delta))
          const target = messages[nextIdx]
          if (target && target.id !== selectedId) void select(target.id)
        }
        window.addEventListener('dsh-mail:nav', onNav)
        return () => window.removeEventListener('dsh-mail:nav', onNav)
      }, [messages, selectedId])

      return h(
        'div',
        { style: { display: 'flex', flex: 1, minHeight: 0 } },
        content,
        compose
          ? h(ComposeModal, {
              t,
              initial: compose,
              accountId: accountId || (account ? account.id : undefined),
              onSubmitted: () => {
                setCompose(null)
                if (onRefresh) onRefresh()
              },
              onClose: () => setCompose(null),
            })
          : null,
        pendingDelete
          ? h(ConfirmDialog, {
              t,
              title: t('confirmDeleteTitle'),
              body: `${pendingDelete.subject || t('noSubject')} · ${
                deletePermanent ? t('confirmDeletePermanent') : t('confirmDeleteToTrash')
              }`,
              confirmLabel: t('deleteConfirm'),
              busy: deleting,
              onCancel: () => setPendingDelete(null),
              onConfirm: doDelete,
            })
          : null,
      )
    }

    function SentView({ t, status, onRefresh, syncTick, accountId, onSelectAccount }) {
      return h(MailFolderView, {
        t,
        status,
        onRefresh,
        syncTick,
        accountId,
        onSelectAccount,
        storageKey: 'sent',
        folderFlag: '\\sent',
        folderPattern: /sent|已发送|发件箱/i,
        titleKey: 'sent',
        emptyHintKey: 'sentEmptyHint',
        composeMode: 'reply',
        agentChat: true,
        folderRole: 'sent',
        agentStorageKey: 'agentSideSent',
      })
    }

    function DraftsMailView({ t, status, onRefresh, syncTick, accountId, onSelectAccount }) {
      return h(MailFolderView, {
        t,
        status,
        onRefresh,
        syncTick,
        accountId,
        onSelectAccount,
        storageKey: 'draftsMail',
        folderFlag: '\\drafts',
        folderPattern: /draft|草稿/i,
        titleKey: 'drafts',
        emptyHintKey: 'sentEmptyHint',
        composeMode: 'send',
        agentChat: true,
        folderRole: 'drafts',
        agentStorageKey: 'agentSideDrafts',
      })
    }

    function DeletedView({ t, status, onRefresh, syncTick, accountId, onSelectAccount }) {
      return h(MailFolderView, {
        t,
        status,
        onRefresh,
        syncTick,
        accountId,
        onSelectAccount,
        storageKey: 'deleted',
        folderFlag: '\\trash',
        folderPattern: /deleted|trash|已删除|废纸/i,
        titleKey: 'deleted',
        emptyHintKey: 'sentEmptyHint',
      })
    }

    function JunkView({ t, status, onRefresh, syncTick, accountId, onSelectAccount }) {
      return h(MailFolderView, {
        t,
        status,
        onRefresh,
        syncTick,
        accountId,
        onSelectAccount,
        storageKey: 'junk',
        folderFlag: '\\junk',
        folderPattern: /junk|spam|垃圾/i,
        titleKey: 'junk',
        emptyHintKey: 'sentEmptyHint',
      })
    }

    /** 模板：纯本地保存，不和邮箱同步。 */
    function TemplatesView({ t, status, onRefresh, accountId, onSelectAccount }) {
      const accounts = (status && status.accounts) || []
      const senderAccountId = accountId || (accounts.length > 0 ? accounts[0].id : '')
      const hostActions = React.useContext(HostActionsContext)
      const [templates, setTemplates] = React.useState([])
      const [selectedId, setSelectedId] = React.useState(null)
      const [draft, setDraft] = React.useState({ name: '', subject: '', body: '' })
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [compose, setCompose] = React.useState(null)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const [agentStatus, setAgentStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const [agentBusy, setAgentBusy] = React.useState(false)
      const selection = useSelection()

      const bulkDelete = async () => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const id of [...selection.selected]) {
            try {
              await call('/templates/remove', { id })
            } catch {
              // 单条失败继续
            }
          }
          selection.clear()
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const load = React.useCallback(async () => {
        try {
          const value = await call('/templates', {})
          const list = (value && value.templates) || []
          setTemplates(list)
          return list
        } catch (error) {
          setNote(error.message)
          return []
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      // 监听宿主 SSE 广播的模板变更（Agent 创建/更新/删除模板后实时刷新列表与当前编辑项）
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onChanged = (event) => {
          const detail = (event && event.detail) || {}
          void load().then((list) => {
            if (detail.action === 'created' && detail.id) {
              const created = list.find((item) => item.id === detail.id)
              if (created) {
                setSelectedId(created.id)
                setDraft({ name: created.name || '', subject: created.subject || '', body: created.body || '' })
              }
            } else if (detail.action === 'updated' && detail.id && detail.id === selectedId) {
              const updated = list.find((item) => item.id === detail.id)
              if (updated) {
                setDraft({ name: updated.name || '', subject: updated.subject || '', body: updated.body || '' })
              }
            } else if (detail.action === 'deleted' && detail.id && detail.id === selectedId) {
              setSelectedId(null)
              setDraft({ name: '', subject: '', body: '' })
            }
          })
        }
        window.addEventListener('dsh-mail:template-changed', onChanged)
        return () => window.removeEventListener('dsh-mail:template-changed', onChanged)
      }, [load, selectedId])

      const select = (id) => {
        const found = templates.find((item) => item.id === id)
        setSelectedId(id)
        setDraft(found ? { name: found.name, subject: found.subject, body: found.body } : { name: '', subject: '', body: '' })
        setNote(null)
      }

      const startNew = () => {
        setSelectedId(null)
        setDraft({ name: '', subject: '', body: '' })
        setNote(null)
      }

      const save = async (event) => {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        try {
          const payload = selectedId ? { ...draft, id: selectedId } : draft
          const res = await call('/templates/add', payload)
          const savedId = (res && res.id) || selectedId || null
          await load()
          if (savedId) setSelectedId(savedId)
          setNote(selectedId ? t('templateUpdated') : t('templateSaved'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const remove = async () => {
        if (!selectedId || busy) return
        setBusy(true)
        try {
          await call('/templates/remove', { id: selectedId })
          setSelectedId(null)
          setDraft({ name: '', subject: '', body: '' })
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const exportTemplate = async (format) => {
        if (busy) return
        setBusy(true)
        setNote(null)
        try {
          const res = await call('/templates/export', {
            id: selectedId || '',
            format: format === 'json' ? 'json' : 'md',
            accountId: senderAccountId || '',
            saveToWorkspace: false,
          })
          if (res && typeof res.content === 'string' && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
            const mime = format === 'json' ? 'application/json;charset=utf-8' : 'text/markdown;charset=utf-8'
            const blob = new Blob([res.content], { type: mime })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = res.filename || (format === 'json' ? 'mail-templates.json' : 'mail-templates.md')
            document.body.appendChild(a)
            a.click()
            document.body.removeChild(a)
            setTimeout(() => URL.revokeObjectURL(url), 1000)
          }
          setNote(`${t('templateExported')}: ${(res && res.filename) || ''}`)
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const discussWithAgent = async (custom, options) => {
        if (agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const textToSend = isFollowUp
            ? custom
            : [
                draft.name ? `当前模板：${draft.name}` : '当前操作：邮件模板协作',
                draft.subject ? `主题：${draft.subject}` : '',
                draft.body ? `正文：\n${draft.body}` : '',
                '',
                (custom && String(custom).trim()) || t('tplChipPolishPrompt'),
              ]
                .filter(Boolean)
                .join('\n')
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          const result = await send({
            prompt: textToSend,
            title: draft.name ? `模板：${draft.name}` : t('templateAiTitle'),
            contextKey: selectedId ? `tpl:${selectedId}` : 'tpl:new',
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: senderAccountId,
            model: options && options.model ? options.model : null,
          })
          if (!result.ok) {
            const fallback = await hostActions.fallbackToDraft(textToSend, result.error)
            setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
          }
          return result
        } finally {
          setAgentBusy(false)
        }
      }

      const templateChips = React.useMemo(
        () => [
          { label: t('tplChipCreate'), prompt: t('tplChipCreatePrompt') },
          { label: t('tplChipPolish'), prompt: t('tplChipPolishPrompt') },
          { label: t('tplChipSend'), prompt: t('tplChipSendPrompt') },
          { label: t('tplChipExport'), prompt: t('tplChipExportPrompt') },
        ],
        [t],
      )

      const templateContext = React.useMemo(
        () => ({ id: selectedId || '', name: draft.name || '', subject: draft.subject || '', body: draft.body || '' }),
        [selectedId, draft.name, draft.subject, draft.body],
      )

      const groups = [
        {
          id: 'templates',
          title: t('templates'),
          items: templates.map((item) => ({ id: item.id, title: item.name, meta: item.subject || '' })),
        },
      ]

      const editorNode = h(
        'form',
        { style: { ...styles.detail, flex: 1, minHeight: 0, overflowY: 'auto' }, onSubmit: save },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 } },
          h('p', { style: { ...styles.sectionTitle, margin: 0 } }, selectedId ? draft.name || t('templates') : t('templateNew')),
          h(AgentPaneToggleButton, {
            t,
            open: agentOpen,
            onToggle: toggleAgentOpen,
            active: agentStatus.hasSession || agentStatus.hasContent,
            running: agentStatus.running,
          }),
        ),
        h(
          'label',
          { style: styles.formRow },
          h('span', { style: styles.label }, t('templateName')),
          h('input', {
            style: styles.textInput,
            value: draft.name,
            onChange: (event) => setDraft((prev) => ({ ...prev, name: event.target.value })),
          }),
        ),
        h(
          'label',
          { style: styles.formRow },
          h('span', { style: styles.label }, t('templateSubject')),
          h('input', {
            style: styles.textInput,
            value: draft.subject,
            onChange: (event) => setDraft((prev) => ({ ...prev, subject: event.target.value })),
          }),
        ),
        h(
          'label',
          { style: styles.formRow },
          h('span', { style: styles.label }, t('templateBody')),
          h('textarea', {
            style: { ...styles.textArea, minHeight: 200 },
            value: draft.body,
            onChange: (event) => setDraft((prev) => ({ ...prev, body: event.target.value })),
          }),
        ),
        h(
          'div',
          { style: styles.formActions },
          h('button', { type: 'submit', className: 'dm-btn-primary', style: styles.btnPrimary, disabled: busy }, t('templateSave')),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: styles.btnSmall,
              onClick: () =>
                setCompose({ mode: 'send', to: '', cc: '', subject: draft.subject || '', body: draft.body || '' }),
            },
            h(SvgIcon, { name: 'send', size: 12 }),
            t('send'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: styles.btnSmall,
              disabled: busy,
              onClick: () => exportTemplate('md'),
            },
            h(SvgIcon, { name: 'download', size: 12 }),
            t('templateExportMd'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: styles.btnSmall,
              disabled: busy,
              onClick: () => exportTemplate('json'),
            },
            t('templateExportJson'),
          ),
          selectedId ? h('button', { type: 'button', className: 'dm-btn', style: styles.dangerBtn, onClick: remove, disabled: busy }, t('templateDelete')) : null,
          note ? h('span', { style: styles.muted }, note) : null,
        ),
        templates.length === 0 ? h('p', { style: styles.muted }, t('templatesEmpty')) : null,
      )

      const content = h(SplitPane, {
        storageKey: 'templates',
        spec: PANE_SPEC,
        label: t('resize'),
        left: h(GroupList, {
          t,
          groups,
          selectedId,
          onSelect: select,
          selection,
          toolbar: [
            h(
              'button',
              {
                key: 'delete',
                type: 'button',
                style: styles.dangerBtn,
                disabled: bulkBusy || selection.count === 0,
                onClick: bulkDelete,
              },
              t('deleteMail'),
            ),
          ],
          headerActions: h(
            'button',
            { type: 'button', style: styles.iconBtn, title: t('templateNew'), onClick: startNew },
            '＋',
          ),
        }),
        right: h(AgentSplitPane, {
          t,
          open: agentOpen,
          storageKey: 'agentSideTemplates',
          main: editorNode,
          agent: h(AgentMailComposer, {
            t,
            contextKind: 'template',
            templateContext,
            contextKey: selectedId ? `tpl:${selectedId}` : 'tpl:new',
            accountId: senderAccountId,
            onSend: discussWithAgent,
            sending: agentBusy,
            layout: 'side',
            onCollapse: () => setAgentOpen(false),
            onStatusChange: setAgentStatus,
            title: t('templateAiTitle'),
            chips: templateChips,
          }),
        }),
      })
      const composeModal = compose
        ? h(ComposeModal, {
            t,
            initial: compose,
            accountId: senderAccountId || undefined,
            onSubmitted: () => {
              setCompose(null)
              if (onRefresh) onRefresh()
            },
            onClose: () => setCompose(null),
          })
        : null
      return h(
        'div',
        { style: { display: 'flex', flex: 1, minHeight: 0 } },
        content,
        composeModal,
      )
    }

    /** 通讯录：左侧可折叠分类（内置不可删「未分类」「黑名单」+ 自定义分类），右侧表单与 DSH 原生 AI 协作（支持拖入名片/图文自动建档）。 */
    function ContactsView({ t, status, accountId, onSelectAccount, focusContactId = '', initialContacts = null, initialGroups = null, initialSelectedId = null }) {
      const accounts = (status && status.accounts) || []
      const blank = { name: '', email: '', phone: '', company: '', title: '', notes: '', groupId: '' }
      const [contacts, setContacts] = React.useState(() => (Array.isArray(initialContacts) ? initialContacts : []))
      const [customGroups, setCustomGroups] = React.useState(() => (Array.isArray(initialGroups) ? initialGroups : []))
      const [selectedId, setSelectedId] = React.useState(() => initialSelectedId || null)
      const [draft, setDraft] = React.useState(() => {
        if (initialSelectedId && Array.isArray(initialContacts)) {
          const found = initialContacts.find((item) => item.id === initialSelectedId)
          if (found) {
            return {
              name: found.name || '',
              email: found.email || '',
              phone: found.phone || '',
              company: found.company || '',
              title: found.title || '',
              notes: found.notes || '',
              groupId: found.groupId || '',
            }
          }
        }
        return blank
      })
      const [collapsedGroups, setCollapsedGroups] = React.useState({})
      const [newGroupOpen, setNewGroupOpen] = React.useState(false)
      const [newGroupName, setNewGroupName] = React.useState('')
      const [pendingDeleteGroup, setPendingDeleteGroup] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [bulkBusy, setBulkBusy] = React.useState(false)
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const [agentStatus, setAgentStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const selection = useSelection()

      const load = React.useCallback(async () => {
        try {
          const [cVal, gVal] = await Promise.all([
            call('/contacts', {}),
            call('/contacts/groups', {}).catch(() => null),
          ])
          const list = (cVal && cVal.contacts) || []
          setContacts(list)
          if (gVal && Array.isArray(gVal.groups)) {
            setCustomGroups(gVal.groups)
          }
          return list
        } catch (error) {
          setNote(error.message)
          return []
        }
      }, [])

      React.useEffect(() => {
        if (Array.isArray(initialContacts) || Array.isArray(initialGroups)) return
        void load()
      }, [load])

      const fillContact = React.useCallback((found) => {
        if (!found) {
          setSelectedId(null)
          setDraft({ name: '', email: '', phone: '', company: '', title: '', notes: '', groupId: '' })
          return
        }
        setSelectedId(found.id)
        setDraft({
          name: found.name || '',
          email: found.email || '',
          phone: found.phone || '',
          company: found.company || '',
          title: found.title || '',
          notes: found.notes || '',
          groupId: typeof found.groupId === 'string' ? found.groupId : '',
        })
      }, [])

      React.useEffect(() => {
        if (!focusContactId) return
        const found = contacts.find((item) => item.id === focusContactId)
        if (found) {
          fillContact(found)
          setNote(null)
        }
      }, [focusContactId, contacts, fillContact])

      // 监听宿主 SSE 广播的通讯录变更（Agent 名片建档或名片浮窗拉黑/添加后实时刷新）
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onChanged = (event) => {
          const detail = (event && event.detail) || {}
          void load().then((list) => {
            if (detail.action === 'created' && detail.contactId) {
              const created = list.find((item) => item.id === detail.contactId)
              if (created) {
                fillContact(created)
                setNote(t('contactAiCreated'))
              }
            } else if (detail.action === 'updated' && detail.contactId && detail.contactId === selectedId) {
              const updated = list.find((item) => item.id === detail.contactId)
              if (updated) fillContact(updated)
            }
          })
        }
        window.addEventListener('dsh-mail:contacts-changed', onChanged)
        return () => window.removeEventListener('dsh-mail:contacts-changed', onChanged)
      }, [load, selectedId, fillContact, t])

      const bulkDelete = async () => {
        if (selection.count === 0 || bulkBusy) return
        setBulkBusy(true)
        try {
          for (const id of [...selection.selected]) {
            try {
              await call('/contacts/remove', { id })
            } catch {
              // 单条失败继续
            }
          }
          if (selectedId && selection.has(selectedId)) {
            fillContact(null)
          }
          selection.clear()
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBulkBusy(false)
        }
      }

      const select = (id) => {
        const found = contacts.find((item) => item.id === id)
        fillContact(found || null)
        setNote(null)
      }

      const startNewContact = () => {
        fillContact(null)
        setNote(null)
        setAgentOpen(true)
      }

      const createGroup = async (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        const name = newGroupName.trim()
        if (!name || busy) return
        setBusy(true)
        setNote(null)
        try {
          await call('/contacts/groups/create', { name })
          setNewGroupName('')
          setNewGroupOpen(false)
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const confirmDeleteGroup = async () => {
        if (!pendingDeleteGroup || busy) return
        setBusy(true)
        setNote(null)
        try {
          await call('/contacts/groups/delete', { id: pendingDeleteGroup.id })
          if (draft.groupId === pendingDeleteGroup.id) {
            setDraft((prev) => ({ ...prev, groupId: '' }))
          }
          setPendingDeleteGroup(null)
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const field = (labelKey, key, extra) =>
        h(
          'label',
          { style: styles.formRow },
          h('span', { style: styles.label }, t(labelKey)),
          h('input', {
            style: styles.textInput,
            value: draft[key],
            onChange: (event) => setDraft((prev) => ({ ...prev, [key]: event.target.value })),
            ...extra,
          }),
        )

      const save = async (event) => {
        event.preventDefault()
        if (busy) return
        setBusy(true)
        try {
          const payload = selectedId ? { ...draft, id: selectedId } : draft
          const res = await call('/contacts/add', payload)
          const savedId = (res && res.id) || selectedId || null
          const list = await load()
          if (savedId) {
            const saved = list.find((c) => c.id === savedId)
            if (saved) fillContact(saved)
            else setSelectedId(savedId)
          }
          setNote(t('contactSaved'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const remove = async () => {
        if (!selectedId || busy) return
        setBusy(true)
        try {
          await call('/contacts/remove', { id: selectedId })
          fillContact(null)
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const isNewContact = !selectedId
      const groupNameById = React.useMemo(() => {
        const map = new Map([
          ['', t('contactGroupUncategorized')],
          ['__blacklist__', t('contactGroupBlacklist')],
        ])
        for (const g of customGroups) {
          if (g && g.id) map.set(g.id, g.name || g.id)
        }
        return map
      }, [customGroups, t])

      const activeGroupName = groupNameById.get(draft.groupId || '') || t('contactGroupUncategorized')

      const composePrompt = (custom) => {
        if (isNewContact && !draft.name && !draft.email) {
          return (custom && String(custom).trim()) || t('contactNewChipCardPrompt')
        }
        const who = [draft.name, draft.company, draft.title].filter(Boolean).join(' / ')
        const lines = [`联系人：${who || draft.email || '(未命名)'}`, `分类：${activeGroupName}`]
        if (draft.email) lines.push(`邮箱：${draft.email}`)
        if (draft.phone) lines.push(`电话：${draft.phone}`)
        if (draft.notes) lines.push(`备注：${draft.notes}`)
        lines.push(
          '',
          (custom && String(custom).trim()) || '请结合该联系人的历史往来邮件与备注，帮我梳理近期重点或起草跟进邮件。',
        )
        return lines.join('\n')
      }

      const hostActions = React.useContext(HostActionsContext)
      const [agentBusy, setAgentBusy] = React.useState(false)
      const targetAccountId = accountId || (accounts[0] && accounts[0].id) || ''

      /** 把联系人交给 Agent（优先内联实时对话，按联系人邮箱复用同一条会话）。 */
      const discussWithAgent = async (custom, options) => {
        if (agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const textToSend = isFollowUp ? custom : composePrompt(custom)
          const email = extractEmail(draft.email)
          const title = draft.name || draft.email || t('contactNew')
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          const result = await send({
            prompt: textToSend,
            email,
            title,
            contextKey: selectedId || draft.email || 'contact_new',
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: targetAccountId,
            model: options && options.model ? options.model : null,
          })
          if (!result.ok) {
            const fallback = await hostActions.fallbackToDraft(textToSend, result.error)
            setNote(`${fallback.opened ? t('todoSessionDraftOpened') : t('todoSessionFailed')}${fallback.message}`)
          }
          return result
        } finally {
          setAgentBusy(false)
        }
      }

      const validCustomIds = new Set(customGroups.map((g) => g.id))
      const bucketed = (gid) =>
        contacts.filter((c) => {
          const cid = typeof c.groupId === 'string' ? c.groupId : ''
          if (gid === '') return !cid || (cid !== '__blacklist__' && !validCustomIds.has(cid))
          return cid === gid
        })

      // 分类顺序：自定义分类（按名称） → 未分类（内置不可删） → 黑名单（内置不可删）
      const categorySections = [
        ...customGroups.map((g) => ({
          id: g.id,
          name: g.name,
          builtin: false,
          isBlacklist: false,
          items: bucketed(g.id),
        })),
        {
          id: '',
          name: t('contactGroupUncategorized'),
          builtin: true,
          isBlacklist: false,
          items: bucketed(''),
        },
        {
          id: '__blacklist__',
          name: t('contactGroupBlacklist'),
          builtin: true,
          isBlacklist: true,
          items: bucketed('__blacklist__'),
        },
      ]

      const toggleGroupCollapse = (gid) => {
        const key = gid || '__uncategorized__'
        setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
      }

      const leftPane = h(
        'div',
        {
          'data-contacts-categories': 'true',
          style: {
            display: 'flex',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '10px 10px 8px',
              borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
              flex: 'none',
            },
          },
          h('span', { style: { ...styles.sectionTitle, margin: 0, flex: 1 } }, t('contacts')),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: styles.btnSmall,
              'data-contact-new-group': 'true',
              title: t('contactGroupNew'),
              onClick: () => setNewGroupOpen((v) => !v),
            },
            `＋ ${t('contactGroupNew')}`,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: styles.iconBtn,
              'data-contact-new-btn': 'true',
              title: t('contactNew'),
              onClick: startNewContact,
            },
            '＋',
          ),
        ),
        newGroupOpen
          ? h(
              'form',
              {
                onSubmit: createGroup,
                style: {
                  display: 'flex',
                  gap: 6,
                  padding: '8px 10px',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                  flex: 'none',
                },
              },
              h('input', {
                style: { ...styles.textInput, flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 12 },
                value: newGroupName,
                placeholder: t('contactGroupPlaceholder'),
                onChange: (event) => setNewGroupName(event.target.value),
              }),
              h('button', { type: 'submit', className: 'dm-btn-primary', style: { ...styles.btnSmall, padding: '4px 10px' }, disabled: busy || !newGroupName.trim() }, t('save')),
            )
          : null,
        selection.count > 0
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 10px',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                  flex: 'none',
                },
              },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', flex: 1 } }, `${selection.count}`),
              h('button', { type: 'button', className: 'dm-btn', style: styles.dangerBtn, disabled: bulkBusy, onClick: bulkDelete }, t('deleteMail')),
              h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => selection.clear() }, t('kbClearSelection')),
            )
          : null,
        pendingDeleteGroup
          ? h(
              'div',
              {
                style: {
                  padding: '8px 10px',
                  background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  fontSize: 12,
                  flex: 'none',
                },
              },
              h('span', null, `${pendingDeleteGroup.name}: ${t('contactGroupDeleteConfirm')}`),
              h(
                'div',
                { style: { display: 'flex', gap: 6 } },
                h('button', { type: 'button', className: 'dm-btn', style: styles.dangerBtn, disabled: busy, onClick: confirmDeleteGroup }, t('confirmDelete')),
                h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setPendingDeleteGroup(null) }, t('cancel')),
              ),
            )
          : null,
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '6px 6px 12px', display: 'flex', flexDirection: 'column', gap: 4 } },
          categorySections.map((sec) => {
            const key = sec.id || '__uncategorized__'
            const isCollapsed = Boolean(collapsedGroups[key])
            return h(
              'div',
              { key, 'data-contact-group-id': key, 'data-contact-group-builtin': sec.builtin ? 'true' : 'false' },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '6px 6px',
                    borderRadius: 8,
                    fontSize: 12,
                    fontWeight: 600,
                    color: sec.isBlacklist ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => toggleGroupCollapse(sec.id),
                    'aria-expanded': !isCollapsed,
                    style: {
                      flex: 1,
                      minWidth: 0,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      border: 'none',
                      background: 'transparent',
                      color: 'inherit',
                      font: 'inherit',
                      cursor: 'pointer',
                      padding: 0,
                      textAlign: 'left',
                    },
                  },
                  h(SvgIcon, { name: isCollapsed ? 'chevronRight' : 'chevronDown', size: 12 }),
                  sec.isBlacklist ? h(SvgIcon, { name: 'ban', size: 12 }) : null,
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, sec.name),
                  h('span', { style: { fontSize: 11, opacity: 0.7, marginLeft: 'auto' } }, String(sec.items.length)),
                ),
                !sec.builtin
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        'data-contact-group-delete': sec.id,
                        title: t('deleteMail'),
                        onClick: (event) => {
                          event.stopPropagation()
                          setPendingDeleteGroup(sec)
                        },
                        style: {
                          border: 'none',
                          background: 'transparent',
                          color: 'var(--dsw-alias-label-tertiary)',
                          cursor: 'pointer',
                          padding: '2px 4px',
                          borderRadius: 5,
                          display: 'inline-flex',
                        },
                      },
                      h(SvgIcon, { name: 'trash', size: 12 }),
                    )
                  : null,
              ),
              !isCollapsed
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 10, marginTop: 2 } },
                    sec.items.map((item) => {
                      const active = selectedId === item.id
                      const checked = selection.has(item.id)
                      return h(
                        'div',
                        {
                          key: item.id,
                          className: active ? 'dm-msg-row dm-msg-row-active' : 'dm-msg-row',
                          onClick: () => select(item.id),
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '6px 8px',
                            borderRadius: 8,
                            cursor: 'pointer',
                          },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          onClick: (event) => event.stopPropagation(),
                          onChange: () => selection.toggle(item.id),
                        }),
                        h(
                          'div',
                          { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                          h(
                            'span',
                            { style: { fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                            item.name || item.email || '(未命名)',
                          ),
                          h(
                            'span',
                            { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                            [item.company, item.email].filter(Boolean).join(' · ') || '—',
                          ),
                        ),
                      )
                    }),
                  )
                : null,
            )
          }),
        ),
      )

      const newContactChips = React.useMemo(
        () => [
          { label: t('contactNewChipCard'), prompt: t('contactNewChipCardPrompt') },
          { label: t('contactNewChipText'), prompt: t('contactNewChipTextPrompt') },
          { label: t('contactNewChipFromMail'), prompt: t('contactNewChipFromMailPrompt') },
        ],
        [t],
      )
      const existingContactChips = React.useMemo(
        () => [t('contactChipHistory'), t('contactChipDraftEmail'), t('contactChipFollowUp')],
        [t],
      )

      const content = h(SplitPane, {
        storageKey: 'contacts',
        spec: PANE_SPEC,
        label: t('resize'),
        left: leftPane,
        right: h(AgentSplitPane, {
          t,
          open: agentOpen,
          storageKey: 'agentSideContacts',
          main: h(
            'form',
            { style: { ...styles.detail, flex: 1, minHeight: 0, overflowY: 'auto' }, onSubmit: save },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 4 } },
              h('p', { style: { ...styles.sectionTitle, margin: 0 } }, selectedId ? draft.name || t('contacts') : t('contactNew')),
              h(AgentPaneToggleButton, {
                t,
                open: agentOpen,
                onToggle: toggleAgentOpen,
                active: agentStatus.hasSession || agentStatus.hasContent,
                running: agentStatus.running,
              }),
            ),
            isNewContact
              ? h(
                  'div',
                  {
                    'data-contact-new-ai-hint': 'true',
                    style: {
                      padding: '8px 11px',
                      borderRadius: 10,
                      marginBottom: 8,
                      fontSize: 12,
                      lineHeight: 1.5,
                      color: 'var(--dsw-alias-label-secondary)',
                      background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 8%, var(--dsw-alias-bg-layer-1))',
                      border: '0.5px solid color-mix(in srgb, var(--dsw-alias-state-business-primary) 26%, var(--dsw-alias-border-l1))',
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 7,
                    },
                  },
                  h(SvgIcon, { name: 'sparkles', size: 14 }),
                  h('span', null, t('contactNewAiHint')),
                )
              : null,
            h('div', { style: styles.formGrid }, field('contactName', 'name'), field('contactEmail', 'email', { type: 'email' })),
            h('div', { style: styles.formGrid }, field('contactPhone', 'phone'), field('contactCompany', 'company')),
            h(
              'div',
              { style: styles.formGrid },
              field('contactTitle', 'title'),
              h(
                'label',
                { style: styles.formRow },
                h('span', { style: styles.label }, t('contactGroupLabel')),
                h(
                  'select',
                  {
                    className: 'dsh-mail-select',
                    'data-contact-group-select': 'true',
                    style: styles.textInput,
                    value: draft.groupId || '',
                    onChange: (event) => setDraft((prev) => ({ ...prev, groupId: event.target.value })),
                  },
                  h('option', { value: '' }, t('contactGroupUncategorized')),
                  customGroups.map((g) => h('option', { key: g.id, value: g.id }, g.name)),
                  h('option', { value: '__blacklist__' }, t('contactGroupBlacklist')),
                ),
              ),
            ),
            h(
              'label',
              { style: styles.formRow },
              h('span', { style: styles.label }, t('contactNotes')),
              h('textarea', {
                style: styles.textArea,
                value: draft.notes,
                onChange: (event) => setDraft((prev) => ({ ...prev, notes: event.target.value })),
              }),
            ),
            h(
              'div',
              { style: styles.formActions },
              h('button', { type: 'submit', className: 'dm-btn-primary', style: styles.btnPrimary, disabled: busy }, t('contactSave')),
              selectedId ? h('button', { type: 'button', className: 'dm-btn', style: styles.dangerBtn, onClick: remove, disabled: busy }, t('contactDelete')) : null,
              note ? h('span', { style: styles.muted }, note) : null,
            ),
            contacts.length === 0 ? h('p', { style: styles.muted }, t('contactsEmpty')) : null,
          ),
          agent: h(AgentMailComposer, {
            t,
            contextKind: 'contact',
            isNewContact,
            contactGroup: activeGroupName,
            contactEmail: draft.email,
            contactName: [draft.name, draft.company, draft.title].filter(Boolean).join(' / '),
            contactNotes: [draft.phone ? `电话：${draft.phone}` : '', draft.notes ? `备注：${draft.notes}` : ''].filter(Boolean).join('\n'),
            contextKey: selectedId || draft.email || 'contact_new',
            accountId: targetAccountId,
            onSend: discussWithAgent,
            sending: agentBusy,
            layout: 'side',
            onCollapse: () => setAgentOpen(false),
            onStatusChange: setAgentStatus,
            title: isNewContact ? t('contactNew') : t('contactChatTitle'),
            placeholder: t('contactChatPlaceholder'),
            copyLabel: t('contactChatCopy'),
            chips: isNewContact ? newContactChips : existingContactChips,
            buildCopyPrompt: composePrompt,
          }),
        }),
      })
      return h(
        'div',
        { style: { display: 'flex', flex: 1, minHeight: 0 } },
        content,
      )
    }

    /** 搜索结果：查询非空时接管主区域。 */
    function SearchView({ t, query, status, onRefresh, focusMessageId = '' }) {
      const accounts = (status && status.accounts) || []
      const accountAddress = accounts.length > 0 ? accounts[0].address : ''
      const [messages, setMessages] = React.useState([])
      const [selectedId, setSelectedId] = React.useState(null)
      const [detail, setDetail] = React.useState(null)
      const [total, setTotal] = React.useState(0)
      const [note, setNote] = React.useState(null)

      React.useEffect(() => {
        let cancelled = false
        async function search() {
          try {
            const value = await call('/search', { query, limit: 100 })
            if (cancelled) return
            setMessages((value && value.messages) || [])
            setTotal((value && value.total) || 0)
            setNote(null)
          } catch (error) {
            if (!cancelled) setNote(error.message)
          }
        }
        void search()
        return () => {
          cancelled = true
        }
      }, [query])

      const select = React.useCallback(
        async (id) => {
          setSelectedId(id)
          setDetail(null)
          try {
            const value = await call('/message', { id })
            setDetail(value)
            if (value && value.seen === false) {
              try {
                await call('/messages/read', { id })
              } catch {
                // 标记失败不影响阅读
              } finally {
                if (onRefresh) void onRefresh()
              }
            }
          } catch {
            setDetail(null)
          }
        },
        [onRefresh],
      )

      React.useEffect(() => {
        if (focusMessageId) {
          void select(focusMessageId)
        }
      }, [focusMessageId, select])

      const groups = [
        {
          id: 'search',
          title: `${t('searchResults')} · ${total}`,
          items: messages.map((message) => ({
            id: message.id,
            title: message.subject || t('noSubject'),
            meta: `${message.fromAddr || ''} · ${message.date || ''}`,
          })),
        },
      ]

      return h(SplitPane, {
        storageKey: 'search',
        spec: PANE_SPEC,
        label: t('resize'),
        left: h(GroupList, { t, groups, selectedId, onSelect: select }),
        right:
          note !== null
            ? h('div', { style: styles.detail }, h('p', { style: styles.muted }, note))
            : messages.length === 0
              ? h('div', { style: styles.detail }, h('p', { style: styles.muted }, t('searchEmpty')))
              : h(MessageDetail, { t, message: detail, accountAddress }),
      })
    }

    /**
     * 全部页签共用的最右侧审批栏：
     * 默认只列待审批；点历史图标切到审批历史；历史里有返回按钮。
     */
    function ApprovalsRail({ t, status, onRefresh, open, onClose }) {
      const RAIL_SPEC_APPROVALS = { initial: 280, min: 200, max: 520 }
      const [width, setWidth] = React.useState(() => storedWidth('approvalsRail', RAIL_SPEC_APPROVALS))
      const [dragging, setDragging] = React.useState(false)
      const [hovered, setHovered] = React.useState(false)
      const dragRef = React.useRef(null)
      const [collapsed, setCollapsed] = React.useState(() => {
        try {
          return localStorage.getItem('dsh-mail:approvalsCollapsed') === '1'
        } catch {
          return false
        }
      })
      const isControlled = typeof open === 'boolean'
      const [busy, setBusy] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [selectedApproval, setSelectedApproval] = React.useState('')
      const history = (status && status.approvals && status.approvals.history) || []
      // 这里只展示历史记录；待审批的单子由 DSH 的审批弹窗处理，不再混进列表
      const items = history

      React.useEffect(() => {
        storeWidth('approvalsRail', width)
      }, [width])

      React.useEffect(() => {
        try {
          localStorage.setItem('dsh-mail:approvalsCollapsed', collapsed ? '1' : '0')
        } catch {
          // 存不下也不影响折叠
        }
      }, [collapsed])

      const handleDown = (event) => {
        if (typeof event.button === 'number' && event.button !== 0) return
        event.preventDefault()
        dragRef.current = { startX: event.clientX, startWidth: width }
        setDragging(true)
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // 捕获失败不影响基本拖动
          }
        }
      }

      const handleMove = (event) => {
        const session = dragRef.current
        if (!session) return
        // 往左拖变宽
        const next = Math.round(
          clamp(session.startWidth + (session.startX - event.clientX), RAIL_SPEC_APPROVALS.min, RAIL_SPEC_APPROVALS.max),
        )
        setWidth((prev) => (prev === next ? prev : next))
      }

      const handleUp = (event) => {
        if (!dragRef.current) return
        dragRef.current = null
        setDragging(false)
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          try {
            event.currentTarget.releasePointerCapture(event.pointerId)
          } catch {
            // 同上
          }
        }
      }

      // 发送改为 Agent 发起 + 宿主审批框；这里只提供把指令复制到对话的入口
      const copySendCommand = async (approval) => {
        const text = `请发送审批编号 ${approval.id} 的邮件（主题：${approval.subject || '(无主题)'}）`
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard) await navigator.clipboard.writeText(text)
          setNote(t('sendCommandCopied'))
        } catch {
          setNote(text)
        }
      }

      const body =
        items.length === 0
          ? h(
              'div',
              null,
              h('p', { style: styles.railEmpty }, t('approvalHistoryEmpty')),
              h('p', { style: { ...styles.railEmpty, paddingTop: 0 } }, t('approvalHistoryHint')),
              note ? h('p', { style: styles.railEmpty }, note) : null,
            )
          : h(
              'div',
              null,
              items.map((item) => {
                const state = String(item.status || '')
                const badgeLabel =
                  state === 'approved'
                    ? t('approvalStateApproved')
                    : state === 'rejected'
                      ? t('approvalStateRejected')
                      : state === 'expired'
                        ? t('approvalStateExpired')
                        : state === 'pending'
                          ? t('approvalPendingLabel')
                          : state
                const badgeStyle =
                  state === 'approved'
                    ? styles.badgeApproved
                    : state === 'rejected'
                      ? styles.badgeRejected
                      : state === 'pending'
                        ? styles.badgePending
                        : styles.badgeExpired
                const via =
                  item.decidedVia === 'prompt'
                    ? t('decidedByUser')
                    : item.decidedVia === 'policy-never'
                      ? t('decidedByPolicy')
                      : item.decidedVia === 'api'
                        ? t('decidedByAgent')
                        : ''
                const selectedItem = selectedApproval === item.id
                return h(
                  'div',
                  {
                    key: item.id,
                    role: 'button',
                    tabIndex: 0,
                    'aria-pressed': selectedItem,
                    style: selectedItem
                      ? { ...styles.listItem, cursor: 'pointer', background: 'var(--dsw-alias-interactive-bg-hover)' }
                      : { ...styles.listItem, cursor: 'pointer' },
                    onClick: () => setSelectedApproval((prev) => (prev === item.id ? '' : item.id)),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setSelectedApproval((prev) => (prev === item.id ? '' : item.id))
                      }
                    },
                  },
                  h(
                    'span',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
                    h('span', { style: { ...styles.statusBadge, ...badgeStyle } }, badgeLabel),
                    h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, item.subject || item.draftId || item.id),
                  ),
                  h('span', { style: styles.listItemMeta }, [via, item.to || ''].filter(Boolean).join(' · ')),
                  selectedItem
                    ? h(
                        'div',
                        { style: { display: 'flex', gap: 6, marginTop: 6 } },
                        h(
                          'button',
                          {
                            type: 'button',
                            style: styles.btnSmall,
                            disabled: busy === item.id,
                            onClick: (event) => {
                              event.stopPropagation()
                              copySendCommand(item)
                            },
                          },
                          t('copySendCommand'),
                        ),
                      )
                    : null,
                )
              }),
              note ? h('p', { style: styles.railEmpty }, note) : null,
            )

      // 受控抽屉模式关闭时不占阅读宽度；非受控模式下收起为窄边条
      if (isControlled && !open) return null
      if (!isControlled && collapsed) {
        return h(
          'div',
          { style: { display: 'flex', flex: 'none', alignItems: 'stretch' } },
          h(
            'div',
            {
              style: {
                ...styles.railPanel,
                width: 40,
                alignItems: 'center',
                gap: 8,
                padding: '10px 0',
              },
              'aria-label': t('approvalHistory'),
            },
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: styles.iconBtn,
                title: t('expandHistory'),
                'aria-label': t('expandHistory'),
                'aria-expanded': 'false',
                onClick: () => setCollapsed(false),
              },
              h(SvgIcon, { name: 'panelRight', size: 14 }),
            ),
          ),
        )
      }

      return h(
        'div',
        { style: { display: 'flex', flex: 'none', alignItems: 'stretch' } },
        h(
          'div',
          {
            role: 'separator',
            'aria-orientation': 'vertical',
            'aria-label': t('resize'),
            title: t('resizeHint'),
            style: styles.handle,
            onPointerDown: handleDown,
            onPointerMove: handleMove,
            onPointerUp: handleUp,
            onPointerCancel: handleUp,
            onPointerEnter: () => setHovered(true),
            onPointerLeave: () => setHovered(false),
            onDoubleClick: () => setWidth(RAIL_SPEC_APPROVALS.initial),
          },
          h('div', { style: styles.handleLine(dragging || hovered) }),
        ),
        h(
          'aside',
          {
            style: { ...styles.railPanel, width },
            'aria-label': t('approvalHistory'),
          },
          h(
            'div',
            { style: styles.railHeader },
            h(ClockIcon, { size: 14 }),
            h('span', { style: styles.railHeaderTitle }, t('approvalHistory')),
            h('span', { style: styles.spacer }),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: styles.iconBtn,
                title: t('collapseHistory'),
                'aria-label': t('collapseHistory'),
                'aria-expanded': 'true',
                onClick: () => (isControlled ? onClose && onClose() : setCollapsed(true)),
              },
              h(SvgIcon, { name: 'close', size: 13 }),
            ),
          ),
          h('div', { style: styles.railBody }, body),
        ),
      )
    }

    /** 附件按扩展名归类；归不进任何一类的进「其他」。 */
    const FILE_KINDS = {
      docs: ['pdf', 'doc', 'docx', 'txt', 'md', 'markdown', 'rtf', 'odt', 'html', 'htm', 'pages', 'epub'],
      sheets: ['xls', 'xlsx', 'csv', 'tsv', 'ods', 'numbers'],
      images: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tif', 'tiff'],
      calendar: ['ics', 'ical', 'ifb', 'icalendar'],
      archives: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cab', 'iso'],
      videos: ['mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v', 'wmv', 'flv', 'mpeg', 'mpg', '3gp'],
    }

    function fileKind(filename) {
      const extension = String(filename || '').split('.').pop().toLowerCase()
      for (const [kind, list] of Object.entries(FILE_KINDS)) {
        if (extension && list.includes(extension)) return kind
      }
      return 'other'
    }


    /** 根据文件名推断图标，用于知识库 4 种视图及预览。 */
    function kbIconForItem(item) {
      if (!item) return 'file'
      if (item.itemKind === 'summary') return 'sparkles'
      if (item.itemKind === 'folder') return 'folder'
      const kind = fileKind(item.title || item.filename || '')
      if (kind === 'images') return 'image'
      if (kind === 'sheets') return 'table'
      if (kind === 'calendar') return 'calendar'
      if (kind === 'archives') return 'archive'
      if (kind === 'videos') return 'video'
      if (kind === 'docs') return 'draft'
      return 'file'
    }

    function kbFileExt(name) {
      const clean = String(name || '').trim().toLowerCase()
      const idx = clean.lastIndexOf('.')
      return idx >= 0 ? clean.slice(idx + 1) : ''
    }

    /** 知识库右侧分栏预览器：复用 DSH remote.officeKit / remote.desktopFiles，支持 PDF / Office / 图片缩放 / 表格 / 文本与 AI 摘要预览。 */
    function KbFilePreviewPane({ t, item, onClose, onAskAi }) {
      const hostActions = React.useContext(HostActionsContext)
      const [loading, setLoading] = React.useState(false)
      const [blobUrl, setBlobUrl] = React.useState('')
      const [previewMode, setPreviewMode] = React.useState('text')
      const [textContent, setTextContent] = React.useState('')
      const [tableRows, setTableRows] = React.useState([])
      const [zoom, setZoom] = React.useState(1)
      const [errorMsg, setErrorMsg] = React.useState('')

      React.useEffect(() => {
        let cancelled = false
        let createdUrl = ''
        setZoom(1)
        setErrorMsg('')
        setTextContent('')
        setTableRows([])
        setBlobUrl('')

        if (!item) return undefined
        if (item.itemKind === 'summary') {
          setPreviewMode('summary')
          setLoading(false)
          return undefined
        }

        const ext = kbFileExt(item.title || item.filename)
        const rawUrl = `${API}/attachments/raw?id=${encodeURIComponent(item.rawId)}`
        const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)
        const isPdf = ext === 'pdf'
        const isOffice = ['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'].includes(ext)
        const isCsv = ext === 'csv' || ext === 'tsv'
        const isPlain = ['txt', 'md', 'markdown', 'json', 'xml', 'yaml', 'yml', 'html', 'htm', 'css', 'js', 'ts', 'py', 'log', 'ics'].includes(ext)

        setLoading(true)
        void (async () => {
          try {
            if (isImage) {
              setPreviewMode('image')
              setBlobUrl(rawUrl)
              return
            }
            if (isPdf && typeof fetch === 'function' && typeof URL !== 'undefined') {
              const res = await fetch(rawUrl)
              if (!cancelled && res.ok) {
                const blob = await res.blob()
                createdUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }))
                setBlobUrl(createdUrl)
                setPreviewMode('pdf')
                return
              }
            }
            if (isOffice && item.path && hostActions && typeof hostActions.renderOfficePreview === 'function') {
              const rendered = await hostActions.renderOfficePreview('', item.path)
              if (!cancelled && rendered && rendered.ok && rendered.data && typeof Blob !== 'undefined' && typeof URL !== 'undefined') {
                const bytes =
                  rendered.data instanceof Uint8Array || rendered.data instanceof ArrayBuffer
                    ? rendered.data
                    : typeof rendered.data === 'string' && typeof atob === 'function'
                      ? Uint8Array.from(atob(rendered.data), (c) => c.charCodeAt(0))
                      : rendered.data.bytes || rendered.data.pdf || null
                if (bytes) {
                  createdUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
                  setBlobUrl(createdUrl)
                  setPreviewMode('pdf')
                  return
                }
              }
            }
            if (isCsv && typeof fetch === 'function') {
              const res = await fetch(rawUrl)
              if (!cancelled && res.ok) {
                const rawText = await res.text()
                const delim = ext === 'tsv' ? '\t' : ','
                const rows = rawText
                  .split(/\r?\n/)
                  .filter((line) => line.trim())
                  .slice(0, 200)
                  .map((line) => line.split(delim).map((cell) => cell.replace(/^"|"$/g, '')))
                setTableRows(rows)
                setPreviewMode('table')
                return
              }
            }
            const extracted = await call('/attachments/text', { id: item.rawId, maxChars: 24000 })
            if (!cancelled) {
              const txt = (extracted && extracted.text) || ''
              if (txt) {
                setTextContent(txt)
                setPreviewMode('text')
              } else if (isPlain && typeof fetch === 'function') {
                const res = await fetch(rawUrl)
                if (!cancelled && res.ok) {
                  setTextContent(await res.text())
                  setPreviewMode('text')
                } else {
                  setPreviewMode('unsupported')
                }
              } else {
                setPreviewMode('unsupported')
              }
            }
          } catch (error) {
            if (!cancelled) {
              setErrorMsg(error && error.message ? error.message : String(error))
              setPreviewMode('unsupported')
            }
          } finally {
            if (!cancelled) setLoading(false)
          }
        })()

        return () => {
          cancelled = true
          if (createdUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try {
              URL.revokeObjectURL(createdUrl)
            } catch {
              // ignore
            }
          }
        }
      }, [item && item.id, item && item.path, hostActions])

      if (!item) return null
      const summaryObj = item.rawSummary || null

      return h(
        'div',
        {
          'data-kb-preview-pane': 'true',
          style: {
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-base)',
          },
        },
        h(
          'div',
          {
            style: {
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 12px',
              borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-layer-1)',
              flexWrap: 'wrap',
            },
          },
          h(SvgIcon, { name: kbIconForItem(item), size: 15 }),
          h(
            'span',
            {
              style: {
                flex: 1,
                minWidth: 0,
                fontSize: 13,
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
              title: item.title,
            },
            item.title,
          ),
          item.path
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  onClick: () => hostActions && hostActions.openDesktopFile && void hostActions.openDesktopFile(item.path, 'open'),
                },
                h(SvgIcon, { name: 'external', size: 12 }),
                t('kbPreviewOpenSystem'),
              )
            : null,
          item.path
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  onClick: () => hostActions && hostActions.openDesktopFile && void hostActions.openDesktopFile(item.path, 'reveal'),
                },
                h(SvgIcon, { name: 'folder', size: 12 }),
                t('kbPreviewReveal'),
              )
            : null,
          typeof onAskAi === 'function'
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dm-btn-primary',
                  style: { ...styles.btnSmall, padding: '4px 10px' },
                  onClick: () => onAskAi(item),
                },
                h(SvgIcon, { name: 'sparkles', size: 12 }),
                t('kbPreviewAskAi'),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn',
              style: { ...styles.iconBtn, width: 26, height: 26 },
              title: t('kbPreviewClose'),
              'aria-label': t('kbPreviewClose'),
              onClick: onClose,
            },
            h(SvgIcon, { name: 'close', size: 13 }),
          ),
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: previewMode === 'pdf' ? 0 : 14, display: 'flex', flexDirection: 'column', gap: 10 } },
          loading
            ? h('p', { style: styles.muted }, t('kbPreviewOfficeLoading'))
            : previewMode === 'summary' && summaryObj
              ? h(
                  'div',
                  { className: 'dm-card', style: { ...styles.card, display: 'flex', flexDirection: 'column', gap: 10 } },
                  h('p', { style: { ...styles.sectionTitle, margin: 0 } }, summaryObj.category || t('kbSummaries')),
                  h('h3', { style: { ...styles.msgSubject, margin: 0 } }, summaryObj.subject || t('noSubject')),
                  h('p', { style: { ...styles.muted, margin: 0 } }, `${summaryObj.fromAddr || ''} · ${summaryObj.createdAt || ''}`),
                  h('div', { style: { fontSize: 13, lineHeight: 1.65, whiteSpace: 'pre-wrap' } }, summaryObj.summary || ''),
                  Array.isArray(summaryObj.keyPoints) && summaryObj.keyPoints.length > 0
                    ? h(
                        'ul',
                        { style: { margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' } },
                        summaryObj.keyPoints.map((pt, idx) => h('li', { key: idx }, String(pt))),
                      )
                    : null,
                )
              : previewMode === 'pdf' && blobUrl
                ? h('iframe', {
                    src: blobUrl,
                    title: item.title,
                    style: { width: '100%', height: '100%', flex: 1, border: 'none', minHeight: 360 },
                  })
                : previewMode === 'image' && blobUrl
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center', flex: 1 } },
                      h(
                        'div',
                        { style: { display: 'flex', gap: 6 } },
                        h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2))) }, t('kbPreviewZoomOut')),
                        h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setZoom(1) }, t('kbPreviewZoomReset')),
                        h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2))) }, t('kbPreviewZoomIn')),
                      ),
                      h(
                        'div',
                        { style: { flex: 1, width: '100%', overflow: 'auto', textAlign: 'center' } },
                        h('img', {
                          src: blobUrl,
                          alt: item.title,
                          style: { maxWidth: zoom === 1 ? '100%' : 'none', width: zoom === 1 ? 'auto' : `${Math.round(zoom * 100)}%`, borderRadius: 8 },
                        }),
                      ),
                    )
                  : previewMode === 'table' && tableRows.length > 0
                    ? h(
                        'div',
                        { style: { overflow: 'auto', border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 10 } },
                        h(
                          'table',
                          { className: 'dm-kb-table' },
                          h('thead', null, h('tr', null, tableRows[0].map((cell, idx) => h('th', { key: idx }, cell)))),
                          h(
                            'tbody',
                            null,
                            tableRows.slice(1).map((row, rIdx) =>
                              h('tr', { key: rIdx }, row.map((cell, cIdx) => h('td', { key: cIdx }, cell))),
                            ),
                          ),
                        ),
                      )
                    : previewMode === 'text' && textContent
                      ? h('pre', { style: { ...styles.textBlock, margin: 0, flex: 1, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } }, textContent)
                      : h(
                          'div',
                          { className: 'dm-card', style: styles.card },
                          h('p', { style: { ...styles.muted, margin: 0 } }, errorMsg ? `${t('kbPreviewUnsupported')} (${errorMsg})` : t('kbPreviewUnsupported')),
                        ),
        ),
      )
    }

    /** 知识库：现代文件管理器风格（左侧类型切换按钮 / 可展开文件夹 Tree，右侧顶部操作栏 + 4 种视图 + 双击分栏预览 / 选中文件 AI 协作）。 */
    function KnowledgeView({
      t,
      status,
      accountId,
      onSelectAccount,
      query,
      initialViewMode,
      initialDisplayMode,
      initialFolders,
      initialFolderLinks,
      initialSummaries,
      initialAttachments,
    }) {
      const accounts = (status && status.accounts) || []
      const targetAccountId = accountId || (accounts[0] && accounts[0].id) || ''
      const hostActions = React.useContext(HostActionsContext)

      const [summaries, setSummaries] = React.useState(() => (Array.isArray(initialSummaries) ? initialSummaries : []))
      const [attachments, setAttachments] = React.useState(() => (Array.isArray(initialAttachments) ? initialAttachments : []))
      const [folders, setFolders] = React.useState(() => (Array.isArray(initialFolders) ? initialFolders : []))
      const [folderLinks, setFolderLinks] = React.useState(() => (Array.isArray(initialFolderLinks) ? initialFolderLinks : []))

      const [viewMode, setViewMode] = React.useState(() => {
        if (initialViewMode === 'folder' || initialViewMode === 'type') return initialViewMode
        try {
          return localStorage.getItem('dsh-mail:kbViewMode') === 'folder' ? 'folder' : 'type'
        } catch {
          return 'type'
        }
      })
      const [displayMode, setDisplayMode] = React.useState(() => {
        if (['details', 'large', 'medium', 'small'].includes(initialDisplayMode)) return initialDisplayMode
        try {
          const saved = localStorage.getItem('dsh-mail:kbDisplayMode')
          return ['details', 'large', 'medium', 'small'].includes(saved) ? saved : 'details'
        } catch {
          return 'details'
        }
      })

      const [activeType, setActiveType] = React.useState('all')
      const [activeFolderId, setActiveFolderId] = React.useState('all')
      const [expandedTree, setExpandedTree] = React.useState({})
      const [newFolderName, setNewFolderName] = React.useState('')
      const [newFolderParentId, setNewFolderParentId] = React.useState('')
      const [renamingId, setRenamingId] = React.useState('')
      const [renameValue, setRenameValue] = React.useState('')
      const [dragOverFolderId, setDragOverFolderId] = React.useState('')

      const [moveMode, setMoveMode] = React.useState(false)
      const [moveTargetId, setMoveTargetId] = React.useState('')

      const [rightSplitMode, setRightSplitMode] = React.useState(null)
      const [previewItem, setPreviewItem] = React.useState(null)
      const [aiItems, setAiItems] = React.useState([])
      const [kbAttachNonce, setKbAttachNonce] = React.useState(0)
      const [agentBusy, setAgentBusy] = React.useState(false)

      const [busy, setBusy] = React.useState(false)
      const [pendingDeleteItems, setPendingDeleteItems] = React.useState(null)
      const [pendingFolderDelete, setPendingFolderDelete] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const dragItemRef = React.useRef(null)
      const selection = useSelection()

      const switchViewMode = (next) => {
        setViewMode(next)
        selection.clear()
        setMoveMode(false)
        try {
          localStorage.setItem('dsh-mail:kbViewMode', next)
        } catch {
          // ignore
        }
      }

      const switchDisplayMode = (next) => {
        setDisplayMode(next)
        try {
          localStorage.setItem('dsh-mail:kbDisplayMode', next)
        } catch {
          // ignore
        }
      }

      const load = React.useCallback(async () => {
        const params = accountId ? { accountId } : {}
        try {
          const value = await call('/summary', { ...params, limit: 100 })
          setSummaries((value && value.summaries) || [])
        } catch {
          setSummaries([])
        }
        try {
          const value = await call('/attachments', params)
          setAttachments(((value && value.attachments) || []).filter((item) => item.fetchedAt))
        } catch {
          setAttachments([])
        }
        try {
          const value = await call('/kb/folders', {})
          setFolders((value && value.folders) || [])
          setFolderLinks((value && value.items) || [])
        } catch {
          setFolders([])
          setFolderLinks([])
        }
      }, [accountId])

      React.useEffect(() => {
        if (
          Array.isArray(initialSummaries) ||
          Array.isArray(initialAttachments) ||
          Array.isArray(initialFolders) ||
          Array.isArray(initialFolderLinks)
        ) {
          return
        }
        void load()
      }, [load])

      const needle = String(query || '').trim().toLowerCase()
      const hit = (...values) => values.some((value) => String(value || '').toLowerCase().includes(needle))
      const filteredSummaries = needle
        ? summaries.filter((item) => hit(item.subject, item.summary, item.category))
        : summaries
      const filteredFiles = needle
        ? attachments.filter((item) => hit(item.filename, item.subject, item.fromAddr))
        : attachments
      const byKind = (kind) => filteredFiles.filter((item) => fileKind(item.filename) === kind)

      const folderById = React.useMemo(() => {
        const m = new Map()
        for (const f of folders) if (f && f.id) m.set(f.id, f)
        return m
      }, [folders])

      const childrenByParent = React.useMemo(() => {
        const m = new Map()
        for (const f of folders) {
          if (!f || !f.id) continue
          const pid = f.parentId && folderById.has(f.parentId) ? f.parentId : ''
          const list = m.get(pid) || []
          list.push(f)
          m.set(pid, list)
        }
        return m
      }, [folders, folderById])

      const foldersByItemKey = React.useMemo(() => {
        const m = new Map()
        for (const link of folderLinks) {
          if (!link || !link.folderId || !link.itemKind || !link.itemId) continue
          if (!folderById.has(link.folderId)) continue
          const key = `${link.itemKind}:${link.itemId}`
          const list = m.get(key) || []
          if (!list.includes(link.folderId)) list.push(link.folderId)
          m.set(key, list)
        }
        return m
      }, [folderLinks, folderById])

      const toSummaryItem = (item) => ({
        id: `sum:${item.id}`,
        rawId: item.id,
        itemKind: 'summary',
        title: item.subject || t('noSubject'),
        typeLabel: item.category || t('kbSummaries'),
        sizeLabel: item.category || t('kbSummaries'),
        sourceLabel: item.fromAddr || t('kbSummaries'),
        dateLabel: item.createdAt || '',
        path: '',
        mime: 'text/markdown',
        size: 0,
        summary: item.summary || '',
        rawSummary: item,
        folderIds: foldersByItemKey.get(`summary:${item.id}`) || [],
      })

      const toFileItem = (item) => ({
        id: `att:${item.id}`,
        rawId: item.id,
        itemKind: 'attachment',
        title: item.filename || item.id,
        typeLabel: kbFileExt(item.filename).toUpperCase() || t('kbOther'),
        sizeLabel: formatBytes(item.size),
        sourceLabel: item.subject || item.fromAddr || '',
        dateLabel: item.fetchedAt || '',
        path: item.path || '',
        mime: item.contentType || '',
        size: Number(item.size) || 0,
        summary: '',
        rawAttachment: item,
        folderIds: foldersByItemKey.get(`attachment:${item.id}`) || [],
      })

      const allSummaryItems = filteredSummaries.map(toSummaryItem)
      const allFileItems = filteredFiles.map(toFileItem)
      const allUnifiedItems = [...allSummaryItems, ...allFileItems]
      const unfiledItems = allUnifiedItems.filter((item) => item.folderIds.length === 0)

      const typeBuckets = [
        { id: 'all', icon: 'book', label: t('kbAllTypes'), items: allUnifiedItems },
        { id: 'summaries', icon: 'sparkles', label: t('kbSummaries'), items: allSummaryItems },
        { id: 'docs', icon: 'draft', label: t('kbDocs'), items: byKind('docs').map(toFileItem) },
        { id: 'sheets', icon: 'table', label: t('kbSheets'), items: byKind('sheets').map(toFileItem) },
        { id: 'images', icon: 'image', label: t('kbImages'), items: byKind('images').map(toFileItem) },
        { id: 'calendar', icon: 'calendar', label: t('kbCalendar'), items: byKind('calendar').map(toFileItem) },
        { id: 'archives', icon: 'archive', label: t('kbArchives'), items: byKind('archives').map(toFileItem) },
        { id: 'videos', icon: 'video', label: t('kbVideos'), items: byKind('videos').map(toFileItem) },
        { id: 'other', icon: 'file', label: t('kbOther'), items: byKind('other').map(toFileItem) },
      ]

      const folderItemsFor = (fid) => {
        if (fid === 'all') return allUnifiedItems
        if (fid === 'unfiled') return unfiledItems
        return allUnifiedItems.filter((item) => item.folderIds.includes(fid))
      }

      const activeTypeBucket = typeBuckets.find((b) => b.id === activeType) || typeBuckets[0]
      const visibleFiles = viewMode === 'type' ? activeTypeBucket.items : folderItemsFor(activeFolderId)
      const visibleSubfolders =
        viewMode === 'folder'
          ? activeFolderId === 'all'
            ? childrenByParent.get('') || []
            : activeFolderId === 'unfiled'
              ? []
              : childrenByParent.get(activeFolderId) || []
          : []

      const visibleFolderEntries = visibleSubfolders.map((f) => ({
        id: `fld:${f.id}`,
        rawId: f.id,
        itemKind: 'folder',
        title: f.name,
        typeLabel: t('kbViewByFolder'),
        sizeLabel: `${folderItemsFor(f.id).length}`,
        sourceLabel: t('kbViewByFolder'),
        dateLabel: f.updatedAt || f.createdAt || '',
        folderObj: f,
      }))

      const allVisibleEntries = [...visibleFolderEntries, ...visibleFiles]
      const entryById = new Map()
      for (const e of allVisibleEntries) entryById.set(e.id, e)
      for (const e of allUnifiedItems) if (!entryById.has(e.id)) entryById.set(e.id, e)

      const selectedEntries = selection.selected.map((id) => entryById.get(id)).filter(Boolean)
      const selectedFileEntries = selectedEntries.filter((e) => e.itemKind === 'attachment' || e.itemKind === 'summary')
      const selectedFolderEntries = selectedEntries.filter((e) => e.itemKind === 'folder')

      const isSelfOrDescendant = (folderId, candidateId) => {
        if (!folderId || !candidateId) return false
        let cur = candidateId
        const seen = new Set()
        while (cur) {
          if (cur === folderId) return true
          if (seen.has(cur)) break
          seen.add(cur)
          const node = folderById.get(cur)
          cur = node && node.parentId ? node.parentId : ''
        }
        return false
      }

      const validMoveTargets = folders.filter((f) =>
        selectedFolderEntries.every((sf) => !isSelfOrDescendant(sf.rawId, f.id)),
      )

      const breadcrumbs = React.useMemo(() => {
        if (viewMode !== 'folder') return []
        const crumbs = [{ id: 'all', name: t('kbFolderAll') }]
        if (activeFolderId === 'unfiled') {
          crumbs.push({ id: 'unfiled', name: t('kbFolderUnfiled') })
          return crumbs
        }
        if (activeFolderId !== 'all') {
          const chain = []
          let cur = activeFolderId
          const seen = new Set()
          while (cur && folderById.has(cur) && !seen.has(cur)) {
            seen.add(cur)
            const node = folderById.get(cur)
            chain.unshift({ id: node.id, name: node.name })
            cur = node.parentId || ''
          }
          crumbs.push(...chain)
        }
        return crumbs
      }, [viewMode, activeFolderId, folderById, t])

      const createFolder = async (parentOverride) => {
        const name = newFolderName.trim()
        if (!name || busy) return
        const parentId =
          typeof parentOverride === 'string'
            ? parentOverride
            : newFolderParentId || (activeFolderId !== 'all' && activeFolderId !== 'unfiled' ? activeFolderId : '')
        setBusy(true)
        setNote(null)
        try {
          const res = await call('/kb/folders/create', { name, parentId })
          setNewFolderName('')
          setNewFolderParentId('')
          if (parentId) setExpandedTree((prev) => ({ ...prev, [parentId]: true }))
          setNote(t('kbFolderCreated'))
          await load()
          if (res && res.folder && res.folder.id) setActiveFolderId(res.folder.id)
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const commitRenameFolder = async (folderId) => {
        const name = renameValue.trim()
        if (!name || busy) {
          setRenamingId('')
          return
        }
        setBusy(true)
        setNote(null)
        try {
          await call('/kb/folders/rename', { id: folderId, name })
          setRenamingId('')
          setNote(t('kbFolderRenamed'))
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const confirmDeleteFolder = async () => {
        if (!pendingFolderDelete || busy) return
        setBusy(true)
        setNote(null)
        try {
          await call('/kb/folders/delete', { id: pendingFolderDelete.id })
          if (activeFolderId === pendingFolderDelete.id) setActiveFolderId('all')
          setPendingFolderDelete(null)
          setNote(t('kbFolderDeleted'))
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const confirmDeleteSelected = async () => {
        if (!pendingDeleteItems || pendingDeleteItems.length === 0 || busy) return
        setBusy(true)
        setNote(null)
        try {
          for (const entry of pendingDeleteItems) {
            try {
              if (entry.itemKind === 'folder') {
                await call('/kb/folders/delete', { id: entry.rawId })
                if (activeFolderId === entry.rawId) setActiveFolderId('all')
              } else if (entry.itemKind === 'summary') {
                await call('/summary/delete', { id: entry.rawId })
              } else if (entry.itemKind === 'attachment') {
                await call('/attachments/delete', { id: entry.rawId })
              }
              if (previewItem && previewItem.id === entry.id) {
                setPreviewItem(null)
                if (rightSplitMode === 'preview') setRightSplitMode(null)
              }
            } catch {
              // 单条失败继续
            }
          }
          selection.clear()
          setPendingDeleteItems(null)
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const applyMoveSelected = async () => {
        if (selectedEntries.length === 0 || busy) return
        setBusy(true)
        setNote(null)
        try {
          if (selectedFileEntries.length > 0) {
            await call('/kb/folders/assign', {
              folderId: moveTargetId || '',
              items: selectedFileEntries.map((e) => ({ itemKind: e.itemKind, itemId: e.rawId })),
              replace: true,
            })
          }
          for (const fld of selectedFolderEntries) {
            await call('/kb/folders/move', { id: fld.rawId, parentId: moveTargetId || '' })
          }
          selection.clear()
          setMoveMode(false)
          setMoveTargetId('')
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const openPreview = (entry) => {
        if (!entry) return
        if (entry.itemKind === 'folder') {
          setActiveFolderId(entry.rawId)
          selection.clear()
          return
        }
        setPreviewItem(entry)
        setRightSplitMode('preview')
      }

      const startAiCollabWithItems = (entries) => {
        const list = (entries || []).filter((e) => e && (e.itemKind === 'attachment' || e.itemKind === 'summary'))
        if (list.length === 0) {
          setNote(t('kbAiCollabNeedSelect'))
          return
        }
        const payload = list.map((e) => ({
          kind: e.itemKind,
          id: e.rawId,
          name: e.title,
          path: e.path || '',
          mime: e.mime || '',
          size: e.size || 0,
          summary: e.summary || '',
        }))
        setAiItems(payload)
        setRightSplitMode('ai')
        setKbAttachNonce((n) => n + 1)
        setNote(null)
      }

      const kbChips = React.useMemo(() => {
        const list = [{ label: t('kbChipKeyPoints'), prompt: t('kbChipKeyPointsPrompt') }]
        if (aiItems.length >= 2) {
          list.push({ label: t('kbChipCompare'), prompt: t('kbChipComparePrompt') })
        }
        list.push(
          { label: t('kbChipDraftReport'), prompt: t('kbChipDraftReportPrompt') },
          { label: t('kbChipOrganize'), prompt: t('kbChipOrganizePrompt') },
        )
        return list
      }, [t, aiItems.length])

      const fallbackKbSend = async (custom, options) => {
        if (agentBusy) return { ok: false }
        setAgentBusy(true)
        try {
          const isFollowUp = Boolean(options && options.isFollowUp && custom)
          const fileDesc = aiItems.map((it) => `- ${it.name}${it.path ? ` (${it.path})` : ''}`).join('\n')
          const textToSend = isFollowUp
            ? custom
            : `已选知识库资料：\n${fileDesc}\n\n${(custom && String(custom).trim()) || t('kbChipKeyPointsPrompt')}`
          const send =
            typeof hostActions.sendInlineAgentMessage === 'function'
              ? hostActions.sendInlineAgentMessage
              : hostActions.openAgentSession
          return await send({
            prompt: textToSend,
            title: t('kbAiCollab'),
            contextKey: `kb:${aiItems.map((i) => i.id).join(',') || 'default'}`,
            sessionId: options && options.sessionId ? options.sessionId : '',
            accountId: targetAccountId,
            model: options && options.model ? options.model : null,
          })
        } finally {
          setAgentBusy(false)
        }
      }

      const handleDropOnFolder = async (folderId, event) => {
        event.preventDefault()
        setDragOverFolderId('')
        const dragged = dragItemRef.current
        dragItemRef.current = null
        if (!dragged) return
        setBusy(true)
        try {
          if (dragged.itemKind === 'folder') {
            if (!isSelfOrDescendant(dragged.rawId, folderId)) {
              await call('/kb/folders/move', { id: dragged.rawId, parentId: folderId === 'all' || folderId === 'unfiled' ? '' : folderId })
            }
          } else {
            await call('/kb/folders/assign', {
              folderId: folderId === 'all' || folderId === 'unfiled' ? '' : folderId,
              items: [{ itemKind: dragged.itemKind, itemId: dragged.rawId }],
              replace: true,
            })
          }
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      // 递归渲染左侧文件夹 Tree
      const renderTreeNodes = (parentId, depth) => {
        const list = childrenByParent.get(parentId) || []
        return list.map((folder) => {
          const children = childrenByParent.get(folder.id) || []
          const hasChildren = children.length > 0
          const isExpanded = Boolean(expandedTree[folder.id])
          const isActive = activeFolderId === folder.id
          const isDragOver = dragOverFolderId === folder.id
          const count = folderItemsFor(folder.id).length
          return h(
            'div',
            { key: folder.id, 'data-kb-tree-node': folder.id },
            h(
              'div',
              {
                onDragOver: (event) => {
                  event.preventDefault()
                  setDragOverFolderId(folder.id)
                },
                onDragLeave: () => setDragOverFolderId((cur) => (cur === folder.id ? '' : cur)),
                onDrop: (event) => void handleDropOnFolder(folder.id, event),
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  padding: `5px 6px 5px ${8 + depth * 14}px`,
                  borderRadius: 8,
                  cursor: 'pointer',
                  background: isDragOver
                    ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 18%, transparent)'
                    : isActive
                      ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent)'
                      : 'transparent',
                  color: isActive ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-primary)',
                },
              },
              h(
                'button',
                {
                  type: 'button',
                  'aria-label': isExpanded ? t('clickToCollapse') : t('clickToExpand'),
                  onClick: (event) => {
                    event.stopPropagation()
                    if (hasChildren) setExpandedTree((prev) => ({ ...prev, [folder.id]: !prev[folder.id] }))
                  },
                  style: {
                    width: 16,
                    height: 16,
                    border: 'none',
                    background: 'transparent',
                    color: 'inherit',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: hasChildren ? 'pointer' : 'default',
                    opacity: hasChildren ? 0.85 : 0.2,
                    padding: 0,
                    flex: 'none',
                  },
                },
                h(SvgIcon, { name: isExpanded ? 'chevronDown' : 'chevronRight', size: 11 }),
              ),
              h(SvgIcon, { name: 'folder', size: 14 }),
              renamingId === folder.id
                ? h('input', {
                    style: { ...styles.textInput, flex: 1, minWidth: 0, padding: '2px 6px', fontSize: 12 },
                    value: renameValue,
                    autoFocus: true,
                    onClick: (event) => event.stopPropagation(),
                    onChange: (event) => setRenameValue(event.target.value),
                    onBlur: () => void commitRenameFolder(folder.id),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') void commitRenameFolder(folder.id)
                      if (event.key === 'Escape') setRenamingId('')
                    },
                  })
                : h(
                    'span',
                    {
                      onClick: () => {
                        setActiveFolderId(folder.id)
                        selection.clear()
                      },
                      style: {
                        flex: 1,
                        minWidth: 0,
                        fontSize: 12,
                        fontWeight: isActive ? 600 : 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                      title: folder.name,
                    },
                    folder.name,
                  ),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', flex: 'none' } }, String(count)),
              isActive
                ? h(
                    'div',
                    { style: { display: 'inline-flex', gap: 2, flex: 'none' } },
                    h(
                      'button',
                      {
                        type: 'button',
                        title: t('kbNewSubfolder'),
                        onClick: (event) => {
                          event.stopPropagation()
                          setNewFolderParentId(folder.id)
                          setExpandedTree((prev) => ({ ...prev, [folder.id]: true }))
                        },
                        style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '1px 3px', fontSize: 12 },
                      },
                      '＋',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        title: t('kbFolderRename'),
                        onClick: (event) => {
                          event.stopPropagation()
                          setRenamingId(folder.id)
                          setRenameValue(folder.name)
                        },
                        style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '1px 3px', display: 'inline-flex' },
                      },
                      h(SvgIcon, { name: 'pen', size: 11 }),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        title: t('kbFolderDelete'),
                        onClick: (event) => {
                          event.stopPropagation()
                          setPendingFolderDelete(folder)
                        },
                        style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', cursor: 'pointer', padding: '1px 3px', display: 'inline-flex' },
                      },
                      h(SvgIcon, { name: 'trash', size: 11 }),
                    ),
                  )
                : null,
            ),
            hasChildren && isExpanded ? renderTreeNodes(folder.id, depth + 1) : null,
          )
        })
      }

      const leftNavPane = h(
        'div',
        {
          'data-kb-left': viewMode,
          'data-kb-folder-view': viewMode === 'folder' ? 'true' : undefined,
          style: {
            display: 'flex',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
            background: 'var(--dsw-alias-bg-layer-1)',
          },
        },
        h(
          'div',
          {
            style: {
              padding: '10px 10px 8px',
              borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              flex: 'none',
            },
          },
          h(
            'div',
            { className: 'dm-segmented', role: 'tablist', 'aria-label': t('knowledge'), style: { width: '100%' } },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-seg-btn',
                style: { flex: 1 },
                'aria-selected': viewMode === 'type' ? 'true' : 'false',
                onClick: () => switchViewMode('type'),
              },
              h(SvgIcon, { name: 'book', size: 13 }),
              t('kbViewByType'),
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-seg-btn',
                style: { flex: 1 },
                'aria-selected': viewMode === 'folder' ? 'true' : 'false',
                onClick: () => switchViewMode('folder'),
              },
              h(SvgIcon, { name: 'folder', size: 13 }),
              t('kbViewByFolder'),
            ),
          ),
          viewMode === 'folder'
            ? h(
                'form',
                {
                  onSubmit: (event) => {
                    event.preventDefault()
                    void createFolder()
                  },
                  style: { display: 'flex', gap: 6 },
                },
                h('input', {
                  style: { ...styles.textInput, flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 12 },
                  value: newFolderName,
                  placeholder:
                    newFolderParentId && folderById.has(newFolderParentId)
                      ? `${t('kbNewSubfolder')} (${folderById.get(newFolderParentId).name})`
                      : t('kbFolderNamePlaceholder'),
                  onChange: (event) => setNewFolderName(event.target.value),
                }),
                h(
                  'button',
                  { type: 'submit', className: 'dm-btn', style: styles.btnSmall, disabled: busy || !newFolderName.trim() },
                  t('kbFolderCreate'),
                ),
              )
            : null,
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 6px', display: 'flex', flexDirection: 'column', gap: 2 } },
          viewMode === 'type'
            ? typeBuckets.map((bucket) => {
                const active = activeType === bucket.id
                return h(
                  'button',
                  {
                    key: bucket.id,
                    type: 'button',
                    className: 'dm-nav-item',
                    'data-kb-type-btn': bucket.id,
                    'aria-selected': active,
                    onClick: () => {
                      setActiveType(bucket.id)
                      selection.clear()
                    },
                  },
                  h(SvgIcon, { name: bucket.icon, size: 15 }),
                  h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, bucket.label),
                  h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, String(bucket.items.length)),
                )
              })
            : [
                h(
                  'button',
                  {
                    key: 'all',
                    type: 'button',
                    className: 'dm-nav-item',
                    'data-kb-tree-root': 'all',
                    'aria-selected': activeFolderId === 'all',
                    onClick: () => {
                      setActiveFolderId('all')
                      setNewFolderParentId('')
                      selection.clear()
                    },
                    onDragOver: (e) => {
                      e.preventDefault()
                      setDragOverFolderId('all')
                    },
                    onDrop: (e) => void handleDropOnFolder('all', e),
                  },
                  h(SvgIcon, { name: 'book', size: 15 }),
                  h('span', { style: { flex: 1 } }, t('kbFolderAll')),
                  h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, String(allUnifiedItems.length)),
                ),
                h(
                  'button',
                  {
                    key: 'unfiled',
                    type: 'button',
                    className: 'dm-nav-item',
                    'data-kb-tree-root': 'unfiled',
                    'aria-selected': activeFolderId === 'unfiled',
                    onClick: () => {
                      setActiveFolderId('unfiled')
                      setNewFolderParentId('')
                      selection.clear()
                    },
                    onDragOver: (e) => {
                      e.preventDefault()
                      setDragOverFolderId('unfiled')
                    },
                    onDrop: (e) => void handleDropOnFolder('unfiled', e),
                  },
                  h(SvgIcon, { name: 'folder', size: 15 }),
                  h('span', { style: { flex: 1 } }, t('kbFolderUnfiled')),
                  h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, String(unfiledItems.length)),
                ),
                h('div', { key: 'sep', style: { height: 1, background: 'var(--dsw-alias-border-l1)', margin: '6px 4px' } }),
                ...renderTreeNodes('', 0),
              ],
        ),
      )

      const topToolbar = h(
        'div',
        {
          'data-kb-toolbar': 'true',
          style: {
            flex: 'none',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '8px 12px',
            borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            flexWrap: 'wrap',
          },
        },
        moveMode && viewMode === 'folder'
          ? [
              h(
                'select',
                {
                  key: 'move-target',
                  className: 'dsh-mail-select',
                  style: { ...styles.textInput, width: 200, padding: '4px 8px', fontSize: 12 },
                  value: moveTargetId,
                  onChange: (event) => setMoveTargetId(event.target.value),
                },
                h('option', { value: '' }, t('kbMoveRoot')),
                validMoveTargets.map((f) => h('option', { key: f.id, value: f.id }, f.name)),
              ),
              h(
                'button',
                {
                  key: 'move-apply',
                  type: 'button',
                  className: 'dm-btn-primary',
                  style: { ...styles.btnSmall, padding: '4px 12px' },
                  disabled: busy || selectedEntries.length === 0,
                  onClick: applyMoveSelected,
                },
                t('kbMoveApply'),
              ),
              h(
                'button',
                {
                  key: 'move-cancel',
                  type: 'button',
                  className: 'dm-btn',
                  style: styles.btnSmall,
                  onClick: () => setMoveMode(false),
                },
                t('cancel'),
              ),
            ]
          : [
              h(
                'button',
                {
                  key: 'select-all',
                  type: 'button',
                  className: 'dm-btn',
                  'data-kb-select-all': 'true',
                  style: styles.btnSmall,
                  disabled: allVisibleEntries.length === 0,
                  onClick: () => selection.toggleAll(allVisibleEntries.map((e) => e.id)),
                },
                t('kbSelectAll'),
              ),
              h(
                'button',
                {
                  key: 'delete',
                  type: 'button',
                  className: 'dm-btn',
                  'data-kb-delete': 'true',
                  style: styles.dangerBtn,
                  disabled: busy || selectedEntries.length === 0,
                  onClick: () => setPendingDeleteItems(selectedEntries),
                },
                h(SvgIcon, { name: 'trash', size: 12 }),
                t('deleteMail'),
              ),
              viewMode === 'folder'
                ? h(
                    'button',
                    {
                      key: 'move',
                      type: 'button',
                      className: 'dm-btn',
                      'data-kb-move': 'true',
                      style: styles.btnSmall,
                      disabled: busy || selectedEntries.length === 0,
                      onClick: () => {
                        setMoveTargetId('')
                        setMoveMode(true)
                      },
                    },
                    h(SvgIcon, { name: 'folder', size: 12 }),
                    t('kbMoveTo'),
                  )
                : null,
              h(
                'button',
                {
                  key: 'ai',
                  type: 'button',
                  className: selectedFileEntries.length > 0 ? 'dm-btn-primary' : 'dm-btn',
                  'data-kb-ai-collab': 'true',
                  style:
                    selectedFileEntries.length > 0
                      ? { ...styles.btnSmall, padding: '4px 10px' }
                      : { ...styles.btnSmall, opacity: 0.45, cursor: 'not-allowed' },
                  disabled: selectedFileEntries.length === 0,
                  title: selectedFileEntries.length > 0 ? t('kbAiCollab') : t('kbAiCollabNeedSelect'),
                  onClick: () => startAiCollabWithItems(selectedFileEntries),
                },
                h(SvgIcon, { name: 'sparkles', size: 12 }),
                t('kbAiCollab'),
              ),
              h(
                'button',
                {
                  key: 'clear',
                  type: 'button',
                  className: 'dm-btn',
                  'data-kb-clear': 'true',
                  style: styles.btnSmall,
                  disabled: selection.count === 0,
                  onClick: () => selection.clear(),
                },
                t('kbClearSelection'),
              ),
            ],
        h('span', { style: styles.spacer }),
        h(
          'div',
          { className: 'dm-segmented', role: 'tablist', 'data-kb-display-modes': 'true' },
          [
            { id: 'details', icon: 'listView', label: t('kbViewDetails') },
            { id: 'large', icon: 'gridLarge', label: t('kbViewLarge') },
            { id: 'medium', icon: 'gridMedium', label: t('kbViewMedium') },
            { id: 'small', icon: 'gridSmall', label: t('kbViewSmall') },
          ].map((mode) =>
            h(
              'button',
              {
                key: mode.id,
                type: 'button',
                role: 'tab',
                className: 'dm-seg-btn',
                'data-kb-display-mode': mode.id,
                'aria-selected': displayMode === mode.id,
                title: mode.label,
                onClick: () => switchDisplayMode(mode.id),
                style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 8px' },
              },
              h(SvgIcon, { name: mode.icon, size: 13 }),
              h('span', { style: { fontSize: 11 } }, mode.label),
            ),
          ),
        ),
      )

      const renderEntryVisual = (entry, iconSize) => {
        if (
          entry.itemKind === 'attachment' &&
          fileKind(entry.title) === 'images' &&
          (displayMode === 'large' || displayMode === 'medium')
        ) {
          return h('img', {
            src: `${API}/attachments/raw?id=${encodeURIComponent(entry.rawId)}`,
            alt: entry.title,
            style: {
              width: displayMode === 'large' ? 76 : 52,
              height: displayMode === 'large' ? 58 : 42,
              objectFit: 'cover',
              borderRadius: 8,
              border: '0.5px solid var(--dsw-alias-border-l1)',
            },
          })
        }
        return h(SvgIcon, { name: kbIconForItem(entry), size: iconSize })
      }

      const fileAreaNode = h(
        'div',
        {
          'data-kb-files-area': displayMode,
          style: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', background: 'var(--dsw-alias-bg-base)' },
        },
        viewMode === 'folder' && breadcrumbs.length > 0
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 12px',
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary)',
                  borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                  flex: 'none',
                  flexWrap: 'wrap',
                },
              },
              breadcrumbs.map((crumb, idx) =>
                h(
                  React.Fragment,
                  { key: crumb.id },
                  idx > 0 ? h('span', { style: { opacity: 0.45 } }, '/') : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        setActiveFolderId(crumb.id)
                        selection.clear()
                      },
                      style: {
                        border: 'none',
                        background: 'transparent',
                        padding: '2px 4px',
                        borderRadius: 5,
                        cursor: 'pointer',
                        color: idx === breadcrumbs.length - 1 ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
                        fontWeight: idx === breadcrumbs.length - 1 ? 600 : 400,
                        fontSize: 12,
                      },
                    },
                    crumb.name,
                  ),
                ),
              ),
            )
          : null,
        note
          ? h('div', { style: { padding: '6px 12px', fontSize: 12, color: 'var(--dsw-alias-state-business-primary)', borderBottom: '0.5px solid var(--dsw-alias-border-l1)' } }, note)
          : null,
        allVisibleEntries.length === 0
          ? h(Empty, { title: t('kbEmpty'), hint: t('kbDoubleClickHint') })
          : displayMode === 'details'
            ? h(
                'table',
                { className: 'dm-kb-table' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    h('th', { style: { width: 32 } }, ''),
                    h('th', null, t('kbColName')),
                    h('th', { style: { width: 130 } }, t('kbColType')),
                    h('th', { style: { width: 180 } }, t('kbColSource')),
                    h('th', { style: { width: 140 } }, t('kbColDate')),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  allVisibleEntries.map((entry) => {
                    const checked = selection.has(entry.id)
                    const folderNames =
                      entry.folderIds && entry.folderIds.length > 0
                        ? entry.folderIds.map((fid) => (folderById.get(fid) && folderById.get(fid).name) || '').filter(Boolean).join(', ')
                        : entry.sourceLabel
                    return h(
                      'tr',
                      {
                        key: entry.id,
                        className: checked ? 'dm-kb-row-selected' : undefined,
                        draggable: true,
                        onDragStart: () => {
                          dragItemRef.current = entry
                        },
                        onClick: () => selection.toggle(entry.id),
                        onDoubleClick: () => openPreview(entry),
                      },
                      h(
                        'td',
                        { onClick: (e) => e.stopPropagation() },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          onChange: () => selection.toggle(entry.id),
                        }),
                      ),
                      h(
                        'td',
                        null,
                        h(
                          'div',
                          { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
                          h(SvgIcon, { name: kbIconForItem(entry), size: 15 }),
                          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 500 } }, entry.title),
                        ),
                      ),
                      h('td', { style: { color: 'var(--dsw-alias-label-secondary)' } }, `${entry.typeLabel} · ${entry.sizeLabel}`),
                      h('td', { style: { color: 'var(--dsw-alias-label-secondary)', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, folderNames || '—'),
                      h('td', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11 } }, entry.dateLabel || '—'),
                    )
                  }),
                ),
              )
            : h(
                'div',
                {
                  className:
                    displayMode === 'large'
                      ? 'dm-kb-grid-large'
                      : displayMode === 'medium'
                        ? 'dm-kb-grid-medium'
                        : 'dm-kb-grid-small',
                },
                allVisibleEntries.map((entry) => {
                  const checked = selection.has(entry.id)
                  const isSmall = displayMode === 'small'
                  return h(
                    'div',
                    {
                      key: entry.id,
                      className: `dm-kb-tile${isSmall ? ' dm-kb-tile-small' : ''}${checked ? ' dm-kb-tile-selected' : ''}`,
                      draggable: true,
                      onDragStart: () => {
                        dragItemRef.current = entry
                      },
                      onClick: () => selection.toggle(entry.id),
                      onDoubleClick: () => openPreview(entry),
                      title: entry.title,
                    },
                    h('input', {
                      type: 'checkbox',
                      checked,
                      onClick: (e) => e.stopPropagation(),
                      onChange: () => selection.toggle(entry.id),
                      style: isSmall ? { flex: 'none' } : { position: 'absolute', top: 8, left: 8 },
                    }),
                    renderEntryVisual(entry, displayMode === 'large' ? 36 : displayMode === 'medium' ? 28 : 16),
                    h(
                      'div',
                      {
                        style: isSmall
                          ? { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }
                          : { width: '100%', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 2 },
                      },
                      h(
                        'span',
                        {
                          style: {
                            fontSize: 12,
                            fontWeight: 500,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            display: 'block',
                          },
                        },
                        entry.title,
                      ),
                      !isSmall
                        ? h(
                            'span',
                            { style: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary)' } },
                            entry.sizeLabel || entry.typeLabel,
                          )
                        : null,
                    ),
                  )
                }),
              ),
      )

      const rightMainPane = h(
        'div',
        { style: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
        topToolbar,
        fileAreaNode,
      )

      const rightSideNode =
        rightSplitMode === 'preview' && previewItem
          ? h(KbFilePreviewPane, {
              t,
              item: previewItem,
              onClose: () => {
                setRightSplitMode(null)
                setPreviewItem(null)
              },
              onAskAi: (entry) => startAiCollabWithItems([entry]),
            })
          : rightSplitMode === 'ai'
            ? h(AgentMailComposer, {
                t,
                contextKind: 'knowledge',
                kbItems: aiItems,
                kbAttachNonce,
                onFilesAttached: (res) => {
                  if (res && res.ok) setNote(t('kbAiAttachedNotice'))
                },
                contextKey: `kb:${aiItems.map((i) => i.id).join(',') || 'default'}`,
                accountId: targetAccountId,
                onSend: fallbackKbSend,
                sending: agentBusy,
                layout: 'side',
                onCollapse: () => setRightSplitMode(null),
                title: `${t('kbAiCollab')} (${aiItems.length})`,
                chips: kbChips,
              })
            : null

      return h(
        'div',
        { style: { display: 'flex', flex: 1, minHeight: 0 } },
        h(SplitPane, {
          storageKey: 'knowledge',
          spec: PANE_SPEC,
          label: t('resize'),
          left: leftNavPane,
          right: h(AgentSplitPane, {
            t,
            open: Boolean(rightSplitMode && rightSideNode),
            storageKey: 'agentSideKnowledge',
            main: rightMainPane,
            agent: rightSideNode,
          }),
        }),
        pendingDeleteItems
          ? h(ConfirmDialog, {
              t,
              title: t('kbDeleteConfirmTitle'),
              body: `${pendingDeleteItems.map((e) => e.title).slice(0, 3).join(', ')}${pendingDeleteItems.length > 3 ? ` (+${pendingDeleteItems.length - 3})` : ''} · ${t('kbDeleteConfirmBody')}`,
              confirmLabel: t('deleteMail'),
              busy,
              onCancel: () => setPendingDeleteItems(null),
              onConfirm: confirmDeleteSelected,
            })
          : null,
        pendingFolderDelete
          ? h(ConfirmDialog, {
              t,
              title: t('kbFolderDeleteConfirmTitle'),
              body: `${pendingFolderDelete.name || ''} · ${t('kbFolderDeleteConfirmBody')}`,
              confirmLabel: t('kbFolderDelete'),
              busy,
              onCancel: () => setPendingFolderDelete(null),
              onConfirm: confirmDeleteFolder,
            })
          : null,
      )
    }

    // ---- AI 工作台 ---------------------------------------------------------
    /** 单张卡片：左侧待处理内容，右侧可展开/收起的与 Agent 对话栏。 */
    function AiCard({ t, item, onAct, fluid }) {
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const chatPane = h(
        'div',
        {
          style: {
            flex: 1,
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            background: 'var(--dsw-alias-bg-base)',
          },
        },
        h(
          'div',
          { style: { ...styles.chatList, display: 'flex', flexDirection: 'column', gap: 6 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
            h('p', { style: { ...styles.sectionTitle, margin: 0 } }, t('cardChat')),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                'data-mail-agent-collapse': 'true',
                style: { ...styles.iconBtn, width: 24, height: 24 },
                title: t('agentPaneCollapse'),
                'aria-label': t('agentPaneCollapse'),
                onClick: () => setAgentOpen(false),
              },
              h(SvgIcon, { name: 'chevronRight', size: 13 }),
            ),
          ),
          h('p', { style: styles.muted }, t('cardChatEmpty')),
        ),
        h(
          'div',
          { style: styles.chatInputRow },
          h('input', {
            style: styles.input,
            placeholder: t('cardChatPlaceholder'),
            'aria-label': t('cardChat'),
            disabled: true,
          }),
        ),
      )
      return h(
        'article',
        { style: fluid ? { ...styles.aiCard, width: '100%', height: '100%' } : styles.aiCard, 'aria-label': item.title },
        h(
          'div',
          { style: styles.aiCardHead },
          h('span', { style: styles.aiCardTitle }, item.title),
          h('span', { style: styles.spacer }),
          h(AgentPaneToggleButton, { t, open: agentOpen, onToggle: toggleAgentOpen }),
          h('button', { type: 'button', style: styles.btnSmall, onClick: () => onAct && onAct('done', item) }, t('actDone')),
          h('button', { type: 'button', style: styles.btnSmall, onClick: () => onAct && onAct('later', item) }, t('actLater')),
          h('button', { type: 'button', style: styles.btnSmall, onClick: () => onAct && onAct('delete', item) }, t('actDelete')),
        ),
        h(AgentSplitPane, {
          t,
          open: agentOpen,
          storageKey: 'agentSideTodo',
          main: h(
            'div',
            { style: styles.aiCardTop },
            h('p', { style: styles.sectionTitle }, t('cardPendingContent')),
            h('p', { style: styles.muted }, item.summary || t('emptyList')),
          ),
          agent: chatPane,
        }),
      )
    }

    // ---- 设置 --------------------------------------------------------------
    const OAUTH_GOOGLE_CLIENT_ID_KEY = 'dsh-mail:oauthGoogleClientId'
    const OAUTH_MS_CLIENT_ID_KEY = 'dsh-mail:oauthMicrosoftClientId'
    const OAUTH_MS_TENANT_ID_KEY = 'dsh-mail:oauthMicrosoftTenantId'

    function readStoredOAuthValue(key) {
      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function') {
          return String(localStorage.getItem(key) || '').trim()
        }
      } catch {
        // SSR 或受限环境下忽略
      }
      return ''
    }

    function writeStoredOAuthValue(key, value) {
      try {
        if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
          const cleaned = String(value || '').trim()
          if (cleaned) localStorage.setItem(key, cleaned)
        }
      } catch {
        // 写不进去不影响流程
      }
    }

    function openExternalAuthUrl(url) {
      try {
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(url, '_blank', 'noopener,noreferrer')
        }
      } catch {
        // 弹窗被拦截时用户可点击手动链接
      }
    }

    async function copyTextSafe(text) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(String(text || ''))
          return true
        }
      } catch {
        // 忽略剪贴板权限错误
      }
      return false
    }

    function accountProviderBadge(account, t) {
      const provider = String((account && account.provider) || 'custom').toLowerCase()
      const authType = String((account && account.authType) || 'password').toLowerCase()
      if (provider === 'gmail') {
        return authType === 'oauth2' ? t('accountBadgeGmailOAuth') : t('accountBadgeGmailAppPassword')
      }
      if (provider === 'microsoft') {
        return t('accountBadgeMicrosoftOAuth')
      }
      if (authType === 'oauth2') {
        return t('accountBadgeOAuth')
      }
      return ''
    }

    function AccountRow({ t, account, onChanged }) {
      const isOAuth = String(account.authType || 'password').toLowerCase() === 'oauth2'
      const isGraph = String(account.protocol || 'imap').toLowerCase() === 'graph'
      const isGmail = String(account.provider || 'custom').toLowerCase() === 'gmail'
      const oauthCfg = (account.oauthConfig && typeof account.oauthConfig === 'object') ? account.oauthConfig : {}
      const oauthProvider = String(
        oauthCfg.provider || (isGraph ? 'microsoft' : isGmail ? 'google' : account.provider || 'google'),
      ).toLowerCase()
      const isMicrosoftOAuth = oauthProvider === 'microsoft' || isGraph
      const badgeText = accountProviderBadge(account, t)

      const [busy, setBusy] = React.useState(null)
      const [note, setNote] = React.useState(null)
      const [editing, setEditing] = React.useState(false)
      const [password, setPassword] = React.useState('')
      const [reauthOpen, setReauthOpen] = React.useState(false)
      const [reauthClientId, setReauthClientId] = React.useState(
        () =>
          String(oauthCfg.clientId || '') ||
          (isMicrosoftOAuth
            ? readStoredOAuthValue(OAUTH_MS_CLIENT_ID_KEY)
            : readStoredOAuthValue(OAUTH_GOOGLE_CLIENT_ID_KEY)),
      )
      const [reauthTenantId, setReauthTenantId] = React.useState(
        () => String(oauthCfg.tenantId || '') || readStoredOAuthValue(OAUTH_MS_TENANT_ID_KEY) || 'common',
      )
      const [reauthClientSecret, setReauthClientSecret] = React.useState('')
      const [reauthFlow, setReauthFlow] = React.useState(null)
      const [reauthCopied, setReauthCopied] = React.useState(false)
      const [signing, setSigning] = React.useState(false)
      const [signature, setSignature] = React.useState(account.signatureHtml || '')
      const [preview, setPreview] = React.useState(false)
      const [previewImages, setPreviewImages] = React.useState({})
      const [imageCid, setImageCid] = React.useState('')
      const fileRef = React.useRef(null)

      React.useEffect(() => {
        if (!reauthFlow || reauthFlow.status !== 'pending') return undefined
        let cancelled = false
        const timer = setInterval(async () => {
          try {
            const next = await call('/oauth/status', { flowId: reauthFlow.flowId })
            if (cancelled || !next) return
            setReauthFlow(next)
            if (next.status === 'completed') {
              setBusy(null)
              setReauthOpen(false)
              setReauthClientSecret('')
              setReauthFlow(null)
              setNote(t('accountOAuthReauthCompleted'))
              if (onChanged) onChanged()
            } else if (next.status === 'error') {
              setBusy(null)
              setNote(`${t('accountFailed')}: ${next.error || 'OAuth error'}`)
            } else if (next.status === 'cancelled') {
              setBusy(null)
              setNote(t('accountOAuthCancelled'))
            }
          } catch (error) {
            if (!cancelled) {
              setBusy(null)
              setReauthFlow(null)
              setNote(error.message)
            }
          }
        }, 1500)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [reauthFlow && reauthFlow.flowId, reauthFlow && reauthFlow.status])

      React.useEffect(() => {
        if (!preview || typeof fetch !== 'function' || typeof FileReader === 'undefined') return undefined
        const cids = [...new Set([...String(signature || '').matchAll(/cid:([A-Za-z0-9_\-]+)/g)].map((m) => m[1]))]
        if (cids.length === 0) return undefined
        let cancelled = false
        void (async () => {
          const next = {}
          for (const cid of cids) {
            const id = cid.replace(/^sig_/, '')
            try {
              const res = await fetch(`${API}/accounts/signature/image/raw?id=${encodeURIComponent(id)}`)
              if (!res.ok) continue
              const blob = await res.blob()
              const dataUrl = await new Promise((resolve) => {
                const reader = new FileReader()
                reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
                reader.onerror = () => resolve('')
                reader.readAsDataURL(blob)
              })
              if (dataUrl) next[cid] = dataUrl
            } catch {
              // 单张图片预览失败不阻塞其余内容
            }
          }
          if (!cancelled) setPreviewImages(next)
        })()
        return () => {
          cancelled = true
        }
      }, [preview, signature])

      const savePassword = async () => {
        const cleaned = isGmail ? password.replace(/\s+/g, '') : password
        if (!cleaned.trim() || busy !== null) return
        setBusy('password')
        setNote(null)
        try {
          await call('/accounts/password', { id: account.id, password: cleaned })
          setPassword('')
          setEditing(false)
          setNote(t('accountPasswordSaved'))
          if (onChanged) onChanged()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(null)
        }
      }

      const startReauth = async () => {
        if (busy !== null) return
        const trimmedClientId = reauthClientId.trim() || String(oauthCfg.clientId || '').trim()
        if (!trimmedClientId) {
          setNote(isMicrosoftOAuth ? t('accountOAuthMsClientIdRequired') : t('accountOAuthClientIdRequired'))
          return
        }
        setBusy('reauth')
        setNote(null)
        setReauthCopied(false)
        try {
          if (isMicrosoftOAuth) {
            writeStoredOAuthValue(OAUTH_MS_CLIENT_ID_KEY, trimmedClientId)
            writeStoredOAuthValue(OAUTH_MS_TENANT_ID_KEY, reauthTenantId.trim() || 'common')
          } else if (oauthProvider === 'google') {
            writeStoredOAuthValue(OAUTH_GOOGLE_CLIENT_ID_KEY, trimmedClientId)
          }
          const payload = {
            accountId: account.id,
            provider: isMicrosoftOAuth ? 'microsoft' : oauthProvider,
            clientId: trimmedClientId,
            loginHint: account.address || '',
          }
          if (!isMicrosoftOAuth && reauthClientSecret.trim()) payload.clientSecret = reauthClientSecret.trim()
          if (isMicrosoftOAuth) {
            payload.tenantId = reauthTenantId.trim() || String(oauthCfg.tenantId || '').trim() || 'common'
          } else if (oauthCfg.tenantId) {
            payload.tenantId = oauthCfg.tenantId
          }
          const flow = await call('/oauth/start', payload)
          setReauthFlow(flow)
          if (flow && flow.authUrl) openExternalAuthUrl(flow.authUrl)
        } catch (error) {
          setBusy(null)
          setNote(error.message)
        }
      }

      const cancelReauth = async () => {
        const flowId = reauthFlow && reauthFlow.flowId
        setReauthFlow(null)
        setBusy(null)
        if (flowId) {
          try {
            await call('/oauth/cancel', { flowId })
          } catch {
            // 忽略取消时的竞态错误
          }
        }
        setNote(t('accountOAuthCancelled'))
      }

      /** 选本地图片 → 上传到 Core → 往签名里插 <img src="cid:..."> */
      const uploadImage = async (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file || busy !== null) return
        setBusy('image')
        setNote(null)
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          let binary = ''
          for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index])
          const value = await call('/accounts/signature/image', {
            accountId: account.id,
            filename: file.name || 'logo.png',
            contentBase64: btoa(binary),
          })
          const cid = value && value.cid
          if (!cid) throw new Error(t('accountSignatureImageFailed'))
          setImageCid(cid)
          setSignature((prev) => `${prev}${prev.trim() ? '\n' : ''}<img src="cid:${cid}" width="120" alt="logo">`)
          setNote(t('accountSignatureImageAdded'))
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(null)
        }
      }

      const saveSignature = async () => {
        if (busy !== null) return
        setBusy('signature')
        setNote(null)
        try {
          const value = await call('/accounts/signature', { accountId: account.id, html: signature })
          setSignature((value && value.signatureHtml) || '')
          setSigning(false)
          setNote(t('accountSignatureSaved'))
          if (onChanged) onChanged()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(null)
        }
      }

      const test = async () => {
        setBusy('test')
        setNote(null)
        try {
          const value = await call('/accounts/test', { id: account.id })
          setNote(`${t('accountTestOk')} ${(value.folders || []).length}`)
        } catch (error) {
          setNote(`${t('accountTestFailed')}: ${error.message}`)
        } finally {
          setBusy(null)
        }
      }

      const remove = async () => {
        setBusy('remove')
        setNote(null)
        try {
          await call('/accounts/remove', { id: account.id })
          if (onChanged) onChanged()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(null)
        }
      }

      return h(
        'div',
        { style: styles.accountCard },
        h(
          'div',
          { style: styles.accountHead },
          h(
            'div',
            { style: styles.accountIdentity },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('div', { style: styles.accountName }, account.displayName || account.address),
              badgeText
                ? h('span', { style: styles.providerBadge, 'data-account-provider-badge': 'true' }, badgeText)
                : null,
            ),
            account.displayName ? h('div', { style: styles.muted }, account.address) : null,
            h(
              'div',
              { style: styles.accountEndpoint, 'data-account-endpoint': isGraph ? 'graph' : 'server' },
              isGraph
                ? t('accountGraphEndpoint')
                : `${account.imapHost}:${account.imapPort} · ${String(account.imapSecurity || '').toUpperCase()}`,
              account.hasCredential ? '' : ` · ${t('accountNoCredential')}`,
            ),
          ),
          h(
            'div',
            { style: styles.accountActions },
            h(
              'button',
              { type: 'button', style: styles.btnSmall, disabled: busy !== null, onClick: test },
              busy === 'test' ? t('accountTesting') : t('accountTest'),
            ),
            isOAuth
              ? h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnSmall,
                    'data-account-reauth': 'true',
                    disabled: busy !== null && busy !== 'reauth',
                    onClick: () => {
                      setReauthOpen((prev) => !prev)
                      setReauthClientSecret('')
                    },
                  },
                  t('accountReauthorize'),
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnSmall,
                    disabled: busy !== null,
                    onClick: () => {
                      setEditing((prev) => !prev)
                      setPassword('')
                    },
                  },
                  t('accountPassword'),
                ),
            h(
              'button',
              {
                type: 'button',
                style: styles.btnSmall,
                disabled: busy !== null,
                onClick: () => {
                  setSigning((prev) => !prev)
                  setSignature(account.signatureHtml || '')
                },
              },
              t('accountSignature'),
            ),
            h(
              'button',
              { type: 'button', style: styles.dangerBtn, disabled: busy !== null, onClick: remove },
              t('accountRemove'),
            ),
          ),
        ),
        !isOAuth && editing
          ? h(
              'div',
              { style: styles.accountPasswordRow },
              h('input', {
                type: 'password',
                value: password,
                placeholder: isGmail ? t('accountGmailAppPasswordPlaceholder') : t('accountPasswordPlaceholder'),
                onChange: (event) => setPassword(event.target.value),
                style: { ...styles.textInput, flex: 1, minWidth: 0 },
              }),
              h(
                'button',
                { type: 'button', style: styles.btn, disabled: busy !== null || !password.trim(), onClick: savePassword },
                busy === 'password' ? t('saving') : t('save'),
              ),
              h('button', { type: 'button', style: styles.btnSmall, onClick: () => setEditing(false) }, t('cancel')),
            )
          : null,
        isOAuth && reauthOpen
          ? h(
              'div',
              { style: styles.oauthBox },
              h('p', { style: { ...styles.muted, margin: 0 } }, isMicrosoftOAuth ? t('accountReauthorizeMsHint') : t('accountReauthorizeHint')),
              h(
                'div',
                { style: styles.formGrid },
                h(
                  'label',
                  { style: styles.field },
                  h('span', { style: styles.label }, isMicrosoftOAuth ? t('accountOAuthMsClientId') : t('accountOAuthClientId')),
                  h('input', {
                    style: styles.textInput,
                    value: reauthClientId,
                    placeholder: isMicrosoftOAuth ? t('accountOAuthMsClientIdPlaceholder') : t('accountOAuthClientIdPlaceholder'),
                    onChange: (event) => setReauthClientId(event.target.value),
                  }),
                ),
                isMicrosoftOAuth
                  ? h(
                      'label',
                      { style: styles.field },
                      h('span', { style: styles.label }, t('accountOAuthMsTenantId')),
                      h('input', {
                        style: styles.textInput,
                        value: reauthTenantId,
                        placeholder: 'common',
                        onChange: (event) => setReauthTenantId(event.target.value),
                      }),
                    )
                  : h(
                      'label',
                      { style: styles.field },
                      h('span', { style: styles.label }, t('accountOAuthClientSecret')),
                      h('input', {
                        type: 'password',
                        style: styles.textInput,
                        value: reauthClientSecret,
                        placeholder: t('accountOAuthClientSecretReusePlaceholder'),
                        autoComplete: 'off',
                        onChange: (event) => setReauthClientSecret(event.target.value),
                      }),
                    ),
              ),
              reauthFlow && reauthFlow.status === 'pending'
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthWaiting')),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                      h(
                        'a',
                        {
                          href: reauthFlow.authUrl,
                          target: '_blank',
                          rel: 'noopener noreferrer',
                          style: { ...styles.btnSmall, textDecoration: 'none' },
                        },
                        t('accountOAuthOpenPage'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          style: styles.btnSmall,
                          onClick: async () => {
                            if (await copyTextSafe(reauthFlow.authUrl)) setReauthCopied(true)
                          },
                        },
                        reauthCopied ? t('accountOAuthCopied') : t('accountOAuthCopyLink'),
                      ),
                      h('button', { type: 'button', style: styles.btnSmall, onClick: cancelReauth }, t('accountOAuthCancel')),
                    ),
                  )
                : h(
                    'div',
                    { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                    h(
                      'button',
                      { type: 'button', style: styles.btn, disabled: busy !== null, onClick: startReauth },
                      busy === 'reauth' ? t('accountOAuthStarting') : t('accountReauthorizeStart'),
                    ),
                    h('button', { type: 'button', style: styles.btnSmall, onClick: () => setReauthOpen(false) }, t('cancel')),
                  ),
            )
          : null,
        signing
          ? h(
              'div',
              { style: styles.accountSignatureBox },
              h('p', { style: styles.formHint }, t('accountSignatureHint')),
              h('textarea', {
                style: { ...styles.textArea, minHeight: 90, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
                value: signature,
                placeholder: t('accountSignaturePlaceholder'),
                onChange: (event) => setSignature(event.target.value),
              }),
              h('input', {
                ref: fileRef,
                type: 'file',
                accept: 'image/png,image/jpeg,image/gif,image/webp',
                style: { display: 'none' },
                onChange: uploadImage,
              }),
              h(
                'div',
                { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnSmall,
                    disabled: busy !== null,
                    onClick: () => fileRef.current && fileRef.current.click(),
                  },
                  busy === 'image' ? t('saving') : t('accountSignatureImage'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: styles.btnSmall,
                    onClick: () =>
                      setSignature((prev) => `${prev}${prev.trim() ? '\n' : ''}${signatureCardTemplate(imageCid)}`),
                  },
                  t('accountSignatureTemplate'),
                ),
                h(
                  'button',
                  { type: 'button', style: styles.btnSmall, onClick: () => setPreview((prev) => !prev) },
                  preview ? t('accountSignatureHidePreview') : t('accountSignaturePreview'),
                ),
              ),
              preview
                ? h('iframe', {
                    title: 'signature preview',
                    sandbox: '',
                    srcDoc: signaturePreviewDoc(signature, previewImages),
                    style: styles.signaturePreview,
                  })
                : null,
              h(
                'div',
                { style: { display: 'flex', gap: 8 } },
                h(
                  'button',
                  { type: 'button', style: styles.btn, disabled: busy !== null, onClick: saveSignature },
                  busy === 'signature' ? t('saving') : t('save'),
                ),
                h('button', { type: 'button', style: styles.btnSmall, onClick: () => setSigning(false) }, t('cancel')),
              ),
            )
          : null,
        note ? h('div', { style: styles.accountNote }, note) : null,
      )
    }

    // 端口按「协议 × 加密方式」推断，与 Core / Host 保持一致
    const PORT_DEFAULTS = {
      imap: { ssl: '993', starttls: '143', none: '143' },
      pop3: { ssl: '995', starttls: '110', none: '110' },
      smtp: { ssl: '465', starttls: '587', none: '25' },
    }

    function portTable(channel) {
      return PORT_DEFAULTS[channel] || PORT_DEFAULTS.imap
    }

    function defaultPort(channel, security) {
      const table = portTable(channel)
      return table[security] || table.ssl
    }

    /** 端口仍停留在某个默认值时，才跟着协议/加密方式自动改，避免覆盖用户手填的端口。 */
    function isDefaultPort(channel, value) {
      return Object.values(portTable(channel)).includes(String(value ?? '').trim())
    }

    function AccountForm({ t, onSaved, initialPreset = 'custom', initialGmailAuthMode = 'app_password' }) {
      const makeBlank = (targetPreset = 'custom') =>
        targetPreset === 'gmail'
          ? {
              address: '',
              displayName: '',
              protocol: 'imap',
              imapHost: 'imap.gmail.com',
              imapPort: '993',
              imapSecurity: 'ssl',
              username: '',
              password: '',
              smtpHost: 'smtp.gmail.com',
              smtpPort: '465',
              smtpSecurity: 'ssl',
            }
          : {
              address: '',
              displayName: '',
              protocol: 'imap',
              imapHost: '',
              imapPort: defaultPort('imap', 'ssl'),
              imapSecurity: 'ssl',
              username: '',
              password: '',
              smtpHost: '',
              smtpPort: defaultPort('smtp', 'ssl'),
              smtpSecurity: 'ssl',
            }

      const [preset, setPreset] = React.useState(
        ['custom', 'gmail', 'microsoft'].includes(initialPreset) ? initialPreset : 'custom',
      )
      const [gmailAuthMode, setGmailAuthMode] = React.useState(
        initialGmailAuthMode === 'oauth2' ? 'oauth2' : 'app_password',
      )
      const [showAdvanced, setShowAdvanced] = React.useState(false)
      const [draft, setDraft] = React.useState(() => makeBlank(initialPreset))
      const [oauthClientId, setOauthClientId] = React.useState(() => readStoredOAuthValue(OAUTH_GOOGLE_CLIENT_ID_KEY))
      const [oauthClientSecret, setOauthClientSecret] = React.useState('')
      const [msClientId, setMsClientId] = React.useState(() => readStoredOAuthValue(OAUTH_MS_CLIENT_ID_KEY))
      const [msTenantId, setMsTenantId] = React.useState(() => readStoredOAuthValue(OAUTH_MS_TENANT_ID_KEY) || 'common')
      const [oauthDisplayName, setOauthDisplayName] = React.useState('')
      const [oauthLoginHint, setOauthLoginHint] = React.useState('')
      const [oauthFlow, setOauthFlow] = React.useState(null)
      const [oauthCopied, setOauthCopied] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [savedNote, setSavedNote] = React.useState(null)
      // 用户名默认跟随邮箱地址；用户自己改过之后就不再覆盖
      const usernameTouched = React.useRef(false)

      React.useEffect(() => {
        if (!oauthFlow || oauthFlow.status !== 'pending') return undefined
        let cancelled = false
        const timer = setInterval(async () => {
          try {
            const next = await call('/oauth/status', { flowId: oauthFlow.flowId })
            if (cancelled || !next) return
            setOauthFlow(next)
            if (next.status === 'completed') {
              const isMsFlow = next.provider === 'microsoft' || (next.result && next.result.protocol === 'graph')
              const createdAccountId = next.result && next.result.accountId
              if (isMsFlow && createdAccountId) {
                try {
                  await call('/folders', { accountId: createdAccountId, refresh: true })
                  await call('/sync', { accountId: createdAccountId, folder: 'INBOX' })
                } catch {
                  // 首次同步失败不影响已完成的 OAuth 账号创建
                }
              }
              if (cancelled) return
              setBusy(false)
              setOauthClientSecret('')
              setOauthDisplayName('')
              setOauthLoginHint('')
              setOauthFlow(null)
              setSavedNote(isMsFlow ? t('accountOAuthMsCompleted') : t('accountOAuthCompleted'))
              if (onSaved) onSaved()
            } else if (next.status === 'error') {
              setBusy(false)
              setError(next.error || 'OAuth error')
            } else if (next.status === 'cancelled') {
              setBusy(false)
              setSavedNote(t('accountOAuthCancelled'))
            }
          } catch (e) {
            if (!cancelled) {
              setBusy(false)
              setOauthFlow(null)
              setError(e.message)
            }
          }
        }, 1500)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [oauthFlow && oauthFlow.flowId, oauthFlow && oauthFlow.status])

      const selectPreset = (nextPreset) => {
        if (nextPreset === preset) return
        setPreset(nextPreset)
        setError(null)
        setSavedNote(null)
        setShowAdvanced(false)
        setDraft((prev) => {
          const base = makeBlank(nextPreset)
          return {
            ...base,
            address: prev.address,
            displayName: prev.displayName,
            username: usernameTouched.current ? prev.username : prev.address,
          }
        })
      }

      const update = (key) => (event) => {
        const value = event.target.value
        if (key === 'username') usernameTouched.current = value.trim().length > 0
        setDraft((prev) => {
          const next = { ...prev, [key]: value }
          if (key === 'address' && !usernameTouched.current) {
            next.username = value
          }
          if (key === 'protocol' && isDefaultPort(prev.protocol, prev.imapPort)) {
            next.imapPort = defaultPort(value, prev.imapSecurity)
          }
          if (key === 'imapSecurity' && isDefaultPort(prev.protocol, prev.imapPort)) {
            next.imapPort = defaultPort(prev.protocol, value)
          }
          if (key === 'smtpSecurity' && isDefaultPort('smtp', prev.smtpPort)) {
            next.smtpPort = defaultPort('smtp', value)
          }
          return next
        })
      }

      const submit = async (event) => {
        event.preventDefault()
        if (preset === 'gmail' && gmailAuthMode === 'oauth2') {
          await startGoogleOAuth()
          return
        }
        if (preset === 'microsoft') {
          await startMicrosoftOAuth()
          return
        }
        setBusy(true)
        setError(null)
        setSavedNote(null)
        try {
          const isGmail = preset === 'gmail'
          const cleanedPassword = isGmail ? draft.password.replace(/\s+/g, '') : draft.password
          await call('/accounts/add', {
            ...draft,
            provider: isGmail ? 'gmail' : 'custom',
            authType: 'password',
            imapHost: isGmail ? draft.imapHost.trim() || 'imap.gmail.com' : draft.imapHost.trim(),
            smtpHost: isGmail ? draft.smtpHost.trim() || 'smtp.gmail.com' : draft.smtpHost.trim(),
            username: draft.username.trim() || draft.address.trim(),
            password: cleanedPassword,
            imapPort: Number(draft.imapPort),
            smtpPort: Number(draft.smtpPort),
          })
          setDraft(makeBlank(preset))
          usernameTouched.current = false
          setSavedNote(t('accountSaved'))
          if (onSaved) onSaved()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy(false)
        }
      }

      const startGoogleOAuth = async () => {
        const trimmedClientId = oauthClientId.trim()
        if (!trimmedClientId) {
          setError(t('accountOAuthClientIdRequired'))
          return
        }
        setBusy(true)
        setError(null)
        setSavedNote(null)
        setOauthCopied(false)
        try {
          writeStoredOAuthValue(OAUTH_GOOGLE_CLIENT_ID_KEY, trimmedClientId)
          const payload = {
            provider: 'google',
            clientId: trimmedClientId,
          }
          if (oauthClientSecret.trim()) payload.clientSecret = oauthClientSecret.trim()
          if (oauthDisplayName.trim()) payload.displayName = oauthDisplayName.trim()
          if (oauthLoginHint.trim()) payload.loginHint = oauthLoginHint.trim()
          const flow = await call('/oauth/start', payload)
          setOauthFlow(flow)
          if (flow && flow.authUrl) openExternalAuthUrl(flow.authUrl)
        } catch (e) {
          setBusy(false)
          setError(e.message)
        }
      }

      const startMicrosoftOAuth = async () => {
        const trimmedClientId = msClientId.trim()
        if (!trimmedClientId) {
          setError(t('accountOAuthMsClientIdRequired'))
          return
        }
        const trimmedTenantId = msTenantId.trim() || 'common'
        setBusy(true)
        setError(null)
        setSavedNote(null)
        setOauthCopied(false)
        try {
          writeStoredOAuthValue(OAUTH_MS_CLIENT_ID_KEY, trimmedClientId)
          writeStoredOAuthValue(OAUTH_MS_TENANT_ID_KEY, trimmedTenantId)
          const payload = {
            provider: 'microsoft',
            clientId: trimmedClientId,
            tenantId: trimmedTenantId,
          }
          if (oauthDisplayName.trim()) payload.displayName = oauthDisplayName.trim()
          if (oauthLoginHint.trim()) payload.loginHint = oauthLoginHint.trim()
          const flow = await call('/oauth/start', payload)
          setOauthFlow(flow)
          if (flow && flow.authUrl) openExternalAuthUrl(flow.authUrl)
        } catch (e) {
          setBusy(false)
          setError(e.message)
        }
      }

      const cancelGoogleOAuth = async () => {
        const flowId = oauthFlow && oauthFlow.flowId
        setOauthFlow(null)
        setBusy(false)
        if (flowId) {
          try {
            await call('/oauth/cancel', { flowId })
          } catch {
            // 忽略取消竞态错误
          }
        }
        setSavedNote(t('accountOAuthCancelled'))
      }

      const field = (labelKey, key, extra) =>
        h(
          'label',
          { style: styles.field },
          h('span', { style: styles.label }, t(labelKey)),
          h('input', { style: styles.textInput, value: draft[key], onChange: update(key), ...extra }),
        )

      const selectField = (labelKey, key, options) =>
        h(
          'label',
          { style: styles.field },
          h('span', { style: styles.label }, t(labelKey)),
          h(
            'select',
            { className: 'dsh-mail-select', style: styles.textInput, value: draft[key], onChange: update(key) },
            options.map(([value, labelKey2]) => h('option', { key: value, value }, t(labelKey2))),
          ),
        )

      const SECURITY_OPTIONS = [
        ['ssl', 'securitySsl'],
        ['starttls', 'securityStarttls'],
        ['none', 'securityNone'],
      ]

      const PRESET_OPTIONS = [
        ['custom', 'accountPresetCustom'],
        ['gmail', 'accountPresetGmail'],
        ['microsoft', 'accountPresetMicrosoft'],
      ]

      return h(
        'form',
        {
          style: { marginTop: 4, display: 'flex', flexDirection: 'column', gap: 12 },
          'data-account-preset': preset,
          onSubmit: submit,
        },
        h('p', { style: { ...styles.sectionTitle, margin: 0 } }, t('accountAdd')),
        h(
          'div',
          { style: styles.providerTabs, role: 'tablist', 'aria-label': t('accountPresetLabel') },
          PRESET_OPTIONS.map(([id, labelKey]) =>
            h(
              'button',
              {
                key: id,
                type: 'button',
                role: 'tab',
                'aria-selected': preset === id ? 'true' : 'false',
                'data-preset-tab': id,
                style: preset === id ? styles.providerTabActive : styles.providerTab,
                onClick: () => selectPreset(id),
              },
              t(labelKey),
            ),
          ),
        ),
        preset === 'gmail'
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { style: styles.providerTabs, role: 'radiogroup', 'aria-label': t('accountGmailAuthModeLabel') },
                [
                  ['app_password', 'accountGmailModeAppPassword'],
                  ['oauth2', 'accountGmailModeOAuth'],
                ].map(([mode, labelKey]) =>
                  h(
                    'button',
                    {
                      key: mode,
                      type: 'button',
                      'data-gmail-auth-mode': mode,
                      'aria-pressed': gmailAuthMode === mode ? 'true' : 'false',
                      style: gmailAuthMode === mode ? styles.providerTabActive : styles.providerTab,
                      onClick: () => {
                        setGmailAuthMode(mode)
                        setError(null)
                        setSavedNote(null)
                      },
                    },
                    t(labelKey),
                  ),
                ),
              ),
              gmailAuthMode === 'app_password'
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { style: styles.formGrid },
                      field('accountAddress', 'address', {
                        type: 'email',
                        required: true,
                        autoComplete: 'off',
                        placeholder: 'you@gmail.com',
                      }),
                      field('accountDisplayName', 'displayName', { autoComplete: 'off' }),
                      field('accountGmailAppPasswordLabel', 'password', {
                        type: 'password',
                        required: true,
                        autoComplete: 'new-password',
                        placeholder: t('accountGmailAppPasswordPlaceholder'),
                      }),
                    ),
                    h('p', { style: { ...styles.muted, margin: 0 } }, t('accountGmailAppPasswordGuide')),
                    h('p', { style: { ...styles.muted, margin: 0 } }, t('accountGmailServerPresetSummary')),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: { ...styles.btnSmall, alignSelf: 'flex-start' },
                        onClick: () => setShowAdvanced((prev) => !prev),
                      },
                      showAdvanced ? t('accountHideAdvancedServer') : t('accountShowAdvancedServer'),
                    ),
                    showAdvanced
                      ? h(
                          'div',
                          { style: styles.formGrid },
                          field('accountHostImap', 'imapHost', { placeholder: 'imap.gmail.com', autoComplete: 'off' }),
                          field('accountImapPort', 'imapPort', { type: 'number', min: 1, max: 65535 }),
                          selectField('accountSecurity', 'imapSecurity', SECURITY_OPTIONS),
                          field('accountUsername', 'username', { autoComplete: 'off', placeholder: 'you@gmail.com' }),
                          field('smtpHost', 'smtpHost', { placeholder: 'smtp.gmail.com', autoComplete: 'off' }),
                          field('smtpPort', 'smtpPort', { type: 'number', min: 1, max: 65535 }),
                          selectField('smtpSecurity', 'smtpSecurity', SECURITY_OPTIONS),
                        )
                      : null,
                    h('p', { style: { ...styles.muted, margin: 0 } }, t('passwordHint')),
                  )
                : h(
                    'div',
                    { style: styles.oauthBox, 'data-gmail-oauth-panel': 'true' },
                    h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthGoogleGuide')),
                    h(
                      'div',
                      { style: styles.formGrid },
                      h(
                        'label',
                        { style: styles.field },
                        h('span', { style: styles.label }, t('accountOAuthClientId')),
                        h('input', {
                          style: styles.textInput,
                          value: oauthClientId,
                          placeholder: t('accountOAuthClientIdPlaceholder'),
                          autoComplete: 'off',
                          onChange: (event) => setOauthClientId(event.target.value),
                        }),
                      ),
                      h(
                        'label',
                        { style: styles.field },
                        h('span', { style: styles.label }, t('accountOAuthClientSecret')),
                        h('input', {
                          type: 'password',
                          style: styles.textInput,
                          value: oauthClientSecret,
                          placeholder: t('accountOAuthClientSecretPlaceholder'),
                          autoComplete: 'off',
                          onChange: (event) => setOauthClientSecret(event.target.value),
                        }),
                      ),
                      h(
                        'label',
                        { style: styles.field },
                        h('span', { style: styles.label }, t('accountDisplayName')),
                        h('input', {
                          style: styles.textInput,
                          value: oauthDisplayName,
                          autoComplete: 'off',
                          onChange: (event) => setOauthDisplayName(event.target.value),
                        }),
                      ),
                      h(
                        'label',
                        { style: styles.field },
                        h('span', { style: styles.label }, t('accountOAuthLoginHint')),
                        h('input', {
                          type: 'email',
                          style: styles.textInput,
                          value: oauthLoginHint,
                          placeholder: 'you@gmail.com',
                          autoComplete: 'off',
                          onChange: (event) => setOauthLoginHint(event.target.value),
                        }),
                      ),
                    ),
                    oauthFlow && oauthFlow.status === 'pending'
                      ? h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                          h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthWaiting')),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                            h(
                              'a',
                              {
                                href: oauthFlow.authUrl,
                                target: '_blank',
                                rel: 'noopener noreferrer',
                                style: { ...styles.btnSmall, textDecoration: 'none' },
                              },
                              t('accountOAuthOpenPage'),
                            ),
                            h(
                              'button',
                              {
                                type: 'button',
                                style: styles.btnSmall,
                                onClick: async () => {
                                  if (await copyTextSafe(oauthFlow.authUrl)) setOauthCopied(true)
                                },
                              },
                              oauthCopied ? t('accountOAuthCopied') : t('accountOAuthCopyLink'),
                            ),
                            h(
                              'button',
                              { type: 'button', style: styles.btnSmall, onClick: cancelGoogleOAuth },
                              t('accountOAuthCancel'),
                            ),
                          ),
                        )
                      : h(
                          'button',
                          {
                            type: 'button',
                            style: { ...styles.btn, alignSelf: 'flex-start' },
                            disabled: busy,
                            onClick: startGoogleOAuth,
                          },
                          busy ? t('accountOAuthStarting') : t('accountOAuthGoogleSignIn'),
                        ),
                  ),
            )
          : preset === 'microsoft'
            ? h(
                'div',
                { style: styles.oauthBox, 'data-microsoft-oauth-panel': 'true' },
                h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthMsGuide')),
                h(
                  'div',
                  { style: styles.formGrid },
                  h(
                    'label',
                    { style: styles.field },
                    h('span', { style: styles.label }, t('accountOAuthMsClientId')),
                    h('input', {
                      style: styles.textInput,
                      value: msClientId,
                      placeholder: t('accountOAuthMsClientIdPlaceholder'),
                      autoComplete: 'off',
                      onChange: (event) => setMsClientId(event.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { style: styles.field },
                    h('span', { style: styles.label }, t('accountOAuthMsTenantId')),
                    h('input', {
                      style: styles.textInput,
                      value: msTenantId,
                      placeholder: 'common',
                      autoComplete: 'off',
                      onChange: (event) => setMsTenantId(event.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { style: styles.field },
                    h('span', { style: styles.label }, t('accountDisplayName')),
                    h('input', {
                      style: styles.textInput,
                      value: oauthDisplayName,
                      autoComplete: 'off',
                      onChange: (event) => setOauthDisplayName(event.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { style: styles.field },
                    h('span', { style: styles.label }, t('accountOAuthMsLoginHint')),
                    h('input', {
                      type: 'email',
                      style: styles.textInput,
                      value: oauthLoginHint,
                      placeholder: 'you@company.com',
                      autoComplete: 'off',
                      onChange: (event) => setOauthLoginHint(event.target.value),
                    }),
                  ),
                ),
                h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthMsTenantHint')),
                oauthFlow && oauthFlow.status === 'pending' && oauthFlow.provider === 'microsoft'
                  ? h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                      h('p', { style: { ...styles.muted, margin: 0 } }, t('accountOAuthMsWaiting')),
                      h(
                        'div',
                        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                        h(
                          'a',
                          {
                            href: oauthFlow.authUrl,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            style: { ...styles.btnSmall, textDecoration: 'none' },
                          },
                          t('accountOAuthOpenPage'),
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            style: styles.btnSmall,
                            onClick: async () => {
                              if (await copyTextSafe(oauthFlow.authUrl)) setOauthCopied(true)
                            },
                          },
                          oauthCopied ? t('accountOAuthCopied') : t('accountOAuthCopyLink'),
                        ),
                        h(
                          'button',
                          { type: 'button', style: styles.btnSmall, onClick: cancelGoogleOAuth },
                          t('accountOAuthCancel'),
                        ),
                      ),
                    )
                  : h(
                      'button',
                      {
                        type: 'button',
                        style: { ...styles.btn, alignSelf: 'flex-start' },
                        disabled: busy,
                        onClick: startMicrosoftOAuth,
                      },
                      busy ? t('accountOAuthStarting') : t('accountOAuthMsSignIn'),
                    ),
              )
            : h(
                React.Fragment,
                null,
                h(
                  'div',
                  { style: styles.formGrid },
                  field('accountAddress', 'address', { type: 'email', required: true, autoComplete: 'off' }),
                  field('accountDisplayName', 'displayName', { autoComplete: 'off' }),
                  selectField('protocolLabel', 'protocol', [
                    ['imap', 'protocolImap'],
                    ['pop3', 'protocolPop3'],
                  ]),
                  field(draft.protocol === 'pop3' ? 'accountHostPop3' : 'accountHostImap', 'imapHost', {
                    required: true,
                    placeholder: draft.protocol === 'pop3' ? 'pop3.example.com' : 'imap.example.com',
                  }),
                  field('accountImapPort', 'imapPort', { type: 'number', min: 1, max: 65535 }),
                  selectField('accountSecurity', 'imapSecurity', SECURITY_OPTIONS),
                  field('accountUsername', 'username', { autoComplete: 'off', placeholder: 'me@example.com' }),
                  field('accountPasswordField', 'password', {
                    type: 'password',
                    required: true,
                    autoComplete: 'new-password',
                  }),
                ),
                h('p', { style: { ...styles.muted, margin: 0 } }, t('usernameHint')),
                h('p', { style: { ...styles.muted, margin: 0 } }, t('passwordHint')),
                h('p', { style: styles.formSubhead }, t('smtpSection')),
                h(
                  'div',
                  { style: styles.formGrid },
                  field('smtpHost', 'smtpHost', { placeholder: 'smtp.example.com', autoComplete: 'off' }),
                  field('smtpPort', 'smtpPort', { type: 'number', min: 1, max: 65535 }),
                  selectField('smtpSecurity', 'smtpSecurity', SECURITY_OPTIONS),
                ),
                h('p', { style: styles.formHint }, t('smtpOptionalHint')),
              ),
        error !== null ? h('p', { style: styles.error }, `${t('accountFailed')}: ${error}`) : null,
        savedNote ? h('p', { style: { ...styles.muted, margin: 0 } }, savedNote) : null,
        preset === 'custom' || (preset === 'gmail' && gmailAuthMode === 'app_password')
          ? h(
              'button',
              { type: 'submit', style: { ...styles.btn, alignSelf: 'flex-start' }, disabled: busy },
              busy ? t('accountSubmitting') : t('accountSubmit'),
            )
          : null,
      )
    }

    /** 自动同步间隔：整数分钟，0 = 不自动同步；写回 profile 配置。 */
    function SyncIntervalField({ t, status, onRefresh }) {
      const stored = status && typeof status.syncIntervalMs === 'number' ? status.syncIntervalMs : 300000
      const current = Math.round(stored / 60000)
      const [minutes, setMinutes] = React.useState(String(current))
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        setMinutes(String(Math.round(stored / 60000)))
      }, [stored])

      const save = async (event) => {
        event.preventDefault()
        const value = Number(minutes)
        if (!Number.isInteger(value) || value < 0) {
          setNote(t('syncIntervalInvalid'))
          return
        }
        setBusy(true)
        setNote(null)
        try {
          await call('/config/sync-interval', { minutes: value })
          setNote(t('syncIntervalSaved'))
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'form',
        { onSubmit: save },
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('settingsSyncInterval')),
          h(
            'span',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'number',
              min: 0,
              step: 1,
              value: minutes,
              onChange: (event) => setMinutes(event.target.value),
              style: { ...styles.textInput, width: 88, padding: '4px 8px' },
            }),
            h('span', { style: styles.rowKey }, t('minute')),
            h('button', { type: 'submit', style: styles.btnSmall, disabled: busy }, t('save')),
          ),
        ),
        h('p', { style: { ...styles.muted, margin: 0 } }, t('settingsSyncIntervalHint')),
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
      )
    }

    /** 备份：手动触发 + 最近备份列表。 */
    function formatBytes(size) {
      const bytes = Number(size)
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    }

    function BackupSection({ t, status }) {
      const [backups, setBackups] = React.useState([])
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [confirmPath, setConfirmPath] = React.useState(null)
      const [manualPath, setManualPath] = React.useState('')
      const dataDir = status && status.core && status.core.dataDir ? status.core.dataDir : ''
      const backupDir = dataDir ? `${dataDir}\\backups` : ''

      const load = React.useCallback(async () => {
        try {
          const value = await call('/backups', {})
          setBackups((value && value.backups) || [])
        } catch {
          setBackups([])
        }
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      const run = async () => {
        if (busy) return
        setBusy(true)
        setNote(null)
        try {
          const value = await call('/backup', {})
          setNote(`${t('backupDone')} · ${formatBytes(value && value.size)}`)
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const restore = async () => {
        if (!confirmPath || busy) return
        setBusy(true)
        setNote(null)
        try {
          const value = await call('/backups/restore', { path: confirmPath })
          setNote(`${t('backupRestored')}: ${String((value && value.restored) || '').split(/[\\/]/).pop()}`)
          setManualPath('')
          await load()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
          setConfirmPath(null)
        }
      }

      const row = (item) =>
        h(
          'div',
          { key: item.path, style: styles.backupRow },
          h(
            'div',
            { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
            h('span', { style: { fontSize: 13 } }, String(item.path).split(/[\\/]/).pop()),
            h('span', { style: styles.muted }, `${formatBytes(item.size)} · ${item.createdAt || ''}`),
          ),
          h(
            'button',
            { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => setConfirmPath(item.path) },
            t('backupRestore'),
          ),
        )

      return h(
        'div',
        null,
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('backupTitle')),
          h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: run }, t('backupNow')),
        ),
        h('p', { style: styles.formHint }, t('settingsBackupHint')),
        backupDir
          ? h('p', { style: { ...styles.formHint, marginBottom: 6 } }, `${t('backupDirLabel')}: ${backupDir}`)
          : null,
        backups.length > 0
          ? h('div', null, backups.slice(0, 5).map(row))
          : h('p', { style: { ...styles.muted, margin: '0 0 6px' } }, t('backupEmpty')),
        h(
          'div',
          { style: styles.backupManualRow },
          h('input', {
            style: { ...styles.textInput, flex: 1, minWidth: 0 },
            value: manualPath,
            placeholder: t('backupRestoreManualHint'),
            onChange: (event) => setManualPath(event.target.value),
          }),
          h(
            'button',
            {
              type: 'button',
              style: styles.btnSmall,
              disabled: busy || !manualPath.trim(),
              onClick: () => setConfirmPath(manualPath.trim()),
            },
            t('backupRestoreManual'),
          ),
        ),
        note ? h('p', { style: { ...styles.muted, margin: '6px 0 0' } }, note) : null,
        confirmPath
          ? h(ConfirmDialog, {
              t,
              title: t('backupRestoreTitle'),
              body: `${String(confirmPath).split(/[\\/]/).pop()} · ${t('backupRestoreBody')}`,
              confirmLabel: t('backupRestore'),
              busy,
              onCancel: () => setConfirmPath(null),
              onConfirm: restore,
            })
          : null,
      )
    }

    /** 数据库位置：展示路径 + 选择目录（切换时复制数据并重启 Core）。 */
    /** 通用路径设置：可直接手填 + 保存；宿主支持目录选择器时再额外给一个按钮。 */
    function PathField({ t, title, hint, pickLabel, savedLabel, loadPath, savePath, onRefresh }) {
      const [path, setPath] = React.useState('')
      const [draft, setDraft] = React.useState('')
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)

      const hostActions = React.useContext(HostActionsContext)
      const canPick = Boolean(hostActions && hostActions.canPickDirectory)

      React.useEffect(() => {
        loadPath()
          .then((value) => {
            setPath(value.path || '')
            setDraft(value.path || '')
          })
          .catch(() => {})
      }, [])

      const apply = async (next) => {
        const target = String(next || '').trim()
        if (!target || busy) return
        setBusy(true)
        setNote(null)
        try {
          const value = await savePath(target)
          setPath(value.path || target)
          setDraft(value.path || target)
          setNote(savedLabel)
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const pick = async () => {
        if (!canPick || busy) return
        setBusy(true)
        setNote(null)
        try {
          const dir = await hostActions.pickDirectory()
          if (dir) await apply(dir)
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        null,
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, title),
          h(
            'span',
            { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 } },
            h('input', {
              type: 'text',
              value: draft,
              spellCheck: false,
              placeholder: path,
              onChange: (event) => setDraft(event.target.value),
              style: { ...styles.textInput, flex: 1, minWidth: 0, padding: '4px 8px' },
            }),
            h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => apply(draft) }, t('save')),
            canPick ? h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: pick }, pickLabel) : null,
          ),
        ),
        h('p', { style: { ...styles.muted, margin: 0 } }, hint),
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
      )
    }

    function DataDirField({ t, onRefresh }) {
      return h(PathField, {
        t,
        title: t('dataDirTitle'),
        hint: t('dataDirHint'),
        pickLabel: t('dataDirPick'),
        savedLabel: t('dataDirSaved'),
        loadPath: () => call('/config/data-dir', {}),
        savePath: (path) => call('/config/data-dir/set', { path }),
        onRefresh,
      })
    }

    /** 邮件工作区：展示路径 + 让用户选目录。 */
    function WorkspaceField({ t, onRefresh }) {
      return h(PathField, {
        t,
        title: t('workspaceTitle'),
        hint: t('workspaceHint'),
        pickLabel: t('workspacePick'),
        savedLabel: t('workspaceSaved'),
        loadPath: () => call('/config/workspace', {}),
        savePath: (path) => call('/config/workspace/set', { path, workspaceId: '' }),
        onRefresh,
      })
    }

    /** 30 天正文清理：先预览，再执行（只清有摘要、未处理完的旧邮件）。 */
    function CleanupSection({ t }) {
      const [note, setNote] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [confirm, setConfirm] = React.useState(false)

      const format = (value) =>
        `${t('cleanupCandidates')} ${value.candidates ?? 0} · ${t('cleanupDone')} ${value.cleaned ?? 0} · ` +
        `${t('cleanupNoSummary')} ${value.skippedNoSummary ?? 0} · ${t('cleanupTodo')} ${value.skippedTodo ?? 0}`

      const run = async (dryRun) => {
        if (busy) return
        setBusy(true)
        setNote(null)
        try {
          const value = await call('/admin/cleanup', { dryRun, olderThanDays: 30 })
          setNote(format(value || {}))
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
          setConfirm(false)
        }
      }

      return h(
        'div',
        null,
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('cleanupTitle')),
          h(
            'span',
            { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => run(true) }, t('cleanupPreview')),
            h('button', { type: 'button', style: styles.btnSmall, disabled: busy, onClick: () => setConfirm(true) }, t('cleanupRun')),
          ),
        ),
        h('p', { style: { ...styles.muted, margin: 0 } }, t('cleanupHint')),
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
        confirm
          ? h(ConfirmDialog, {
              t,
              title: t('cleanupConfirmTitle'),
              body: t('cleanupConfirmBody'),
              confirmLabel: t('cleanupRun'),
              busy,
              onCancel: () => setConfirm(false),
              onConfirm: () => run(false),
            })
          : null,
      )
    }

    /** 可选：DSH Schedule 新邮件自动总结配置与状态展示。 */
    function AutoTriageField({ t, status, onRefresh }) {
      const current = (status && status.autoTriage) || {}
      const [enabled, setEnabled] = React.useState(Boolean(current.enabled))
      const [scheduleId, setScheduleId] = React.useState(current.scheduleId || '')
      const [minSeconds, setMinSeconds] = React.useState(String(Math.max(60, Math.round((current.minIntervalMs || 60_000) / 1000))))
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)

      React.useEffect(() => {
        setEnabled(Boolean(current.enabled))
        setScheduleId(current.scheduleId || '')
        setMinSeconds(String(Math.max(60, Math.round((current.minIntervalMs || 60_000) / 1000))))
      }, [current.enabled, current.scheduleId, current.minIntervalMs])

      const save = async () => {
        if (busy) return
        const trimmedId = scheduleId.trim()
        const seconds = Number(minSeconds)
        if (enabled && !trimmedId) {
          setNote(t('autoTriageScheduleRequired'))
          return
        }
        if (!Number.isInteger(seconds) || seconds < 60) {
          setNote(t('autoTriageIntervalInvalid'))
          return
        }
        setBusy(true)
        setNote(null)
        try {
          await call('/config/auto-triage', {
            enabled,
            scheduleId: trimmedId,
            minIntervalSeconds: seconds,
          })
          setNote(t('autoTriageSaved'))
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const stateText = current.enabled
        ? current.attached
          ? `${t('autoTriageAttached')} · ${t('autoTriageSubmitted')} ${current.submittedCount ?? 0}`
          : t('autoTriageWaitingSchedule')
        : t('autoTriageDisabled')

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 } },
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('autoTriageEnable')),
          h(
            'div',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 10, fontSize: 13 } },
            h(
              'button',
              {
                type: 'button',
                role: 'switch',
                'aria-checked': enabled ? 'true' : 'false',
                'aria-label': t('autoTriageEnable'),
                className: 'dm-switch',
                onClick: () => setEnabled((prev) => !prev),
              },
              h('span', { className: 'dm-switch-thumb' }),
            ),
            h('span', { style: { ...styles.muted, margin: 0 } }, stateText),
          ),
        ),
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('autoTriageScheduleId')),
          h('input', {
            type: 'text',
            value: scheduleId,
            spellCheck: false,
            placeholder: t('autoTriageSchedulePlaceholder'),
            onChange: (event) => setScheduleId(event.target.value),
            style: { ...styles.textInput, flex: 1, minWidth: 0, padding: '5px 10px' },
          }),
        ),
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('autoTriageMinInterval')),
          h(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
            h('input', {
              type: 'number',
              min: 60,
              step: 10,
              value: minSeconds,
              onChange: (event) => setMinSeconds(event.target.value),
              style: { ...styles.textInput, width: 92, padding: '5px 8px' },
            }),
            h('span', { style: styles.muted }, t('autoTriageSeconds')),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: save }, t('save')),
          ),
        ),
        h('p', { style: { ...styles.muted, margin: 0 } }, t('autoTriageHint')),
        current.lastError
          ? h('p', { style: { ...styles.error, margin: 0 } }, `${t('autoTriageLastError')}: ${current.lastError}`)
          : null,
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
      )
    }

    /** 邮件 AI 协作默认模型设置：读取 DSH 模型目录，按提供方分组选择并持久化到插件配置。 */
    function DefaultModelField({ t, status, onRefresh }) {
      const modelCtx = React.useContext(ModelCatalogContext)
      const catalog = modelCtx && modelCtx.catalog
      const loading = Boolean(modelCtx && modelCtx.loading)
      const unavailable = Boolean(modelCtx && modelCtx.unavailable)
      const catalogError = (modelCtx && modelCtx.error) || ''
      const savedModel = normalizeModelSelection((status && status.defaultModel) || (modelCtx && modelCtx.defaultModel))
      const [selectedKey, setSelectedKey] = React.useState(() => encodeModelKey(savedModel))
      const [reasoningEffort, setReasoningEffort] = React.useState(() => (savedModel && savedModel.reasoningEffort) || '')
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)

      const savedProvider = (savedModel && savedModel.provider) || ''
      const savedModelId = (savedModel && savedModel.model) || ''
      const savedEffort = (savedModel && savedModel.reasoningEffort) || ''

      React.useEffect(() => {
        setSelectedKey(encodeModelKey(savedProvider && savedModelId ? { provider: savedProvider, model: savedModelId } : null))
        setReasoningEffort(savedEffort)
      }, [savedProvider, savedModelId, savedEffort])

      const draftSelection = React.useMemo(() => {
        const decoded = decodeModelKey(selectedKey)
        return decoded ? normalizeModelSelection({ ...decoded, reasoningEffort }) : null
      }, [selectedKey, reasoningEffort])

      const matchedEntry = findCatalogModel(catalog, draftSelection)
      const efforts =
        (matchedEntry &&
          matchedEntry.model &&
          matchedEntry.model.reasoning &&
          Array.isArray(matchedEntry.model.reasoning.efforts) &&
          matchedEntry.model.reasoning.efforts) ||
        []
      const defaultEffortId =
        (matchedEntry && matchedEntry.model && matchedEntry.model.reasoning && matchedEntry.model.reasoning.defaultEffort) || ''
      const defaultEffortObj = defaultEffortId ? efforts.find((ef) => ef && ef.id === defaultEffortId) : null
      const catalogGroups = (catalog && Array.isArray(catalog.groups) && catalog.groups) || []
      const hasCatalogModels = catalogGroups.some((g) => g && Array.isArray(g.models) && g.models.length > 0)

      const onModelChange = (event) => {
        const nextKey = event.target.value
        setSelectedKey(nextKey)
        setNote(null)
        if (!nextKey) {
          setReasoningEffort('')
          return
        }
        const decoded = decodeModelKey(nextKey)
        const entry = findCatalogModel(catalog, decoded)
        const nextEfforts =
          (entry && entry.model && entry.model.reasoning && Array.isArray(entry.model.reasoning.efforts) && entry.model.reasoning.efforts) || []
        if (!nextEfforts.some((ef) => ef && ef.id === reasoningEffort)) {
          setReasoningEffort('')
        }
      }

      const save = async () => {
        if (busy) return
        setBusy(true)
        setNote(null)
        try {
          const decoded = decodeModelKey(selectedKey)
          await call('/config/model/set', {
            provider: decoded ? decoded.provider : '',
            model: decoded ? decoded.model : '',
            reasoningEffort: decoded ? reasoningEffort.trim() : '',
          })
          setNote(t('defaultModelSaved'))
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      const reload = () => {
        if (modelCtx && typeof modelCtx.reload === 'function') {
          setNote(null)
          void modelCtx.reload()
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }, 'data-settings-default-model': 'true' },
        h(
          'div',
          { style: styles.row },
          h('span', { style: styles.rowKey }, t('defaultModelLabel')),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0, flexWrap: 'wrap' } },
            h(
              'select',
              {
                className: 'dsh-mail-select',
                'data-mail-default-model-select': 'true',
                'aria-label': t('defaultModelLabel'),
                value: selectedKey,
                disabled: busy || loading || (unavailable && !selectedKey),
                onChange: onModelChange,
                style: { ...styles.textInput, flex: 1, minWidth: 200, padding: '5px 10px' },
              },
              renderModelOptions(catalog, t, draftSelection),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: styles.btnSmall,
                title: t('defaultModelRefresh'),
                'aria-label': t('defaultModelRefresh'),
                disabled: loading || busy,
                onClick: reload,
              },
              h(RefreshIcon, { size: 13, className: loading ? 'dm-spin' : undefined }),
            ),
            h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: save },
              t('save'),
            ),
          ),
        ),
        draftSelection && efforts.length > 0
          ? h(
              'div',
              { style: styles.row },
              h('span', { style: styles.rowKey }, t('defaultModelReasoning')),
              h(
                'select',
                {
                  className: 'dsh-mail-select',
                  'data-mail-default-reasoning-select': 'true',
                  'aria-label': t('defaultModelReasoning'),
                  value: reasoningEffort,
                  disabled: busy,
                  onChange: (event) => {
                    setReasoningEffort(event.target.value)
                    setNote(null)
                  },
                  style: { ...styles.textInput, width: 220, padding: '5px 10px' },
                },
                h(
                  'option',
                  { key: '__auto__', value: '' },
                  defaultEffortObj
                    ? `${t('defaultModelReasoningAuto')} (${defaultEffortObj.name || defaultEffortObj.id})`
                    : t('defaultModelReasoningAuto'),
                ),
                efforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name || effort.id)),
              ),
            )
          : null,
        h('p', { style: { ...styles.muted, margin: 0 } }, loading ? t('defaultModelLoading') : t('defaultModelHint')),
        unavailable
          ? h('p', { style: { ...styles.muted, margin: 0 } }, t('defaultModelUnavailable'))
          : !loading && catalog && !hasCatalogModels
            ? h('p', { style: { ...styles.muted, margin: 0 } }, t('defaultModelEmpty'))
            : null,
        catalogError && !unavailable ? h('p', { style: { ...styles.error, margin: 0 } }, catalogError) : null,
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
      )
    }

    function ToolModeField({ t, status, onRefresh }) {
      const serverMode = status && status.toolMode === 'full' ? 'full' : 'compact'
      const [mode, setMode] = React.useState(serverMode)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)

      React.useEffect(() => {
        setMode(serverMode)
      }, [serverMode])

      const save = async (nextMode) => {
        setMode(nextMode)
        setBusy(true)
        setNote(null)
        try {
          await call('/config/tool-mode', { toolMode: nextMode })
          setNote(t('toolModeSaved'))
          if (onRefresh) onRefresh()
        } catch (error) {
          setNote(error.message)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { 'data-settings-tool-mode': 'true', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(
            'select',
            {
              className: 'dsh-mail-select',
              'data-mail-tool-mode-select': 'true',
              'aria-label': t('settingsToolMode'),
              value: mode,
              disabled: busy,
              onChange: (event) => void save(event.target.value),
              style: { ...styles.textInput, width: 320, maxWidth: '100%', padding: '6px 10px', cursor: 'pointer' },
            },
            h('option', { value: 'compact' }, t('toolModeCompact')),
            h('option', { value: 'full' }, t('toolModeFull')),
          ),
        ),
        h('p', { style: { ...styles.muted, margin: 0 } }, t('toolModeHint')),
        note ? h('p', { style: { ...styles.muted, margin: 0 } }, note) : null,
      )
    }

    // ---- 日历日程管理：调色盘浮层、弹窗、详情、月/周/日/日程列表四视图、CalDAV 设置、提醒浮窗 ----
    function CalendarColorPickerPopover({
      t,
      title = '',
      color = '#3b82f6',
      anchorRect = null,
      saving = false,
      onSelect,
      onClose,
    }) {
      const normalizedCurrent = calNormalizeHexColor(color, '#3b82f6')
      const [draftColor, setDraftColor] = React.useState(normalizedCurrent)
      const [hexInput, setHexInput] = React.useState(normalizedCurrent)
      const [hexErr, setHexErr] = React.useState('')
      const popRef = React.useRef(null)

      React.useEffect(() => {
        const next = calNormalizeHexColor(color, '#3b82f6')
        setDraftColor(next)
        setHexInput(next)
        setHexErr('')
      }, [color])

      React.useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const onDocDown = (event) => {
          if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(event.target)) return
          if (typeof onClose === 'function') onClose()
        }
        const onKey = (event) => {
          if (event.key === 'Escape' && typeof onClose === 'function') onClose()
        }
        document.addEventListener('mousedown', onDocDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDocDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [onClose])

      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768
      const rawLeft = anchorRect ? anchorRect.left : 80
      const rawTop = anchorRect ? anchorRect.bottom + 8 : 80
      const left = Math.max(12, Math.min(rawLeft, vw - 272))
      const top = Math.max(12, Math.min(rawTop, vh - 268))

      const previewColor = calNormalizeHexColor(draftColor, normalizedCurrent)
      const previewAccent = previewColor === '#10b981' ? '#f59e0b' : '#10b981'

      const handlePresetClick = (hex) => {
        const norm = calNormalizeHexColor(hex, '#3b82f6')
        setDraftColor(norm)
        setHexInput(norm)
        setHexErr('')
        if (typeof onSelect === 'function') onSelect(norm)
      }

      const handleHexChange = (raw) => {
        setHexInput(raw)
        const withHash = raw.trim().startsWith('#') ? raw.trim() : `#${raw.trim()}`
        const parsed = calNormalizeHexColor(withHash, '')
        if (parsed) {
          setDraftColor(parsed)
          setHexErr('')
        }
      }

      const handleApplyCustom = () => {
        const raw = hexInput.trim()
        const withHash = raw.startsWith('#') ? raw : `#${raw}`
        const parsed = calNormalizeHexColor(withHash, '')
        if (!parsed) {
          setHexErr(t('calColorInvalidHex'))
          return
        }
        setDraftColor(parsed)
        setHexInput(parsed)
        setHexErr('')
        if (typeof onSelect === 'function') onSelect(parsed)
      }

      return h(
        'div',
        {
          ref: popRef,
          className: 'dm-cal-color-pop',
          role: 'dialog',
          'aria-label': title ? `${t('calCustomizeColor')}: ${title}` : t('calCustomizeColor'),
          'data-cal-color-popover': 'true',
          style: { top, left },
          onClick: (e) => e.stopPropagation(),
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 } },
          h(
            'div',
            { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
            h('span', { style: { fontSize: 12, fontWeight: 600 } }, t('calCustomizeColor')),
            title
              ? h(
                  'span',
                  {
                    style: {
                      fontSize: 11,
                      color: 'var(--dsw-alias-label-tertiary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  title,
                )
              : null,
          ),
          h(
            'button',
            { type: 'button', className: 'dm-btn', style: styles.iconBtn, onClick: onClose, 'aria-label': t('close') },
            h(SvgIcon, { name: 'close', size: 12 }),
          ),
        ),
        // 预设色板
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('calColorPresets')),
          h(
            'div',
            { className: 'dm-cal-swatch-grid' },
            CAL_SOURCE_PALETTE.map((hex) =>
              h('button', {
                key: hex,
                type: 'button',
                className: 'dm-cal-swatch-btn',
                'data-cal-swatch': hex,
                'aria-label': hex,
                'aria-pressed': previewColor === hex,
                disabled: saving,
                style: { background: hex },
                onClick: () => handlePresetClick(hex),
              }),
            ),
          ),
        ),
        // 自定义调色盘 + Hex 输入
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('calColorCustom')),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              type: 'color',
              value: previewColor,
              'aria-label': t('calColorCustom'),
              'data-cal-color-wheel': 'true',
              disabled: saving,
              onChange: (e) => {
                const next = calNormalizeHexColor(e.target.value, previewColor)
                setDraftColor(next)
                setHexInput(next)
                setHexErr('')
              },
              style: {
                width: 30,
                height: 28,
                padding: 2,
                borderRadius: 7,
                border: '0.5px solid var(--dsw-alias-border-l2)',
                background: 'var(--dsw-alias-bg-base)',
                cursor: 'pointer',
                flex: 'none',
              },
            }),
            h('input', {
              type: 'text',
              value: hexInput,
              maxLength: 7,
              placeholder: '#3b82f6',
              'aria-label': 'Hex color',
              'data-cal-color-hex': 'true',
              disabled: saving,
              onChange: (e) => handleHexChange(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleApplyCustom()
                }
              },
              style: {
                ...styles.textInput,
                flex: 1,
                minWidth: 0,
                padding: '4px 8px',
                fontSize: 12,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn-primary',
                'data-cal-color-apply': 'true',
                disabled: saving,
                onClick: handleApplyCustom,
                style: { ...styles.btnSmall, border: 'none', flex: 'none' },
              },
              t('calColorApply'),
            ),
          ),
          hexErr ? h('span', { style: { ...styles.error, margin: 0, fontSize: 11 } }, hexErr) : null,
        ),
        // 实时预览条（日历底色 + 前方强调竖条）
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('calColorPreview')),
          h(
            'div',
            {
              className: 'dm-cal-event-pill',
              'data-cal-color-preview': 'true',
              style: {
                '--dm-cal-bg': previewColor,
                '--dm-ev-accent': previewAccent,
                cursor: 'default',
                padding: '4px 8px',
              },
            },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, t('calColorPreviewSample')),
          ),
        ),
      )
    }

    function CalendarEventEditorModal({
      t,
      status,
      initial = null,
      accountId = '',
      onSaved,
      onDeleted,
      onClose,
    }) {
      const calState = (status && status.calendar) || {}
      const allSources = Array.isArray(calState.sources) ? calState.sources : []
      const writableSources = allSources.filter((s) => s && !s.readOnly && s.enabled !== false)
      const defaultSourceId =
        (initial && initial.sourceId) ||
        (writableSources[0] && writableSources[0].id) ||
        'local_default'
      const accounts = (status && status.accounts) || []
      const defaultAccId = (initial && initial.accountId) || accountId || (accounts[0] && accounts[0].id) || ''

      const initialStartIso = (() => {
        if (initial && initial.startAt) return initial.startAt
        const d = new Date()
        d.setMinutes(0, 0, 0)
        d.setHours(d.getHours() + 1)
        return d.toISOString()
      })()
      const initialEndIso = (() => {
        if (initial && initial.endAt) return initial.endAt
        const d = new Date(initialStartIso)
        if (Number.isNaN(d.getTime())) return new Date(Date.now() + 3600_000).toISOString()
        return new Date(d.getTime() + 3600_000).toISOString()
      })()
      const initialAllDay = Boolean(initial && initial.allDay)
      const parsedRrule = calParseRrule(initial && initial.rrule)

      const [title, setTitle] = React.useState((initial && initial.title) || '')
      const [sourceId, setSourceId] = React.useState(defaultSourceId)
      const [allDay, setAllDay] = React.useState(initialAllDay)
      const [startInput, setStartInput] = React.useState(() => calToLocalInputValue(initialStartIso, initialAllDay))
      const [endInput, setEndInput] = React.useState(() => calToLocalInputValue(initialEndIso, initialAllDay))
      const [timezone, setTimezone] = React.useState((initial && initial.timezone) || calDetectUserTimezone())
      const [repeatPreset, setRepeatPreset] = React.useState(parsedRrule.preset)
      const [repeatEndMode, setRepeatEndMode] = React.useState(parsedRrule.endMode)
      const [repeatCount, setRepeatCount] = React.useState(parsedRrule.count || 10)
      const [repeatUntil, setRepeatUntil] = React.useState(parsedRrule.until || '')
      const [reminderMinutes, setReminderMinutes] = React.useState(() => {
        if (initial && initial.reminderMinutes !== undefined && initial.reminderMinutes !== null) {
          return String(initial.reminderMinutes)
        }
        return '15'
      })
      const [location, setLocation] = React.useState((initial && initial.location) || '')
      const [meetingUrl, setMeetingUrl] = React.useState((initial && initial.meetingUrl) || '')
      const [color, setColor] = React.useState((initial && initial.color) || '')
      const [description, setDescription] = React.useState((initial && initial.description) || '')
      const [attendeeChips, setAttendeeChips] = React.useState(() => {
        const list = (initial && Array.isArray(initial.attendees) && initial.attendees) || []
        return list
          .map((a) => {
            if (typeof a === 'string') return a.trim()
            if (!a || !a.email) return ''
            return a.name ? `${a.name} <${a.email}>` : a.email
          })
          .filter(Boolean)
      })
      const pendingAttendeeTextRef = React.useRef('')
      const [sendInvite, setSendInvite] = React.useState(false)
      const [inviteAccountId, setInviteAccountId] = React.useState(defaultAccId)
      const [conflicts, setConflicts] = React.useState([])
      const [saving, setSaving] = React.useState(false)
      const [deleting, setDeleting] = React.useState(false)
      const [errText, setErrText] = React.useState('')

      const isEdit = Boolean(initial && initial.id)
      const isRecurring = Boolean(initial && initial.rrule)

      // 实时防抖冲突检测
      React.useEffect(() => {
        const startIso = calFromLocalInputValue(startInput, allDay, false)
        const endIso = calFromLocalInputValue(endInput, allDay, true)
        if (!startIso || !endIso) {
          setConflicts([])
          return undefined
        }
        if (new Date(endIso).getTime() <= new Date(startIso).getTime()) {
          setConflicts([])
          return undefined
        }
        let cancelled = false
        const timer = setTimeout(() => {
          void call('/calendar/conflicts', {
            startAt: startIso,
            endAt: endIso,
            excludeEventId: isEdit ? initial.id : undefined,
          })
            .then((res) => {
              if (!cancelled) setConflicts((res && res.conflicts) || [])
            })
            .catch(() => {
              if (!cancelled) setConflicts([])
            })
        }, 300)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, [startInput, endInput, allDay, isEdit, initial && initial.id])

      const toggleAllDay = (checked) => {
        const curStartIso = calFromLocalInputValue(startInput, allDay, false) || initialStartIso
        const curEndIso = calFromLocalInputValue(endInput, allDay, true) || initialEndIso
        setAllDay(checked)
        setStartInput(calToLocalInputValue(curStartIso, checked))
        setEndInput(calToLocalInputValue(curEndIso, checked))
      }

      const buildAttendeesPayload = () => {
        const rawList = [...attendeeChips]
        const trailing = String(pendingAttendeeTextRef.current || '').trim()
        if (trailing) rawList.push(...parseRecipientTokens(trailing))
        const existingStatusByEmail = new Map()
        for (const a of (initial && Array.isArray(initial.attendees) && initial.attendees) || []) {
          if (a && a.email) existingStatusByEmail.set(String(a.email).toLowerCase(), a.status || 'needs-action')
        }
        const seen = new Set()
        const out = []
        for (const token of rawList) {
          const email = extractEmail(token)
          if (!email) continue
          const low = email.toLowerCase()
          if (seen.has(low)) continue
          seen.add(low)
          const nameMatch = /^([^<]+)<[^>]+>$/.exec(String(token).trim())
          const name = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, '') : ''
          out.push({
            email,
            name,
            status: existingStatusByEmail.get(low) || 'needs-action',
          })
        }
        return out
      }

      const handleSave = async (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        if (saving) return
        const cleanTitle = title.trim()
        if (!cleanTitle) {
          setErrText(t('calTitleRequired'))
          return
        }
        const startIso = calFromLocalInputValue(startInput, allDay, false)
        const endIso = calFromLocalInputValue(endInput, allDay, true)
        if (!startIso || !endIso || new Date(endIso).getTime() <= new Date(startIso).getTime()) {
          setErrText(t('calTimeInvalid'))
          return
        }
        const attendees = buildAttendeesPayload()
        const rrule = calBuildRrule({
          preset: repeatPreset,
          endMode: repeatEndMode,
          count: repeatCount,
          until: repeatUntil,
        })
        setSaving(true)
        setErrText('')
        try {
          const payload = {
            id: isEdit ? initial.id : undefined,
            sourceId: sourceId || 'local_default',
            accountId: inviteAccountId || defaultAccId || undefined,
            title: cleanTitle,
            startAt: startIso,
            endAt: endIso,
            timezone: timezone.trim() || 'Asia/Shanghai',
            allDay,
            rrule,
            location: location.trim(),
            meetingUrl: meetingUrl.trim(),
            color: color.trim(),
            description,
            attendees,
            sourceMessageId: (initial && initial.sourceMessageId) || undefined,
          }
          if (reminderMinutes !== '' && reminderMinutes !== 'none') {
            payload.reminderMinutes = Number(reminderMinutes)
          }
          const saved = await call('/calendar/events/save', payload)
          const savedEvent = saved && saved.event ? saved.event : saved
          if (sendInvite && attendees.length > 0 && savedEvent && savedEvent.id) {
            await call(
              '/calendar/events/send-invite',
              { eventId: savedEvent.id, accountId: inviteAccountId || undefined, method: 'REQUEST' },
              undefined,
              { 'X-DSH-Mail-UI': '1' },
            )
          }
          if (typeof onSaved === 'function') onSaved(savedEvent, { inviteSent: Boolean(sendInvite && attendees.length > 0) })
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setSaving(false)
        }
      }

      const handleDelete = async (scope) => {
        if (!isEdit || deleting) return
        setDeleting(true)
        setErrText('')
        try {
          await call('/calendar/events/delete', {
            id: initial.id,
            scope: scope || 'series',
            occurrenceStartAt: scope === 'occurrence' ? initial.occurrenceStartAt || initial.startAt : '',
          })
          if (typeof onDeleted === 'function') onDeleted(initial.id, scope)
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setDeleting(false)
        }
      }

      const hasAttendees = attendeeChips.length > 0 || Boolean(String(pendingAttendeeTextRef.current || '').trim())

      return h(
        'div',
        {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': isEdit ? t('calEditTitle') : t('calCreateTitle'),
          'data-cal-editor-modal': 'true',
          style: styles.modalOverlay,
          onClick: (e) => {
            if (e.target === e.currentTarget && typeof onClose === 'function') onClose()
          },
        },
        h(
          'form',
          {
            className: 'dm-card',
            onSubmit: handleSave,
            style: {
              ...styles.card,
              width: 580,
              maxWidth: 'calc(100vw - 28px)',
              maxHeight: 'calc(100vh - 36px)',
              display: 'flex',
              flexDirection: 'column',
              padding: 0,
              overflow: 'hidden',
            },
          },
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '12px 16px',
                borderBottom: '0.5px solid var(--dsw-alias-border-l1)',
                flex: 'none',
              },
            },
            h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 14, fontWeight: 600 } },
              h(SvgIcon, { name: 'calendar', size: 15 }),
              isEdit ? t('calEditTitle') : t('calCreateTitle'),
            ),
            h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.iconBtn, onClick: onClose, 'aria-label': t('close') },
              h(SvgIcon, { name: 'close', size: 14 }),
            ),
          ),
          h(
            'div',
            { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 11 } },
            // 标题
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldTitle')),
              h('input', {
                type: 'text',
                value: title,
                placeholder: t('calFieldTitlePlaceholder'),
                style: { ...styles.textInput, width: '100%' },
                onChange: (e) => setTitle(e.target.value),
                autoFocus: true,
              }),
            ),
            // 所属日历 + 全天开关
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
              h(
                'label',
                { style: { flex: '1 1 200px', display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calCalendarSource')),
                h(
                  'select',
                  {
                    className: 'dsh-mail-select',
                    value: sourceId,
                    onChange: (e) => setSourceId(e.target.value),
                    style: { ...styles.textInput, width: '100%' },
                  },
                  (writableSources.length > 0 ? writableSources : [{ id: 'local_default', name: '本地日历' }]).map((s) =>
                    h('option', { key: s.id, value: s.id }, s.name || s.id),
                  ),
                ),
              ),
              h(
                'label',
                { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer', marginTop: 16 } },
                h('input', {
                  type: 'checkbox',
                  checked: allDay,
                  onChange: (e) => toggleAllDay(e.target.checked),
                }),
                h('span', null, t('calAllDay')),
              ),
            ),
            // 开始/结束时间
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 } },
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldStart')),
                h('input', {
                  type: allDay ? 'date' : 'datetime-local',
                  value: startInput,
                  style: { ...styles.textInput, width: '100%' },
                  onChange: (e) => setStartInput(e.target.value),
                }),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldEnd')),
                h('input', {
                  type: allDay ? 'date' : 'datetime-local',
                  value: endInput,
                  style: { ...styles.textInput, width: '100%' },
                  onChange: (e) => setEndInput(e.target.value),
                }),
              ),
            ),
            // 实时冲突警告条
            conflicts.length > 0
              ? h(
                  'div',
                  { className: 'dm-cal-conflict-banner', role: 'status', 'data-cal-conflict-banner': 'true' },
                  h('strong', null, t('calConflictWarning')),
                  conflicts.slice(0, 3).map((c) =>
                    h(
                      'div',
                      { key: `${c.id}-${c.startAt}`, style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } },
                      `• ${c.title || '?'} (${calFormatEventRange(c, t)})`,
                    ),
                  ),
                )
              : null,
            // 重复规则 + 提醒 + 时区
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 } },
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calRecurrence')),
                h(
                  'select',
                  {
                    className: 'dsh-mail-select',
                    value: repeatPreset,
                    onChange: (e) => setRepeatPreset(e.target.value),
                    style: { ...styles.textInput, width: '100%' },
                  },
                  h('option', { value: 'none' }, t('calRepeatNone')),
                  h('option', { value: 'daily' }, t('calRepeatDaily')),
                  h('option', { value: 'weekly' }, t('calRepeatWeekly')),
                  h('option', { value: 'weekdays' }, t('calRepeatWeekdays')),
                  h('option', { value: 'monthly' }, t('calRepeatMonthly')),
                  h('option', { value: 'yearly' }, t('calRepeatYearly')),
                ),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calReminder')),
                h(
                  'select',
                  {
                    className: 'dsh-mail-select',
                    value: reminderMinutes,
                    onChange: (e) => setReminderMinutes(e.target.value),
                    style: { ...styles.textInput, width: '100%' },
                  },
                  h('option', { value: 'none' }, t('calReminderNone')),
                  h('option', { value: '0' }, t('calReminder0')),
                  h('option', { value: '5' }, t('calReminder5')),
                  h('option', { value: '10' }, t('calReminder10')),
                  h('option', { value: '15' }, t('calReminder15')),
                  h('option', { value: '30' }, t('calReminder30')),
                  h('option', { value: '60' }, t('calReminder60')),
                  h('option', { value: '1440' }, t('calReminder1440')),
                ),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldTimezone')),
                h('input', {
                  type: 'text',
                  value: timezone,
                  style: { ...styles.textInput, width: '100%' },
                  onChange: (e) => setTimezone(e.target.value),
                }),
              ),
            ),
            repeatPreset !== 'none'
              ? h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 } },
                  h(
                    'select',
                    {
                      className: 'dsh-mail-select',
                      value: repeatEndMode,
                      onChange: (e) => setRepeatEndMode(e.target.value),
                      style: { ...styles.textInput, width: 150 },
                    },
                    h('option', { value: 'never' }, t('calRepeatEndNever')),
                    h('option', { value: 'count' }, t('calRepeatEndCount')),
                    h('option', { value: 'until' }, t('calRepeatEndUntil')),
                  ),
                  repeatEndMode === 'count'
                    ? h('input', {
                        type: 'number',
                        min: 1,
                        max: 365,
                        value: repeatCount,
                        style: { ...styles.textInput, width: 90 },
                        onChange: (e) => setRepeatCount(e.target.value),
                      })
                    : null,
                  repeatEndMode === 'until'
                    ? h('input', {
                        type: 'date',
                        value: repeatUntil,
                        style: { ...styles.textInput, width: 160 },
                        onChange: (e) => setRepeatUntil(e.target.value),
                      })
                    : null,
                )
              : null,
            // 地点 + 会议链接
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 } },
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calLocation')),
                h('input', {
                  type: 'text',
                  value: location,
                  style: { ...styles.textInput, width: '100%' },
                  onChange: (e) => setLocation(e.target.value),
                }),
              ),
              h(
                'label',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calMeetingUrl')),
                h('input', {
                  type: 'url',
                  value: meetingUrl,
                  placeholder: 'https://meeting.tencent.com/…',
                  style: { ...styles.textInput, width: '100%' },
                  onChange: (e) => setMeetingUrl(e.target.value),
                }),
              ),
            ),
            // 颜色标记（日程前方强调竖条）
            (() => {
              const selectedSourceObj = allSources.find((s) => s && s.id === sourceId) || null
              const selectedSourceColor = calNormalizeHexColor(selectedSourceObj && selectedSourceObj.color, '#3b82f6')
              const activeAccentColor = calNormalizeHexColor(color, '')
              const customAccentInputVal = activeAccentColor || selectedSourceColor
              return h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                  h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldAccentColor')),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn',
                      'data-cal-accent-default': 'true',
                      'aria-pressed': !activeAccentColor,
                      onClick: () => setColor(''),
                      style: {
                        ...styles.btnSmall,
                        padding: '2px 8px',
                        fontSize: 11,
                        borderColor: !activeAccentColor ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-border-l2)',
                        fontWeight: !activeAccentColor ? 600 : 400,
                      },
                    },
                    t('calColorFollowCalendar'),
                  ),
                  CAL_COLORS.map((hex) =>
                    h('button', {
                      key: hex,
                      type: 'button',
                      'aria-label': hex,
                      'aria-pressed': activeAccentColor === hex,
                      onClick: () => setColor(activeAccentColor === hex ? '' : hex),
                      style: {
                        width: 20,
                        height: 20,
                        borderRadius: 999,
                        border: activeAccentColor === hex ? '2px solid var(--dsw-alias-label-primary)' : '1px solid var(--dsw-alias-border-l2)',
                        background: hex,
                        cursor: 'pointer',
                        padding: 0,
                      },
                    }),
                  ),
                  h('input', {
                    type: 'color',
                    value: customAccentInputVal,
                    'aria-label': t('calColorCustom'),
                    'data-cal-accent-custom': 'true',
                    onChange: (e) => setColor(calNormalizeHexColor(e.target.value, '')),
                    style: {
                      width: 24,
                      height: 22,
                      padding: 1,
                      borderRadius: 6,
                      border: '0.5px solid var(--dsw-alias-border-l2)',
                      background: 'var(--dsw-alias-bg-base)',
                      cursor: 'pointer',
                    },
                  }),
                ),
                h(
                  'div',
                  {
                    className: 'dm-cal-event-pill',
                    'data-cal-editor-color-preview': 'true',
                    style: {
                      '--dm-cal-bg': selectedSourceColor,
                      '--dm-ev-accent': activeAccentColor || selectedSourceColor,
                      cursor: 'default',
                      padding: '4px 8px',
                    },
                  },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, title.trim() || t('calFieldTitlePlaceholder')),
                ),
              )
            })(),
            // 参会人（复用通讯录联想）
            h(
              'div',
              { style: { border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 9, padding: '4px 8px', background: 'var(--dsw-alias-bg-base)' } },
              h(RecipientField, {
                t,
                label: t('calAttendees'),
                chips: attendeeChips,
                onChangeChips: setAttendeeChips,
                placeholder: t('calFieldAttendeesPlaceholder'),
                pendingTextRef: pendingAttendeeTextRef,
                accountId: inviteAccountId,
              }),
            ),
            // 发送 .ics 会议邀请开关
            hasAttendees && accounts.length > 0
              ? h(
                  'div',
                  {
                    style: {
                      padding: '8px 10px',
                      borderRadius: 9,
                      border: '0.5px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-base)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    },
                  },
                  h(
                    'label',
                    { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500, cursor: 'pointer' } },
                    h('input', {
                      type: 'checkbox',
                      checked: sendInvite,
                      onChange: (e) => setSendInvite(e.target.checked),
                    }),
                    h('span', null, t('calSendInviteCheck')),
                  ),
                  sendInvite && accounts.length > 1
                    ? h(
                        'select',
                        {
                          className: 'dsh-mail-select',
                          value: inviteAccountId,
                          onChange: (e) => setInviteAccountId(e.target.value),
                          style: { ...styles.textInput, width: 260, maxWidth: '100%' },
                        },
                        accounts.map((acc) => h('option', { key: acc.id, value: acc.id }, acc.address)),
                      )
                    : null,
                  h('span', { style: { ...styles.muted, margin: 0 } }, t('calSendInviteHint')),
                )
              : null,
            // 说明 / 议程
            h(
              'label',
              { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 } }, t('calFieldDescription')),
              h('textarea', {
                rows: 4,
                value: description,
                style: { ...styles.textInput, width: '100%', resize: 'vertical', fontFamily: 'inherit' },
                onChange: (e) => setDescription(e.target.value),
              }),
            ),
            errText ? h('div', { style: { ...styles.error, margin: 0 } }, errText) : null,
          ),
          // 底部按钮栏
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 16px',
                borderTop: '0.5px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-layer-1)',
                flex: 'none',
                flexWrap: 'wrap',
              },
            },
            isEdit
              ? h(
                  React.Fragment,
                  null,
                  isRecurring
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'dm-btn',
                          style: styles.dangerBtn,
                          disabled: deleting || saving,
                          onClick: () => handleDelete('occurrence'),
                        },
                        t('calDeleteOccurrence'),
                      )
                    : null,
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn',
                      style: styles.dangerBtn,
                      disabled: deleting || saving,
                      onClick: () => handleDelete('series'),
                    },
                    h(SvgIcon, { name: 'trash', size: 12 }),
                    isRecurring ? t('calDeleteSeries') : t('calDeleteEvent'),
                  ),
                )
              : null,
            h('span', { style: styles.spacer }),
            h(
              'button',
              { type: 'button', className: 'dm-btn', style: styles.btn, onClick: onClose, disabled: saving || deleting },
              t('cancel'),
            ),
            h(
              'button',
              { type: 'submit', className: 'dm-btn-primary', style: { ...styles.btn, border: 'none' }, disabled: saving || deleting },
              saving ? t('calSaving') : t('calSaveBtn'),
            ),
          ),
        ),
      )
    }

    /** 日历右侧/底部日程详情卡片：展示完整字段、会议链接、参会人状态、来源邮件跳转、单日程导出及 412 冲突解决。 */
    function CalendarEventDetailCard({
      t,
      event,
      sourceMessage = null,
      sourcesById = {},
      onEdit,
      onDelete,
      onResolved,
      onClose,
    }) {
      const mailActions = React.useContext(MailActionsContext)
      const [busy, setBusy] = React.useState(false)
      const [errText, setErrText] = React.useState('')

      if (!event) {
        return h(
          'div',
          { className: 'dm-cal-detail-pane', 'data-cal-detail-empty': 'true' },
          h(Empty, { title: t('calEventDetail'), hint: t('calSelectEventHint') }),
        )
      }

      const src = sourcesById[event.sourceId] || null
      const isReadOnly = Boolean(src && src.readOnly)
      const sourceColor = calNormalizeHexColor(src && src.color, '') || 'var(--dsw-alias-state-business-primary)'
      const accentColor = calNormalizeHexColor(event.color, '') || sourceColor
      const attendees = Array.isArray(event.attendees) ? event.attendees : []
      const hasConflict = Boolean(event.hasConflict || event.syncState === 'conflict')

      const rsvpText = (st) => {
        const low = String(st || '').toLowerCase()
        if (low === 'accepted') return t('calRsvpAccepted')
        if (low === 'tentative') return t('calRsvpTentative')
        if (low === 'declined') return t('calRsvpDeclined')
        return t('calRsvpNeedsAction')
      }

      const handleExportSingle = async () => {
        if (busy) return
        setBusy(true)
        setErrText('')
        try {
          const res = await call('/calendar/export-ics', { eventId: event.id })
          if (res && res.ics) {
            calDownloadTextFile(res.filename || `${event.title || 'event'}.ics`, res.ics)
          }
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      const handleResolveConflict = async (strategy) => {
        if (busy) return
        setBusy(true)
        setErrText('')
        try {
          await call('/calendar/conflicts/resolve', { eventId: event.id, strategy })
          if (typeof onResolved === 'function') onResolved()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { className: 'dm-cal-detail-pane', 'data-cal-detail-card': 'true' },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
          h('span', {
            'data-cal-detail-accent': accentColor,
            style: { width: 4, height: 16, borderRadius: 2, background: accentColor, marginTop: 3, flex: 'none' },
          }),
          h('h3', { style: { margin: 0, fontSize: 15, fontWeight: 600, flex: 1, lineHeight: 1.35 } }, event.title || t('noSubject')),
          onClose
            ? h(
                'button',
                { type: 'button', className: 'dm-btn', style: styles.iconBtn, onClick: onClose, 'aria-label': t('close') },
                h(SvgIcon, { name: 'close', size: 13 }),
              )
            : null,
        ),
        h(
          'div',
          { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { fontWeight: 500, color: 'var(--dsw-alias-label-primary)' } }, calFormatEventRange(event, t)),
          src
            ? h(
                'div',
                { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('span', {
                  'data-cal-detail-source-color': sourceColor,
                  style: { width: 8, height: 8, borderRadius: 999, background: sourceColor, flex: 'none' },
                }),
                h('span', null, `${t('calCalendarSource')}: ${src.name}`),
                isReadOnly
                  ? h(
                      'span',
                      {
                        'data-cal-detail-readonly': 'true',
                        style: {
                          fontSize: 10,
                          padding: '1px 6px',
                          borderRadius: 999,
                          border: '0.5px solid var(--dsw-alias-border-l1)',
                          color: 'var(--dsw-alias-label-tertiary)',
                        },
                      },
                      t('calReadOnlyBadge'),
                    )
                  : null,
              )
            : null,
          event.rrule ? h('div', null, `${t('calRecurrence')}: ${event.rrule}`) : null,
          event.location ? h('div', null, `${t('calLocation')}: ${event.location}`) : null,
          event.organizerEmail
            ? h('div', null, `${t('calOrganizer')}: ${event.organizerName ? `${event.organizerName} <${event.organizerEmail}>` : event.organizerEmail}`)
            : null,
        ),
        event.meetingUrl
          ? h(
              'a',
              {
                href: event.meetingUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'dm-btn-primary',
                style: { ...styles.btnSmall, border: 'none', textDecoration: 'none', justifyContent: 'center' },
              },
              h(SvgIcon, { name: 'video', size: 13 }),
              t('calJoinMeeting'),
            )
          : null,
        hasConflict
          ? h(
              'div',
              { className: 'dm-cal-conflict-banner', 'data-cal-sync-conflict': 'true' },
              h('strong', null, t('calConflictSyncTitle')),
              h(
                'div',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
                h(
                  'button',
                  { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: () => handleResolveConflict('keep_local') },
                  t('calKeepLocal'),
                ),
                h(
                  'button',
                  { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: () => handleResolveConflict('keep_remote') },
                  t('calKeepRemote'),
                ),
              ),
            )
          : null,
        attendees.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
              h('div', { style: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-tertiary)' } }, `${t('calAttendees')} (${attendees.length})`),
              attendees.map((att, idx) =>
                h(
                  'div',
                  {
                    key: `${(att && att.email) || idx}`,
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      fontSize: 12,
                      padding: '4px 7px',
                      borderRadius: 7,
                      background: 'var(--dsw-alias-bg-base)',
                      border: '0.5px solid var(--dsw-alias-border-l1)',
                    },
                  },
                  h(
                    'span',
                    { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 } },
                    att && att.name ? `${att.name} (${att.email})` : (att && att.email) || String(att),
                  ),
                  h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary)', flex: 'none' } }, rsvpText(att && att.status)),
                ),
              ),
            )
          : null,
        event.description
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-tertiary)' } }, t('calNotes')),
              h(
                'div',
                {
                  style: {
                    fontSize: 12,
                    whiteSpace: 'pre-wrap',
                    lineHeight: 1.5,
                    color: 'var(--dsw-alias-label-secondary)',
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--dsw-alias-bg-base)',
                    border: '0.5px solid var(--dsw-alias-border-l1)',
                  },
                },
                event.description,
              ),
            )
          : null,
        (sourceMessage || event.sourceMessageId) && mailActions && typeof mailActions.openSourceMessage === 'function'
          ? h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: { ...styles.btnSmall, justifyContent: 'center' },
                onClick: () =>
                  mailActions.openSourceMessage(
                    sourceMessage || { id: event.sourceMessageId, subject: event.title || '' },
                  ),
              },
              h(SvgIcon, { name: 'inbox', size: 12 }),
              sourceMessage && sourceMessage.subject
                ? `${t('calOpenSourceEmail')}: ${String(sourceMessage.subject).slice(0, 26)}`
                : t('calOpenSourceEmail'),
            )
          : null,
        errText ? h('div', { style: { ...styles.error, margin: 0 } }, errText) : null,
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto', paddingTop: 8, borderTop: '0.5px solid var(--dsw-alias-border-l1)' } },
          onEdit && !isReadOnly
            ? h(
                'button',
                { type: 'button', className: 'dm-btn-primary', style: { ...styles.btnSmall, border: 'none' }, onClick: () => onEdit(event) },
                h(SvgIcon, { name: 'pen', size: 12 }),
                t('calEditEvent'),
              )
            : null,
          h(
            'button',
            { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: busy, onClick: handleExportSingle },
            h(SvgIcon, { name: 'download', size: 12 }),
            t('calExportEvent'),
          ),
          onDelete && !isReadOnly
            ? h(
                'button',
                { type: 'button', className: 'dm-btn', style: styles.dangerBtn, disabled: busy, onClick: () => onDelete(event) },
                h(SvgIcon, { name: 'trash', size: 12 }),
                t('calDeleteEvent'),
              )
            : null,
        ),
      )
    }

    /** 计算某天内非全天日程的重叠分栏位置，避免同时段会议互相遮挡。 */
    function calLayoutDayEvents(dayEvents) {
      const sorted = [...dayEvents].sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime())
      const clusters = []
      let current = []
      let clusterEnd = -1
      for (const ev of sorted) {
        const s = new Date(ev.startAt).getTime()
        const e = Math.max(s + 15 * 60_000, new Date(ev.endAt || ev.startAt).getTime())
        if (current.length === 0 || s < clusterEnd) {
          current.push({ ev, s, e })
          if (e > clusterEnd) clusterEnd = e
        } else {
          clusters.push(current)
          current = [{ ev, s, e }]
          clusterEnd = e
        }
      }
      if (current.length > 0) clusters.push(current)

      const positioned = []
      for (const cluster of clusters) {
        const cols = []
        for (const item of cluster) {
          let placed = -1
          for (let c = 0; c < cols.length; c += 1) {
            if (cols[c] <= item.s) {
              placed = c
              cols[c] = item.e
              break
            }
          }
          if (placed < 0) {
            placed = cols.length
            cols.push(item.e)
          }
          item.col = placed
        }
        const totalCols = Math.max(1, cols.length)
        for (const item of cluster) {
          positioned.push({ ev: item.ev, col: item.col, colCount: totalCols })
        }
      }
      return positioned
    }

    /** 日历主视图：月 / 周 / 日 / 日程列表 4 视图 + 日历源筛选 + .ics 导入导出 + CalDAV 同步 + 右侧 DSH 原生 AI 分屏。 */
    function CalendarView({
      t,
      status,
      onRefresh,
      accountId = '',
      focusEventId = '',
      onClearFocusEvent = null,
      query = '',
      initialView = 'month',
      initialEvents = null,
    }) {
      const calState = (status && status.calendar) || {}
      const rawSources = Array.isArray(calState.sources) ? calState.sources : []
      const [optimisticColors, setOptimisticColors] = React.useState({})
      const [colorPicker, setColorPicker] = React.useState(null)
      const [colorSaving, setColorSaving] = React.useState(false)

      React.useEffect(() => {
        setOptimisticColors((prev) => {
          const keys = Object.keys(prev)
          if (keys.length === 0) return prev
          let changed = false
          const next = { ...prev }
          for (const k of keys) {
            const match = rawSources.find((s) => s && s.id === k)
            if (match && calNormalizeHexColor(match.color, '') === prev[k]) {
              delete next[k]
              changed = true
            }
          }
          return changed ? next : prev
        })
      }, [rawSources])

      const sources = React.useMemo(
        () =>
          rawSources.map((s) =>
            s && s.id && optimisticColors[s.id] ? { ...s, color: optimisticColors[s.id] } : s,
          ),
        [rawSources, optimisticColors],
      )
      const sourcesById = React.useMemo(() => {
        const map = {}
        for (const s of sources) if (s && s.id) map[s.id] = s
        return map
      }, [sources])
      const effectiveStatus = React.useMemo(
        () => (status ? { ...status, calendar: { ...calState, sources } } : status),
        [status, calState, sources],
      )

      const [view, setView] = React.useState(initialView || 'month')
      const [anchorDate, setAnchorDate] = React.useState(() => calStartOfDay(new Date()))
      const [hiddenSourceIds, setHiddenSourceIds] = React.useState({})
      const [events, setEvents] = React.useState(() => (Array.isArray(initialEvents) ? initialEvents : []))
      const [loading, setLoading] = React.useState(false)
      const [syncing, setSyncing] = React.useState(false)
      const [selectedEvent, setSelectedEvent] = React.useState(null)
      const [selectedSourceMsg, setSelectedSourceMsg] = React.useState(null)
      const [editorInitial, setEditorInitial] = React.useState(null)
      const [localSearch, setLocalSearch] = React.useState('')
      const [banner, setBanner] = React.useState('')
      const [errText, setErrText] = React.useState('')
      const [agentOpen, setAgentOpen, toggleAgentOpen] = useAgentPaneOpen()
      const [agentStatus, setAgentStatus] = React.useState({ hasSession: false, hasContent: false, running: false })
      const fileInputRef = React.useRef(null)

      const effectiveQuery = (query || localSearch || '').trim()

      // 计算当前视图查询时间范围
      const range = React.useMemo(() => {
        if (view === 'month') {
          const mg = calMonthGridRange(anchorDate)
          return { start: mg.start, end: mg.end, monthGrid: mg }
        }
        if (view === 'week') {
          const ws = calStartOfWeekMonday(anchorDate)
          const we = calEndOfDay(calAddDays(ws, 6))
          return { start: ws, end: we, weekDays: Array.from({ length: 7 }, (_, i) => calAddDays(ws, i)) }
        }
        if (view === 'day') {
          const ds = calStartOfDay(anchorDate)
          return { start: ds, end: calEndOfDay(ds), weekDays: [ds] }
        }
        // agenda: 30 天滚动日程
        const as = calStartOfDay(anchorDate)
        return { start: as, end: calEndOfDay(calAddDays(as, 30)) }
      }, [view, anchorDate])

      const activeSourceIds = React.useMemo(() => {
        if (sources.length === 0) return null
        const enabled = sources.filter((s) => s && s.enabled !== false && !hiddenSourceIds[s.id]).map((s) => s.id)
        return enabled
      }, [sources, hiddenSourceIds])

      const loadEvents = React.useCallback(async () => {
        if (Array.isArray(initialEvents)) return
        setLoading(true)
        setErrText('')
        try {
          if (Array.isArray(activeSourceIds) && activeSourceIds.length === 0) {
            setEvents([])
            return
          }
          const body = {
            start: range.start.toISOString(),
            end: range.end.toISOString(),
            expandRecurring: true,
          }
          if (Array.isArray(activeSourceIds)) body.sourceIds = activeSourceIds
          if (effectiveQuery) body.query = effectiveQuery
          const res = await call('/calendar/events', body)
          setEvents((res && res.events) || [])
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setLoading(false)
        }
      }, [initialEvents, range.start, range.end, activeSourceIds, effectiveQuery])

      React.useEffect(() => {
        void loadEvents()
      }, [loadEvents])

      // 监听 SSE 广播的日历变更（Agent 创建/编辑、CalDAV 同步、邮件 RSVP 等）
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onChanged = () => {
          void loadEvents()
        }
        window.addEventListener('dsh-mail:calendar-changed', onChanged)
        return () => window.removeEventListener('dsh-mail:calendar-changed', onChanged)
      }, [loadEvents])

      // 外部跳转聚焦指定日程（来自邮件会议邀请卡片或提醒弹窗）
      React.useEffect(() => {
        if (!focusEventId) return undefined
        let cancelled = false
        void call('/calendar/event', { id: focusEventId })
          .then((res) => {
            if (cancelled || !res || !res.event) return
            setSelectedEvent(res.event)
            setSelectedSourceMsg(res.sourceMessage || null)
            if (res.event.startAt) {
              const d = new Date(res.event.startAt)
              if (!Number.isNaN(d.getTime())) setAnchorDate(calStartOfDay(d))
            }
            if (typeof onClearFocusEvent === 'function') onClearFocusEvent()
          })
          .catch(() => {})
        return () => {
          cancelled = true
        }
      }, [focusEventId, onClearFocusEvent])

      const selectEvent = React.useCallback((ev) => {
        setSelectedEvent(ev)
        setSelectedSourceMsg(null)
        if (!ev || !ev.id) return
        void call('/calendar/event', { id: ev.id })
          .then((res) => {
            if (res && res.event) {
              setSelectedEvent((cur) => (cur && cur.id === res.event.id ? { ...cur, ...res.event } : cur))
              setSelectedSourceMsg(res.sourceMessage || null)
            }
          })
          .catch(() => {})
      }, [])

      const stepPeriod = (dir) => {
        setAnchorDate((prev) => {
          if (view === 'month') return new Date(prev.getFullYear(), prev.getMonth() + dir, 1)
          if (view === 'week') return calAddDays(prev, dir * 7)
          if (view === 'day') return calAddDays(prev, dir)
          return calAddDays(prev, dir * 30)
        })
      }

      const periodLabel = React.useMemo(() => {
        if (view === 'month') return `${anchorDate.getFullYear()}-${calPad2(anchorDate.getMonth() + 1)}`
        if (view === 'week') return `${calFormatDateShort(range.start)} – ${calFormatDateShort(range.end)}`
        if (view === 'day') return calFormatDateShort(anchorDate)
        return `${calFormatDateShort(range.start)} – ${calFormatDateShort(range.end)}`
      }, [view, anchorDate, range.start, range.end])

      const toggleSource = (id) => {
        setHiddenSourceIds((prev) => ({ ...prev, [id]: !prev[id] }))
      }

      const handleUpdateSourceColor = async (sourceId, nextColor) => {
        const normalized = calNormalizeHexColor(nextColor, '')
        if (!sourceId || !normalized) return
        const prevColor = optimisticColors[sourceId]
        setOptimisticColors((prev) => ({ ...prev, [sourceId]: normalized }))
        setColorSaving(true)
        setErrText('')
        try {
          await call('/calendar/sources/save', { id: sourceId, color: normalized })
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setOptimisticColors((prev) => {
            const next = { ...prev }
            if (prevColor) next[sourceId] = prevColor
            else delete next[sourceId]
            return next
          })
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setColorSaving(false)
        }
      }

      const handleSyncCaldav = async () => {
        if (syncing) return
        setSyncing(true)
        setErrText('')
        setBanner('')
        try {
          await call('/calendar/sync', { force: true })
          await loadEvents()
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          setSyncing(false)
        }
      }

      const handleImportFile = async (event) => {
        const file = event && event.target && event.target.files && event.target.files[0]
        if (!file) return
        setErrText('')
        setBanner('')
        try {
          const text = await file.text()
          const res = await call('/calendar/import-ics', { ics: text })
          setBanner(`${t('calImportIcs')}: ${(res && res.imported) || 0}`)
          await loadEvents()
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        } finally {
          if (event && event.target) event.target.value = ''
        }
      }

      const handleExportRange = async () => {
        setErrText('')
        try {
          const res = await call('/calendar/export-ics', {
            start: range.start.toISOString(),
            end: range.end.toISOString(),
          })
          if (res && res.ics) {
            calDownloadTextFile(res.filename || 'dsh-calendar.ics', res.ics)
          }
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        }
      }

      const openQuickCreate = (dateObj, hour = 9) => {
        const start = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), hour, 0, 0, 0)
        const end = new Date(start.getTime() + 3600_000)
        setEditorInitial({ startAt: start.toISOString(), endAt: end.toISOString(), allDay: false })
      }

      const handleQuickDelete = async (ev) => {
        if (!ev || !ev.id) return
        try {
          await call('/calendar/events/delete', { id: ev.id, scope: 'series' })
          setSelectedEvent(null)
          setSelectedSourceMsg(null)
          await loadEvents()
        } catch (err) {
          setErrText(err && err.message ? err.message : String(err))
        }
      }

      const todayKey = calDayKey(new Date())
      const weekdays = String(t('calWeekdaysShort') || 'Mon,Tue,Wed,Thu,Fri,Sat,Sun').split(',')

      // 按天分桶（供月视图 & 日程列表使用）
      const eventsByDay = React.useMemo(() => {
        const map = {}
        for (const ev of events) {
          if (!ev || !ev.startAt) continue
          const key = calDayKey(ev.startAt)
          if (!key) continue
          if (!map[key]) map[key] = []
          map[key].push(ev)
        }
        for (const list of Object.values(map)) {
          list.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime())
        }
        return map
      }, [events])

      const calendarBgColor = (ev) => {
        const src = ev && ev.sourceId ? sourcesById[ev.sourceId] : null
        return calNormalizeHexColor(src && src.color, '') || 'var(--dsw-alias-state-business-primary)'
      }

      const eventAccentColor = (ev) => {
        return calNormalizeHexColor(ev && ev.color, '') || calendarBgColor(ev)
      }

      // 动态传给 DSH 原生 AI 面板的日历上下文
      const calendarContext = React.useMemo(() => {
        const agendaLines = events.slice(0, 20).map((ev) => {
          const loc = ev.location ? ` @ ${ev.location}` : ''
          return `- [${calFormatEventRange(ev, t)}] ${ev.title || '(no title)'}${loc} (id: ${ev.id})`
        })
        const sel = selectedEvent || null
        const selAttendees =
          sel && Array.isArray(sel.attendees)
            ? sel.attendees.map((a) => (a && a.email ? `${a.email}(${a.status || 'needs-action'})` : String(a))).join(', ')
            : ''
        return {
          calendarView: view,
          rangeStart: range.start.toISOString(),
          rangeEnd: range.end.toISOString(),
          selectedEventId: (sel && sel.id) || '',
          selectedEventTitle: (sel && sel.title) || '',
          selectedEventTime: sel ? calFormatEventRange(sel, t) : '',
          selectedEventLocation: (sel && sel.location) || '',
          selectedEventAttendees: selAttendees,
          todayAgenda: agendaLines.join('\n'),
          snippet: (sel && sel.description) || '',
        }
      }, [view, range.start, range.end, events, selectedEvent, t])

      const calendarChips = React.useMemo(
        () => [
          { id: 'cal-today', label: t('calAiChipToday'), prompt: t('calAiChipTodayPrompt') },
          { id: 'cal-free', label: t('calAiChipFreeSlots'), prompt: t('calAiChipFreeSlotsPrompt') },
          { id: 'cal-prep', label: t('calAiChipPrep'), prompt: t('calAiChipPrepPrompt') },
          { id: 'cal-new', label: t('calAiChipNew'), prompt: t('calAiChipNewPrompt') },
        ],
        [t],
      )

      // 渲染月视图
      const renderMonthView = () => {
        const mg = range.monthGrid || calMonthGridRange(anchorDate)
        return h(
          'div',
          { className: 'dm-cal-canvas', 'data-cal-view': 'month' },
          h(
            'div',
            { className: 'dm-cal-month-head' },
            weekdays.slice(0, 7).map((wd, idx) => h('div', { key: `${wd}-${idx}`, className: 'dm-cal-month-head-cell' }, wd)),
          ),
          h(
            'div',
            { className: 'dm-cal-month-grid' },
            mg.days.map((cell) => {
              const dayList = eventsByDay[cell.key] || []
              const isToday = cell.key === todayKey
              const cellCls = [
                'dm-cal-day-cell',
                !cell.inMonth ? 'dm-cal-day-outside' : '',
                isToday ? 'dm-cal-day-today' : '',
              ]
                .filter(Boolean)
                .join(' ')
              return h(
                'div',
                {
                  key: cell.key,
                  className: cellCls,
                  'data-cal-day': cell.key,
                  onClick: () => openQuickCreate(cell.date, 9),
                },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
                  h(
                    'span',
                    { className: isToday ? 'dm-cal-day-num dm-cal-day-num-today' : 'dm-cal-day-num' },
                    String(cell.date.getDate()),
                  ),
                ),
                dayList.slice(0, 3).map((ev) => {
                  const isSel = Boolean(selectedEvent && selectedEvent.id === ev.id)
                  const timePrefix = ev.allDay ? '' : `${calFormatTimeShort(ev.startAt)} `
                  return h(
                    'button',
                    {
                      key: `${ev.id}-${ev.startAt}`,
                      type: 'button',
                      className: 'dm-cal-event-pill',
                      'aria-selected': isSel,
                      style: { '--dm-cal-bg': calendarBgColor(ev), '--dm-ev-accent': eventAccentColor(ev) },
                      title: `${timePrefix}${ev.title || ''}`,
                      onClick: (e) => {
                        e.stopPropagation()
                        selectEvent(ev)
                      },
                    },
                    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, `${timePrefix}${ev.title || t('noSubject')}`),
                  )
                }),
                dayList.length > 3
                  ? h(
                      'button',
                      {
                        type: 'button',
                        style: {
                          border: 'none',
                          background: 'transparent',
                          padding: '1px 4px',
                          fontSize: 10,
                          color: 'var(--dsw-alias-state-business-primary)',
                          textAlign: 'left',
                          cursor: 'pointer',
                        },
                        onClick: (e) => {
                          e.stopPropagation()
                          setAnchorDate(cell.date)
                          setView('day')
                        },
                      },
                      String(t('calMoreCount')).replace('{n}', String(dayList.length - 3)),
                    )
                  : null,
              )
            }),
          ),
        )
      }

      // 渲染周视图 / 日视图（24 小时时间轴 + 全天区 + 当前时间红线 + 重叠分栏）
      const renderTimeGridView = () => {
        const cols = range.weekDays || [anchorDate]
        const gridColsStyle = { gridTemplateColumns: `54px repeat(${cols.length}, minmax(0, 1fr))` }
        const hours = Array.from({ length: 24 }, (_, i) => i)
        const now = new Date()
        const nowMinutes = now.getHours() * 60 + now.getMinutes()
        const nowTopPx = (nowMinutes / 60) * 48

        return h(
          'div',
          { className: 'dm-cal-canvas', 'data-cal-view': view },
          h(
            'div',
            { className: 'dm-cal-time-wrap' },
            // 吸顶表头 + 全天区
            h(
              'div',
              { className: 'dm-cal-time-header', style: gridColsStyle },
              h('div', { style: { padding: '6px 4px', fontSize: 10, color: 'var(--dsw-alias-label-tertiary)', textAlign: 'right', borderRight: '0.5px solid var(--dsw-alias-border-l1)' } }, t('calAllDay')),
              cols.map((d, idx) => {
                const key = calDayKey(d)
                const isToday = key === todayKey
                const wdIdx = d.getDay() === 0 ? 6 : d.getDay() - 1
                const allDayEvents = (eventsByDay[key] || []).filter((ev) => ev.allDay)
                return h(
                  'div',
                  {
                    key: `${key}-${idx}`,
                    style: {
                      padding: '6px 6px',
                      borderRight: idx < cols.length - 1 ? '0.5px solid var(--dsw-alias-border-l1)' : 'none',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                    },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 } },
                    h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11 } }, weekdays[wdIdx] || ''),
                    h(
                      'span',
                      { className: isToday ? 'dm-cal-day-num dm-cal-day-num-today' : 'dm-cal-day-num' },
                      String(d.getDate()),
                    ),
                  ),
                  allDayEvents.map((ev) =>
                    h(
                      'button',
                      {
                        key: `${ev.id}-${ev.startAt}`,
                        type: 'button',
                        className: 'dm-cal-event-pill',
                        'aria-selected': Boolean(selectedEvent && selectedEvent.id === ev.id),
                        style: { '--dm-cal-bg': calendarBgColor(ev), '--dm-ev-accent': eventAccentColor(ev) },
                        onClick: () => selectEvent(ev),
                      },
                      ev.title || t('noSubject'),
                    ),
                  ),
                )
              }),
            ),
            // 24 小时格子
            h(
              'div',
              { className: 'dm-cal-time-body', style: gridColsStyle },
              h(
                'div',
                null,
                hours.map((hr) => h('div', { key: hr, className: 'dm-cal-hour-label' }, `${calPad2(hr)}:00`)),
              ),
              cols.map((d) => {
                const key = calDayKey(d)
                const isToday = key === todayKey
                const timedEvents = (eventsByDay[key] || []).filter((ev) => !ev.allDay)
                const laidOut = calLayoutDayEvents(timedEvents)
                return h(
                  'div',
                  { key, className: 'dm-cal-time-col' },
                  hours.map((hr) =>
                    h('div', {
                      key: hr,
                      className: 'dm-cal-hour-slot',
                      onClick: () => openQuickCreate(d, hr),
                    }),
                  ),
                  isToday ? h('div', { className: 'dm-cal-now-line', style: { top: `${nowTopPx}px` } }) : null,
                  laidOut.map(({ ev, col, colCount }) => {
                    const s = new Date(ev.startAt)
                    const e = ev.endAt ? new Date(ev.endAt) : new Date(s.getTime() + 3600_000)
                    const startMin = s.getHours() * 60 + s.getMinutes()
                    const durMin = Math.max(25, (e.getTime() - s.getTime()) / 60_000)
                    const topPx = (startMin / 60) * 48
                    const heightPx = Math.min(24 * 48 - topPx, (durMin / 60) * 48)
                    const widthPct = 100 / colCount
                    const leftPct = col * widthPct
                    return h(
                      'button',
                      {
                        key: `${ev.id}-${ev.startAt}`,
                        type: 'button',
                        className: 'dm-cal-time-block',
                        'aria-selected': Boolean(selectedEvent && selectedEvent.id === ev.id),
                        style: {
                          '--dm-cal-bg': calendarBgColor(ev),
                          '--dm-ev-accent': eventAccentColor(ev),
                          top: `${topPx}px`,
                          height: `${Math.max(22, heightPx - 2)}px`,
                          left: `calc(${leftPct}% + 2px)`,
                          width: `calc(${widthPct}% - 4px)`,
                        },
                        onClick: (evt) => {
                          evt.stopPropagation()
                          selectEvent(ev)
                        },
                      },
                      h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, ev.title || t('noSubject')),
                      heightPx >= 34
                        ? h(
                            'div',
                            { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                            `${calFormatTimeShort(ev.startAt)}${ev.location ? ` · ${ev.location}` : ''}`,
                          )
                        : null,
                    )
                  }),
                )
              }),
            ),
          ),
        )
      }

      // 渲染日程列表视图（按日期分组）
      const renderAgendaView = () => {
        const dayKeys = Object.keys(eventsByDay).sort()
        return h(
          'div',
          { className: 'dm-cal-agenda', 'data-cal-view': 'agenda' },
          dayKeys.length === 0
            ? h(Empty, { title: t('calNoEvents'), hint: t('calNoEventsHint') })
            : dayKeys.map((dayKey) =>
                h(
                  'div',
                  { key: dayKey, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  h(
                    'div',
                    {
                      style: {
                        fontSize: 12,
                        fontWeight: 600,
                        color: dayKey === todayKey ? 'var(--dsw-alias-state-business-primary)' : 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    dayKey === todayKey ? `${dayKey} · ${t('calToday')}` : dayKey,
                  ),
                  eventsByDay[dayKey].map((ev) =>
                    h(
                      'button',
                      {
                        key: `${ev.id}-${ev.startAt}`,
                        type: 'button',
                        className: 'dm-cal-agenda-card',
                        'aria-selected': Boolean(selectedEvent && selectedEvent.id === ev.id),
                        style: { '--dm-cal-bg': calendarBgColor(ev), '--dm-ev-accent': eventAccentColor(ev) },
                        onClick: () => selectEvent(ev),
                      },
                      h(
                        'div',
                        { style: { width: 88, flex: 'none', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } },
                        ev.allDay ? t('calAllDay') : `${calFormatTimeShort(ev.startAt)}${ev.endAt ? ` – ${calFormatTimeShort(ev.endAt)}` : ''}`,
                      ),
                      h(
                        'div',
                        { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                        h('div', { style: { fontSize: 13, fontWeight: 600 } }, ev.title || t('noSubject')),
                        ev.location ? h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, ev.location) : null,
                      ),
                      ev.meetingUrl ? h(SvgIcon, { name: 'video', size: 13 }) : null,
                    ),
                  ),
                ),
              ),
        )
      }

      const mainCalendarNode = h(
        'div',
        { className: 'dm-cal-shell', 'data-mail-calendar-view': 'true' },
        // 顶部工具栏
        h(
          'div',
          { className: 'dm-cal-toolbar', 'data-cal-toolbar': 'true' },
          h(
            'div',
            { className: 'dm-segmented', role: 'tablist', 'aria-label': t('calendar') },
            [
              ['month', 'calViewMonth'],
              ['week', 'calViewWeek'],
              ['day', 'calViewDay'],
              ['agenda', 'calViewAgenda'],
            ].map(([id, key]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  role: 'tab',
                  className: 'dm-seg-btn',
                  'aria-selected': view === id,
                  onClick: () => setView(id),
                },
                t(key),
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => stepPeriod(-1), 'aria-label': t('calPrev') }, '‹'),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => setAnchorDate(calStartOfDay(new Date())) }, t('calToday')),
            h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => stepPeriod(1), 'aria-label': t('calNext') }, '›'),
          ),
          h('strong', { style: { fontSize: 13, fontVariantNumeric: 'tabular-nums' } }, periodLabel),
          h('span', { style: styles.spacer }),
          h('input', {
            type: 'search',
            value: localSearch,
            placeholder: t('calendarSearchPlaceholder'),
            'aria-label': t('calendarSearchPlaceholder'),
            style: { ...styles.textInput, width: 170, padding: '4px 8px', fontSize: 12 },
            onChange: (e) => setLocalSearch(e.target.value),
          }),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.ics,text/calendar',
            style: { display: 'none' },
            onChange: handleImportFile,
          }),
          h(
            'button',
            { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => fileInputRef.current && fileInputRef.current.click() },
            t('calImportIcs'),
          ),
          h(
            'button',
            { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: handleExportRange },
            h(SvgIcon, { name: 'download', size: 12 }),
            t('calExportIcs'),
          ),
          h(
            'button',
            { type: 'button', className: 'dm-btn', style: styles.btnSmall, disabled: syncing, onClick: handleSyncCaldav },
            syncing ? t('calSyncing') : t('calSync'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn-primary',
              style: { ...styles.btnSmall, border: 'none' },
              onClick: () => openQuickCreate(anchorDate, 9),
            },
            h(SvgIcon, { name: 'plus', size: 12 }),
            t('calNewEvent'),
          ),
          h(AgentPaneToggleButton, {
            t,
            open: agentOpen,
            onToggle: toggleAgentOpen,
            active: agentStatus.hasSession || agentStatus.hasContent,
            running: agentStatus.running,
          }),
        ),
        // 日历源筛选条（点击左侧色点弹出调色盘自定义底色，点击名称切换显隐）
        sources.length > 0
          ? h(
              'div',
              { className: 'dm-cal-sources-bar' },
              sources.map((src) => {
                const visible = !hiddenSourceIds[src.id]
                const srcColor = calNormalizeHexColor(src.color, '#3b82f6')
                const pickerOpen = Boolean(colorPicker && colorPicker.sourceId === src.id)
                return h(
                  'div',
                  {
                    key: src.id,
                    className: 'dm-cal-source-chip',
                    'data-cal-source-chip': src.id,
                    'data-visible': visible ? 'true' : 'false',
                    style: { '--dm-src-color': srcColor },
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-cal-source-swatch',
                      'data-cal-source-color-btn': src.id,
                      'aria-label': `${t('calCustomizeColor')}: ${src.name || src.id}`,
                      'aria-expanded': pickerOpen,
                      title: t('calCustomizeColor'),
                      onClick: (e) => {
                        e.stopPropagation()
                        if (pickerOpen) {
                          setColorPicker(null)
                          return
                        }
                        const rect =
                          e.currentTarget && typeof e.currentTarget.getBoundingClientRect === 'function'
                            ? e.currentTarget.getBoundingClientRect()
                            : null
                        setColorPicker({ sourceId: src.id, anchorRect: rect })
                      },
                    },
                    h('span', { className: 'dm-cal-source-swatch-dot', style: { background: srcColor } }),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-cal-source-toggle',
                      'aria-pressed': visible,
                      onClick: () => toggleSource(src.id),
                    },
                    h('span', null, src.name || src.id),
                  ),
                )
              }),
              loading ? h('span', { style: { ...styles.muted, margin: 0 } }, t('loading')) : null,
              banner ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-success-primary)' } }, banner) : null,
              errText ? h('span', { style: { ...styles.error, margin: 0 } }, errText) : null,
            )
          : null,
        // 主网格 + 详情侧栏
        h(
          'div',
          { className: 'dm-cal-body' },
          view === 'month' ? renderMonthView() : view === 'agenda' ? renderAgendaView() : renderTimeGridView(),
          selectedEvent
            ? h(CalendarEventDetailCard, {
                t,
                event: selectedEvent,
                sourceMessage: selectedSourceMsg,
                sourcesById,
                onEdit: (ev) => setEditorInitial(ev),
                onDelete: handleQuickDelete,
                onResolved: () => {
                  void loadEvents()
                  if (selectedEvent) selectEvent(selectedEvent)
                },
                onClose: () => {
                  setSelectedEvent(null)
                  setSelectedSourceMsg(null)
                },
              })
            : null,
        ),
      )

      return h(
        'div',
        { style: { display: 'flex', flex: 1, minHeight: 0, minWidth: 0 } },
        h(AgentSplitPane, {
          t,
          open: agentOpen,
          storageKey: 'agentSideCalendar',
          main: mainCalendarNode,
          agent: h(AgentMailComposer, {
            t,
            contextKind: 'calendar',
            calendarContext,
            contextKey: selectedEvent && selectedEvent.id ? `cal:${selectedEvent.id}` : `cal:${view}`,
            accountId: accountId || '',
            layout: 'side',
            onCollapse: () => setAgentOpen(false),
            onStatusChange: setAgentStatus,
            title: t('calAiTitle'),
            chips: calendarChips,
          }),
        }),
        editorInitial
          ? h(CalendarEventEditorModal, {
              t,
              status: effectiveStatus,
              initial: editorInitial,
              accountId,
              onSaved: (savedEv, info) => {
                setEditorInitial(null)
                if (savedEv) setSelectedEvent(savedEv)
                setBanner(info && info.inviteSent ? t('calInviteSent') : t('calSaved'))
                void loadEvents()
                if (typeof onRefresh === 'function') onRefresh()
              },
              onDeleted: () => {
                setEditorInitial(null)
                setSelectedEvent(null)
                setSelectedSourceMsg(null)
                void loadEvents()
                if (typeof onRefresh === 'function') onRefresh()
              },
              onClose: () => setEditorInitial(null),
            })
          : null,
        colorPicker && sourcesById[colorPicker.sourceId]
          ? h(CalendarColorPickerPopover, {
              t,
              title: sourcesById[colorPicker.sourceId].name || colorPicker.sourceId,
              color: sourcesById[colorPicker.sourceId].color || '#3b82f6',
              anchorRect: colorPicker.anchorRect,
              saving: colorSaving,
              onSelect: (hex) => void handleUpdateSourceColor(colorPicker.sourceId, hex),
              onClose: () => setColorPicker(null),
            })
          : null,
      )
    }

    /** 设置页「日历与同步」分区：提醒偏好 + 同步间隔 + 多源日历管理（Google / Exchange / CalDAV / .ics 订阅）。 */
    function CalendarSettingsSection({ t, status, onRefresh, initialAddKind = 'caldav' }) {
      const calState = (status && status.calendar) || {}
      const rawSources = Array.isArray(calState.sources) ? calState.sources : []
      const [optimisticColors, setOptimisticColors] = React.useState({})
      const [colorPicker, setColorPicker] = React.useState(null)
      const [colorSaving, setColorSaving] = React.useState(false)

      React.useEffect(() => {
        setOptimisticColors((prev) => {
          const keys = Object.keys(prev)
          if (keys.length === 0) return prev
          let changed = false
          const next = { ...prev }
          for (const k of keys) {
            const match = rawSources.find((s) => s && s.id === k)
            if (match && calNormalizeHexColor(match.color, '') === prev[k]) {
              delete next[k]
              changed = true
            }
          }
          return changed ? next : prev
        })
      }, [rawSources])

      const sources = React.useMemo(
        () =>
          rawSources.map((s) =>
            s && s.id && optimisticColors[s.id] ? { ...s, color: optimisticColors[s.id] } : s,
          ),
        [rawSources, optimisticColors],
      )
      const presets = Array.isArray(calState.presets) ? calState.presets : []
      const cfg = calState.config || {}
      const accounts = (status && status.accounts) || []
      const googleOAuthAccounts = React.useMemo(
        () =>
          accounts.filter(
            (a) =>
              a &&
              String(a.authType || '').toLowerCase() === 'oauth2' &&
              (String(a.provider || '').toLowerCase() === 'gmail' || String(a.provider || '').toLowerCase() === 'google'),
          ),
        [accounts],
      )
      const graphAccounts = React.useMemo(
        () =>
          accounts.filter(
            (a) =>
              a &&
              String(a.authType || '').toLowerCase() === 'oauth2' &&
              (String(a.protocol || '').toLowerCase() === 'graph' ||
                String(a.provider || '').toLowerCase() === 'microsoft' ||
                String(a.provider || '').toLowerCase() === 'exchange'),
          ),
        [accounts],
      )

      const [remindersEnabled, setRemindersEnabled] = React.useState(() => cfg.remindersEnabled !== false)
      const [desktopNotifications, setDesktopNotifications] = React.useState(() => cfg.desktopNotifications === true)
      const [syncMinutes, setSyncMinutes] = React.useState(() =>
        String(Math.round((Number(cfg.caldavSyncIntervalMs ?? 300_000) || 0) / 60_000)),
      )
      const [cfgSaving, setCfgSaving] = React.useState(false)
      const [cfgNote, setCfgNote] = React.useState('')

      // 四源日历添加向导状态（caldav / google / graph / ics_url）
      const [addKind, setAddKind] = React.useState(initialAddKind || 'caldav')
      const [presetId, setPresetId] = React.useState(() => (presets[0] && presets[0].id) || 'custom')
      const [caldavUrl, setCaldavUrl] = React.useState(() => (presets[0] && presets[0].caldavUrl) || '')
      const [username, setUsername] = React.useState('')
      const [password, setPassword] = React.useState('')
      const [reuseAccount, setReuseAccount] = React.useState(false)
      const [reuseAccountId, setReuseAccountId] = React.useState(() => (accounts[0] && accounts[0].id) || '')
      const [googleAccountId, setGoogleAccountId] = React.useState(
        () => (googleOAuthAccounts[0] && googleOAuthAccounts[0].id) || '',
      )
      const [graphAccountId, setGraphAccountId] = React.useState(
        () => (graphAccounts[0] && graphAccounts[0].id) || '',
      )
      const [icsUrl, setIcsUrl] = React.useState('')
      const [icsName, setIcsName] = React.useState('')
      const [discovering, setDiscovering] = React.useState(false)
      const [discovered, setDiscovered] = React.useState([])
      const [selectedUrls, setSelectedUrls] = React.useState({})
      const [sourceBusy, setSourceBusy] = React.useState('')
      const [sourceNote, setSourceNote] = React.useState('')
      const [sourceErr, setSourceErr] = React.useState('')

      React.useEffect(() => {
        if (!googleAccountId && googleOAuthAccounts[0]) setGoogleAccountId(googleOAuthAccounts[0].id)
      }, [googleAccountId, googleOAuthAccounts])

      React.useEffect(() => {
        if (!graphAccountId && graphAccounts[0]) setGraphAccountId(graphAccounts[0].id)
      }, [graphAccountId, graphAccounts])

      const activePreset = presets.find((p) => p && p.id === presetId) || null

      const switchAddKind = (nextKind) => {
        setAddKind(nextKind)
        setDiscovered([])
        setSelectedUrls({})
        setSourceErr('')
        setSourceNote('')
      }

      const handlePresetChange = (nextId) => {
        setPresetId(nextId)
        const found = presets.find((p) => p && p.id === nextId)
        if (found && found.caldavUrl) setCaldavUrl(found.caldavUrl)
      }

      const sourceBadgeLabel = (kind) => {
        if (kind === 'google') return t('calSettingsGoogleBadge')
        if (kind === 'graph') return t('calSettingsGraphBadge')
        if (kind === 'caldav') return t('calSettingsCaldavBadge')
        if (kind === 'ics_url') return t('calSettingsIcsBadge')
        return t('calSettingsLocalBadge')
      }

      const savePrefs = async () => {
        if (cfgSaving) return
        setCfgSaving(true)
        setCfgNote('')
        try {
          if (desktopNotifications && typeof Notification !== 'undefined' && Notification.permission === 'default') {
            try {
              await Notification.requestPermission()
            } catch {
              // ignore
            }
          }
          const mins = Math.max(0, Math.floor(Number(syncMinutes) || 0))
          await call('/calendar/config', {
            remindersEnabled,
            desktopNotifications,
            caldavSyncIntervalMinutes: mins,
          })
          setCfgNote(t('calSettingsSaved'))
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setCfgNote(err && err.message ? err.message : String(err))
        } finally {
          setCfgSaving(false)
        }
      }

      const handleDiscover = async () => {
        if (discovering) return
        setDiscovering(true)
        setSourceErr('')
        setSourceNote('')
        setDiscovered([])
        try {
          let payload
          if (addKind === 'google') {
            payload = { kind: 'google', accountId: googleAccountId }
          } else if (addKind === 'graph') {
            payload = { kind: 'graph', accountId: graphAccountId }
          } else if (addKind === 'ics_url') {
            payload = { kind: 'ics_url', calendarUrl: icsUrl.trim() }
          } else {
            payload = {
              kind: 'caldav',
              caldavUrl: caldavUrl.trim(),
              username: username.trim(),
              password: reuseAccount ? '' : password,
              reuseAccountCredential: reuseAccount,
              accountId: reuseAccount ? reuseAccountId : '',
            }
          }
          const res = await call('/calendar/sources/discover', payload)
          const cals = (res && res.calendars) || []
          setDiscovered(cals)
          const initialSel = {}
          for (const c of cals) if (c && c.calendarUrl) initialSel[c.calendarUrl] = true
          setSelectedUrls(initialSel)
          if (addKind === 'ics_url' && cals[0] && cals[0].name && !icsName.trim()) {
            setIcsName(cals[0].name)
          }
          if (cals.length === 0) setSourceNote(t('calSettingsDiscoveredEmpty'))
        } catch (err) {
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setDiscovering(false)
        }
      }

      const handleUpdateSourceColor = async (sourceId, nextColor) => {
        const normalized = calNormalizeHexColor(nextColor, '')
        if (!sourceId || !normalized) return
        const prevColor = optimisticColors[sourceId]
        setOptimisticColors((prev) => ({ ...prev, [sourceId]: normalized }))
        setColorSaving(true)
        setSourceErr('')
        try {
          await call('/calendar/sources/save', { id: sourceId, color: normalized })
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setOptimisticColors((prev) => {
            const next = { ...prev }
            if (prevColor) next[sourceId] = prevColor
            else delete next[sourceId]
            return next
          })
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setColorSaving(false)
        }
      }

      const handleImportDiscovered = async () => {
        const chosen = discovered.filter((c) => c && c.calendarUrl && selectedUrls[c.calendarUrl])
        if (chosen.length === 0) return
        setSourceBusy('import')
        setSourceErr('')
        setSourceNote('')
        try {
          const assignedInBatch = []
          for (let i = 0; i < chosen.length; i += 1) {
            const c = chosen[i]
            const effKind = c.kind || addKind || 'caldav'
            const resolvedColor =
              calNormalizeHexColor(c.color, '') || calPickDistinctSourceColor(sources, assignedInBatch)
            assignedInBatch.push(resolvedColor)
            const savePayload = {
              name: (effKind === 'ics_url' && icsName.trim()) || c.name || effKind,
              kind: effKind,
              calendarHomeUrl: c.calendarHomeUrl || '',
              calendarUrl: c.calendarUrl,
              color: resolvedColor,
              readOnly: effKind === 'ics_url' ? true : Boolean(c.readOnly),
              enabled: true,
            }
            if (effKind === 'google') {
              savePayload.accountId = googleAccountId
              savePayload.reuseAccountCredential = true
            } else if (effKind === 'graph') {
              savePayload.accountId = graphAccountId
              savePayload.reuseAccountCredential = true
            } else if (effKind === 'caldav') {
              savePayload.accountId = reuseAccount ? reuseAccountId : ''
              savePayload.caldavUrl = caldavUrl.trim()
              savePayload.username = username.trim()
              savePayload.password = reuseAccount ? '' : password
              savePayload.reuseAccountCredential = reuseAccount
            }
            await call('/calendar/sources/save', savePayload)
          }
          setDiscovered([])
          setPassword('')
          if (addKind === 'ics_url') {
            setIcsUrl('')
            setIcsName('')
          }
          setSourceNote(t('calSettingsSaved'))
          if (typeof onRefresh === 'function') onRefresh()
          void call('/calendar/sync', { force: true }).catch(() => {})
        } catch (err) {
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setSourceBusy('')
        }
      }

      const handleSubscribeDirectIcs = async () => {
        const cleanUrl = icsUrl.trim()
        if (!cleanUrl || sourceBusy) return
        setSourceBusy('ics_direct')
        setSourceErr('')
        setSourceNote('')
        try {
          const resolvedColor = calPickDistinctSourceColor(sources)
          const saved = await call('/calendar/sources/save', {
            name: icsName.trim() || 'ICS Calendar',
            kind: 'ics_url',
            calendarUrl: cleanUrl,
            color: resolvedColor,
            readOnly: true,
            enabled: true,
          })
          setIcsUrl('')
          setIcsName('')
          setDiscovered([])
          setSourceNote(t('calSettingsSaved'))
          if (typeof onRefresh === 'function') onRefresh()
          const sid = saved && saved.source && saved.source.id
          void call('/calendar/sync', sid ? { sourceId: sid, force: true } : { force: true }).catch(() => {})
        } catch (err) {
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setSourceBusy('')
        }
      }

      const handleSyncSource = async (id) => {
        if (sourceBusy) return
        setSourceBusy(id)
        setSourceErr('')
        try {
          await call('/calendar/sync', { sourceId: id, force: true })
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setSourceBusy('')
        }
      }

      const handleDeleteSource = async (id) => {
        if (sourceBusy || id === 'local_default') return
        setSourceBusy(id)
        setSourceErr('')
        try {
          await call('/calendar/sources/delete', { id })
          if (typeof onRefresh === 'function') onRefresh()
        } catch (err) {
          setSourceErr(err && err.message ? err.message : String(err))
        } finally {
          setSourceBusy('')
        }
      }

      return h(
        React.Fragment,
        null,
        // 偏好设置卡片
        h(
          'div',
          { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox }, 'data-cal-settings-prefs': 'true' },
          h('p', { style: styles.sectionTitle }, t('calSettingsPrefsTitle')),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
            h(
              'label',
              { style: { display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: remindersEnabled,
                onChange: (e) => setRemindersEnabled(e.target.checked),
                style: { marginTop: 2 },
              }),
              h(
                'span',
                { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('span', { style: { fontWeight: 500 } }, t('calSettingsReminders')),
                h('span', { style: { ...styles.muted, margin: 0 } }, t('calSettingsRemindersHint')),
              ),
            ),
            h(
              'label',
              { style: { display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: desktopNotifications,
                onChange: (e) => setDesktopNotifications(e.target.checked),
                style: { marginTop: 2 },
              }),
              h(
                'span',
                { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('span', { style: { fontWeight: 500 } }, t('calSettingsDesktopNotify')),
                h('span', { style: { ...styles.muted, margin: 0 } }, t('calSettingsDesktopNotifyHint')),
              ),
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
              h('label', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsSyncInterval')),
              h('input', {
                type: 'number',
                min: 0,
                max: 1440,
                value: syncMinutes,
                style: { ...styles.textInput, width: 90 },
                onChange: (e) => setSyncMinutes(e.target.value),
              }),
              h(
                'button',
                { type: 'button', className: 'dm-btn-primary', style: { ...styles.btnSmall, border: 'none' }, disabled: cfgSaving, onClick: savePrefs },
                t('save'),
              ),
              cfgNote ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, cfgNote) : null,
            ),
            h('p', { style: { ...styles.muted, margin: 0 } }, t('calSettingsSyncIntervalHint')),
          ),
        ),
        // 日历源列表 + 四源添加向导
        h(
          'div',
          { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox }, 'data-cal-settings-sources': 'true' },
          h('p', { style: styles.sectionTitle }, t('calSettingsSourcesTitle')),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 } },
            sources.map((src) => {
              const srcColor = calNormalizeHexColor(src.color, '#3b82f6')
              const pickerOpen = Boolean(colorPicker && colorPicker.sourceId === src.id)
              const isRemote = src.kind && src.kind !== 'local'
              return h(
                'div',
                {
                  key: src.id,
                  'data-cal-source-row': src.id,
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 9,
                    border: '0.5px solid var(--dsw-alias-border-l1)',
                    background: 'var(--dsw-alias-bg-base)',
                    flexWrap: 'wrap',
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dm-cal-source-swatch',
                    'data-cal-source-color-btn': src.id,
                    'aria-label': `${t('calCustomizeColor')}: ${src.name || src.id}`,
                    'aria-expanded': pickerOpen,
                    title: t('calCustomizeColor'),
                    style: { '--dm-src-color': srcColor, width: 22, height: 22 },
                    onClick: (e) => {
                      e.stopPropagation()
                      if (pickerOpen) {
                        setColorPicker(null)
                        return
                      }
                      const rect =
                        e.currentTarget && typeof e.currentTarget.getBoundingClientRect === 'function'
                          ? e.currentTarget.getBoundingClientRect()
                          : null
                      setColorPicker({ sourceId: src.id, anchorRect: rect })
                    },
                  },
                  h('span', { className: 'dm-cal-source-swatch-dot', style: { width: 12, height: 12, background: srcColor } }),
                ),
                h(
                  'div',
                  { style: { flex: '1 1 180px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: 13 } }, src.name || src.id),
                    h(
                      'span',
                      {
                        'data-cal-source-kind-badge': src.kind || 'local',
                        style: { fontSize: 10, padding: '1px 6px', borderRadius: 999, border: '0.5px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-tertiary)' },
                      },
                      sourceBadgeLabel(src.kind),
                    ),
                    src.readOnly
                      ? h(
                          'span',
                          {
                            style: { fontSize: 10, padding: '1px 6px', borderRadius: 999, border: '0.5px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-tertiary)' },
                          },
                          t('calReadOnlyBadge'),
                        )
                      : null,
                  ),
                  isRemote
                    ? h(
                        'span',
                        { style: { ...styles.muted, margin: 0 } },
                        `${t('calSettingsLastSync')}: ${src.lastSyncAt || t('calSettingsNeverSynced')}`,
                      )
                    : null,
                  src.lastError ? h('span', { style: { ...styles.error, margin: 0, fontSize: 11 } }, src.lastError) : null,
                ),
                isRemote
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        'data-cal-sync-source': src.id,
                        style: styles.btnSmall,
                        disabled: Boolean(sourceBusy),
                        onClick: () => handleSyncSource(src.id),
                      },
                      sourceBusy === src.id ? t('calSyncing') : t('calSettingsSyncNow'),
                    )
                  : null,
                src.id !== 'local_default'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: styles.dangerBtn,
                        disabled: Boolean(sourceBusy),
                        onClick: () => handleDeleteSource(src.id),
                      },
                      t('calSettingsDeleteSource'),
                    )
                  : null,
              )
            }),
          ),
          // 四源在线日历添加向导
          h('p', { style: styles.sectionHead }, t('calSettingsAddTitle')),
          h(
            'div',
            {
              className: 'dm-segmented',
              role: 'tablist',
              'data-cal-add-tabs': 'true',
              style: { marginBottom: 10, flexWrap: 'wrap' },
            },
            [
              ['caldav', 'calSettingsTabCaldav'],
              ['google', 'calSettingsTabGoogle'],
              ['graph', 'calSettingsTabGraph'],
              ['ics_url', 'calSettingsTabIcs'],
            ].map(([kindId, labelKey]) =>
              h(
                'button',
                {
                  key: kindId,
                  type: 'button',
                  role: 'tab',
                  className: 'dm-seg-btn',
                  'data-cal-add-tab': kindId,
                  'aria-selected': addKind === kindId,
                  onClick: () => switchAddKind(kindId),
                },
                t(labelKey),
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 9 }, 'data-cal-add-panel': addKind },
            // 1) Google Calendar (Gmail OAuth)
            addKind === 'google'
              ? googleOAuthAccounts.length > 0
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'label',
                      { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                      h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsGoogleAccount')),
                      h(
                        'select',
                        {
                          className: 'dsh-mail-select',
                          value: googleAccountId,
                          onChange: (e) => setGoogleAccountId(e.target.value),
                          style: { ...styles.textInput, width: 320, maxWidth: '100%' },
                        },
                        googleOAuthAccounts.map((acc) => h('option', { key: acc.id, value: acc.id }, acc.address)),
                      ),
                    ),
                    h('span', { style: { ...styles.muted, margin: 0 } }, t('calSettingsGoogleHint')),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dm-btn-primary',
                          style: { ...styles.btnSmall, border: 'none' },
                          disabled: discovering || !googleAccountId,
                          onClick: handleDiscover,
                        },
                        discovering ? t('calSettingsDiscovering') : t('calSettingsDiscoverGoogle'),
                      ),
                      sourceNote ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, sourceNote) : null,
                      sourceErr ? h('span', { style: { ...styles.error, margin: 0 } }, sourceErr) : null,
                    ),
                  )
                : h(
                    'div',
                    {
                      style: {
                        padding: '10px 12px',
                        borderRadius: 9,
                        border: '0.5px solid var(--dsw-alias-border-l1)',
                        background: 'var(--dsw-alias-bg-base)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        fontSize: 12,
                      },
                    },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsNoGoogleOAuth')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: { ...styles.btnSmall, alignSelf: 'flex-start' },
                        onClick: () => switchAddKind('ics_url'),
                      },
                      t('calSettingsSwitchToIcs'),
                    ),
                  )
              : null,
            // 2) Microsoft 365 / Exchange (Graph)
            addKind === 'graph'
              ? graphAccounts.length > 0
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'label',
                      { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                      h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsGraphAccount')),
                      h(
                        'select',
                        {
                          className: 'dsh-mail-select',
                          value: graphAccountId,
                          onChange: (e) => setGraphAccountId(e.target.value),
                          style: { ...styles.textInput, width: 320, maxWidth: '100%' },
                        },
                        graphAccounts.map((acc) => h('option', { key: acc.id, value: acc.id }, acc.address)),
                      ),
                    ),
                    h('span', { style: { ...styles.muted, margin: 0 } }, t('calSettingsGraphHint')),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dm-btn-primary',
                          style: { ...styles.btnSmall, border: 'none' },
                          disabled: discovering || !graphAccountId,
                          onClick: handleDiscover,
                        },
                        discovering ? t('calSettingsDiscovering') : t('calSettingsDiscoverGraph'),
                      ),
                      sourceNote ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, sourceNote) : null,
                      sourceErr ? h('span', { style: { ...styles.error, margin: 0 } }, sourceErr) : null,
                    ),
                  )
                : h(
                    'div',
                    {
                      style: {
                        padding: '10px 12px',
                        borderRadius: 9,
                        border: '0.5px solid var(--dsw-alias-border-l1)',
                        background: 'var(--dsw-alias-bg-base)',
                        fontSize: 12,
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    t('calSettingsNoGraphAccount'),
                  )
              : null,
            // 3) Read-only .ics subscription URL
            addKind === 'ics_url'
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsIcsUrl')),
                    h('input', {
                      type: 'url',
                      value: icsUrl,
                      placeholder: 'https://calendar.google.com/calendar/ical/…/basic.ics',
                      style: { ...styles.textInput, width: '100%' },
                      onChange: (e) => setIcsUrl(e.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsIcsName')),
                    h('input', {
                      type: 'text',
                      value: icsName,
                      style: { ...styles.textInput, width: 320, maxWidth: '100%' },
                      onChange: (e) => setIcsName(e.target.value),
                    }),
                  ),
                  h('span', { style: { ...styles.muted, margin: 0 } }, t('calSettingsIcsHint')),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn-primary',
                        style: { ...styles.btnSmall, border: 'none' },
                        disabled: discovering || !icsUrl.trim(),
                        onClick: handleDiscover,
                      },
                      discovering ? t('calSettingsDiscovering') : t('calSettingsProbeIcs'),
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn',
                        style: styles.btnSmall,
                        disabled: Boolean(sourceBusy) || !icsUrl.trim(),
                        onClick: handleSubscribeDirectIcs,
                      },
                      t('calSettingsSubscribeDirect'),
                    ),
                    sourceNote ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, sourceNote) : null,
                    sourceErr ? h('span', { style: { ...styles.error, margin: 0 } }, sourceErr) : null,
                  ),
                )
              : null,
            // 4) CalDAV
            addKind === 'caldav'
              ? h(
                  React.Fragment,
                  null,
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsPreset')),
                    h(
                      'select',
                      {
                        className: 'dsh-mail-select',
                        value: presetId,
                        onChange: (e) => handlePresetChange(e.target.value),
                        style: { ...styles.textInput, width: 320, maxWidth: '100%' },
                      },
                      presets.map((p) => h('option', { key: p.id, value: p.id }, p.name || p.id)),
                      presets.length === 0 ? h('option', { value: 'custom' }, t('calSettingsPresetCustom')) : null,
                    ),
                    activePreset && activePreset.hint ? h('span', { style: { ...styles.muted, margin: 0 } }, activePreset.hint) : null,
                  ),
                  h(
                    'label',
                    { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                    h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsUrl')),
                    h('input', {
                      type: 'url',
                      value: caldavUrl,
                      placeholder: 'https://caldav.mxhichina.com/',
                      style: { ...styles.textInput, width: '100%' },
                      onChange: (e) => setCaldavUrl(e.target.value),
                    }),
                  ),
                  accounts.length > 0
                    ? h(
                        'label',
                        { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' } },
                        h('input', {
                          type: 'checkbox',
                          checked: reuseAccount,
                          onChange: (e) => setReuseAccount(e.target.checked),
                        }),
                        h('span', null, t('calSettingsReuseAccount')),
                      )
                    : null,
                  reuseAccount && accounts.length > 0
                    ? h(
                        'label',
                        { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                        h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsReuseAccountSelect')),
                        h(
                          'select',
                          {
                            className: 'dsh-mail-select',
                            value: reuseAccountId,
                            onChange: (e) => setReuseAccountId(e.target.value),
                            style: { ...styles.textInput, width: 320, maxWidth: '100%' },
                          },
                          accounts.map((acc) => h('option', { key: acc.id, value: acc.id }, acc.address)),
                        ),
                      )
                    : h(
                        'div',
                        { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 } },
                        h(
                          'label',
                          { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsUsername')),
                          h('input', {
                            type: 'text',
                            value: username,
                            style: { ...styles.textInput, width: '100%' },
                            onChange: (e) => setUsername(e.target.value),
                          }),
                        ),
                        h(
                          'label',
                          { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 } },
                          h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('calSettingsPassword')),
                          h('input', {
                            type: 'password',
                            value: password,
                            style: { ...styles.textInput, width: '100%' },
                            onChange: (e) => setPassword(e.target.value),
                          }),
                        ),
                      ),
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dm-btn-primary',
                        style: { ...styles.btnSmall, border: 'none' },
                        disabled: discovering || !caldavUrl.trim(),
                        onClick: handleDiscover,
                      },
                      discovering ? t('calSettingsDiscovering') : t('calSettingsDiscover'),
                    ),
                    sourceNote ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, sourceNote) : null,
                    sourceErr ? h('span', { style: { ...styles.error, margin: 0 } }, sourceErr) : null,
                  ),
                )
              : null,
            // 统一发现结果勾选导入区（支持 Google / Exchange / CalDAV / .ics）
            discovered.length > 0
              ? h(
                  'div',
                  {
                    style: {
                      padding: '10px 12px',
                      borderRadius: 9,
                      border: '0.5px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-base)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    },
                  },
                  h('strong', { style: { fontSize: 12 } }, t('calSettingsDiscoveredTitle')),
                  (() => {
                    const previewAssigned = []
                    return discovered.map((c) => {
                      const previewColor =
                        calNormalizeHexColor(c.color, '') || calPickDistinctSourceColor(sources, previewAssigned)
                      previewAssigned.push(previewColor)
                      return h(
                        'label',
                        { key: c.calendarUrl, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer', flexWrap: 'wrap' } },
                        h('input', {
                          type: 'checkbox',
                          checked: Boolean(selectedUrls[c.calendarUrl]),
                          onChange: (e) => setSelectedUrls((prev) => ({ ...prev, [c.calendarUrl]: e.target.checked })),
                        }),
                        h('span', { style: { width: 8, height: 8, borderRadius: 999, background: previewColor } }),
                        h('span', { style: { fontWeight: 500 } }, c.name || c.calendarUrl),
                        c.readOnly
                          ? h(
                              'span',
                              { style: { fontSize: 10, padding: '1px 6px', borderRadius: 999, border: '0.5px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-tertiary)' } },
                              t('calReadOnlyBadge'),
                            )
                          : null,
                        typeof c.eventCount === 'number'
                          ? h(
                              'span',
                              { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } },
                              String(t('calSettingsEventCount')).replace('{n}', String(c.eventCount)),
                            )
                          : null,
                      )
                    })
                  })(),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dm-btn-primary',
                      style: { ...styles.btnSmall, border: 'none', alignSelf: 'flex-start' },
                      disabled: sourceBusy === 'import',
                      onClick: handleImportDiscovered,
                    },
                    t('calSettingsImportSelected'),
                  ),
                )
              : null,
          ),
        ),
        (() => {
          const activeSrc = colorPicker ? sources.find((s) => s && s.id === colorPicker.sourceId) : null
          if (!activeSrc) return null
          return h(CalendarColorPickerPopover, {
            t,
            title: activeSrc.name || activeSrc.id,
            color: activeSrc.color || '#3b82f6',
            anchorRect: colorPicker.anchorRect,
            saving: colorSaving,
            onSelect: (hex) => void handleUpdateSourceColor(activeSrc.id, hex),
            onClose: () => setColorPicker(null),
          })
        })(),
      )
    }

    /** 应用内日程提醒浮窗：监听 SSE calendar.reminder 弹出，支持稍后 5 分钟、打开会议链接、跳转日程详情。 */
    function CalendarReminderToast({ t, reminders = [], onSnooze, onView, onDismiss }) {
      if (!Array.isArray(reminders) || reminders.length === 0) return null
      return h(
        'div',
        { className: 'dm-reminder-stack', role: 'region', 'aria-live': 'polite', 'data-cal-reminder-stack': 'true' },
        reminders.map((rem) => {
          const mins = Number(rem.minutesUntilStart)
          const badgeText = !Number.isFinite(mins) || mins <= 0 ? t('calReminderNow') : `${mins} ${t('calReminderSoon')}`
          return h(
            'div',
            { key: `${rem.eventId}-${rem.startAt}`, className: 'dm-reminder-toast', 'data-cal-reminder-toast': 'true' },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h(SvgIcon, { name: 'calendar', size: 15 }),
              h('strong', { style: { flex: 1, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, rem.title || t('calendar')),
              h(
                'span',
                {
                  style: {
                    fontSize: 11,
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 16%, transparent)',
                    color: 'var(--dsw-alias-state-business-primary)',
                    fontWeight: 600,
                    flex: 'none',
                  },
                },
                badgeText,
              ),
            ),
            h(
              'div',
              { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
              `${calFormatEventRange(rem, t)}${rem.location ? ` · ${rem.location}` : ''}`,
            ),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              rem.meetingUrl
                ? h(
                    'a',
                    {
                      href: rem.meetingUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      className: 'dm-btn-primary',
                      style: { ...styles.btnSmall, border: 'none', textDecoration: 'none' },
                    },
                    h(SvgIcon, { name: 'video', size: 12 }),
                    t('calJoinMeeting'),
                  )
                : null,
              onView
                ? h(
                    'button',
                    { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => onView(rem) },
                    t('calReminderView'),
                  )
                : null,
              onSnooze
                ? h(
                    'button',
                    { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => onSnooze(rem, 5) },
                    t('calReminderSnooze5'),
                  )
                : null,
              onDismiss
                ? h(
                    'button',
                    { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: () => onDismiss(rem) },
                    t('calReminderDismiss'),
                  )
                : null,
            ),
          )
        }),
      )
    }

    const SETTINGS_CATEGORIES = [
      { id: 'general', labelKey: 'settingsCatGeneral', icon: 'sliders' },
      { id: 'accounts', labelKey: 'settingsCatAccounts', icon: 'users' },
      { id: 'calendar', labelKey: 'settingsCatCalendar', icon: 'calendar' },
      { id: 'ai', labelKey: 'settingsCatAi', icon: 'sparkles' },
      { id: 'storage', labelKey: 'settingsCatStorage', icon: 'database' },
      { id: 'status', labelKey: 'settingsCatStatus', icon: 'activity' },
    ]

    function SettingsView({ t, status, onRefresh, initialCategory = 'general' }) {
      const [category, setCategory] = React.useState(initialCategory || 'general')
      const core = (status && status.core) || {}
      const accounts = (status && status.accounts) || []
      const autoTriage = (status && status.autoTriage) || {}
      const coreOk = core.state === 'ready'
      const idleValue = (status && status.idle && status.idle.lastEventAt) || t('idleWaiting')
      const [addAccountOpen, setAddAccountOpen] = React.useState(() => accounts.length === 0)

      React.useEffect(() => {
        if (accounts.length === 0) setAddAccountOpen(true)
      }, [accounts.length])

      const renderCategoryBody = () => {
        if (category === 'general') {
          return h(
            'div',
            { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
            h('p', { style: styles.sectionTitle }, t('settingsCatGeneral')),
            h('p', { style: { ...styles.sectionHead, marginTop: 4 } }, t('settingsSync')),
            h(SyncIntervalField, { t, status, onRefresh }),
            h('p', { style: styles.sectionHead }, t('workspaceTitle')),
            h(WorkspaceField, { t, onRefresh }),
          )
        }
        if (category === 'accounts') {
          return h(
            React.Fragment,
            null,
            h(
              'div',
              { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 10 } },
                h('p', { style: { ...styles.sectionTitle, margin: 0 } }, t('settingsAccounts')),
                h(
                  'button',
                  {
                    type: 'button',
                    className: addAccountOpen ? 'dm-btn' : 'dm-btn-primary',
                    style: addAccountOpen ? styles.btnSmall : { ...styles.btnSmall, border: 'none' },
                    'aria-expanded': addAccountOpen ? 'true' : 'false',
                    onClick: () => setAddAccountOpen((v) => !v),
                  },
                  addAccountOpen ? t('settingsAddAccountClose') : t('settingsAddAccountToggle'),
                ),
              ),
              accounts.length === 0 ? h('p', { style: { ...styles.muted, margin: 0 } }, t('accountsEmpty')) : null,
              accounts.map((account) => h(AccountRow, { key: account.id, t, account, onChanged: onRefresh })),
            ),
            addAccountOpen
              ? h(
                  'div',
                  { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
                  h(AccountForm, {
                    t,
                    onSaved: () => {
                      setAddAccountOpen(false)
                      if (onRefresh) onRefresh()
                    },
                  }),
                )
              : null,
          )
        }
        if (category === 'calendar') {
          return h(CalendarSettingsSection, { t, status, onRefresh })
        }
        if (category === 'ai') {
          return h(
            'div',
            { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
            h('p', { style: styles.sectionTitle }, t('settingsCatAi')),
            h('p', { style: { ...styles.sectionHead, marginTop: 4 } }, t('settingsDefaultModel')),
            h(DefaultModelField, { t, status, onRefresh }),
            h('p', { style: styles.sectionHead }, t('settingsToolMode')),
            h(ToolModeField, { t, status, onRefresh }),
            h('p', { style: styles.sectionHead }, t('settingsAutoTriage')),
            h(AutoTriageField, { t, status, onRefresh }),
          )
        }
        if (category === 'storage') {
          return h(
            'div',
            { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
            h('p', { style: styles.sectionTitle }, t('settingsCatStorage')),
            h('p', { style: { ...styles.sectionHead, marginTop: 4 } }, t('settingsStorage')),
            h(DataDirField, { t, onRefresh }),
            h('p', { style: styles.sectionHead }, t('settingsBackup')),
            h(BackupSection, { t, status }),
            h('p', { style: styles.sectionHead }, t('cleanupTitle')),
            h(CleanupSection, { t }),
          )
        }
        return h(
          'div',
          { className: 'dm-card', style: { ...styles.card, ...styles.settingsBox } },
          h('p', { style: styles.sectionTitle }, t('settingsStatus')),
          h(
            'div',
            { className: 'dm-bento-grid', 'data-settings-bento': 'true' },
            h(
              'div',
              { className: 'dm-bento-tile' },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('coreState')),
              h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 600 } },
                h('span', { style: styles.dot(coreOk) }),
                core.state || '—',
              ),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } }, `v${core.version || '—'}`),
            ),
            h(
              'div',
              { className: 'dm-bento-tile' },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('bentoSchema')),
              h('span', { style: { fontSize: 14, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } }, core.schemaVersion ? `v${core.schemaVersion}` : '—'),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: core.dbPath || '' }, t('coreDb')),
            ),
            h(
              'div',
              { className: 'dm-bento-tile' },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('bentoIdle')),
              h('span', { style: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, idleValue),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, `${accounts.length} ${t('accounts')}`),
            ),
            h(
              'div',
              { className: 'dm-bento-tile' },
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, t('bentoAutoTriage')),
              h(
                'span',
                {
                  style: {
                    fontSize: 13,
                    fontWeight: 600,
                    color: autoTriage.enabled && autoTriage.attached ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-primary)',
                  },
                },
                autoTriage.enabled ? (autoTriage.attached ? t('autoTriageAttached') : t('autoTriageWaitingSchedule')) : t('autoTriageDisabled'),
              ),
              h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' } }, `${t('autoTriageSubmitted')} ${autoTriage.submittedCount ?? 0}`),
            ),
          ),
          h(Row, { label: t('coreDb'), value: core.dbPath || '—' }),
          h(Row, { label: t('coreDataDir'), value: core.dataDir || '—' }),
          h(Row, { label: t('settingsCreds'), value: t('settingsCredsValue') }),
          core.error
            ? h('p', { style: { ...styles.error, marginTop: 8 } }, `${t('coreError')}: ${core.error.code} · ${core.error.message}`)
            : null,
        )
      }

      return h(
        'div',
        { className: 'dm-settings-layout', 'data-settings-layout': 'true' },
        h(
          'nav',
          { className: 'dm-settings-nav', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': t('settings') },
          SETTINGS_CATEGORIES.map((item) => {
            const active = category === item.id
            return h(
              'button',
              {
                key: item.id,
                type: 'button',
                role: 'tab',
                className: 'dm-settings-nav-item',
                'aria-selected': active,
                'data-settings-cat': item.id,
                onClick: () => setCategory(item.id),
              },
              h(SvgIcon, { name: item.icon, size: 15 }),
              h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t(item.labelKey)),
              item.id === 'accounts' && accounts.length > 0
                ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums' } }, String(accounts.length))
                : null,
            )
          }),
        ),
        h('div', { className: 'dm-settings-body', role: 'tabpanel', 'data-settings-active': category }, renderCategoryBody()),
      )
    }

    // ---- 统一左侧分组导航栏 ------------------------------------------------
    const NAV_GROUPS = [
      {
        id: 'mail',
        titleKey: 'navGroupMail',
        items: [
          { id: 'inbox', key: 'inbox', icon: 'inbox' },
          { id: 'sent', key: 'sent', icon: 'send' },
          { id: 'draftsMail', key: 'drafts', icon: 'draft' },
          { id: 'deleted', key: 'deleted', icon: 'trash' },
          { id: 'junk', key: 'junk', icon: 'shield' },
        ],
      },
      {
        id: 'tools',
        titleKey: 'navGroupTools',
        items: [
          { id: 'calendar', key: 'calendar', icon: 'calendar' },
          { id: 'knowledge', key: 'knowledge', icon: 'book' },
          { id: 'templates', key: 'templates', icon: 'template' },
          { id: 'contacts', key: 'contacts', icon: 'users' },
        ],
      },
    ]

    /** 统计待跟进事项总数（与 TodoView 归并规则一致：todos.pending 与 attachments.pending 按 messageId 去重）。 */
    function countPendingTodoItems(status) {
      if (!status) return 0
      const ids = new Set()
      for (const item of (status.todos && status.todos.pending) || []) {
        if (item && item.messageId) ids.add(item.messageId)
      }
      for (const item of (status.attachments && status.attachments.pending) || []) {
        if (item && item.messageId) ids.add(item.messageId)
      }
      const aiPending = (status.ai && Array.isArray(status.ai.pending) && status.ai.pending.length) || 0
      const counterFallback = (status.counters && status.counters.pendingAi) || 0
      return Math.max(ids.size + aiPending, counterFallback)
    }

    function LeftSidebar({
      t,
      status,
      tab,
      onSelectTab,
      activeCustomFolder = null,
      onSelectCustomFolder,
      onRefreshFolders,
      refreshingFolders = false,
      accountId,
      onSelectAccount,
      onCompose,
      mobileOpen,
      onCloseMobile,
      collapsed = false,
      onToggleCollapse,
    }) {
      const accounts = (status && status.accounts) || []
      const core = (status && status.core) || null
      const coreOk = Boolean(core && core.state === 'ready')
      const coreLabel = core
        ? coreOk
          ? `Mail Core v${core.version || '?'}`
          : `Mail Core ${core.state}`
        : t('coreState')
      const coreTitle = core && core.error ? `${core.error.code}: ${core.error.message}` : core ? core.dbPath : ''
      const unreadByAccount = status && status.counters && status.counters.unreadByAccount
      const unreadByFolder = (status && status.counters && status.counters.unreadByFolder) || {}
      const foldersByAccount = (status && status.foldersByAccount) || {}
      const unreadCount =
        accountId && unreadByAccount && typeof unreadByAccount === 'object'
          ? Number(unreadByAccount[accountId]) || 0
          : (status && status.counters && status.counters.unread) || 0
      const pendingInvites = Number((status && status.calendar && status.calendar.pendingInvites) || 0)

      const [otherFoldersOpen, setOtherFoldersOpen] = React.useState(() => {
        try {
          return localStorage.getItem('dsh-mail:otherFoldersOpen') !== '0'
        } catch {
          return true
        }
      })
      const [collapsedSubtrees, setCollapsedSubtrees] = React.useState({})

      const toggleOtherFolders = () => {
        setOtherFoldersOpen((prev) => {
          const next = !prev
          try {
            localStorage.setItem('dsh-mail:otherFoldersOpen', next ? '1' : '0')
          } catch {
            // ignore
          }
          return next
        })
      }

      const pickTab = (id) => {
        if (onSelectTab) onSelectTab(id)
        if (onCloseMobile) onCloseMobile()
      }

      const pickCustomFolder = (target) => {
        if (onSelectCustomFolder) onSelectCustomFolder(target)
        if (onCloseMobile) onCloseMobile()
      }

      const accountLabel = (account) => (account.displayName ? account.displayName : account.address)
      const activeAccount = accountId ? accounts.find((a) => a.id === accountId) || null : null
      const cycleAccount = () => {
        if (!onSelectAccount || accounts.length === 0) return
        if (!accountId) {
          onSelectAccount(accounts[0].id)
          return
        }
        const idx = accounts.findIndex((a) => a.id === accountId)
        if (idx < 0 || idx + 1 >= accounts.length) onSelectAccount(null)
        else onSelectAccount(accounts[idx + 1].id)
      }

      // 构造当前可见账户的「其它文件夹」树（已排除 5 大默认文件夹与 \All 聚合目录）
      const accountFolderTrees = React.useMemo(() => {
        const visibleAccounts = accountId ? accounts.filter((a) => a && a.id === accountId) : accounts
        const out = []
        for (const acc of visibleAccounts) {
          if (!acc || !acc.id) continue
          const raw = foldersByAccount[acc.id]
          if (!Array.isArray(raw) || raw.length === 0) continue
          const { customFolders } = classifyMailboxFolders(raw)
          const tree = buildMailboxFolderTree(customFolders)
          if (tree.length > 0) {
            out.push({ account: acc, tree, unreadMap: unreadByFolder[acc.id] || {} })
          }
        }
        return out
      }, [accounts, accountId, foldersByAccount, unreadByFolder])

      const totalCustomUnread = React.useMemo(() => {
        const sumNodes = (nodes, unreadMap) =>
          nodes.reduce(
            (acc, node) => acc + (Number(unreadMap[node.fullName]) || 0) + sumNodes(node.children || [], unreadMap),
            0,
          )
        return accountFolderTrees.reduce((sum, entry) => sum + sumNodes(entry.tree, entry.unreadMap), 0)
      }, [accountFolderTrees])

      const renderCustomFolderNodes = (acc, nodes, unreadMap, depth = 0) =>
        nodes.map((node) => {
          const nodeKey = `${acc.id}:${node.fullName}`
          const hasChildren = Array.isArray(node.children) && node.children.length > 0
          const isOpen = !collapsedSubtrees[nodeKey]
          const isActive =
            tab === 'customFolder' &&
            activeCustomFolder &&
            activeCustomFolder.accountId === acc.id &&
            activeCustomFolder.folderName === node.fullName
          const count = Number(unreadMap[node.fullName]) || 0
          const toggleNode = (event) => {
            if (event) event.stopPropagation()
            setCollapsedSubtrees((prev) => ({ ...prev, [nodeKey]: !prev[nodeKey] }))
          }
          return h(
            React.Fragment,
            { key: nodeKey },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-nav-item',
                'aria-selected': Boolean(isActive),
                'data-custom-folder': node.fullName,
                title: node.fullName,
                style: { paddingLeft: 10 + depth * 12 },
                onClick: () => {
                  if (node.selectable) {
                    pickCustomFolder({
                      accountId: acc.id,
                      folderName: node.fullName,
                      label: node.label,
                      icon: node.icon,
                    })
                  } else if (hasChildren) {
                    toggleNode()
                  }
                },
              },
              hasChildren
                ? h(
                    'span',
                    {
                      role: 'presentation',
                      onClick: toggleNode,
                      style: {
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: 14,
                        height: 14,
                        flex: 'none',
                        opacity: 0.72,
                      },
                    },
                    h(SvgIcon, { name: isOpen ? 'chevronDown' : 'chevronRight', size: 11 }),
                  )
                : null,
              h(SvgIcon, { name: node.icon || 'folder', size: 14 }),
              h(
                'span',
                {
                  style: {
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    opacity: node.selectable ? 1 : 0.72,
                  },
                },
                node.label,
              ),
              count > 0
                ? h('span', { className: 'dm-nav-badge' }, String(count > 99 ? '99+' : count))
                : null,
            ),
            hasChildren && isOpen ? renderCustomFolderNodes(acc, node.children, unreadMap, depth + 1) : null,
          )
        })

      const sidebarClass = ['dm-sidebar', collapsed ? 'dm-sidebar-collapsed' : '', mobileOpen ? 'dm-sidebar-open' : '']
        .filter(Boolean)
        .join(' ')

      if (collapsed) {
        const accountTooltip = activeAccount ? accountLabel(activeAccount) : t('allAccounts')
        return h(
          'aside',
          {
            className: sidebarClass,
            'aria-label': t('title'),
            'data-mail-sidebar': 'true',
            'data-sidebar-collapsed': 'true',
          },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, flex: 'none', width: '100%' } },
            h(
              'button',
              {
                type: 'button',
                className: 'dm-sidebar-rail-btn dm-desktop-sidebar-toggle',
                title: t('sidebarExpand'),
                'aria-label': t('sidebarExpand'),
                'aria-expanded': 'false',
                onClick: () => onToggleCollapse && onToggleCollapse(),
              },
              h(SvgIcon, { name: 'sidebarExpand', size: 18 }),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-sidebar-rail-compose',
                title: t('composeNew'),
                'aria-label': t('composeNew'),
                onClick: () => {
                  if (onCompose) onCompose()
                  if (onCloseMobile) onCloseMobile()
                },
              },
              h(SvgIcon, { name: 'plus', size: 18 }),
            ),
            accounts.length > 0
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dm-sidebar-rail-btn',
                    title: `${t('accountSwitcher')}: ${accountTooltip}`,
                    'aria-label': `${t('accountSwitcher')}: ${accountTooltip}`,
                    onClick: cycleAccount,
                  },
                  activeAccount
                    ? h(AvatarBadge, { seed: activeAccount.address, label: accountLabel(activeAccount), size: 24 })
                    : h(SvgIcon, { name: 'users', size: 18 }),
                )
              : null,
          ),
          h(
            'nav',
            { className: 'dm-sidebar-scroll', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': t('title') },
            NAV_GROUPS.map((group, gIdx) =>
              h(
                React.Fragment,
                { key: group.id },
                gIdx > 0 ? h('div', { className: 'dm-sidebar-rail-divider', role: 'separator' }) : null,
                group.items.map((item) => {
                  const active = tab === item.id
                  const count = item.id === 'inbox' ? unreadCount : item.id === 'calendar' ? pendingInvites : 0
                  return h(
                    'button',
                    {
                      key: item.id,
                      type: 'button',
                      role: 'tab',
                      className: 'dm-sidebar-rail-btn',
                      'aria-selected': active,
                      title: t(item.key),
                      'aria-label': t(item.key),
                      onClick: () => pickTab(item.id),
                    },
                    h(SvgIcon, { name: item.icon, size: 20 }),
                    count > 0
                      ? h('span', { className: 'dm-sidebar-rail-badge' }, String(count > 99 ? '99+' : count))
                      : null,
                  )
                }),
                group.id === 'mail' && accountFolderTrees.length > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        role: 'tab',
                        className: 'dm-sidebar-rail-btn',
                        'aria-selected': tab === 'customFolder',
                        'data-mail-other-folders-rail': 'true',
                        title: t('navGroupOtherFolders'),
                        'aria-label': t('navGroupOtherFolders'),
                        onClick: () => {
                          setOtherFoldersOpen(true)
                          if (onToggleCollapse) onToggleCollapse()
                        },
                      },
                      h(SvgIcon, { name: 'folder', size: 20 }),
                      totalCustomUnread > 0
                        ? h('span', { className: 'dm-sidebar-rail-badge' }, String(totalCustomUnread > 99 ? '99+' : totalCustomUnread))
                        : null,
                    )
                  : null,
              ),
            ),
          ),
          h(
            'div',
            { className: 'dm-sidebar-footer' },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'dm-sidebar-rail-btn',
                'aria-selected': tab === 'settings',
                title: t('settings'),
                'aria-label': t('settings'),
                onClick: () => pickTab('settings'),
              },
              h(SvgIcon, { name: 'settings', size: 20 }),
            ),
            h(
              'div',
              {
                style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 24 },
                title: coreTitle ? `${coreLabel} · ${coreTitle}` : coreLabel,
                'aria-label': coreLabel,
              },
              h('span', { style: styles.dot(coreOk) }),
            ),
          ),
        )
      }

      return h(
        'aside',
        {
          className: sidebarClass,
          'aria-label': t('title'),
          'data-mail-sidebar': 'true',
          'data-sidebar-collapsed': 'false',
        },
        // 账户切换器 + 侧栏收起按钮
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6, flex: 'none' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            accounts.length === 0
              ? h(
                  'div',
                  {
                    style: {
                      flex: 1,
                      minWidth: 0,
                      padding: '7px 10px',
                      borderRadius: 10,
                      background: 'var(--dsw-alias-bg-base)',
                      border: '0.5px solid var(--dsw-alias-border-l1)',
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-secondary)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  t('noAccount'),
                )
              : h(
                  'select',
                  {
                    className: 'dsh-mail-select',
                    'aria-label': t('accountSwitcher'),
                    value: accountId || '',
                    onChange: (event) => onSelectAccount && onSelectAccount(event.target.value || null),
                    style: {
                      ...styles.textInput,
                      flex: 1,
                      minWidth: 0,
                      width: '100%',
                      padding: '7px 10px',
                      fontSize: 12,
                      fontWeight: 500,
                      cursor: 'pointer',
                    },
                  },
                  h('option', { value: '' }, t('allAccounts')),
                  accounts.map((account) => h('option', { key: account.id, value: account.id }, accountLabel(account))),
                ),
            h(
              'button',
              {
                type: 'button',
                className: 'dm-btn dm-desktop-sidebar-toggle',
                style: { ...styles.iconBtn, flex: 'none' },
                title: t('sidebarCollapse'),
                'aria-label': t('sidebarCollapse'),
                'aria-expanded': 'true',
                onClick: () => onToggleCollapse && onToggleCollapse(),
              },
              h(SvgIcon, { name: 'sidebarCollapse', size: 15 }),
            ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dm-btn-primary',
              style: { width: '100%' },
              onClick: () => {
                if (onCompose) onCompose()
                if (onCloseMobile) onCloseMobile()
              },
            },
            h(SvgIcon, { name: 'pen', size: 14 }),
            t('composeNew'),
          ),
        ),
        // 分组导航（邮箱文件夹 / 其它文件夹 / 工作区）
        h(
          'nav',
          { className: 'dm-sidebar-scroll', role: 'tablist', 'aria-orientation': 'vertical', 'aria-label': t('title') },
          NAV_GROUPS.map((group) =>
            h(
              React.Fragment,
              { key: group.id },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('div', { className: 'dm-nav-group-title' }, t(group.titleKey)),
                group.items.map((item) => {
                  const active = tab === item.id
                  const count = item.id === 'inbox' ? unreadCount : item.id === 'calendar' ? pendingInvites : 0
                  return h(
                    'button',
                    {
                      key: item.id,
                      type: 'button',
                      role: 'tab',
                      className: 'dm-nav-item',
                      'aria-selected': active,
                      onClick: () => pickTab(item.id),
                    },
                    h(SvgIcon, { name: item.icon, size: 15 }),
                    h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t(item.key)),
                    count > 0
                      ? h('span', { className: 'dm-nav-badge' }, String(count > 99 ? '99+' : count))
                      : null,
                  )
                }),
              ),
              group.id === 'mail' && accountFolderTrees.length > 0
                ? h(
                    'div',
                    {
                      'data-mail-other-folders': 'true',
                      style: { display: 'flex', flexDirection: 'column', gap: 2 },
                    },
                    h(
                      'div',
                      {
                        className: 'dm-nav-group-title',
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 4,
                          paddingRight: 4,
                        },
                      },
                      h(
                        'button',
                        {
                          type: 'button',
                          'aria-expanded': otherFoldersOpen ? 'true' : 'false',
                          onClick: toggleOtherFolders,
                          style: {
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            flex: 1,
                            minWidth: 0,
                            border: 'none',
                            background: 'transparent',
                            color: 'inherit',
                            font: 'inherit',
                            letterSpacing: 'inherit',
                            padding: 0,
                            cursor: 'pointer',
                            textAlign: 'left',
                          },
                        },
                        h(SvgIcon, { name: otherFoldersOpen ? 'chevronDown' : 'chevronRight', size: 11 }),
                        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t('navGroupOtherFolders')),
                        !otherFoldersOpen && totalCustomUnread > 0
                          ? h('span', { className: 'dm-nav-badge', style: { marginLeft: 4 } }, String(totalCustomUnread > 99 ? '99+' : totalCustomUnread))
                          : null,
                      ),
                      onRefreshFolders
                        ? h(
                            'button',
                            {
                              type: 'button',
                              title: t('refreshFolders'),
                              'aria-label': t('refreshFolders'),
                              disabled: refreshingFolders,
                              onClick: (event) => {
                                event.stopPropagation()
                                onRefreshFolders()
                              },
                              style: {
                                display: 'inline-flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                width: 20,
                                height: 20,
                                borderRadius: 6,
                                border: 'none',
                                background: 'transparent',
                                color: 'var(--dsw-alias-label-tertiary)',
                                cursor: refreshingFolders ? 'default' : 'pointer',
                                padding: 0,
                                flex: 'none',
                              },
                            },
                            h(RefreshIcon, { className: refreshingFolders ? 'dm-spin' : undefined }),
                          )
                        : null,
                    ),
                    otherFoldersOpen
                      ? accountFolderTrees.map(({ account: acc, tree, unreadMap }) =>
                          h(
                            'div',
                            { key: acc.id, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                            accountFolderTrees.length > 1
                              ? h(
                                  'div',
                                  {
                                    style: {
                                      fontSize: 11,
                                      fontWeight: 500,
                                      color: 'var(--dsw-alias-label-tertiary)',
                                      padding: '4px 10px 2px',
                                      overflow: 'hidden',
                                      textOverflow: 'ellipsis',
                                      whiteSpace: 'nowrap',
                                    },
                                    title: acc.address || accountLabel(acc),
                                  },
                                  accountLabel(acc),
                                )
                              : null,
                            renderCustomFolderNodes(acc, tree, unreadMap, 0),
                          ),
                        )
                      : null,
                  )
                : null,
            ),
          ),
        ),
        // 底部固定：设置 + Mail Core 健康状态
        h(
          'div',
          { className: 'dm-sidebar-footer' },
          h(
            'button',
            {
              type: 'button',
              role: 'tab',
              className: 'dm-nav-item',
              'aria-selected': tab === 'settings',
              onClick: () => pickTab('settings'),
            },
            h(SvgIcon, { name: 'settings', size: 15 }),
            h('span', null, t('settings')),
          ),
          h(
            'div',
            { style: { ...styles.pill(coreOk), width: '100%', justifyContent: 'flex-start', padding: '5px 10px' }, title: coreTitle },
            h('span', { style: styles.dot(coreOk) }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, coreLabel),
          ),
        ),
      )
    }

    // ---- 精简顶栏 ----------------------------------------------------------
    function TopBar({
      t,
      status,
      tab,
      activeCustomFolder = null,
      onSync,
      syncing,
      query,
      onQueryChange,
      onCompose,
      searchInputRef,
      approvalsOpen,
      onToggleApprovals,
      onToggleMobileMenu,
      sidebarCollapsed,
      onToggleSidebar,
    }) {
      const searchKey =
        tab === 'knowledge'
          ? 'searchFilesPlaceholder'
          : tab === 'calendar'
            ? 'calendarSearchPlaceholder'
            : 'searchPlaceholder'
      const historyCount = (status && status.approvals && status.approvals.history && status.approvals.history.length) || 0
      const activeMeta = NAV_GROUPS.flatMap((g) => g.items).find((it) => it.id === tab)
      const viewTitle =
        tab === 'customFolder' && activeCustomFolder
          ? activeCustomFolder.label || activeCustomFolder.folderName
          : tab === 'settings'
            ? t('settings')
            : activeMeta
              ? t(activeMeta.key)
              : t('title')
      const viewIcon =
        tab === 'customFolder' && activeCustomFolder
          ? activeCustomFolder.icon || 'folder'
          : tab === 'settings'
            ? 'settings'
            : activeMeta
              ? activeMeta.icon
              : 'mail'
      return h(
        'header',
        { style: styles.topbar },
        onToggleMobileMenu
          ? h(
              'button',
              {
                type: 'button',
                className: 'dm-btn dm-mobile-menu',
                style: styles.iconBtn,
                title: t('sidebarToggle'),
                'aria-label': t('sidebarToggle'),
                onClick: onToggleMobileMenu,
              },
              h(SvgIcon, { name: 'menu', size: 15 }),
            )
          : null,
        h(
          'h1',
          { style: styles.title },
          h(SvgIcon, { name: viewIcon, size: 16 }),
          h('span', null, viewTitle),
        ),
        h('span', { style: styles.spacer }),
        h(
          'div',
          { style: styles.searchWrap },
          h(SvgIcon, { name: 'search', size: 13 }),
          h('input', {
            ref: searchInputRef,
            style: styles.searchInput,
            value: query || '',
            placeholder: t(searchKey),
            'aria-label': t(searchKey),
            onChange: (event) => onQueryChange && onQueryChange(event.target.value),
          }),
          h('kbd', { className: 'dm-kbd', 'aria-hidden': true }, t('searchShortcutHint')),
        ),
        h('span', { style: styles.spacer }),
        h(
          'button',
          {
            type: 'button',
            className: 'dm-btn',
            style: styles.iconBtn,
            onClick: onSync,
            disabled: syncing,
            title: t('refreshStatus'),
            'aria-label': t('refreshStatus'),
          },
          h(RefreshIcon, { className: syncing ? 'dm-spin' : undefined }),
        ),
        onToggleApprovals
          ? h(
              'button',
              {
                type: 'button',
                className: 'dm-btn',
                style: approvalsOpen
                  ? { ...styles.btnSmall, color: 'var(--dsw-alias-state-business-primary)', borderColor: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 40%, transparent)' }
                  : styles.btnSmall,
                'aria-expanded': approvalsOpen ? 'true' : 'false',
                title: t('approvalHistory'),
                onClick: onToggleApprovals,
              },
              h(ClockIcon, { size: 13 }),
              t('approvalsToggle'),
              historyCount > 0 ? h('span', { style: styles.listCount }, String(historyCount)) : null,
            )
          : null,
      )
    }

    // ---- 面板 --------------------------------------------------------------
    function MailPanel({ t, hostActions, useTheme, renderSlot }) {
      const actions = hostActions || defaultHostActions
      const nativeSlotValue = React.useMemo(
        () => ({
          renderAgentHost:
            typeof renderSlot === 'function'
              ? (ownerProps, fallback) => renderSlot('mail.agent.host', ownerProps || {}, fallback !== undefined ? { fallback } : undefined)
              : null,
        }),
        [renderSlot],
      )
      const theme = typeof useTheme === 'function' ? useTheme(resolveThemeMode) : 'dark'
      const [tab, setTab] = React.useState('inbox')
      const [activeCustomFolder, setActiveCustomFolder] = React.useState(null)
      const [refreshingFolders, setRefreshingFolders] = React.useState(false)
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [query, setQuery] = React.useState('')
      const [accountId, setAccountId] = React.useState(null)
      const [newCompose, setNewCompose] = React.useState(null)
      const [focusContactId, setFocusContactId] = React.useState('')
      const [focusEventId, setFocusEventId] = React.useState('')
      const [focusMessageId, setFocusMessageId] = React.useState('')
      const [calendarModal, setCalendarModal] = React.useState(null)
      const [activeReminders, setActiveReminders] = React.useState([])
      const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false)
      const [sidebarCollapsed, setSidebarCollapsed] = React.useState(() => {
        try {
          return localStorage.getItem('dsh-mail:sidebarCollapsed') === '1'
        } catch {
          return false
        }
      })
      const [approvalsOpen, setApprovalsOpen] = React.useState(() => {
        try {
          return localStorage.getItem('dsh-mail:approvalsOpen') === '1'
        } catch {
          return false
        }
      })
      const searchInputRef = React.useRef(null)

      const toggleSidebarCollapsed = React.useCallback(() => {
        setSidebarCollapsed((prev) => {
          const next = !prev
          try {
            localStorage.setItem('dsh-mail:sidebarCollapsed', next ? '1' : '0')
          } catch {
            // ignore
          }
          return next
        })
      }, [])

      const toggleApprovals = () => {
        setApprovalsOpen((prev) => {
          const next = !prev
          try {
            localStorage.setItem('dsh-mail:approvalsOpen', next ? '1' : '0')
          } catch {
            // ignore
          }
          return next
        })
      }

      const statusReqSeq = React.useRef(0)
      const modelCatalogReqSeq = React.useRef(0)
      const [modelCatalogState, setModelCatalogState] = React.useState({
        catalog: null,
        loading: false,
        error: '',
        unavailable: false,
      })

      const reloadModelCatalog = React.useCallback(async () => {
        if (!actions || typeof actions.loadModelCatalog !== 'function') {
          setModelCatalogState({ catalog: null, loading: false, error: '', unavailable: true })
          return
        }
        const seq = ++modelCatalogReqSeq.current
        setModelCatalogState((prev) => ({ ...prev, loading: true, error: '' }))
        try {
          const res = await actions.loadModelCatalog()
          if (seq !== modelCatalogReqSeq.current) return
          if (res && res.ok) {
            setModelCatalogState({ catalog: res.catalog || null, loading: false, error: '', unavailable: false })
          } else {
            setModelCatalogState((prev) => ({
              catalog: res && res.unavailable ? null : prev.catalog,
              loading: false,
              error: (res && res.error) || '',
              unavailable: Boolean(res && res.unavailable),
            }))
          }
        } catch (e) {
          if (seq !== modelCatalogReqSeq.current) return
          setModelCatalogState((prev) => ({
            ...prev,
            loading: false,
            error: e && e.message ? e.message : String(e),
          }))
        }
      }, [actions])

      React.useEffect(() => {
        void reloadModelCatalog()
        if (!actions || typeof actions.subscribeModelCatalog !== 'function') return undefined
        return actions.subscribeModelCatalog(() => {
          void reloadModelCatalog()
        })
      }, [actions, reloadModelCatalog])

      const modelCatalogValue = React.useMemo(
        () => ({
          catalog: modelCatalogState.catalog,
          loading: modelCatalogState.loading,
          error: modelCatalogState.error,
          unavailable: modelCatalogState.unavailable,
          defaultModel: (status && status.defaultModel) || { provider: '', model: '', reasoningEffort: '' },
          reload: reloadModelCatalog,
        }),
        [modelCatalogState, status, reloadModelCatalog],
      )

      const load = React.useCallback((signal) => {
        const seq = ++statusReqSeq.current
        return call('/status', {}, signal)
          .then((value) => {
            if (seq !== statusReqSeq.current) return
            setStatus(value)
            setError(null)
          })
          .catch((e) => {
            if (seq !== statusReqSeq.current) return
            if (!signal || !signal.aborted) setError(e.message)
          })
      }, [])

      const adjustUnread = React.useCallback((delta, targetAccountId) => {
        if (!delta) return
        setStatus((prev) => {
          if (!prev || !prev.counters) return prev
          const current = Number(prev.counters.unread) || 0
          const next = Math.max(0, current + delta)
          const byAcc = prev.counters.unreadByAccount
          let nextByAcc = byAcc
          if (targetAccountId && byAcc && typeof byAcc === 'object') {
            const curAcc = Number(byAcc[targetAccountId]) || 0
            const nextAcc = Math.max(0, curAcc + delta)
            nextByAcc = { ...byAcc }
            if (nextAcc > 0) nextByAcc[targetAccountId] = nextAcc
            else delete nextByAcc[targetAccountId]
          }
          if (next === current && nextByAcc === byAcc) return prev
          return {
            ...prev,
            counters: {
              ...prev.counters,
              unread: next,
              ...(nextByAcc !== undefined ? { unreadByAccount: nextByAcc } : {}),
            },
          }
        })
      }, [])

      const syncUnread = React.useCallback((nextUnread, targetAccountId) => {
        const normalized = Math.max(0, Math.floor(Number(nextUnread) || 0))
        setStatus((prev) => {
          if (!prev || !prev.counters) return prev
          if (!targetAccountId) {
            const cur = Number(prev.counters.unread) || 0
            const curByAcc = prev.counters.unreadByAccount
            if (cur === normalized && (normalized > 0 || !curByAcc || Object.keys(curByAcc).length === 0)) {
              return prev
            }
            return {
              ...prev,
              counters: {
                ...prev.counters,
                unread: normalized,
                ...(normalized === 0 ? { unreadByAccount: {} } : {}),
              },
            }
          }
          const byAcc = prev.counters.unreadByAccount && typeof prev.counters.unreadByAccount === 'object' ? prev.counters.unreadByAccount : {}
          const curAcc = Number(byAcc[targetAccountId]) || 0
          if (curAcc === normalized) return prev
          const nextByAcc = { ...byAcc }
          if (normalized > 0) nextByAcc[targetAccountId] = normalized
          else delete nextByAcc[targetAccountId]
          const nextTotal = Math.max(0, (Number(prev.counters.unread) || 0) + (normalized - curAcc))
          return {
            ...prev,
            counters: {
              ...prev.counters,
              unread: nextTotal,
              unreadByAccount: nextByAcc,
            },
          }
        })
      }, [])

      React.useEffect(() => {
        const ac = new AbortController()
        load(ac.signal)
        return () => ac.abort()
      }, [load])

      const refresh = React.useCallback(() => load(new AbortController().signal), [load])

      // 面板级键盘快捷键：/ 聚焦搜索、c 新建邮件、j/k 切换邮件、Esc 关闭弹窗或抽屉
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const isTypingTarget = (target) => {
          if (!target || typeof target !== 'object') return false
          const tag = String(target.tagName || '').toUpperCase()
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
          if (target.isContentEditable) return true
          if (typeof target.closest === 'function') {
            return Boolean(target.closest('[contenteditable="true"], [role="textbox"], [data-conversation-region="composer"]'))
          }
          return false
        }
        const onKeyDown = (event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return
          if (event.key === 'Escape') {
            if (newCompose) {
              setNewCompose(null)
              return
            }
            if (mobileMenuOpen) {
              setMobileMenuOpen(false)
              return
            }
            if (approvalsOpen) {
              setApprovalsOpen(false)
            }
            return
          }
          if (isTypingTarget(event.target)) return
          if (event.key === '/') {
            event.preventDefault()
            if (searchInputRef.current && typeof searchInputRef.current.focus === 'function') {
              searchInputRef.current.focus()
            }
          } else if (event.key === 'c') {
            event.preventDefault()
            setNewCompose({ mode: 'send', to: '', cc: '', subject: '', body: '' })
          } else if (event.key === 'j' || event.key === 'k') {
            if (typeof CustomEvent === 'function') {
              window.dispatchEvent(new CustomEvent('dsh-mail:nav', { detail: { delta: event.key === 'j' ? 1 : -1 } }))
            }
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [newCompose, mobileMenuOpen, approvalsOpen])

      // 切换页签/账户/自定义文件夹时把上下文告诉宿主（选中邮件由各视图自己上报）
      React.useEffect(() => {
        if (tab === 'customFolder' && activeCustomFolder) {
          reportUiState({
            tab: 'folder',
            accountId: activeCustomFolder.accountId || accountId || '',
            messageId: '',
            folder: activeCustomFolder.folderName || '',
          })
          return
        }
        reportUiState({ tab, accountId: accountId || '', messageId: '', folder: '' })
      }, [tab, accountId, activeCustomFolder])

      // 同步侧栏未读角标计数
      React.useEffect(() => {
        if (!status) return
        const unread = (status.counters && status.counters.unread) || 0
        actions.setBadgeCount(unread)
      }, [status, actions])

      // 新邮件待办 → Windows 通知（单封一条，标题=主题，正文=发件人）
      const notifiedOnce = React.useRef(false)
      React.useEffect(() => {
        if (!status) return
        const items = (status.todos && status.todos.pending) || []
        if (items.length === 0) return

        let seen = {}
        try {
          seen = JSON.parse(localStorage.getItem('dsh-mail:notified') || '{}') || {}
        } catch {
          seen = {}
        }
        const fresh = items.filter((item) => item.messageId && !seen[item.messageId])
        const firstLoad = !notifiedOnce.current
        notifiedOnce.current = true
        if (fresh.length === 0) return
        for (const item of fresh) seen[item.messageId] = Date.now()
        try {
          localStorage.setItem('dsh-mail:notified', JSON.stringify(seen))
        } catch {
          // 存不下就每次都会提示，可接受
        }
        if (typeof Notification === 'undefined') return

        // 首次加载只提示半小时内的，避免把历史积压一次性弹出来
        const cutoff = Date.now() - 30 * 60 * 1000
        const targets = firstLoad
          ? fresh.filter((item) => {
              const time = Date.parse(item.date || '')
              return Number.isFinite(time) && time >= cutoff
            })
          : fresh
        if (targets.length === 0) return

        const fire = () => {
          for (const item of targets.slice(0, 5)) {
            try {
              const notification = new Notification(item.subject || t('noSubject'), {
                body: item.fromAddr || '',
                tag: item.messageId,
              })
              notification.onclick = () => {
                try {
                  actions.selectPanel()
                  setTab('inbox')
                  window.focus()
                } catch {
                  // 面板切换失败也不影响通知本身
                }
                notification.close()
              }
            } catch {
              // 单条通知失败不影响其它
            }
          }
        }
        if (Notification.permission === 'granted') fire()
        else if (Notification.permission !== 'denied') {
          Notification.requestPermission()
            .then((permission) => {
              if (permission === 'granted') fire()
            })
            .catch(() => {})
        }
      }, [status, actions])

      const [syncTick, setSyncTick] = React.useState(0)

      // 实时事件：Core 的 IDLE 收到新邮件 / 通讯录或模板变更时立即刷新界面
      React.useEffect(() => {
        if (typeof EventSource === 'undefined') return undefined
        let source = null
        try {
          source = new EventSource(`${API}/events`)
        } catch {
          return undefined
        }
        const parseDetail = (event) => {
          try {
            return event && event.data ? JSON.parse(event.data) : {}
          } catch {
            return {}
          }
        }
        const onMail = () => {
          void load(new AbortController().signal)
          setSyncTick((n) => n + 1)
        }
        const onContacts = (event) => {
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('dsh-mail:contacts-changed', { detail: parseDetail(event) }))
          }
        }
        const onTemplate = (event) => {
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('dsh-mail:template-changed', { detail: parseDetail(event) }))
          }
        }
        const onCalendar = (event) => {
          void load(new AbortController().signal)
          if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
            window.dispatchEvent(new CustomEvent('dsh-mail:calendar-changed', { detail: parseDetail(event) }))
          }
        }
        const onCalendarReminder = (event) => {
          const detail = parseDetail(event)
          const list = Array.isArray(detail && detail.reminders) ? detail.reminders : []
          if (list.length === 0) return
          setActiveReminders((prev) => {
            const seen = new Set(prev.map((r) => `${r.eventId}:${r.startAt}`))
            const next = [...prev]
            for (const item of list) {
              const key = `${item.eventId}:${item.startAt}`
              if (!seen.has(key)) {
                seen.add(key)
                next.push(item)
              }
            }
            return next.slice(-5)
          })
          if (
            detail &&
            detail.desktopNotifications &&
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted'
          ) {
            for (const item of list) {
              try {
                const n = new Notification(item.title || t('calendar'), {
                  body: `${calFormatEventRange(item, t)}${item.location ? ` · ${item.location}` : ''}`,
                  tag: `dsh-cal-rem-${item.eventId}`,
                })
                n.onclick = () => {
                  try {
                    if (item.eventId) setFocusEventId(String(item.eventId))
                    setTab('calendar')
                    window.focus()
                  } catch {
                    // ignore
                  }
                  n.close()
                }
              } catch {
                // ignore
              }
            }
          }
        }
        source.addEventListener('mail', onMail)
        source.addEventListener('contacts', onContacts)
        source.addEventListener('template', onTemplate)
        source.addEventListener('calendar', onCalendar)
        source.addEventListener('calendar.reminder', onCalendarReminder)
        return () => {
          try {
            source.removeEventListener('mail', onMail)
            source.removeEventListener('contacts', onContacts)
            source.removeEventListener('template', onTemplate)
            source.removeEventListener('calendar', onCalendar)
            source.removeEventListener('calendar.reminder', onCalendarReminder)
          } catch {
            // ignore
          }
          source.close()
        }
      }, [load, t])

      const [syncingAll, setSyncingAll] = React.useState(false)
      const syncAll = async () => {
        if (syncingAll) return
        setSyncingAll(true)
        try {
          await call('/sync/all', {})
        } catch {
          // 同步失败也要刷新状态，让顶栏反映 Core 状态
        } finally {
          setSyncingAll(false)
          void refresh()
          setSyncTick((n) => n + 1)
        }
      }

      const activeAccountId =
        accountId || (status && status.accounts && status.accounts.length > 0 ? status.accounts[0].id : undefined)

      const openNewCompose = () => setNewCompose({ mode: 'send', to: '', cc: '', subject: '', body: '' })

      const mailActionsValue = React.useMemo(
        () => ({
          openComposeTo: (email) => {
            setNewCompose({ mode: 'send', to: String(email || '').trim(), cc: '', subject: '', body: '' })
          },
          searchCorrespondence: (email) => {
            const addr = String(email || '').trim()
            if (!addr) return
            setFocusMessageId('')
            setTab((prev) => (prev === 'knowledge' || prev === 'calendar' ? 'inbox' : prev))
            setQuery(addr)
          },
          openContacts: (contactId) => {
            setQuery('')
            setFocusContactId(contactId ? String(contactId) : '')
            setTab('contacts')
          },
          openCalendarEvent: (eventId) => {
            setQuery('')
            setFocusEventId(eventId ? String(eventId) : '')
            setTab('calendar')
          },
          createEventFromMessage: (msg) => {
            if (!msg) return
            const start = new Date()
            start.setMinutes(0, 0, 0)
            start.setHours(start.getHours() + 1)
            const end = new Date(start.getTime() + 3600_000)
            const sender = extractEmail(msg.fromAddr || '')
            const attendees = sender ? [{ email: sender, name: '', status: 'needs-action' }] : []
            const excerpt = String(msg.text || '').trim().slice(0, 1000)
            setCalendarModal({
              title: String(msg.subject || '').replace(/^(Re|Fwd|回复|转发)\s*[:：]\s*/i, '').trim() || t('calendar'),
              startAt: start.toISOString(),
              endAt: end.toISOString(),
              description: excerpt,
              attendees,
              accountId: msg.accountId || activeAccountId || '',
              sourceMessageId: msg.id || '',
            })
          },
          openSourceMessage: (msgMeta) => {
            if (!msgMeta) return
            const q = String(msgMeta.subject || msgMeta.fromAddr || msgMeta.id || '').trim()
            setFocusMessageId(msgMeta.id ? String(msgMeta.id) : '')
            setTab('inbox')
            setQuery(q || ' ')
          },
          refreshStatus: refresh,
        }),
        [refresh, activeAccountId, t],
      )

      const selectMainTab = React.useCallback((nextTab) => {
        setActiveCustomFolder(null)
        setFocusMessageId('')
        setTab(nextTab)
      }, [])

      const selectCustomFolder = React.useCallback((target) => {
        if (!target || !target.folderName) return
        setQuery('')
        setFocusMessageId('')
        setActiveCustomFolder(target)
        setTab('customFolder')
      }, [])

      const refreshAllFolders = React.useCallback(async () => {
        if (refreshingFolders) return
        const accounts = (status && status.accounts) || []
        const targets = accountId
          ? accounts.filter((a) => a && a.id === accountId)
          : accounts.filter((a) => a && a.id && a.protocol !== 'pop3')
        if (targets.length === 0) return
        setRefreshingFolders(true)
        try {
          for (const acc of targets) {
            try {
              await call('/folders', { accountId: acc.id, refresh: true })
            } catch {
              // 单个账户失败不阻塞其它账户
            }
          }
        } finally {
          setRefreshingFolders(false)
          void refresh()
        }
      }, [refreshingFolders, status, accountId, refresh])

      const dismissReminder = (rem) => {
        setActiveReminders((prev) => prev.filter((r) => !(r.eventId === rem.eventId && r.startAt === rem.startAt)))
      }

      const snoozeReminder = async (rem, minutes = 5) => {
        dismissReminder(rem)
        try {
          await call('/calendar/reminders/snooze', { eventId: rem.eventId, minutes })
        } catch {
          // ignore
        }
      }

      const viewReminderEvent = (rem) => {
        dismissReminder(rem)
        if (rem && rem.eventId) setFocusEventId(String(rem.eventId))
        setQuery('')
        setTab('calendar')
      }

      let content
      if (tab === 'calendar')
        content = h(CalendarView, {
          t,
          status,
          onRefresh: refresh,
          accountId: activeAccountId || '',
          focusEventId,
          onClearFocusEvent: () => setFocusEventId(''),
          query: query.trim(),
        })
      else if (tab === 'knowledge')
        content = h(KnowledgeView, { t, status, accountId, onSelectAccount: setAccountId, query: query.trim() })
      else if (query.trim().length > 0 || focusMessageId)
        content = h(SearchView, { t, query: query.trim(), status, onRefresh: refresh, focusMessageId })
      else if (tab === 'inbox')
        content = h(InboxView, {
          t,
          status,
          onRefresh: refresh,
          onAdjustUnread: adjustUnread,
          onSyncUnread: syncUnread,
          syncTick,
          accountId,
          onSelectAccount: setAccountId,
        })
      else if (tab === 'sent')
        content = h(SentView, { t, status, onRefresh: refresh, syncTick, accountId, onSelectAccount: setAccountId })
      else if (tab === 'draftsMail')
        content = h(DraftsMailView, { t, status, onRefresh: refresh, syncTick, accountId, onSelectAccount: setAccountId })
      else if (tab === 'deleted')
        content = h(DeletedView, { t, status, onRefresh: refresh, syncTick, accountId, onSelectAccount: setAccountId })
      else if (tab === 'junk')
        content = h(JunkView, { t, status, onRefresh: refresh, syncTick, accountId, onSelectAccount: setAccountId })
      else if (tab === 'customFolder' && activeCustomFolder)
        content = h(MailFolderView, {
          key: `${activeCustomFolder.accountId}:${activeCustomFolder.folderName}`,
          t,
          status,
          onRefresh: refresh,
          syncTick,
          accountId,
          fixedAccountId: activeCustomFolder.accountId,
          exactFolder: activeCustomFolder.folderName,
          onSelectAccount: setAccountId,
          storageKey: 'customFolder',
          titleKey: 'navGroupOtherFolders',
          emptyHintKey: 'customFolderEmptyHint',
          composeMode: 'reply',
          agentChat: true,
        })
      else if (tab === 'templates')
        content = h(TemplatesView, { t, status, onRefresh: refresh, accountId, onSelectAccount: setAccountId })
      else if (tab === 'contacts')
        content = h(ContactsView, { t, status, accountId, onSelectAccount: setAccountId, focusContactId })
      else content = h(SettingsView, { t, status, onRefresh: refresh })

      const panelNode = h(
        'div',
        { className: 'dm-root', style: styles.panel },
        h('style', { dangerouslySetInnerHTML: { __html: DSH_MAIL_CSS } }),
        mobileMenuOpen
          ? h('div', { className: 'dm-sidebar-backdrop', onClick: () => setMobileMenuOpen(false) })
          : null,
        h(LeftSidebar, {
          t,
          status,
          tab,
          onSelectTab: selectMainTab,
          activeCustomFolder,
          onSelectCustomFolder: selectCustomFolder,
          onRefreshFolders: refreshAllFolders,
          refreshingFolders,
          accountId,
          onSelectAccount: setAccountId,
          onCompose: openNewCompose,
          mobileOpen: mobileMenuOpen,
          onCloseMobile: () => setMobileMenuOpen(false),
          collapsed: sidebarCollapsed,
          onToggleCollapse: toggleSidebarCollapsed,
        }),
        h(
          'div',
          { style: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          h(TopBar, {
            t,
            status,
            tab,
            activeCustomFolder,
            onSync: syncAll,
            syncing: syncingAll,
            query,
            onQueryChange: (val) => {
              setFocusMessageId('')
              setQuery(val)
            },
            onCompose: openNewCompose,
            searchInputRef,
            approvalsOpen,
            onToggleApprovals: toggleApprovals,
            onToggleMobileMenu: () => setMobileMenuOpen((prev) => !prev),
            sidebarCollapsed,
            onToggleSidebar: toggleSidebarCollapsed,
          }),
          status === null && error !== null
            ? h(
                'div',
                { style: styles.errBox, role: 'alert' },
                h('p', { style: styles.error }, `${t('failed')}: ${error}`),
                h('button', { type: 'button', className: 'dm-btn', style: styles.btn, onClick: refresh }, t('retry')),
              )
            : status === null
              ? h('p', { style: { padding: '20px', fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' } }, t('loading'))
              : h(
                  'div',
                  { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
                  error !== null
                    ? h(
                        'div',
                        {
                          role: 'alert',
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            padding: '6px 16px',
                            borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
                            background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent)',
                            fontSize: 12,
                          },
                        },
                        h('span', { style: { ...styles.error, margin: 0, flex: 1 } }, `${t('failed')}: ${error}`),
                        h('button', { type: 'button', className: 'dm-btn', style: styles.btnSmall, onClick: refresh }, t('retry')),
                      )
                    : null,
                  h(
                    'div',
                    { style: styles.body },
                    h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' } }, content),
                    h(ApprovalsRail, {
                      t,
                      status,
                      onRefresh: refresh,
                      open: approvalsOpen,
                      onClose: () => setApprovalsOpen(false),
                    }),
                  ),
                ),
        ),
        newCompose
          ? h(ComposeModal, {
              t,
              initial: newCompose,
              accountId: activeAccountId,
              onSubmitted: () => {
                setNewCompose(null)
                refresh()
              },
              onClose: () => setNewCompose(null),
            })
          : null,
        calendarModal
          ? h(CalendarEventEditorModal, {
              t,
              status,
              initial: calendarModal,
              accountId: activeAccountId || '',
              onSaved: (savedEv) => {
                setCalendarModal(null)
                refresh()
                if (savedEv && savedEv.id) {
                  setFocusEventId(String(savedEv.id))
                  setTab('calendar')
                }
              },
              onClose: () => setCalendarModal(null),
            })
          : null,
        h(CalendarReminderToast, {
          t,
          reminders: activeReminders,
          onSnooze: snoozeReminder,
          onView: viewReminderEvent,
          onDismiss: dismissReminder,
        }),
      )

      return h(
        HostActionsContext.Provider,
        { value: actions },
        h(
          NativeSlotContext.Provider,
          { value: nativeSlotValue },
          h(
            ThemeModeContext.Provider,
            { value: theme },
            h(
              ModelCatalogContext.Provider,
              { value: modelCatalogValue },
              h(MailActionsContext.Provider, { value: mailActionsValue }, panelNode),
            ),
          ),
        ),
      )
    }

    function apply(ctx) {
      const t = ctx.locale ? ctx.locale.bind(NS) : (key) => key
      const badgeStore = createBadgeStore()
      const mailDockStore = createMailDockStore()
      const hostActions = createHostActions(ctx, badgeStore, mailDockStore)

      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => hostActions.dispose(), 'mail: warm sessions cleanup')
      }
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['remote.models'], () => {
            hostActions.notifyModelCatalogReady()
          })
        } catch {
          // 旧版宿主无 remote.models 服务时跳过
        }
        try {
          ctx.inject(['remote.session'], () => {
            hostActions.notifyModelCatalogReady()
          })
        } catch {
          // ignore
        }
      }

      if (ctx.locale && typeof ctx.locale.register === 'function') {
        ctx.effect(() => {
          const offs = [ctx.locale.register(NS, 'zh', messages.zh), ctx.locale.register(NS, 'en', messages.en)]
          return () => offs.forEach((off) => off())
        }, 'mail: locale dictionaries')
      }

      // 一级工作区面板：keyed main，key = 侧栏 entry id；声明 root 作用域子槽位供原生嵌入式对话挂载
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: PANEL_ID,
            locale: NS,
            children: {
              'mail.agent.host': { kind: 'single', scope: 'root' },
            },
            inject: () => ({ t, hostActions }),
          },
          MailPanel,
        ),
      )

      // 可选挂载 DSH 原生嵌入式对话槽位（v0.2.3-alpha.4+）：仅当 sessions / uiSession / uiConversation 均就绪时激活，
      // 旧版 DSH 宿主不满足依赖时自动降级回 BuiltInAgentMailComposer，零报错。
      if (typeof ctx.inject === 'function') {
        try {
          ctx.inject(['sessions', 'uiSession', 'uiConversation'], (scope) => {
            const scopeSlots = (scope && scope.slots) || ctx.slots
            if (!scopeSlots || typeof scopeSlots.inject !== 'function' || typeof scopeSlots.register !== 'function') return
            const openWorkspace = (workspaceId, adopt) => {
              try {
                const uiWs =
                  (scope && typeof scope.get === 'function' ? scope.get('uiWorkspace') : null) ||
                  (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null)
                if (uiWs && typeof uiWs.openWorkspace === 'function') {
                  return uiWs.openWorkspace(workspaceId, adopt)
                }
              } catch {
                // ignore
              }
              return Promise.resolve()
            }

            const disposeHost = scopeSlots.inject('mail.agent.host', () =>
              scopeSlots.register(
                {
                  name: 'mail.agent.host',
                  children: {
                    'mail.agent.conversation': { kind: 'single', scope: 'session' },
                  },
                },
                MailNativeAgentHost,
              ),
            )
            const disposeConv = scopeSlots.inject('mail.agent.conversation', () =>
              scopeSlots.register(
                {
                  name: 'mail.agent.conversation',
                  inject: () => ({ openWorkspace }),
                },
                MailNativeConversationPanel,
              ),
            )
            const disposeDock = scopeSlots.inject('conversation.input.dock', () =>
              scopeSlots.register(
                {
                  name: 'conversation.input.dock',
                  id: 'dsh-mail-suggestions',
                  order: 90,
                  inject: () => ({ hooks: { mailDock: mailDockStore } }),
                },
                MailSuggestionDock,
              ),
            )

            hostActions.markNativeReady(true)
            if (scope && typeof scope.effect === 'function') {
              scope.effect(
                () => () => {
                  hostActions.markNativeReady(false)
                  if (typeof disposeDock === 'function') disposeDock()
                  if (typeof disposeConv === 'function') disposeConv()
                  if (typeof disposeHost === 'function') disposeHost()
                },
                'mail: native embedded conversation',
              )
            }
          })
        } catch {
          // 旧版宿主无 uiSession/uiConversation 时自动回退内置协作区
        }
      }

      // 侧栏图标入口：list，id 必须与 main.key 相同
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 30,
            label: () => t('nav'),
            locale: NS,
          },
          MailIcon,
        ),
      )

      // 侧栏未读/待办角标：list（inline），id 与面板相同
      ctx.slots.inject('sidebar.panellist.trailing', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist.trailing',
            id: PANEL_ID,
            order: 30,
            inject: () => ({ hooks: { badgeCount: badgeStore } }),
          },
          MailBadge,
        ),
      )
    }

    return {
      inject: ['slots', 'locale', 'theme'],
      apply,
      // 仅用于本地渲染测试（scripts/verify-client.mjs）；宿主只读 inject / apply。
      __test: {
        MailPanel,
        MailBadge,
        LeftSidebar,
        ConfirmDialog,
        AttachmentCard,
        MailTodoCard,
        InboxView,
        AccountRail,
        SentView,
        DraftsMailView,
        DeletedView,
        JunkView,
        MailFolderView,
        TemplatesView,
        ContactsView,
        SearchView,
        MessageList,
        MessageDetail,
        MessageHtml,
        ThreadBubbles,
        splitQuoted,
        buildCompose,
        withSignature,
        htmlFromPlainDraft,
        plainFromHtml,
        splitComposeQuote,
        buildReplyEditorHtml,
        composeFinalDraftPayload,
        cidToDisplay,
        displayToCid,
        sanitizeEmailHtml,
        hasRemoteImages,
        hasCidImages,
        hasUnresolvedInlineImages,
        extractFolderNames,
        classifyMailboxFolders,
        buildMailboxFolderTree,
        emailHtmlDocument,
        signaturePreviewDoc,
        createBadgeStore,
        createMailDockStore,
        createHostActions,
        HostActionsContext,
        NativeSlotContext,
        MailNativeViewContext,
        MailActionsContext,
        ModelCatalogContext,
        normalizeModelSelection,
        encodeModelKey,
        decodeModelKey,
        sameModelSelection,
        findCatalogModel,
        formatModelLabel,
        extractInlineSessionState,
        resolveThemeMode,
        countPendingTodoItems,
        NAV_GROUPS,
        SETTINGS_CATEGORIES,
        messages,
        AvatarBadge,
        SvgIcon,
        formatRelativeDate,
        DSH_MAIL_CSS,
        API,
        ComposeModal,
        RecipientField,
        isValidEmailAddress,
        parseRecipientTokens,
        mergeRecipientChips,
        formatRecipients,
        filterRecipientSuggestions,
        ContactPickerModal,
        runSeparateSend,
        ContactCardPopover,
        KbFilePreviewPane,
        AgentSplitPane,
        AgentPaneToggleButton,
        AgentMailComposer,
        NativeMailAgentPane,
        BuiltInAgentMailComposer,
        MailNativeAgentHost,
        MailNativeConversationPanel,
        MailSuggestionDock,
        FixedMailChatView,
        buildMailSuggestionChips,
        extractMessageCounterpartyEmail,
        normalizeSuggestionChip,
        TodoView,
        DraftsView,
        ApprovalsRail,
        KnowledgeView,
        CalendarView,
        CalendarColorPickerPopover,
        CalendarEventEditorModal,
        CalendarEventDetailCard,
        MeetingInviteCard,
        CalendarSettingsSection,
        CalendarReminderToast,
        CAL_SOURCE_PALETTE,
        calNormalizeHexColor,
        calPickDistinctSourceColor,
        calMonthGridRange,
        calBuildRrule,
        calParseRrule,
        calLayoutDayEvents,
        calFormatEventRange,
        AiCard,
        SettingsView,
        DefaultModelField,
        AutoTriageField,
        AccountForm,
        AccountRow,
        EmptyPane,
        TopBar,
        SplitPane,
        MailIcon,
        PANEL_ID,
        clampPane,
        clampWidth,
        LAYOUT: {
          RAIL_DEFAULT,
          RAIL_MIN,
          RAIL_MAX,
          LIST_DEFAULT,
          LIST_MIN,
          LIST_MAX,
          READING_MIN,
          DETAIL_MIN,
          HANDLE,
          PANE_SPEC,
        },
      },
    }
  },
})
