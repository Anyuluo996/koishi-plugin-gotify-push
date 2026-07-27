import { Context, Schema } from 'koishi'
import { Config } from './config'
import { registerCommands } from './commands'
import { registerMiddleware } from './middleware'
import { registerListener } from './listener'
import { registerListenerCommands } from './listener-commands'

export const name = 'gotify-push'

export const usage = `## Gotify 消息推送插件

将 Koishi 收到的群聊/私聊消息实时推送到 Gotify 服务器，同时支持从 Gotify 接收消息推送到 Koishi 频道。

### 功能特点
- 支持多个 Gotify 服务器和多个应用/频道
- **正向推送**（Koishi → Gotify）：群聊/私聊消息推送到 Gotify
- **反向监听**（Gotify → Koishi）：通过 WebSocket 实时接收 Gotify 消息，路由到绑定的 Koishi 频道
- 图片下载与嵌入（代理支持）
- 通过指令控制推送/监听开关（需管理员权限）

### 配置步骤
1. 在插件设置中添加 Gotify 服务器地址
2. 添加对应的 Gotify 应用（含 Token）
3. 如需监听 Gotify 消息，填写服务器的 Client Token
4. 在目标群聊/私聊中使用命令开启推送或监听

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
`

export const inject = ['database']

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
      enabled: boolean
      scope: string
      createdAt: Date
    }
  }
}

export function apply(ctx: Context, config: Config) {
  // 注册推送订阅表（Koishi → Gotify）
  ctx.model.extend(
    'gotify_subscription',
    {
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
    },
    {
      primary: 'id',
      autoInc: true,
    },
  )

  // 注册监听绑定表（Gotify → Koishi）
  ctx.model.extend(
    'gotify_listener',
    {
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
    },
    {
      primary: 'id',
      autoInc: true,
    },
  )

  // 注册推送命令（Koishi → Gotify）
  registerCommands(ctx, config)

  // 注册监听命令（Gotify → Koishi）
  registerListenerCommands(ctx, config)

  // 注册消息转发中间件（Koishi → Gotify）
  registerMiddleware(ctx, config)

  // 注册 WebSocket 监听器（Gotify → Koishi）
  registerListener(ctx, config)

  ctx.logger('gotify-push').info('Gotify 推送插件已加载')
}
