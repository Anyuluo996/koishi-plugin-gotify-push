import { Context } from 'koishi'
import { Config } from './config'
import { registerCommands } from './commands'
import { registerMiddleware } from './middleware'
import { registerListener, type ListenerControl } from './listener'
import { registerListenerCommands } from './listener-commands'
import { registerConsole, type ConsoleControl } from './console'
import { cleanupHistoryTables } from './recovery'

export const name = 'gotify-push'

export const usage = `## Gotify 消息推送插件

将 Koishi 收到的群聊/私聊消息实时推送到 Gotify 服务器，同时支持从 Gotify 接收消息推送到 Koishi 频道。

### 功能特点
- 支持多个 Gotify 服务器和多个应用/频道
- **正向推送**（Koishi → Gotify）：群聊/私聊消息推送到 Gotify
- **反向监听**（Gotify → Koishi）：通过 WebSocket 实时接收 Gotify 消息，路由到绑定的 Koishi 频道
- **控制台页面**（需安装 @koishijs/plugin-console）：实时查看群聊列表、管理推送/监听绑定、监控连接状态
- **心跳自愈**（半开死连检测）：隧道静默断开不触发 close 事件时，靠心跳超时强制重连
- **断线补偿**：插件关闭/断连期间的消息，重连后对比云端与本地投递记录自动补发（一个推送可对应多个群）
- **推送历史**：记录收到的 Gotify 推送及投递情况，可分页查询
- 图片下载与嵌入（代理支持）
- 通过指令控制推送/监听开关（需管理员权限）

### 配置步骤
1. 在插件设置中添加 Gotify 服务器地址
2. 添加对应的 Gotify 应用（含 Token）
3. 如需监听 Gotify 消息，填写服务器的 Client Token
4. 在目标群聊/私聊中使用命令开启推送或监听；也可在控制台「Gotify 推送」页面中图形化管理

### 推送命令（Koishi → Gotify）
| 命令 | 说明 | 权限 |
|------|------|------|
| \`gotify开启推送 <服务器名> <应用名>\` | 开启当前频道推送 | 2 (管理员) |
| \`gotify关闭推送 <应用名>\|all\` | 关闭指定应用推送（all=全部） | 2 (管理员) |
| \`gotify删除推送 <应用名>\|all\` | 删除指定应用推送配置（all=全部） | 3 (主人) |
| \`gotify推送状态\` | 查看当前频道推送状态 | 2 (管理员) |
| \`gotify推送测试 [消息]\` | 测试推送功能 | 2 (管理员) |
| \`gotify推送列表\` | 查看所有推送订阅 | 3 (主人) |
| \`gotify服务器列表\` | 查看已配置的服务器 | 2 (管理员) |

### 监听命令（Gotify → Koishi）
| 命令 | 说明 | 权限 |
|------|------|------|
| \`gotify监听开启 <服务器名> <应用名>\` | 绑定当前频道到 Gotify 应用 | 2 (管理员) |
| \`gotify监听关闭 <应用名>\|all\` | 关闭指定应用监听（all=全部） | 2 (管理员) |
| \`gotify监听删除 <应用名>\|all\` | 删除指定应用监听配置（all=全部） | 3 (主人) |
| \`gotify监听状态\` | 查看当前频道监听状态 | 2 (管理员) |
| \`gotify监听列表\` | 查看所有监听绑定 | 3 (主人) |
| \`gotify历史 [页码]\` | 查看收到的 Gotify 推送历史 | 2 (管理员) |
| \`gotify历史清理\` | 立即清理过期的历史记录 | 3 (主人) |
`

export const inject = {
  required: ['database'],
  // 控制台为可选依赖：声明后 cordis 会在 console 服务就绪时自动重载本插件以注册页面，
  // 同时抑制未声明服务访问的运行时警告
  optional: ['console'],
}

export { Config }

declare module 'koishi' {
  interface Tables {
    gotify_subscription: {
      id: number
      platform: string
      selfId: string
      channelId: string
      guildId: string
      serverName: string
      appName: string
      enabled: boolean
      scope: string
      createdAt: Date
    }
    gotify_listener: {
      id: number
      platform: string
      selfId: string
      channelId: string
      guildId: string
      serverName: string
      appName: string
      /** 绑定的 Gotify 应用 ID（0 = 旧数据未回填，按名称兜底路由） */
      appid: number
      enabled: boolean
      scope: string
      createdAt: Date
    }
    gotify_history: {
      id: number
      msgId: number
      serverName: string
      appid: number
      appName: string
      title: string
      message: string
      extras: string
      priority: number
      date: string
      deliveredCount: number
      createdAt: Date
    }
    gotify_delivery: {
      id: number
      msgId: number
      serverName: string
      appName: string
      platform: string
      selfId: string
      channelId: string
      deliveredAt: Date
    }
  }
}

/** 订阅/绑定表共用的字段定义（两个表结构一致） */
const BINDING_FIELDS = {
  id: 'unsigned',
  platform: 'string',
  selfId: 'string',
  channelId: 'string',
  guildId: 'string',
  serverName: 'string',
  appName: 'string',
  enabled: 'boolean',
  scope: 'string',
  createdAt: 'timestamp',
} as const

