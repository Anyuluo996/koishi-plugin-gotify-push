import { Context, Logger } from 'koishi'
import WebSocket from 'ws'
import type { Config, GotifyServer } from './config'
import { fetchApplications, fetchRecentMessagesPaged, formatTemplate } from './gotify'
import { buildKoishiElements } from './listener-utils'
import type { GotifyWSMessage } from './listener-utils'
import {
  computeMissingListeners,
  deliveryKey,
  evaluateHeartbeat,
  filterBackfillMessages,
  filterListenersByCreation,
} from './recovery'
import type { HeartbeatState } from './recovery'

const logger = new Logger('gotify-push:listener')

/** gotify_listener 表的行（路由用字段子集） */
export interface ListenerRow {
  id: number
  platform: string
  selfId: string
  channelId: string
  serverName: string
  appName: string
  appid?: number
  enabled: boolean
  createdAt: Date
}

/** 每个服务器的连接状态 */
interface ServerConnection {
  serverName: string
  /** 服务器配置引用（重连/对账时使用） */
  server: GotifyServer
  ws: WebSocket | null
  reconnectTimer: ReturnType<typeof setTimeout> | null
  reconnectDelay: number
  /** appid → appName 映射（启动时从 /application 拉取） */
  appIdMap: Map<number, string>
  /** 应用 token → appid 映射（用于绑定命令与旧数据回填，Gotify 面板改名不影响路由） */
  appTokenMap: Map<string, number>
  /** 消息去重缓存 */
  recentIds: Set<number>
  /** 是否正在关闭（dispose 时不重连） */
  closing: boolean
  /** 心跳定时器（半开死连检测） */
  heartbeatTimer: ReturnType<typeof setInterval> | null
  /** 心跳状态 */
  heartbeat: HeartbeatState
  /** 连接超时看门狗（CONNECTING 挂死时强制终止） */
  connectTimer: ReturnType<typeof setTimeout> | null
  /** 定时对账定时器 */
  reconcileTimer: ReturnType<typeof setInterval> | null
  /** 正在处理的消息 key（server:msgId），防止 WS 与对账并发重复投递 */
  processing: Set<string>
  /** 本会话内已成功投递的消息 key（msgId:deliveryKey），投递记录写库失败时兜底防重 */
  sessionDelivered: Set<string>
  /** 对账是否进行中 */
  backfilling: boolean
  /** 上次因未知 appid 触发映射刷新的时间（限频 5 分钟一次） */
  lastUnknownRefreshAt: number
}

/** 每个服务器的监听连接状态（控制台展示用） */
export interface ListenerStatus {
  serverName: string
  /** 当前是否有活跃 WS 连接 */
  connected: boolean
  /** 是否正在等待重连（含 CONNECTING 中） */
  reconnecting: boolean
}

/** 监听器控制句柄：读取实时连接状态 */
export interface ListenerControl {
  getStatus: () => ListenerStatus[]
}

/**
 * 注册 Gotify WebSocket 监听器
 * 为每个配了 clientToken 的服务器建立 WS 连接，接收消息并路由到 Koishi 频道
 *
 * 可靠性机制：
 * - 心跳检测：隧道静默断开（半开死连）不触发 close 事件，靠 ping/pong 超时判定并强制重连
 * - 连接超时：CONNECTING 状态挂死时强制终止
 * - 断线补偿：连接建立与定时对账时拉取云端消息，与本地投递记录对照，补发缺失推送
 *
 * @param onStatusChange 连接状态变化时的回调（控制台实时刷新用），回调异常不影响监听器
 */
