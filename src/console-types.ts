/**
 * 控制台（WebUI）与服务端共享的数据结构
 *
 * 本文件只含类型定义，无任何运行时依赖，可被服务端与客户端共同引用
 */

/** 监听器连接状态（与 listener.ts 的 ListenerStatus 对应） */
export interface ConsoleListenerStatus {
  serverName: string
  connected: boolean
  reconnecting: boolean
}

/** Gotify 服务器概览（Token 不下发） */
export interface ConsoleServer {
  name: string
  url: string
  defaultPriority: number
  /** 是否配置了 Client Token（决定能否监听） */
  hasClientToken: boolean
  connected: boolean
  reconnecting: boolean
}

/** Gotify 应用概览（Token 打码） */
export interface ConsoleApp {
  name: string
  server: string
  /** 应用配置优先级（0 = 使用服务器默认值） */
  priority: number
  /** 实际生效优先级 */
  effectivePriority: number
  /** 打码后的应用 Token（仅用于界面识别，不可逆） */
  tokenMasked: string
}

/** 在线 bot 概览 */
export interface ConsoleBot {
  platform: string
  selfId: string
  /** koishi bot.status 原始值（online / offline / connect / disconnect / reconnect） */
  status: string
  online: boolean
}

/** 绑定行（推送订阅或监听绑定） */
export interface ConsoleBinding {
  id: number
  type: 'push' | 'listen'
  platform: string
  selfId: string
  channelId: string
  guildId: string
  serverName: string
  appName: string
  /** 仅监听绑定：Gotify 应用 ID（0 = 旧数据未回填） */
  appid?: number
  enabled: boolean
  scope: string
  /** ISO 时间字符串 */
  createdAt: string
  /** 对应的服务器与应用配置是否仍然存在 */
  configValid: boolean
  /** 对应 bot 的状态；bot 不存在为 null */
  botStatus: string | null
}

/** 控制台数据服务的完整载荷（DataService key = 'gotify-push'） */
export interface GotifyConsoleData {
  servers: ConsoleServer[]
  apps: ConsoleApp[]
  bots: ConsoleBot[]
  bindings: {
    push: ConsoleBinding[]
    listen: ConsoleBinding[]
  }
}

/** 群聊信息（实时拉取自平台） */
export interface ConsoleGroup {
  id: string
  name: string
  /** 该群已有的推送绑定数 */
  pushCount: number
  /** 该群已有的监听绑定数 */
  listenCount: number
}

/** 群列表拉取结果 */
export interface GroupsResult {
  ok: boolean
  message?: string
  groups: ConsoleGroup[]
}

/** 新增绑定的请求载荷 */
export interface BindingSavePayload {
  type: 'push' | 'listen'
  platform: string
  selfId: string
  channelId: string
  guildId: string
  serverName: string
  appName: string
}

/** 绑定操作（保存/启停/删除）的通用结果 */
export interface BindingOpResult {
  ok: boolean
  message: string
}
