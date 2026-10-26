import type { Context } from 'koishi'
import type { Config } from './config'
import type { GotifyWSMessage } from './listener-utils'

/**
 * 连接自愈与断线补偿的纯逻辑集合
 *
 * 被 listener.ts（心跳循环 / 云端对账）与测试共用，不持有任何连接或定时器状态。
 */

// ---------------------------------------------------------------------------
// 心跳判定
// ---------------------------------------------------------------------------

/** 一条 WS 连接的心跳状态 */
export interface HeartbeatState {
  /** 最近一次收到任何流量（message / ping / pong）的时间戳 ms */
  lastActivityAt: number
  /** 最近一次发出 ping 的时间戳 ms */
  lastPingAt: number
  /** 是否有 ping 尚未收到 pong */
  awaitingPong: boolean
}

/** 心跳 tick 的决策结果 */
export type HeartbeatAction = 'ping' | 'terminate' | 'idle'

/**
 * 心跳 tick 决策：
 * - 有 ping 未应答且超过 timeoutMs → terminate（判定半开死连，强制断开重连）
 * - 无未决 ping 且静默超过 intervalMs → ping（主动探测）
 * - 否则 idle
 */
export function evaluateHeartbeat(
  state: HeartbeatState,
  opts: { intervalMs: number; timeoutMs: number; now: number },
): HeartbeatAction {
  if (state.awaitingPong) {
    return opts.now - state.lastPingAt > opts.timeoutMs ? 'terminate' : 'idle'
  }
  return opts.now - state.lastActivityAt >= opts.intervalMs ? 'ping' : 'idle'
}

// ---------------------------------------------------------------------------
// 云端消息拉取结果解析与窗口过滤
// ---------------------------------------------------------------------------

/** 判断对象是否形如 Gotify 消息（用于过滤异常响应） */
function isGotifyMessage(value: unknown): value is GotifyWSMessage {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.id === 'number' && typeof v.appid === 'number'
}

/**
 * 解析 GET /message 响应体
 * Gotify 返回 `{ messages: [...] }`，兼容直接返回数组的历史版本
 */
export function parseMessageList(json: unknown): GotifyWSMessage[] {
  if (Array.isArray(json)) return json.filter(isGotifyMessage)
  if (json && typeof json === 'object') {
    const messages = (json as Record<string, unknown>).messages
    if (Array.isArray(messages)) return messages.filter(isGotifyMessage)
  }
  return []
}

/**
 * 从云端消息（默认新→旧排序）中筛出补偿窗口内的消息，并反转为时间正序（旧→新）
 * 日期无法解析或早于窗口的消息被跳过
 */
export function filterBackfillMessages(
  messages: GotifyWSMessage[],
  opts: { windowMs: number; now: number },
): GotifyWSMessage[] {
  const cutoff = opts.now - opts.windowMs
  const kept = messages.filter((m) => {
    const t = Date.parse(m.date)
    return Number.isFinite(t) && t >= cutoff
  })
  kept.reverse()
  return kept
}

// ---------------------------------------------------------------------------
// 投递缺口计算
// ---------------------------------------------------------------------------

/** 生成投递目标的唯一键（platform/selfId/channelId 定位一个会话通道） */
export function deliveryKey(platform: string, selfId: string, channelId: string): string {
  return `${platform}/${selfId}/${channelId}`
}

/** 从监听绑定中筛出尚未投递过该消息的目标（云端有、本地无 → 缺失需补发） */
export function computeMissingListeners<T extends { platform: string; selfId: string; channelId: string }>(
  listeners: T[],
  deliveredKeys: Set<string>,
): T[] {
  return listeners.filter((l) => !deliveredKeys.has(deliveryKey(l.platform, l.selfId, l.channelId)))
}

/**
 * 过滤掉在消息产生之后才创建的监听绑定
 * 新绑定的频道只接收绑定之后的推送，避免初次绑定被补偿窗口内的积压消息轰炸；
 * 容忍 skewMs 的时钟偏差，消息时间无法解析时不做过滤
 */
export function filterListenersByCreation<T extends { createdAt?: Date | string | number }>(
  listeners: T[],
  msgDate: string,
  skewMs = 60000,
): T[] {
  const msgTime = Date.parse(msgDate)
  if (!Number.isFinite(msgTime)) return listeners
  return listeners.filter((l) => {
    if (l.createdAt == null) return true
    const created = new Date(l.createdAt).getTime()
    if (!Number.isFinite(created)) return true
    return created <= msgTime + skewMs
  })
}

// ---------------------------------------------------------------------------
// 历史记录清理
// ---------------------------------------------------------------------------

/**
 * 清理过期的推送历史与投递记录
 * 实际保留时长取 max(保留天数, 补偿窗口)，避免清理掉对账仍需要的投递记录
 */
export async function cleanupHistoryTables(
  db: Context['database'],
  config: Config,
): Promise<{ history: number; delivery: number }> {
  const days = Math.max(config.listenHistoryRetention, Math.ceil(config.listenBackfillWindow / 24))
  const cutoff = new Date(Date.now() - days * 86400000)
  const history = await db.remove('gotify_history', { createdAt: { $lt: cutoff } })
  const delivery = await db.remove('gotify_delivery', { deliveredAt: { $lt: cutoff } })
  return {
    history: typeof history === 'number' ? history : 0,
    delivery: typeof delivery === 'number' ? delivery : 0,
  }
}