export function registerListener(ctx: Context, config: Config, onStatusChange?: () => void): ListenerControl {
  const connections = new Map<string, ServerConnection>()

  /** 每个绑定行的连续发送失败计数（达阈值自动停用，避免死频道无限重试刷日志） */
  const failStreaks = new Map<number, number>()
  const MAX_SEND_FAILURES = 5

  /** 连接状态变化时通知外部（如控制台刷新），回调异常不影响监听器 */
  function notifyStatusChange(): void {
    try {
      onStatusChange?.()
    } catch (error) {
      logger.warn(`连接状态回调执行失败: ${(error as Error).message}`)
    }
  }

  /** 构建 WebSocket URL */
  function buildWsUrl(serverUrl: string, clientToken: string): string {
    const base = serverUrl.replace(/\/+$/, '')
    const wsBase = base.replace(/^http/, 'ws')
    return `${wsBase}/stream?token=${clientToken}`
  }

  /** 刷新 appid → appName / token → appid 映射（失败返回 false，走退避重试） */
  async function refreshAppIdMap(conn: ServerConnection, server: GotifyServer): Promise<boolean> {
    const apps = await fetchApplications(server.url, server.clientToken!)
    if (apps === null) {
      logger.warn(`服务器 ${conn.serverName}: 获取应用列表失败，稍后重试`)
      return false
    }
    conn.appIdMap.clear()
    conn.appTokenMap.clear()
    for (const app of apps) {
      conn.appIdMap.set(app.id, app.name)
      conn.appTokenMap.set(app.token, app.id)
    }
    logger.info(`服务器 ${conn.serverName}: 获取到 ${apps.length} 个应用映射`)
    // 为旧版本创建的监听绑定（无 appid）回填 appid，使其升级后立即按 appid 路由
    healLegacyListeners(conn).catch((err) => {
      logger.warn(`服务器 ${conn.serverName}: 回填旧绑定 appid 失败 - ${(err as Error).message}`)
    })
    return true
  }

  /** 旧数据懒迁移：按「配置应用名 → 配置 token → appid」为 appid=0 的绑定回填 */
  async function healLegacyListeners(conn: ServerConnection): Promise<void> {
    const rows = await ctx.database.get('gotify_listener', {
      serverName: conn.serverName,
      appid: 0,
    })
    let healed = 0
    for (const row of rows) {
      const cfgApp = config.apps.find((a) => a.name === row.appName && a.server === conn.serverName)
      if (!cfgApp) continue
      const appid = conn.appTokenMap.get(cfgApp.token)
      if (!appid) continue
      await ctx.database.set('gotify_listener', row.id, { appid })
      healed++
    }
    if (healed > 0) {
      logger.info(`服务器 ${conn.serverName}: 已为 ${healed} 条旧监听绑定回填 appid`)
    }
  }

  /** 收到未知 appid 的消息时限频刷新应用映射（新应用可能是在连接期间创建的） */
  function maybeRefreshForUnknownAppid(conn: ServerConnection): void {
    const now = Date.now()
    if (now - conn.lastUnknownRefreshAt < 5 * 60 * 1000) return
    conn.lastUnknownRefreshAt = now
    refreshAppIdMap(conn, conn.server).catch(() => {})
  }

  /** 记录消息 ID 到去重缓存（超限清理最旧的一半） */
  function rememberId(conn: ServerConnection, msgId: number): void {
    conn.recentIds.add(msgId)
    if (conn.recentIds.size > config.listenDedupeSize) {
      const arr = Array.from(conn.recentIds)
      const keep = arr.slice(Math.floor(arr.length / 2))
      conn.recentIds = new Set(keep)
    }
  }

  /** 去重检查 */
  function isDuplicate(conn: ServerConnection, msgId: number): boolean {
    if (conn.recentIds.has(msgId)) return true
    rememberId(conn, msgId)
    return false
  }

  /** 记录本会话内成功的投递（内存兜底，写库失败时防止重复补发） */
  function rememberSessionDelivered(conn: ServerConnection, key: string): void {
    // 先清理再写入，保证本次记录不被清空动作抹掉
    if (conn.sessionDelivered.size > 1000) conn.sessionDelivered.clear()
    conn.sessionDelivered.add(key)
  }

  /**
   * 记录一次发送失败；连续达阈值自动停用该绑定并尝试通知频道一次
   * bot 不在线不算（适配器离线属平台故障，非频道死亡）
   */
  function recordSendFailure(listener: ListenerRow, appName: string): void {
    const displayName = appName || listener.appName
    const count = (failStreaks.get(listener.id) ?? 0) + 1
    if (count < MAX_SEND_FAILURES) {
      failStreaks.set(listener.id, count)
      return
    }
    failStreaks.delete(listener.id)
    logger.warn(
      `绑定 #${listener.id}（${displayName} → ${listener.platform}/${listener.selfId}/${listener.channelId}）` +
        `连续 ${MAX_SEND_FAILURES} 次发送失败，自动停用`,
    )
    ctx.database
      .set('gotify_listener', listener.id, { enabled: false })
      .then(async () => {
        const bot = [...ctx.bots].find(
          (b) => b.platform === listener.platform && b.selfId === listener.selfId,
        )
        if (!bot) return
        await bot.sendMessage(
          listener.channelId,
          `⚠️ 应用「${displayName}」的监听因连续发送失败已自动停用，` +
            `如需恢复请发送 gotify监听开启 ${listener.serverName} ${listener.appName}`,
        )
      })
      .catch((err) => logger.warn(`自动停用绑定 #${listener.id} 失败: ${(err as Error).message}`))
  }

  /**
   * 处理一条 Gotify 消息：投递到所有未收到该消息的绑定频道，并落库历史与投递记录
   * WS 实时送达与断线补偿共用此入口，投递缺口按「消息 × 频道」粒度对照
   */
  async function processMessage(
    conn: ServerConnection,
    msg: GotifyWSMessage,
    source: 'ws' | 'backfill',
  ): Promise<{ sentCount: number }> {
    // dispose 后不再投递
    if (conn.closing) return { sentCount: 0 }
    const key = `${conn.serverName}:${msg.id}`
    if (conn.processing.has(key)) return { sentCount: 0 }
    conn.processing.add(key)
    try {
      // appid → appName 映射（仅用于展示与旧数据兜底，路由按 appid）
      const appName = conn.appIdMap.get(msg.appid) ?? ''
      if (!appName) {
        logger.debug(`服务器 ${conn.serverName}: 忽略未知 appid=${msg.appid} 的消息 id=${msg.id}`)
        maybeRefreshForUnknownAppid(conn)
      }

      // 主路由：按 appid 查绑定（Gotify 面板改名不影响路由）
      let listeners: ListenerRow[] = []
      try {
        listeners = await ctx.database.get('gotify_listener', {
          serverName: conn.serverName,
          appid: msg.appid,
          enabled: true,
        })
      } catch (error) {
        logger.warn(`查询监听绑定失败: ${(error as Error).message}`)
      }

      // 旧数据兜底：appid 未回填的行仍按面板名匹配（保持升级前行为）
      if (appName) {
        try {
          const legacy = await ctx.database.get('gotify_listener', {
            serverName: conn.serverName,
            appName,
            enabled: true,
          })
          for (const l of legacy) {
            if (!l.appid) listeners.push(l)
          }
        } catch (error) {
          logger.warn(`查询监听绑定（旧数据兜底）失败: ${(error as Error).message}`)
        }
      }

      // 同一投递目标可能存在多条绑定（如改名后新旧绑定并存），按 deliveryKey 去重防重复推送
      const seenTargets = new Set<string>()
      listeners = listeners.filter((l) => {
        const k = deliveryKey(l.platform, l.selfId, l.channelId)
        if (seenTargets.has(k)) return false
        seenTargets.add(k)
        return true
      })

      // 该消息已成功投递过的目标（本地记录 + 本会话内存兜底）
      const deliveredKeys = new Set<string>()
      try {
        const rows = await ctx.database.get('gotify_delivery', {
          serverName: conn.serverName,
          msgId: msg.id,
        })
        for (const r of rows) {
          deliveredKeys.add(deliveryKey(r.platform, r.selfId, r.channelId))
        }
      } catch (error) {
        logger.warn(`查询投递记录失败（消息 id=${msg.id}）: ${(error as Error).message}`)
      }
      for (const l of listeners) {
        const dk = deliveryKey(l.platform, l.selfId, l.channelId)
        if (conn.sessionDelivered.has(`${msg.id}:${dk}`)) deliveredKeys.add(dk)
      }

      // 一个推送可能对应多个群：逐个频道对照，缺失的才发；
      // 绑定晚于消息产生时间的频道跳过，避免新绑定被窗口内积压消息轰炸
      const targets = computeMissingListeners(filterListenersByCreation(listeners, msg.date), deliveredKeys)
      let sentCount = 0

      if (targets.length > 0) {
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

        // 路由到每个缺失的频道
        for (const listener of targets) {
          try {
            // 找到对应的 bot
            const bot = [...ctx.bots].find(
              (b) => b.platform === listener.platform && b.selfId === listener.selfId,
            )
            if (!bot) {
              logger.warn(`未找到 bot ${listener.platform}:${listener.selfId}，跳过发送（消息 id=${msg.id}）`)
              continue
            }

            await bot.sendMessage(listener.channelId, elements)
            sentCount++
            failStreaks.delete(listener.id)
            const dkey = deliveryKey(listener.platform, listener.selfId, listener.channelId)
            rememberSessionDelivered(conn, `${msg.id}:${dkey}`)
            if (source === 'backfill') {
              logger.info(
                `服务器 ${conn.serverName}: 补发消息 id=${msg.id} → ${listener.platform}/${listener.selfId}/${listener.channelId}`,
              )
            }

            // 只有发送成功才落投递记录，失败的下次对账自动重试
            try {
              await ctx.database.create('gotify_delivery', {
                msgId: msg.id,
                serverName: conn.serverName,
                appName,
                platform: listener.platform,
                selfId: listener.selfId,
                channelId: listener.channelId,
                deliveredAt: new Date(),
              })
            } catch (error) {
              logger.warn(`记录投递失败（消息 id=${msg.id}）: ${(error as Error).message}`)
            }
          } catch (error) {
            logger.warn(`发送到 ${listener.channelId} 失败: ${(error as Error).message}`)
            recordSendFailure(listener, appName)
          }
        }
      }

      // 历史记录：云端收到的推送留档，并维护累计投递频道数
      try {
        const existing = await ctx.database.get('gotify_history', {
          serverName: conn.serverName,
          msgId: msg.id,
        })
        const total = deliveredKeys.size + sentCount
        if (existing.length === 0) {
          await ctx.database.create('gotify_history', {
            msgId: msg.id,
            serverName: conn.serverName,
            appid: msg.appid,
            appName,
            title: (msg.title || '').slice(0, 200),
            message: (msg.message || '').slice(0, 4000),
            extras: msg.extras ? JSON.stringify(msg.extras).slice(0, 8000) : '',
            priority: msg.priority ?? 0,
            date: msg.date || '',
            deliveredCount: total,
            createdAt: new Date(),
          })
        } else if (total > (existing[0].deliveredCount ?? 0)) {
          await ctx.database.set('gotify_history', existing[0].id, { deliveredCount: total })
        }
      } catch (error) {
        logger.warn(`写入历史记录失败（消息 id=${msg.id}）: ${(error as Error).message}`)
      }

      return { sentCount }
    } finally {
      conn.processing.delete(key)
    }
  }

  /** 处理 WS 实时收到的 Gotify 消息 */
  async function handleMessage(conn: ServerConnection, data: WebSocket.Data): Promise<void> {
    let msg: GotifyWSMessage
    try {
      msg = JSON.parse(data.toString())
    } catch {
      return
    }
    if (!msg || typeof msg.id !== 'number' || typeof msg.appid !== 'number') return

    // 去重
    if (isDuplicate(conn, msg.id)) return

    await processMessage(conn, msg, 'ws')
  }

  /**
   * 断线补偿：拉取云端最近消息，与本地投递记录对照，补发缺失的推送
   * 连接建立时与定时对账时调用；按（消息 × 频道）粒度幂等，可安全重复执行
   */
  async function runBackfill(conn: ServerConnection, reason: string, refreshMap = false): Promise<void> {
    if (!config.listenBackfill) return
    if (conn.backfilling || conn.closing) return
    const server = conn.server
    if (!server.clientToken || !server.clientToken.trim()) return

    conn.backfilling = true
    try {
      // 定时对账时顺带刷新应用映射，让长连接期间新建的 Gotify 应用也能路由
      if (refreshMap) {
        await refreshAppIdMap(conn, server)
      }

      // 翻页拉取直到覆盖补偿窗口（单页上限 listenBackfillLimit，总量硬上限 500）
      const messages = await fetchRecentMessagesPaged(server.url, server.clientToken, {
        limit: config.listenBackfillLimit,
        windowMs: config.listenBackfillWindow * 3600000,
        now: Date.now(),
      })
      if (messages === null) {
        logger.warn(`服务器 ${conn.serverName}: ${reason}对账：拉取云端消息失败，跳过本轮`)
        return
      }
      if (messages.length === 0) {
        logger.debug(`服务器 ${conn.serverName}: ${reason}对账：云端无消息`)
        return
      }

      // 只补发窗口内的消息，并反转为时间正序（旧→新）
      const candidates = filterBackfillMessages(messages, {
        windowMs: config.listenBackfillWindow * 3600000,
        now: Date.now(),
      })

      // 先写入内存去重缓存，避免 WS 恰好同时送达同一条造成重复处理
      for (const m of candidates) rememberId(conn, m.id)

      let sent = 0
      for (const m of candidates) {
        if (conn.closing) return
        const { sentCount } = await processMessage(conn, m, 'backfill')
        sent += sentCount
      }

      if (sent > 0) {
        logger.info(
          `服务器 ${conn.serverName}: ${reason}对账完成：云端 ${messages.length} 条，窗口内 ${candidates.length} 条，补发 ${sent} 个频道投递`,
        )
      } else {
        logger.debug(
          `服务器 ${conn.serverName}: ${reason}对账完成：云端 ${messages.length} 条，窗口内 ${candidates.length} 条，无缺失投递`,
        )
      }
    } catch (error) {
      logger.warn(`服务器 ${conn.serverName}: ${reason}对账失败 - ${(error as Error).message}`)
    } finally {
      conn.backfilling = false
    }
  }

  /** 停止心跳定时器 */
  function stopHeartbeat(conn: ServerConnection): void {
    if (conn.heartbeatTimer) {
      clearInterval(conn.heartbeatTimer)
      conn.heartbeatTimer = null
    }
  }

  /**
   * 启动心跳检测：周期性 ping，pong/消息刷新活跃时间
   * ping 超时未应答判定为半开死连（隧道静默断开不触发 close），强制断开触发重连
   */
  function startHeartbeat(conn: ServerConnection): void {
    stopHeartbeat(conn)
    if (config.listenHeartbeatInterval <= 0) return

    const intervalMs = config.listenHeartbeatInterval * 1000
    const timeoutMs = Math.max(config.listenHeartbeatTimeout * 1000, intervalMs * 2)
    conn.heartbeat = { lastActivityAt: Date.now(), lastPingAt: 0, awaitingPong: false }

    conn.heartbeatTimer = setInterval(() => {
      const ws = conn.ws
      if (!ws || ws.readyState !== WebSocket.OPEN) return

      const action = evaluateHeartbeat(conn.heartbeat, { intervalMs, timeoutMs, now: Date.now() })
      if (action === 'terminate') {
        const silentMs = Date.now() - conn.heartbeat.lastActivityAt
        logger.warn(
          `服务器 ${conn.serverName}: 连接静默 ${Math.round(silentMs / 1000)}s 且心跳无响应，判定半开死连，强制断开重连`,
        )
        ws.terminate()
      } else if (action === 'ping') {
        conn.heartbeat.awaitingPong = true
        conn.heartbeat.lastPingAt = Date.now()
        try {
          ws.ping()
        } catch {
          ws.terminate()
        }
      }
    }, intervalMs)
  }

  /** 连接到 Gotify WebSocket */
  async function connect(server: GotifyServer): Promise<void> {
    let conn = connections.get(server.name)
    if (!conn) {
      conn = {
        serverName: server.name,
        server,
        ws: null,
        reconnectTimer: null,
        reconnectDelay: 1000,
        appIdMap: new Map(),
        appTokenMap: new Map(),
        recentIds: new Set(),
        closing: false,
        heartbeatTimer: null,
        heartbeat: { lastActivityAt: 0, lastPingAt: 0, awaitingPong: false },
        connectTimer: null,
        reconcileTimer: null,
        processing: new Set(),
        sessionDelivered: new Set(),
        backfilling: false,
        lastUnknownRefreshAt: 0,
      }
      connections.set(server.name, conn)

      // 定时对账：独立于 WS 状态运行，REST 可达即可发现并补发漏推的消息
      if (config.listenReconcileInterval > 0) {
        conn.reconcileTimer = setInterval(() => {
          runBackfill(conn!, `定时对账(${config.listenReconcileInterval}分钟)`, true).catch((err) => {
            logger.error(`服务器 ${conn!.serverName}: 定时对账异常: ${(err as Error).message}`)
          })
        }, config.listenReconcileInterval * 60000)
      }
    }

    // 清理上一轮连接遗留的定时器
    stopHeartbeat(conn)
    if (conn.connectTimer) {
      clearTimeout(conn.connectTimer)
      conn.connectTimer = null
    }

    // 刷新应用映射
    const ok = await refreshAppIdMap(conn, server)
    if (!ok) {
      logger.warn(`服务器 ${server.name}: 应用映射获取失败，将在 ${conn.reconnectDelay}ms 后重试`)
      scheduleReconnect(server)
      return
    }
    // dispose 可能发生在上面的 await 期间，此时不再建立新连接
    if (conn.closing) return

    const wsUrl = buildWsUrl(server.url, server.clientToken!)
    logger.info(`服务器 ${server.name}: 正在连接 ${wsUrl.replace(/token=[^&]+/, 'token=***')}`)

    // 连接超时看门狗：隧道挂死时 CONNECTING 可能永不返回，超时强制终止触发重连
    const connectTimeoutMs = Math.min(Math.max(config.listenHeartbeatTimeout * 1000, 10000), 120000)

    try {
      const ws = new WebSocket(wsUrl)
      conn.ws = ws
      // 进入 CONNECTING 即通知，让控制台实时呈现「重连中/连接中」状态
      notifyStatusChange()

      conn.connectTimer = setTimeout(() => {
        if (conn!.ws === ws && ws.readyState === WebSocket.CONNECTING) {
          logger.warn(
            `服务器 ${conn!.serverName}: 连接超时（${Math.round(connectTimeoutMs / 1000)}s 未完成握手），强制断开重连`,
          )
          ws.terminate()
        }
      }, connectTimeoutMs)

      ws.on('open', () => {
        if (conn!.connectTimer) {
          clearTimeout(conn!.connectTimer)
          conn!.connectTimer = null
        }
        conn!.reconnectDelay = 1000
        logger.info(`服务器 ${conn!.serverName}: WebSocket 已连接`)
        startHeartbeat(conn!)
        notifyStatusChange()
        // 断线补偿：补发插件关闭/断连期间漏推的消息
        runBackfill(conn!, '连接建立').catch((err) => {
          logger.error(`服务器 ${conn!.serverName}: 连接建立对账异常: ${(err as Error).message}`)
        })
      })

      ws.on('message', (data) => {
        // 任何入站数据帧都证明链路存活（部分中间设备会吞掉 pong 控制帧）
        conn!.heartbeat.lastActivityAt = Date.now()
        conn!.heartbeat.awaitingPong = false
        handleMessage(conn!, data).catch((err) => {
          logger.error(`处理消息异常: ${(err as Error).message}`)
        })
      })

      ws.on('pong', () => {
        conn!.heartbeat.lastActivityAt = Date.now()
        conn!.heartbeat.awaitingPong = false
      })

      // 服务端主动 ping 也证明链路存活
      ws.on('ping', () => {
        conn!.heartbeat.lastActivityAt = Date.now()
      })

      ws.on('close', (code) => {
        logger.info(`服务器 ${conn!.serverName}: WebSocket 断开 (code=${code})`)
        if (conn!.connectTimer) {
          clearTimeout(conn!.connectTimer)
          conn!.connectTimer = null
        }
        stopHeartbeat(conn!)
        conn!.ws = null
        if (!conn!.closing) {
          // 重连排程内部已通知状态变化；dispose 场景由 disconnectAll 统一通知
          scheduleReconnect(server)
        }
      })

      ws.on('error', (error) => {
        logger.warn(`服务器 ${conn!.serverName}: WebSocket 错误 - ${error.message}`)
      })
    } catch (error) {
      logger.warn(
        `服务器 ${server.name}: WebSocket 连接失败 - ${(error as Error).message.replace(/token=[^&]+/, 'token=***')}`,
      )
      conn.ws = null
      if (conn.connectTimer) {
        clearTimeout(conn.connectTimer)
        conn.connectTimer = null
      }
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
      connect(server).catch((err) => {
        logger.error(`服务器 ${server.name}: 重连异常: ${(err as Error).message}`)
      })
    }, delay)
    notifyStatusChange()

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
      if (conn.connectTimer) {
        clearTimeout(conn.connectTimer)
        conn.connectTimer = null
      }
      stopHeartbeat(conn)
      if (conn.reconcileTimer) {
        clearInterval(conn.reconcileTimer)
        conn.reconcileTimer = null
      }
      if (conn.ws) {
        // CONNECTING 态 close() 会异步 emit error；先挂兜底监听、close 后再清理，
        // 否则清空监听器后 emit error 会成为未捕获异常，直接崩掉 Koishi 进程
        const ws = conn.ws
        conn.ws = null
        ws.on('error', () => {})
        ws.once('close', () => ws.removeAllListeners())
        ws.close()
      }
      logger.info(`服务器 ${name}: WebSocket 已断开`)
    }
    connections.clear()
    notifyStatusChange()
  }

  /** 读取所有监听服务器的实时连接状态（控制台展示用） */
  function getStatus(): ListenerStatus[] {
    return [...connections.values()].map((conn) => ({
      serverName: conn.serverName,
      connected: !!(conn.ws && conn.ws.readyState === WebSocket.OPEN),
      reconnecting: !!(conn.reconnectTimer || (conn.ws && conn.ws.readyState === WebSocket.CONNECTING)),
    }))
  }

  // 为每个配了 clientToken 的服务器建立连接（重名服务器只连第一个，防止连接互相覆盖泄漏）
  const seenServerNames = new Set<string>()
  for (const server of config.servers) {
    if (server.clientToken && server.clientToken.trim()) {
      if (seenServerNames.has(server.name)) {
        logger.warn(`服务器配置重名 "${server.name}"，跳过后续同名项`)
        continue
      }
      seenServerNames.add(server.name)
      connect(server).catch((err) => {
        logger.error(`服务器 ${server.name}: 建立连接异常: ${(err as Error).message}`)
      })
    }
  }

  // 插件销毁时关闭所有连接
  ctx.on('dispose', () => {
    logger.info('正在关闭所有 WebSocket 连接')
    disconnectAll()
  })

  return { getStatus }
}
