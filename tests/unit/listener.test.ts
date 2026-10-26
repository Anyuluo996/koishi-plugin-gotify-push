/**
 * listener.ts 编排层测试：mock WebSocket 模块，覆盖
 * - WS 实时消息与断线补偿并发到达同一条消息时只投递一次
 * - 补偿按「消息 × 频道」粒度补缺口，跳过新绑定的频道
 * - dispose 清理连接与定时器
 * - 心跳超时判定半开死连 → terminate → 重连
 */
import type { Config } from '../../src/config'
import { registerListener } from '../../src/listener'
import { makeConfig } from './_helpers'

jest.mock('ws', () => {
  const instances: any[] = []
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = FakeWebSocket.CONNECTING
    handlers: Record<string, Function[]> = {}
    ping = jest.fn()
    terminate = jest.fn()
    removeAllListeners = jest.fn()
    constructor(public url: string) {
      instances.push(this)
    }
    on(event: string, cb: Function) {
      ;(this.handlers[event] ||= []).push(cb)
      return this
    }
    once(event: string, cb: Function) {
      const wrapped = (...args: any[]) => {
        this.handlers[event] = (this.handlers[event] || []).filter((h) => h !== wrapped)
        cb(...args)
      }
      ;(this.handlers[event] ||= []).push(wrapped)
      return this
    }
    emit(event: string, ...args: any[]) {
      for (const cb of this.handlers[event] || []) cb(...args)
    }
    // 模拟真实 ws：CONNECTING 态 close() 会 emit error（无监听器时 EventEmitter 直接抛）
    close = jest.fn(() => {
      const wasConnecting = this.readyState === FakeWebSocket.CONNECTING
      this.readyState = FakeWebSocket.CLOSED
      if (wasConnecting) {
        const err = new Error('WebSocket was closed before the connection was established')
        if ((this.handlers.error || []).length === 0) throw err
        this.emit('error', err)
      }
      this.emit('close', 1006)
    })
  }
  return { __esModule: true, default: FakeWebSocket, __mockInstances: instances }
})

// eslint-disable-next-line @typescript-eslint/no-var-requires
const wsModule = require('ws')
const instances: any[] = wsModule.__mockInstances

function okJson(payload: any) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => payload, text: async () => '' }
}

function makeMsg(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    appid: 7,
    message: `消息内容 ${id}`,
    title: `标题 ${id}`,
    priority: 5,
    date: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  }
}

function makeListenerDb() {
  const tables: Record<string, any[]> = {
    gotify_listener: [],
    gotify_delivery: [],
    gotify_history: [],
  }
  const autoInc: Record<string, number> = {}
  return {
    tables,
    get: async (table: string, query: any) =>
      tables[table].filter((r) => Object.keys(query).every((k) => r[k] === query[k])),
    create: async (table: string, data: any) => {
      autoInc[table] = (autoInc[table] ?? 0) + 1
      const row = { id: autoInc[table], ...data }
      tables[table].push(row)
      return row
    },
    set: async (table: string, id: number, data: any) => {
      const idx = tables[table].findIndex((r) => r.id === id)
      if (idx >= 0) tables[table][idx] = { ...tables[table][idx], ...data }
    },
  }
}

function seedListener(db: any, overrides: Record<string, unknown> = {}) {
  const row = {
    id: db.tables.gotify_listener.length + 1,
    platform: 'onebot',
    selfId: 'bot-1',
    channelId: 'g-1',
    guildId: 'g-1',
    serverName: 'home',
    appName: '网盘推送',
    appid: 7,
    enabled: true,
    scope: 'group',
    createdAt: new Date(Date.now() - 3600_000),
    ...overrides,
  }
  db.tables.gotify_listener.push(row)
  return row
}

function listenerConfig(overrides: Partial<Config> = {}): Config {
  return makeConfig({
    servers: [{ name: 'home', url: 'http://gotify.local', defaultPriority: 5, clientToken: 'CT' }],
    listenHeartbeatInterval: 0,
    listenReconcileInterval: 0,
    ...overrides,
  })
}

