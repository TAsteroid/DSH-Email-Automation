/**
 * dsh-mail-plugin — Cordis Config Schema（@deepseek-ai/schemastery）
 *
 * 导出标准 Schemastery schema，使 DSH Loader 在插件加载期校验配置、填充默认值，
 * 并支持在设置页与 ConfigEditor 中按 schema 校验修改。
 */

import Schema from '@deepseek-ai/schemastery'

export const Config = Schema.object({
  syncIntervalMs: Schema.number()
    .min(0)
    .default(300_000)
    .description('POP3 自动同步间隔（毫秒）；0 表示关闭自动同步，其余生效下限为 60000'),
  dataDir: Schema.string()
    .default('')
    .description('本地数据目录（SQLite、附件与备份）；留空使用默认路径'),
  mailWorkspace: Schema.string()
    .default('')
    .description('邮件专用 DSH 工作区目录；留空默认使用 <dataDir>/workspace'),
  mailWorkspaceId: Schema.string()
    .default('')
    .description('已创建的邮件工作区 ID（首次创建后自动写回）'),
  accountWorkspaces: Schema.dict(Schema.string())
    .default({})
    .description('各邮箱账户对应的独立 DSH 工作区 ID 映射（键为 accountId，首次创建后自动写回）'),
  pythonPath: Schema.string()
    .default('')
    .description('自定义 Python 解释器路径；留空自动探测 DSH 内置 Python'),
  coreDir: Schema.string()
    .default('')
    .description('自定义 mail-core 目录路径；留空自动定位包内或仓库目录'),
  autoTriageEnabled: Schema.boolean()
    .default(false)
    .description('是否启用新邮件自动总结（通过 DSH ctx.schedule.submit 投递；默认关闭以避免意外消耗 token）'),
  autoTriageScheduleId: Schema.string()
    .default('')
    .description('用于接收新邮件自动总结候选的 DSH Schedule 任务 ID（需在 DSH 中先创建活动任务）'),
  autoTriageMinIntervalMs: Schema.number()
    .min(60_000)
    .default(60_000)
    .description('自动总结投递的最小节流间隔（毫秒，最小 60000，与 DSH Schedule 单任务最小间隔对齐）'),
  defaultModelProvider: Schema.string()
    .default('')
    .description('邮件 AI 协作默认模型提供方 ID；留空表示跟随 DSH 全局默认模型'),
  defaultModelId: Schema.string()
    .default('')
    .description('邮件 AI 协作默认模型 ID；留空表示跟随 DSH 全局默认模型'),
  defaultModelReasoningEffort: Schema.string()
    .default('')
    .description('邮件 AI 协作默认推理深度（reasoningEffort）；留空表示使用模型默认设置'),
  toolMode: Schema.union(['compact', 'full'])
    .default('compact')
    .description('Agent 工具注入模式：compact 仅注入 4 个核心工具（省 ~80% 上下文，默认）；full 注入全部独立工具（含邮件与日历）'),
  caldavSyncIntervalMs: Schema.number()
    .min(0)
    .default(300_000)
    .description('CalDAV 日历自动双向同步间隔（毫秒）；0 表示仅手动同步，其余生效下限为 60000'),
  calendarRemindersEnabled: Schema.boolean()
    .default(true)
    .description('是否启用 DSH 运行期日程到期提醒浮层'),
  calendarDesktopNotifications: Schema.boolean()
    .default(false)
    .description('是否在日程提醒时同时触发系统桌面 Notification 通知'),
})
