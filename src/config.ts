import { Schema } from 'koishi'

/** Gotify 服务器配置 */
export interface GotifyServer {
  /** 服务器名称（唯一标识） */
  name: string
  /** 服务器地址 */
  url: string
  /** 默认消息优先级 */
  defaultPriority: number
  /** Client Token（用于 WebSocket 接收消息，可选） */
  clientToken?: string
}

/** Gotify 应用/频道配置 */
export interface GotifyApp {
  /** 应用名称 */
  name: string
  /** 所属服务器名称 */
  server: string
  /** 应用 Token（用于 HTTP 推送） */
  token: string
  /** 消息优先级（0 = 使用服务器默认值） */
  priority: number
}

/** 插件配置 */
export interface Config {
  /** Gotify 服务器列表 */
  servers: GotifyServer[]
  /** Gotify 应用列表 */
  apps: GotifyApp[]
  /** 新订阅默认是否启用 */
  defaultEnabled: boolean
  /** 推送标题格式（Koishi → Gotify） */
  pushTitleFormat: string
  /** 推送内容格式（Koishi → Gotify） */
  pushMessageFormat: string
  /** 过滤机器人消息 */
  filterBots: boolean
  /** 单条消息最大长度 */
  maxMessageLength: number
  /** 图片下载代理地址 */
  imageProxy: string
  /** 图片下载超时（毫秒） */
  imageDownloadTimeout: number
  /** 图片最大体积（字节） */
  imageMaxSize: number
  /** 启用图片下载并嵌入推送 */
  enableImageEmbed: boolean
  /** 监听消息格式（Gotify → Koishi） */
  listenFormat: string
  /** 监听最大重连退避秒数 */
  listenMaxBackoff: number
  /** 监听去重缓存大小 */
  listenDedupeSize: number
  /** 心跳检测间隔（秒，0 = 关闭） */
  listenHeartbeatInterval: number
  /** 心跳无响应判定死连的超时（秒） */
  listenHeartbeatTimeout: number
  /** 启用断线补偿（连接建立时对比云端消息，补发缺失推送） */
  listenBackfill: boolean
  /** 断线补偿单次拉取的云端消息数上限 */
  listenBackfillLimit: number
  /** 断线补偿窗口（小时，仅补发窗口内的消息） */
  listenBackfillWindow: number
  /** 定时对账间隔（分钟，0 = 关闭） */
  listenReconcileInterval: number
  /** 历史记录保留天数 */
  listenHistoryRetention: number
}

export const Config: Schema<Config> = Schema.object({
  servers: Schema.array(
    Schema.object({
      name: Schema.string().required().description('服务器名称（唯一标识，用于命令引用）'),
      url: Schema.string().required().description('Gotify 服务器地址（例: https://gotify.example.com）'),
      defaultPriority: Schema.number().min(0).max(10).default(5).description('默认消息优先级 (0-10)'),
      clientToken: Schema.string().default('').description('Client Token（用于接收消息，留空则不监听该服务器）').role('secret'),
    }),
  ).default([]).description('Gotify 服务器列表'),

  apps: Schema.array(
    Schema.object({
      name: Schema.string().required().description('应用/频道名称（用于命令引用）'),
      server: Schema.string().required().description('所属服务器名称（对应上方服务器列表中的名称）'),
      token: Schema.string().required().description('应用 Token（在 Gotify 管理面板创建应用时获取）').role('secret'),
      priority: Schema.number().min(0).max(10).default(0).description('消息优先级（0 = 使用服务器默认值）'),
    }),
  ).default([]).description('Gotify 应用/频道列表'),

  defaultEnabled: Schema.boolean().default(true).description('新添加的推送规则默认是否启用'),

  pushTitleFormat: Schema.string()
    .default('[{scope}] {channelName}')
    .description('推送标题格式（可用变量: {scope}, {channelName}, {username}）'),

  pushMessageFormat: Schema.string()
    .default('发送者: {username}\n内容: {content}\n时间: {timestamp}')
    .description('推送内容格式（可用变量: {username}, {content}, {timestamp}, {scope}, {channelName}）'),

  filterBots: Schema.boolean().default(true).description('过滤机器人自身的消息（不推送）'),

  maxMessageLength: Schema.number().min(100).max(5000).default(2000).description('单条推送消息最大长度（超出自动截断）'),

  enableImageEmbed: Schema.boolean().default(true).description('启用图片下载并嵌入推送消息'),

  imageProxy: Schema.string().default('').description('图片下载代理地址（例: http://127.0.0.1:7890，留空则不使用代理）'),

  imageDownloadTimeout: Schema.number().min(3000).max(60000).default(15000).description('图片下载超时时间（毫秒）'),

  imageMaxSize: Schema.number().min(1024).max(10485760).default(5242880).description('图片最大体积（字节，默认 5MB，超出跳过下载）'),

  listenFormat: Schema.string()
    .default('[{appName}] {title}\n{message}')
    .description('监听消息格式（Gotify → Koishi，可用变量: {appName}, {title}, {message}, {priority}, {date}）'),

  listenMaxBackoff: Schema.number().min(5).max(300).default(60).description('WebSocket 重连最大退避时间（秒）'),

  listenDedupeSize: Schema.number().min(50).max(1000).default(200).description('消息去重缓存大小（最近 N 条消息 ID）'),

  listenHeartbeatInterval: Schema.number().min(0).max(300).default(30)
    .description('心跳检测间隔（秒，检测半开死连，0 = 关闭。隧道静默断开不触发 close 事件时依靠它自愈）'),

  listenHeartbeatTimeout: Schema.number().min(10).max(600).default(90)
    .description('心跳无响应判定死连的超时（秒），超时强制断开并重连（自动取不小于 2 倍心跳间隔）'),

  listenBackfill: Schema.boolean().default(true)
    .description('启用断线补偿：连接建立时拉取云端消息，与本地投递记录对照，补发缺失推送（含插件关闭期间的消息）'),

  listenBackfillLimit: Schema.number().min(1).max(200).default(50)
    .description('断线补偿单次拉取的云端消息数上限（从最新往前数）'),

  listenBackfillWindow: Schema.number().min(1).max(168).default(24)
    .description('断线补偿窗口（小时），仅补发窗口内收到的消息'),

  listenReconcileInterval: Schema.number().min(0).max(1440).default(30)
    .description('定时对账间隔（分钟，0 = 关闭）：周期性对比云端与本地投递记录，补发漏推的消息'),

  listenHistoryRetention: Schema.number().min(1).max(90).default(7)
    .description('推送历史与投递记录保留天数，过期自动清理（自动取不小于补偿窗口）'),
})
