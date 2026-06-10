import { Context, Logger } from 'koishi'
import WebSocket from 'ws'
import type { Config, GotifyServer } from './config'
import { fetchApplications, formatTemplate } from './gotify'
import type { GotifyApplication } from './gotify'
import { buildKoishiElements } from './listener-utils'
import type { GotifyWSMessage } from './listener-utils'

const logger = new Logger('gotify-push:listener')

/** 每个服务器的连接状态 */
interface ServerConnection {
  serverName: string
  ws: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectDelay: number
  /** appid → appName 映射（启动时从 /application 拉取） */
  appIdMap: Map<number, string>
  /** 消息去重缓存 */
  recentIds: Set<number>
  /** 是否正在关闭（dispose 时不重连） */
  closing: boolean
}

/**
 * 注册 Gotify WebSocket 监听器
 * 为每个配了 clientToken 的服务器建立 WS 连接，接收消息并路由到 Koishi 频道
 */
export function registerListener(ctx: Context, config: Config): void {
  const connections = new Map<string, ServerConnection>()

  /** 构建 WebSocket URL */
  function buildWsUrl(serverUrl: string, clientToken: string): string {
    const base = serverUrl.replace(/\/+$/, '')
    const wsBase = base.replace(/^http/, 'ws')
    return `${wsBase}/stream?token=${clientToken}`
  }

  /** 刷新 appid → appName 映射 */
  async function refreshAppIdMap(conn: ServerConnection, server: GotifyServer): Promise<boolean> {
    try {
      const apps: GotifyApplication[] = await fetchApplications(server.url, server.clientToken!)
      conn.appIdMap.clear()
      for (const app of apps) {
        conn.appIdMap.set(app.id, app.name)
      }
      logger.info(`服务器 ${conn.serverName}: 获取到 ${apps.length} 个应用映射`)
      return true
    } catch (error) {
      logger.warn(`服务器 ${conn.serverName}: 获取应用列表失败 - ${(error as Error).message}`)
      return false
    }
  }

  /** 去重检查 */
  function isDuplicate(conn: ServerConnection, msgId: number): boolean {
    if (conn.recentIds.has(msgId)) return true
    conn.recentIds.add(msgId)
    // 超限时清理最旧的一半
    if (conn.recentIds.size > config.listenDedupeSize) {
      const arr = Array.from(conn.recentIds)
      const keep = arr.slice(Math.floor(arr.length / 2))
      conn.recentIds = new Set(keep)
    }
    return false
  }

  /** 处理收到的 Gotify 消息 */
  async function handleMessage(conn: ServerConnection, data: WebSocket.Data): Promise<void> {
    let msg: GotifyWSMessage
    try {
      msg = JSON.parse(data.toString())
    } catch {
      return
    }

    // 去重
    if (isDuplicate(conn, msg.id)) return

    // appid → appName 映射
    const appName = conn.appIdMap.get(msg.appid)
    if (!appName) {
      logger.debug(`服务器 ${conn.serverName}: 忽略未知 appid=${msg.appid} 的消息`)
      return
    }

    // 查询绑定到该应用的监听器
    let listeners: any[] = []
    try {
      listeners = await ctx.database.get('gotify_listener', {
        serverName: conn.serverName,
        appName,
        enabled: true,
      })
    } catch (error) {
      logger.warn(`查询监听绑定失败: ${(error as Error).message}`)
      return
    }

    if (listeners.length === 0) return

    // 格式化消息
    const vars = {
      appName,
      title: msg.title || '',
      message: msg.message || '',
      priority: String(msg.priority ?? 0),
      date: msg.date || '',
    }
    const formattedText = formatTemplate(config.listenFormat, vars)

    // 构造 Koishi 消息内容（文字 + 图片下载）
    const elements = await buildKoishiElements(formattedText, msg, config)

    // 路由到每个绑定的频道
    for (const listener of listeners) {
      try {
        // 找到对应的 bot
        const bot = [...ctx.bots].find(
          (b) => b.platform === listener.platform && b.selfId === listener.selfId,
        )
        if (!bot) {
          logger.warn(`未找到 bot ${listener.platform}:${listener.selfId}，跳过发送`)
          continue
        }

        await bot.sendMessage(listener.channelId, elements)
      } catch (error) {
        logger.warn(`发送到 ${listener.channelId} 失败: ${(error as Error).message}`)
      }
    }
  }

  /** 连接到 Gotify WebSocket */
  async function connect(server: GotifyServer): Promise<void> {
    let conn = connections.get(server.name)
    if (!conn) {
      conn = {
        serverName: server.name,
        ws: null,
        reconnectTimer: null,
        reconnectDelay: 1000,
        appIdMap: new Map(),
        recentIds: new Set(),
        closing: false,
      }
      connections.set(server.name, conn)
    }

    // 刷新应用映射
    const ok = await refreshAppIdMap(conn, server)
    if (!ok) {
      logger.warn(`服务器 ${server.name}: 应用映射获取失败，将在 ${conn.reconnectDelay}ms 后重试`)
      scheduleReconnect(server)
      return
    }

    const wsUrl = buildWsUrl(server.url, server.clientToken!)
    logger.info(`服务器 ${server.name}: 正在连接 ${wsUrl.replace(/token=[^&]+/, 'token=***')}`)

    try {
      const ws = new WebSocket(wsUrl)
      conn.ws = ws

      ws.on('open', () => {
        conn!.reconnectDelay = 1000
        logger.info(`服务器 ${conn!.serverName}: WebSocket 已连接`)
      })

      ws.on('message', (data) => {
        handleMessage(conn!, data).catch((err) => {
          logger.error(`处理消息异常: ${(err as Error).message}`)
        })
      })

      ws.on('close', (code, reason) => {
        logger.info(`服务器 ${conn!.serverName}: WebSocket 断开 (code=${code})`)
        conn!.ws = null
        if (!conn!.closing) {
          scheduleReconnect(server)
        }
      })

      ws.on('error', (error) => {
        logger.warn(`服务器 ${conn!.serverName}: WebSocket 错误 - ${error.message}`)
      })
    } catch (error) {
      logger.warn(`服务器 ${server.name}: WebSocket 连接失败 - ${(error as Error).message}`)
      conn.ws = null
      scheduleReconnect(server)
    }
  }

  /** 安排重连（指数退避） */
  function scheduleReconnect(server: GotifyServer): void {
    const conn = connections.get(server.name)
    if (!conn || conn.closing) return

    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
    }

    const maxBackoff = config.listenMaxBackoff * 1000
    const delay = Math.min(conn.reconnectDelay, maxBackoff)

    logger.info(`服务器 ${server.name}: 将在 ${Math.round(delay / 1000)}s 后重连`)
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null
      connect(server)
    }, delay)

    // 指数退避
    conn.reconnectDelay = Math.min(conn.reconnectDelay * 2, maxBackoff)
  }

  /** 断开所有连接 */
  function disconnectAll(): void {
    for (const [name, conn] of connections) {
      conn.closing = true
      if (conn.reconnectTimer) {
        clearTimeout(conn.reconnectTimer)
        conn.reconnectTimer = null
      }
      if (conn.ws) {
        conn.ws.removeAllListeners()
        conn.ws.close()
        conn.ws = null
      }
      logger.info(`服务器 ${name}: WebSocket 已断开`)
    }
    connections.clear()
  }

  // 为每个配了 clientToken 的服务器建立连接
  for (const server of config.servers) {
    if (server.clientToken && server.clientToken.trim()) {
      connect(server)
    }
  }

  // 插件销毁时关闭所有连接
  ctx.on('dispose', () => {
    logger.info('正在关闭所有 WebSocket 连接')
    disconnectAll()
  })
}
