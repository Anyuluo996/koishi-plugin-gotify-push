import { registerMiddleware } from '../../src/middleware'
import { makeConfig, makeDb, makeSession, makeCtx } from './_helpers'

/** 获取注册的中间件函数 */
function getMiddleware(ctx: any) {
  const calls = ctx.middleware.mock.calls
  if (calls.length === 0) throw new Error('No middleware registered')
  return calls[0][0] as (session: any, next: any) => Promise<any>
}

describe('registerMiddleware', () => {
  it('应注册一个中间件', () => {
    const ctx = makeCtx({ db: makeDb() })
    registerMiddleware(ctx, makeConfig())
    expect(ctx.middleware).toHaveBeenCalledTimes(1)
  })
})

// ─── forwardMessage 流程 ──────────────────────────────────────

describe('消息转发', () => {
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
    global.fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
      fetchCalls.push({ url, init })
      return { ok: true, text: async () => 'ok' }
    }) as any
  })

  // 给异步转发足够时间完成
  async function flush(ms = 50) {
    await new Promise((r) => setTimeout(r, ms))
  }

  it('机器人自身消息应被过滤', async () => {
    const config = makeConfig({ filterBots: true })
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ selfId: 'bot-1', userId: 'bot-1' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(next).toHaveBeenCalled()
    expect(fetchCalls).toHaveLength(0) // 没推送
  })

  it('filterBots=false 时机器人消息也会推送', async () => {
    const config = makeConfig({ filterBots: false })
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ selfId: 'bot-1', userId: 'bot-1', content: 'bot says hi' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(1)
  })

  it('无订阅时不应推送', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(0)
  })

  it('订阅禁用时不应推送', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: false, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(0)
  })

  it('应推送到正确的 Gotify 服务器', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello world' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0].url).toBe('https://gotify.home.local/message?token=TOKEN_HOME')
  })

  it('推送内容应使用配置的格式模板', async () => {
    const config = makeConfig({
      pushMessageFormat: '[{scope}] {username}: {content}',
    })
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: '测试消息', author: { name: '张三', nick: '张三' } as any })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.message).toContain('[群聊]')
    expect(body.message).toContain('张三')
    expect(body.message).toContain('测试消息')
  })

  it('多条订阅时应推送到所有目标', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(2)
    const urls = fetchCalls.map((c) => c.url)
    expect(urls).toContain('https://gotify.home.local/message?token=TOKEN_HOME')
    expect(urls).toContain('https://gotify.cloud.com/message?token=TOKEN_CLOUD')
  })

  it('引用的配置已删除时应跳过', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'deleted', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(0)
  })

  it('应截断过长内容', async () => {
    const config = makeConfig({ maxMessageLength: 50 })
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const longMessage = 'a'.repeat(200)
    const session = makeSession({ content: longMessage })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.message).toContain('...(已截断)')
  })

  it('私聊消息应标记为私聊 scope', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'p1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'private', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ channelId: 'p1', guildId: undefined as any, content: 'hi' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.title).toContain('[私聊]')
  })

  it('数据库错误时不应崩溃', async () => {
    const config = makeConfig()
    const db = {
      get: jest.fn().mockRejectedValue(new Error('DB error')),
      set: jest.fn(),
      create: jest.fn(),
      remove: jest.fn(),
      rows: [],
    }
    const ctx = makeCtx({ db: db as any })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    // 不应抛出
    await expect(mw(session, next)).resolves.not.toThrow()
    await flush()
    expect(next).toHaveBeenCalled()
  })

  it('next() 应始终被调用（不阻塞主流程）', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: 'Hello' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    expect(next).toHaveBeenCalled()
  })

  it('应使用 username 字段（当 author 不可用时）', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({
      content: 'hi',
      author: undefined as any,
      username: 'fallback_user',
    } as any)
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.message).toContain('fallback_user')
  })

  it('应使用 userId 作为最后的 username 兜底', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({
      content: 'hi',
      author: undefined as any,
      username: undefined,
    } as any)
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.message).toContain('user-1')
  })

  it('应使用 channelId 作为最后的 channelName 兜底', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'unknown-channel', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ channelId: 'unknown-channel' as any, content: 'hi' })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.title).toContain('unknown-channel')
  })

  it('content 为 undefined 且 plainContent 为空时不应推送', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerMiddleware(ctx, config)

    const mw = getMiddleware(ctx)
    const session = makeSession({ content: undefined as any })
    const next = jest.fn().mockResolvedValue(undefined)

    await mw(session, next)
    await flush()

    expect(fetchCalls).toHaveLength(0)
  })
})
