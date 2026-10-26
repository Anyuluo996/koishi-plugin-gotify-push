import {
  cleanupHistoryTables,
  computeMissingListeners,
  deliveryKey,
  evaluateHeartbeat,
  filterBackfillMessages,
  filterListenersByCreation,
  parseMessageList,
} from '../../src/recovery'
import { fetchApplications, fetchRecentMessages, fetchRecentMessagesPaged } from '../../src/gotify'
import type { GotifyWSMessage } from '../../src/listener-utils'
import { makeConfig } from './_helpers'

function makeMsg(overrides: Partial<GotifyWSMessage> = {}): GotifyWSMessage {
  return {
    id: 1,
    appid: 10,
    message: 'hello',
    title: '标题',
    priority: 5,
    date: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

describe('evaluateHeartbeat', () => {
  const base = { intervalMs: 30_000, timeoutMs: 90_000, now: 100_000 }

  it('静默超过间隔且无未决 ping 时应发送 ping', () => {
    const state = { lastActivityAt: 100_000 - 31_000, lastPingAt: 0, awaitingPong: false }
    expect(evaluateHeartbeat(state, base)).toBe('ping')
  })

  it('静默未超过间隔时保持 idle', () => {
    const state = { lastActivityAt: 100_000 - 10_000, lastPingAt: 0, awaitingPong: false }
    expect(evaluateHeartbeat(state, base)).toBe('idle')
  })

  it('恰好到达间隔时也应发送 ping', () => {
    const state = { lastActivityAt: 100_000 - 30_000, lastPingAt: 0, awaitingPong: false }
    expect(evaluateHeartbeat(state, base)).toBe('ping')
  })

  it('有未决 ping 且未超时应保持 idle（不重复发 ping）', () => {
    const state = { lastActivityAt: 100_000 - 200_000, lastPingAt: 100_000 - 60_000, awaitingPong: true }
    expect(evaluateHeartbeat(state, base)).toBe('idle')
  })

  it('有未决 ping 且超过超时应判定死连 terminate', () => {
    const state = { lastActivityAt: 100_000 - 200_000, lastPingAt: 100_000 - 91_000, awaitingPong: true }
    expect(evaluateHeartbeat(state, base)).toBe('terminate')
  })

  it('未决 ping 超过超时阈值 1ms 即判定 terminate', () => {
    const state = { lastActivityAt: 0, lastPingAt: 100_000 - 90_001, awaitingPong: true }
    expect(evaluateHeartbeat(state, base)).toBe('terminate')
  })
})

describe('parseMessageList', () => {
  it('解析 Gotify 的 { messages: [] } 结构', () => {
    const json = { messages: [makeMsg({ id: 1 }), makeMsg({ id: 2 })], paging: { limit: 50 } }
    const result = parseMessageList(json)
    expect(result).toHaveLength(2)
    expect(result[0].id).toBe(1)
  })

  it('兼容直接返回数组的结构', () => {
    const result = parseMessageList([makeMsg({ id: 5 })])
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe(5)
  })

  it('过滤掉缺 id/appid 的异常条目', () => {
    const result = parseMessageList({ messages: [makeMsg(), { id: 9 }, 'junk', null] })
    expect(result).toHaveLength(1)
  })

  it('对空对象/字符串等非法输入返回空数组', () => {
    expect(parseMessageList({})).toEqual([])
    expect(parseMessageList('str')).toEqual([])
    expect(parseMessageList(null)).toEqual([])
  })
})

describe('filterBackfillMessages', () => {
  const now = Date.parse('2026-10-26T12:00:00Z')
  const windowMs = 24 * 3600 * 1000

  function at(hoursAgo: number): string {
    return new Date(now - hoursAgo * 3600_000).toISOString()
  }

  it('保留窗口内消息并反转为时间正序（旧→新）', () => {
    // 输入模拟 Gotify 返回顺序：新→旧
    const messages = [
      makeMsg({ id: 30, date: at(1) }),
      makeMsg({ id: 29, date: at(10) }),
      makeMsg({ id: 28, date: at(23) }),
    ]
    const result = filterBackfillMessages(messages, { windowMs, now })
    expect(result.map((m) => m.id)).toEqual([28, 29, 30])
  })

  it('丢弃窗口外的旧消息与日期非法的消息', () => {
    const messages = [
      makeMsg({ id: 30, date: at(1) }),
      makeMsg({ id: 20, date: at(25) }), // 超出 24h 窗口
      makeMsg({ id: 21, date: 'not-a-date' }),
    ]
    const result = filterBackfillMessages(messages, { windowMs, now })
    expect(result.map((m) => m.id)).toEqual([30])
  })

  it('不修改原始数组', () => {
    const messages = [makeMsg({ id: 2, date: at(1) }), makeMsg({ id: 1, date: at(2) })]
    const copy = [...messages]
    filterBackfillMessages(messages, { windowMs, now })
    expect(messages.map((m) => m.id)).toEqual(copy.map((m) => m.id))
  })
})

describe('deliveryKey / computeMissingListeners', () => {
  const listeners = [
    { platform: 'onebot', selfId: 'bot-1', channelId: 'g-1' },
    { platform: 'onebot', selfId: 'bot-1', channelId: 'g-2' },
    { platform: 'telegram', selfId: 'bot-2', channelId: 'g-1' },
  ]

  it('deliveryKey 唯一标识一个频道目标', () => {
    expect(deliveryKey('onebot', 'bot-1', 'g-1')).toBe('onebot/bot-1/g-1')
    expect(deliveryKey('onebot', 'bot-1', 'g-1')).not.toBe(deliveryKey('onebot', 'bot-1', 'g-2'))
  })

  it('一个推送对应多个群：仅缺失的频道被保留', () => {
    const delivered = new Set([deliveryKey('onebot', 'bot-1', 'g-1')])
    const missing = computeMissingListeners(listeners, delivered)
    expect(missing).toHaveLength(2)
    expect(missing.map((l) => l.channelId).sort()).toEqual(['g-1', 'g-2'])
  })

  it('全部已投递时返回空数组', () => {
    const delivered = new Set(listeners.map((l) => deliveryKey(l.platform, l.selfId, l.channelId)))
    expect(computeMissingListeners(listeners, delivered)).toEqual([])
  })

  it('无投递记录时返回全部监听器', () => {
    expect(computeMissingListeners(listeners, new Set())).toEqual(listeners)
  })
})

describe('filterListenersByCreation', () => {
  const msgDate = '2026-10-26T12:00:00Z'

  it('保留绑定早于消息的监听器，过滤绑定晚于消息的（含时钟偏差容忍）', () => {
    const listeners = [
      { platform: 'onebot', selfId: 'b', channelId: 'old', createdAt: new Date('2026-10-20T00:00:00Z') }, // 早于消息
      { platform: 'onebot', selfId: 'b', channelId: 'new', createdAt: new Date('2026-10-26T12:30:00Z') }, // 晚于消息 30 分钟
      { platform: 'onebot', selfId: 'b', channelId: 'skew', createdAt: new Date('2026-10-26T12:00:30Z') }, // 晚 30s，在 60s 容差内
    ]
    const kept = filterListenersByCreation(listeners, msgDate)
    expect(kept.map((l) => l.channelId)).toEqual(['old', 'skew'])
  })

  it('消息时间无法解析时不过滤', () => {
    const listeners = [{ platform: 'a', selfId: 'b', channelId: 'c', createdAt: new Date('2099-01-01T00:00:00Z') }]
    expect(filterListenersByCreation(listeners, 'not-a-date')).toEqual(listeners)
  })

  it('缺失 createdAt 的监听器视为旧绑定保留', () => {
    const listeners = [{ platform: 'a', selfId: 'b', channelId: 'c', createdAt: undefined }]
    expect(filterListenersByCreation(listeners, msgDate)).toEqual(listeners)
  })
})

describe('cleanupHistoryTables', () => {
  it('保留时长取 max(保留天数, 补偿窗口)，并删除过期行', async () => {
    const remove = jest.fn(async (_table: string, _query: any) => 3)
    const db = { remove } as any
    // 保留 7 天，补偿窗口 48h → 取 7 天
    const config = makeConfig({ listenHistoryRetention: 7, listenBackfillWindow: 48 })
    const result = await cleanupHistoryTables(db, config)

    expect(remove).toHaveBeenCalledTimes(2)
    const [call1, call2] = remove.mock.calls
    expect(call1?.[0]).toBe('gotify_history')
    expect(call2?.[0]).toBe('gotify_delivery')
    const cutoff1 = (call1?.[1]?.createdAt as any)?.$lt as Date
    const cutoff2 = (call2?.[1]?.deliveredAt as any)?.$lt as Date
    expect(cutoff1).toBeInstanceOf(Date)
    expect(cutoff2).toBeInstanceOf(Date)
    const days = (d: Date) => (Date.now() - d.getTime()) / 86400000
    expect(days(cutoff1)).toBeCloseTo(7, 0)
    expect(days(cutoff2)).toBeCloseTo(7, 0)
    expect(result).toEqual({ history: 3, delivery: 3 })
  })

  it('补偿窗口大于保留天数时按窗口延长保留', async () => {
    const remove = jest.fn(async (_table: string, _query: any) => 0)
    const db = { remove } as any
    const config = makeConfig({ listenHistoryRetention: 2, listenBackfillWindow: 72 }) // 72h = 3天 > 2天
    await cleanupHistoryTables(db, config)
    const cutoff = ((remove.mock.calls[0]?.[1] as any)?.createdAt as any).$lt as Date
    const days = (Date.now() - cutoff.getTime()) / 86400000
    expect(days).toBeCloseTo(3, 0)
  })

  it('remove 未返回计数时按 0 处理', async () => {
    const remove = jest.fn(async (_table: string, _query: any) => undefined)
    const db = { remove } as any
    const result = await cleanupHistoryTables(db, makeConfig())
    expect(result).toEqual({ history: 0, delivery: 0 })
  })
})

describe('fetchRecentMessages', () => {
  let originalFetch: typeof global.fetch
  let fetchCalls: any[]

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    fetchCalls = []
  })

  function mockFetch(payload: unknown, ok = true) {
    global.fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
      fetchCalls.push({ url, init })
      return {
        ok,
        status: ok ? 200 : 401,
        statusText: ok ? 'OK' : 'Unauthorized',
        json: async () => payload,
        text: async () => '',
      }
    }) as any
  }

  it('携带 Client Token 请求 /message 并解析 messages', async () => {
    mockFetch({ messages: [makeMsg({ id: 7 })], paging: { limit: 50 } })

    const result = await fetchRecentMessages('https://gotify.example.com', 'CLIENT_KEY', 50)

    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0].url).toBe('https://gotify.example.com/message?limit=50')
    expect(fetchCalls[0].init.headers['X-Gotify-Key']).toBe('CLIENT_KEY')
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe(7)
  })

  it('服务器地址末尾斜杠应被规范化', async () => {
    mockFetch({ messages: [] })
    await fetchRecentMessages('https://gotify.example.com/', 'K', 10)
    expect(fetchCalls[0].url).toBe('https://gotify.example.com/message?limit=10')
  })

  it('HTTP 错误返回 null（与空列表区分）', async () => {
    mockFetch({ messages: [makeMsg()] }, false)
    const result = await fetchRecentMessages('https://gotify.example.com', 'BAD', 10)
    expect(result).toBeNull()
  })

  it('网络异常返回 null 不抛出', async () => {
    global.fetch = jest.fn().mockImplementation(async () => {
      throw new Error('network down')
    }) as any
    const result = await fetchRecentMessages('https://gotify.example.com', 'K', 10)
    expect(result).toBeNull()
  })
})