const flushReal = () => new Promise<void>((resolve) => setImmediate(resolve))
const flushMicro = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

describe('registerListener 编排', () => {
  let originalFetch: typeof global.fetch
  let cloudMessages: any[]
  /** /application 返回的应用列表（测试可按需改写，如模拟面板改名） */
  let appList: any[]
  let fetchImpl: jest.Mock

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    instances.length = 0
    cloudMessages = []
    appList = [{ id: 7, name: '网盘推送', token: 'TOKEN_HOME' }]
    fetchImpl = jest.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/application')) return okJson(appList)
      if (u.includes('/message')) return okJson({ messages: cloudMessages })
      return okJson({})
    })
    global.fetch = fetchImpl as any
  })

  function setup(overrides: Partial<Config> = {}) {
    const db = makeListenerDb()
    const bot = { platform: 'onebot', selfId: 'bot-1', sendMessage: jest.fn(async () => {}) }
    const disposeCbs: Function[] = []
    const ctx: any = {
      database: db,
      bots: [bot],
      on: (event: string, cb: Function) => {
        if (event === 'dispose') disposeCbs.push(cb)
      },
    }
    registerListener(ctx, listenerConfig(overrides))
    return { ctx, db, bot, disposeCbs }
  }

  it('建立连接前先拉取应用映射并连接 WS', async () => {
    const { db, disposeCbs } = setup()
    await flushReal()

    expect(instances).toHaveLength(1)
    expect(instances[0].url).toBe('ws://gotify.local/stream?token=CT')
    expect(global.fetch).toHaveBeenCalledWith(
      'http://gotify.local/application',
      expect.objectContaining({ headers: { 'X-Gotify-Key': 'CT' } }),
    )
    expect(db.tables.gotify_listener).toHaveLength(0)

    disposeCbs.forEach((cb) => cb()) // 清理连接超时看门狗，避免泄漏定时器
  })

  it('WS 实时消息与补偿并发到达同一条消息时只投递一次', async () => {
    const msg = makeMsg(100)
    cloudMessages = [msg]
    const { db, bot } = setup()
    await flushReal()

    seedListener(db, { channelId: 'g-1' })
    const ws0 = instances[0]
    // open 触发补偿；补偿的 processMessage 尚在 fetch 期间，WS 同时送达同一条
    ws0.emit('open')
    ws0.emit('message', Buffer.from(JSON.stringify(msg)))
    await flushReal()
    await flushReal()

    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(db.tables.gotify_delivery).toHaveLength(1)
    expect(db.tables.gotify_history).toHaveLength(1)
    expect(db.tables.gotify_history[0]).toMatchObject({ msgId: 100, deliveredCount: 1 })

    // WS 重复投递同一条消息 → 内存去重跳过
    ws0.emit('message', Buffer.from(JSON.stringify(msg)))
    await flushReal()
    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('补偿按消息×频道粒度补缺口：已有投递记录的频道不重发，新绑定不补积压', async () => {
    cloudMessages = [makeMsg(200)]
    const { db, bot } = setup()
    await flushReal()

    seedListener(db, { channelId: 'g-old-1' })
    seedListener(db, { channelId: 'g-old-2' })
    seedListener(db, { channelId: 'g-new', createdAt: new Date(Date.now() + 3600_000) }) // 晚于消息
    db.tables.gotify_delivery.push({
      id: 1,
      msgId: 200,
      serverName: 'home',
      appName: '网盘推送',
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'g-old-1',
      deliveredAt: new Date(),
    })

    instances[0].emit('open')
    await flushReal()
    await flushReal()

    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(bot.sendMessage).toHaveBeenCalledWith('g-old-2', expect.anything())
    expect(db.tables.gotify_history[0]).toMatchObject({ msgId: 200, deliveredCount: 2 })
  })

  it('投递记录写库失败时内存兜底，避免下次对账重复补发', async () => {
    cloudMessages = [makeMsg(300)]
    const { db, bot, disposeCbs } = setup()
    await flushReal()

    seedListener(db, { channelId: 'g-1' })
    // 首次投递成功但投递记录写库失败
    const originalCreate = db.create
    db.create = async (table: string, data: any) => {
      if (table === 'gotify_delivery') throw new Error('SQLITE_BUSY')
      return originalCreate(table, data)
    }

    instances[0].emit('open')
    await flushReal()
    await flushReal()
    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(db.tables.gotify_delivery).toHaveLength(0)

    // 再来一轮补偿（模拟重连后重新对账）：sessionDelivered 兜底，不再重发
    db.create = originalCreate
    cloudMessages = [makeMsg(300)]
    instances[0].emit('close', 1006)
    await flushReal() // 触发重连退避（1s）
    await new Promise((r) => setTimeout(r, 1200))
    await flushReal()

    const ws1 = instances[1]
    expect(ws1).toBeDefined()
    ws1.emit('open')
    await flushReal()
    await flushReal()
    expect(bot.sendMessage).toHaveBeenCalledTimes(1)

    disposeCbs.forEach((cb) => cb()) // 清理残留定时器
  })

  it('补偿对首次加入的频道只补绑定之后的消息：绑定前的跳过，绑定后的补发', async () => {
    const now = Date.now()
    // 云端两条：一条早于绑定（2h 前），一条晚于绑定（30min 前）
    cloudMessages = [
      { ...makeMsg(501), date: new Date(now - 2 * 3600_000).toISOString() },
      { ...makeMsg(502), date: new Date(now - 30 * 60_000).toISOString() },
    ]
    const { db, bot, disposeCbs } = setup()
    await flushReal()

    // 频道 1h 前才首次绑定 → 只应收到 msg 502
    seedListener(db, { channelId: 'g-new', createdAt: new Date(now - 3600_000) })
    instances[0].emit('open')
    await flushReal()
    await flushReal()

    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(bot.sendMessage).toHaveBeenCalledWith('g-new', expect.anything())
    // 两条云端消息都留档历史（501 deliveredCount=0）
    expect(db.tables.gotify_history.map((r) => r.msgId).sort()).toEqual([501, 502])
    expect(db.tables.gotify_history.find((r) => r.msgId === 501).deliveredCount).toBe(0)

    disposeCbs.forEach((cb) => cb())
  })

  it('dispose 时连接仍处于 CONNECTING 也不会抛未捕获异常（P0 回归）', async () => {
    const { disposeCbs } = setup()
    await flushReal()

    const ws0 = instances[0]
    expect(ws0.readyState).toBe(0) // 未 open，仍在握手
    // CONNECTING 态 close() 会 emit error；disconnectAll 先挂了兜底监听，这里不应抛出
    expect(() => disposeCbs.forEach((cb) => cb())).not.toThrow()
    expect(ws0.close).toHaveBeenCalled()
  })

  it('应用映射获取失败时不建立 WS 连接（走退避重试）', async () => {
    fetchImpl.mockImplementation(async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: async () => ({}),
      text: async () => '',
    }))
    const { disposeCbs } = setup()
    await flushReal()

    expect(instances).toHaveLength(0)
    disposeCbs.forEach((cb) => cb())
  })

  it('按 appid 路由：Gotify 面板改名后绑定仍生效', async () => {
    appList = [{ id: 7, name: '改名后的应用', token: 'TOKEN_HOME' }]
    cloudMessages = [makeMsg(600)]
    const { db, bot, disposeCbs } = setup()
    await flushReal()

    // 绑定行存的是配置名，面板已改名 —— 按 appid 仍能命中
    seedListener(db, { appName: '网盘推送', appid: 7 })
    instances[0].emit('open')
    await flushReal()
    await flushReal()

    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(db.tables.gotify_history[0].appName).toBe('改名后的应用')
    disposeCbs.forEach((cb) => cb())
  })

  it('旧绑定（无 appid）自动回填 appid 并按 appid 路由', async () => {
    const db = makeListenerDb()
    const bot = { platform: 'onebot', selfId: 'bot-1', sendMessage: jest.fn(async () => {}) }
    const disposeCbs: Function[] = []
    const ctx: any = {
      database: db,
      bots: [bot],
      on: (event: string, cb: Function) => {
        if (event === 'dispose') disposeCbs.push(cb)
      },
    }
    // 先种入旧版本行：无 appid，应用名为插件配置名 qq-group
    db.tables.gotify_listener.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'g-1',
      guildId: 'g-1',
      serverName: 'home',
      appName: 'qq-group',
      appid: 0,
      enabled: true,
      scope: 'group',
      createdAt: new Date(Date.now() - 7200_000),
    })

    registerListener(ctx, listenerConfig())
    await flushReal()
    // connect 时 refreshAppIdMap → heal：qq-group(TOKEN_HOME) → appid 7
    expect(db.tables.gotify_listener[0].appid).toBe(7)

    cloudMessages = [makeMsg(601)]
    instances[0].emit('open')
    await flushReal()
    await flushReal()
    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    disposeCbs.forEach((cb) => cb())
  })

  it('未知 appid 的消息限频触发映射刷新（5 分钟最多一次）', async () => {
    const { disposeCbs } = setup()
    await flushReal()

    const appFetchCount = () =>
      fetchImpl.mock.calls.filter((c: any[]) => String(c[0]).includes('/application')).length
    const base = appFetchCount() // connect 时刷新过一次

    const ws0 = instances[0]
    ws0.emit('open')
    await flushReal()
    await flushReal()
    expect(appFetchCount()).toBe(base) // 连接建立对账不额外刷新

    ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(700, { appid: 999 }))))
    await flushReal()
    expect(appFetchCount()).toBe(base + 1)

    ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(701, { appid: 998 }))))
    await flushReal()
    expect(appFetchCount()).toBe(base + 1) // 限频窗口内不重复刷新
    disposeCbs.forEach((cb) => cb())
  })

  it('连续 5 次发送失败自动停用绑定并通知一次', async () => {
    const { db, bot, disposeCbs } = setup()
    await flushReal()
    seedListener(db, { channelId: 'g-dead' })
    bot.sendMessage = jest.fn(async () => {
      throw new Error('send failed')
    })
    const ws0 = instances[0]

    for (let i = 1; i <= 4; i++) {
      ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(800 + i))))
      await flushReal()
    }
    expect(db.tables.gotify_listener[0].enabled).toBe(true) // 4 次未达阈值

    ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(805))))
    await flushReal()
    await flushReal()
    expect(db.tables.gotify_listener[0].enabled).toBe(false) // 第 5 次自动停用

    // 停用后不再尝试投递（第 6 条消息无匹配绑定）；5 次投递 + 1 次停用通知
    ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(806))))
    await flushReal()
    expect(bot.sendMessage).toHaveBeenCalledTimes(6)
    const lastCall = (bot.sendMessage as jest.Mock).mock.calls.at(-1)
    expect(String(lastCall?.[1])).toContain('自动停用')
    disposeCbs.forEach((cb) => cb())
  })

  it('同一投递目标存在多条绑定时只投递一次（deliveryKey 去重）', async () => {
    cloudMessages = [makeMsg(610)]
    const { db, bot, disposeCbs } = setup()
    await flushReal()

    // 场景：改名后新旧两条绑定并存（一条按 appid 命中，一条按面板名兜底命中），目标频道相同
    seedListener(db, { id: 1, channelId: 'g-1', appName: 'new-name', appid: 7 })
    seedListener(db, { id: 2, channelId: 'g-1', appName: '网盘推送', appid: 0 }) // 旧数据路径

    instances[0].emit('open')
    await flushReal()
    await flushReal()

    expect(bot.sendMessage).toHaveBeenCalledTimes(1)
    expect(db.tables.gotify_history[0]).toMatchObject({ msgId: 610, deliveredCount: 1 })
    disposeCbs.forEach((cb) => cb())
  })

  it('WS 消息缺 appid 字段时直接忽略', async () => {
    const { db, bot, disposeCbs } = setup()
    await flushReal()
    const ws0 = instances[0]
    ws0.emit('open')
    await flushReal()

    ws0.emit('message', Buffer.from(JSON.stringify({ id: 900, title: 'no appid' })))
    await flushReal()

    expect(bot.sendMessage).not.toHaveBeenCalled()
    expect(db.tables.gotify_history).toHaveLength(0)
    disposeCbs.forEach((cb) => cb())
  })

  it('配置中重名服务器只建立一条连接', async () => {
    const db = makeListenerDb()
    const bot = { platform: 'onebot', selfId: 'bot-1', sendMessage: jest.fn(async () => {}) }
    const disposeCbs: Function[] = []
    const ctx: any = {
      database: db,
      bots: [bot],
      on: (event: string, cb: Function) => {
        if (event === 'dispose') disposeCbs.push(cb)
      },
    }
    const config = listenerConfig({
      servers: [
        { name: 'home', url: 'http://gotify.local', defaultPriority: 5, clientToken: 'CT' },
        { name: 'home', url: 'http://gotify2.local', defaultPriority: 5, clientToken: 'CT2' },
      ],
    })
    registerListener(ctx, config)
    await flushReal()

    expect(instances).toHaveLength(1)
    expect(instances[0].url).toContain('gotify.local')

    disposeCbs.forEach((cb) => cb()) // 清理连接超时看门狗
  })

  describe('dispose 与心跳（fake timers）', () => {
    afterEach(() => {
      jest.useRealTimers()
    })

    it('dispose 后断开连接、清理定时器、不再重连', async () => {
      jest.useFakeTimers()
      const { disposeCbs } = setup()
      await flushMicro()

      const ws0 = instances[0]
      ws0.emit('open')
      expect(instances).toHaveLength(1)

      disposeCbs.forEach((cb) => cb())
      expect(ws0.close).toHaveBeenCalled()

      jest.advanceTimersByTime(120_000)
      expect(instances).toHaveLength(1) // 无重连
    })

    it('心跳超时判定半开死连 → terminate → 自动重连', async () => {
      jest.useFakeTimers()
      setup({ listenHeartbeatInterval: 30, listenHeartbeatTimeout: 90 })
      await flushMicro()

      const ws0 = instances[0]
      ws0.emit('open')
      ws0.readyState = 1 // OPEN

      jest.advanceTimersByTime(30_000)
      expect(ws0.ping).toHaveBeenCalledTimes(1)

      jest.advanceTimersByTime(60_000) // 90s：未决 ping 60s < 90s 超时
      expect(ws0.terminate).not.toHaveBeenCalled()

      jest.advanceTimersByTime(60_000) // 150s：未决 ping 120s > 90s 超时
      expect(ws0.terminate).toHaveBeenCalledTimes(1)

      // terminate 后 close 事件 → 指数退避重连
      ws0.readyState = 3
      ws0.emit('close', 1006)
      jest.advanceTimersByTime(1000)
      await flushMicro()

      expect(instances).toHaveLength(2)
      expect(instances[1].url).toBe('ws://gotify.local/stream?token=CT')
    })

    it('收到消息即证明链路存活，清除未决 ping 状态', async () => {
      jest.useFakeTimers()
      setup({ listenHeartbeatInterval: 30, listenHeartbeatTimeout: 90 })
      await flushMicro()

      const ws0 = instances[0]
      ws0.emit('open')
      ws0.readyState = 1

      jest.advanceTimersByTime(30_000)
      expect(ws0.ping).toHaveBeenCalledTimes(1)

      // pong 控制帧被中间设备吞掉，但业务消息持续到达
      ws0.emit('message', Buffer.from(JSON.stringify(makeMsg(400))))

      jest.advanceTimersByTime(120_000)
      // 未决 ping 已被入站消息清除 → 按静默间隔重新 ping 而非 terminate
      expect(ws0.terminate).not.toHaveBeenCalled()
      expect(ws0.ping.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })
})