const BINDING_UNIQUE = ['platform', 'selfId', 'channelId', 'serverName', 'appName'] as const

/** 清理重复行（保留 id 最小的一条），为添加唯一约束做准备 */
async function dedupeBindingRows(ctx: Context, table: 'gotify_subscription' | 'gotify_listener'): Promise<void> {
  const rows = await ctx.database.get(table, {})
  const seen = new Map<string, number>()
  const dupIds: number[] = []
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    const key = BINDING_UNIQUE.map((k) => row[k]).join('\u0000')
    const firstId = seen.get(key)
    if (firstId === undefined) {
      seen.set(key, row.id)
    } else {
      // 保留启用状态：若保留行已停用而重复行启用，则把启用状态补到保留行
      if (row.enabled && !rows.find((r) => r.id === firstId)!.enabled) {
        await ctx.database.set(table, firstId, { enabled: true })
      }
      dupIds.push(row.id)
    }
  }
  if (dupIds.length > 0) {
    await ctx.database.remove(table, { id: { $in: dupIds } })
    ctx.logger('gotify-push').info(`表 ${table}: 已清理 ${dupIds.length} 条重复绑定行`)
  }
}

export function apply(ctx: Context, config: Config) {
  // 注册两张绑定表；unique 需在首次建表时声明（sqlite 驱动只在建表 DDL 中落实唯一约束，
  // 对已存在的表不会补建，旧库升级由下方启动去重兜底）
  ctx.model.extend('gotify_subscription', { ...BINDING_FIELDS }, {
    primary: 'id',
    autoInc: true,
    unique: [[...BINDING_UNIQUE]],
  })
  ctx.model.extend('gotify_listener', { ...BINDING_FIELDS, appid: 'unsigned' }, {
    primary: 'id',
    autoInc: true,
    unique: [[...BINDING_UNIQUE]],
  })

  // 注册推送历史表（收到的 Gotify 推送留档）
  ctx.model.extend(
    'gotify_history',
    {
      id: 'unsigned',
      msgId: 'unsigned',
      serverName: 'string',
      appid: 'unsigned',
      appName: 'string',
      title: 'string',
      message: 'text',
      extras: 'text',
      priority: 'integer',
      date: 'string',
      deliveredCount: 'unsigned',
      createdAt: 'timestamp',
    },
    {
      primary: 'id',
      autoInc: true,
      unique: [['serverName', 'msgId']],
      indexes: [['createdAt']],
    },
  )

  // 注册投递记录表（消息 × 频道粒度，断线补偿对照用）
  ctx.model.extend(
    'gotify_delivery',
    {
      id: 'unsigned',
      msgId: 'unsigned',
      serverName: 'string',
      appName: 'string',
      platform: 'string',
      selfId: 'string',
      channelId: 'string',
      deliveredAt: 'timestamp',
    },
    {
      primary: 'id',
      autoInc: true,
      unique: [['serverName', 'msgId', 'platform', 'selfId', 'channelId']],
      indexes: [['deliveredAt']],
    },
  )

  // 注册推送命令（Koishi → Gotify）
  registerCommands(ctx, config)

  // 注册监听命令（Gotify → Koishi）
  registerListenerCommands(ctx, config)

  // 注册消息转发中间件（Koishi → Gotify）
  registerMiddleware(ctx, config)

  // 注册 WebSocket 监听器（Gotify → Koishi）；连接状态变化时通知控制台客户端
  let consoleCtl: ConsoleControl | undefined
  const listenerCtl: ListenerControl = registerListener(ctx, config, () => {
    consoleCtl?.notifyStatusChange()
  })

  // 注册控制台页面（未安装 @koishijs/plugin-console 时自动跳过）
  consoleCtl = registerConsole(ctx, config, listenerCtl)

  // 定期清理过期的推送历史与投递记录（保留时长 ≥ 补偿窗口）；
  // 首次清理延迟 5 分钟，避免随插件加载立即对共享数据库做删除扫描
  const runHistoryCleanup = () => {
    cleanupHistoryTables(ctx.database, config)
      .then(({ history, delivery }) => {
        if (history > 0 || delivery > 0) {
          ctx.logger('gotify-push').info(`历史记录清理完成：推送 ${history} 条，投递记录 ${delivery} 条`)
        }
      })
      .catch((error) => {
        ctx.logger('gotify-push').warn(`历史记录清理失败: ${(error as Error).message}`)
      })
  }
  ctx.setTimeout(runHistoryCleanup, 5 * 60 * 1000)
  ctx.setInterval(runHistoryCleanup, 24 * 3600 * 1000)

  // 清理旧库中可能存在的历史重复绑定行（唯一约束对已存在的表不补建，去重兜底）。
  // 放在所有注册之后：不因 await 延迟命令/监听器就绪，也不受插件中途卸载影响
  dedupeBindingRows(ctx, 'gotify_subscription')
    .then(() => dedupeBindingRows(ctx, 'gotify_listener'))
    .catch((error) => {
      ctx.logger('gotify-push').warn(`绑定表重复行清理失败（不影响功能）: ${(error as Error).message}`)
    })

  ctx.logger('gotify-push').info('Gotify 推送插件已加载')
}