describe('fetchRecentMessagesPaged', () => {
  let originalFetch: typeof global.fetch
  let fetchCalls: any[]

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    fetchCalls = []
  })

  function mockPages(pages: any[][], failAfter?: number) {
    global.fetch = jest.fn().mockImplementation(async (url: string) => {
      fetchCalls.push(String(url))
      const idx = fetchCalls.length - 1
      if (failAfter !== undefined && idx >= failAfter) {
        return { ok: false, status: 500, statusText: 'ERR', json: async () => ({}), text: async () => '' }
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ messages: pages[idx] ?? [] }),
        text: async () => '',
      }
    }) as any
  }

  it('窗口未覆盖满一页时用 since 游标继续翻页', async () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const at = (h: number) => new Date(now - h * 3600_000).toISOString()
    // 每页 2 条；第 1 页最新两条，第 2 页再两条（覆盖 3h 窗口）
    mockPages([
      [makeMsg({ id: 40, date: at(1) }), makeMsg({ id: 39, date: at(2) })],
      [makeMsg({ id: 38, date: at(2.5) }), makeMsg({ id: 10, date: at(30) })],
    ])

    const result = await fetchRecentMessagesPaged('https://gotify.example.com', 'K', {
      limit: 2,
      windowMs: 3 * 3600_000,
      now,
    })

    expect(fetchCalls).toEqual([
      'https://gotify.example.com/message?limit=2',
      'https://gotify.example.com/message?limit=2&since=39',
    ])
    expect(result?.map((m) => m.id)).toEqual([40, 39, 38, 10])
  })

  it('首页最旧一条已在窗口外时不再翻页', async () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const at = (h: number) => new Date(now - h * 3600_000).toISOString()
    mockPages([[makeMsg({ id: 40, date: at(1) }), makeMsg({ id: 5, date: at(50) })]])

    const result = await fetchRecentMessagesPaged('https://gotify.example.com', 'K', {
      limit: 2,
      windowMs: 3 * 3600_000,
      now,
    })

    expect(fetchCalls).toHaveLength(1)
    expect(result?.map((m) => m.id)).toEqual([40, 5])
  })

  it('任一页失败返回 null', async () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const at = (h: number) => new Date(now - h * 3600_000).toISOString()
    mockPages([[makeMsg({ id: 40, date: at(1) }), makeMsg({ id: 39, date: at(2) })]], 1)

    const result = await fetchRecentMessagesPaged('https://gotify.example.com', 'K', {
      limit: 2,
      windowMs: 3 * 3600_000,
      now,
    })
    expect(result).toBeNull()
  })

  it('达到 maxTotal 硬上限时停止翻页并截断到上限', async () => {
    const now = Date.parse('2026-10-26T12:00:00Z')
    const at = (h: number) => new Date(now - h * 3600_000).toISOString()
    // 每页 2 条且都在窗口内，maxTotal=3 → 两页后停止，截掉最旧一条
    mockPages([
      [makeMsg({ id: 40, date: at(1) }), makeMsg({ id: 39, date: at(1.1) })],
      [makeMsg({ id: 38, date: at(1.2) }), makeMsg({ id: 37, date: at(1.3) })],
    ])

    const result = await fetchRecentMessagesPaged('https://gotify.example.com', 'K', {
      limit: 2,
      windowMs: 3 * 3600_000,
      now,
      maxTotal: 3,
    })
    expect(fetchCalls).toHaveLength(2)
    expect(result?.map((m) => m.id)).toEqual([40, 39, 38])
  })
})

describe('fetchApplications', () => {
  let originalFetch: typeof global.fetch

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  function mockJson(payload: unknown, ok = true) {
    global.fetch = jest.fn().mockImplementation(async () => ({
      ok,
      status: ok ? 200 : 503,
      statusText: ok ? 'OK' : 'Service Unavailable',
      json: async () => payload,
      text: async () => '',
    })) as any
  }

  it('正常返回应用数组', async () => {
    mockJson([{ id: 1, name: 'a', token: 't' }])
    const apps = await fetchApplications('https://gotify.example.com', 'K')
    expect(apps).toHaveLength(1)
  })

  it('200 但返回非数组（反代插页/鉴权门户）时返回 null 而非抛错', async () => {
    for (const payload of [{ messages: [] }, 'unauthorized', null, 42]) {
      mockJson(payload)
      const apps = await fetchApplications('https://gotify.example.com', 'K')
      expect(apps).toBeNull()
    }
  })

  it('HTTP 错误返回 null', async () => {
    mockJson([], false)
    const apps = await fetchApplications('https://gotify.example.com', 'BAD')
    expect(apps).toBeNull()
  })
})
