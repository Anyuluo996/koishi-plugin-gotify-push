import { registerCommands } from '../../src/commands'
import { makeConfig, makeDb, makeSession, makeCtx, findCommand } from './_helpers'

/** 提取并执行命令的 action */
async function runCommand(ctx: any, name: string, args: any[] = [], options: any = {}) {
  const cmd = findCommand(ctx, name)
  if (!cmd || !cmd.action) {
    throw new Error(`Command ${name} not found or has no action`)
  }
  return await cmd.action({ session: args[0]?._session, options }, ...args.slice(1))
}

describe('registerCommands', () => {
  it('应注册 7 个命令（不含根命令 gotify）', () => {
    const config = makeConfig()
    const db = makeDb()
    const ctx = makeCtx({ db })

    registerCommands(ctx, config)

    const registered = ctx.command.mock.calls.map((c: any[]) => c[0])
    expect(registered).toContain('gotify开启推送 <serverName:string> <appName:string>')
    expect(registered).toContain('gotify关闭推送 <appName:string>')
    expect(registered).toContain('gotify删除推送 <appName:string>')
    expect(registered).toContain('gotify推送状态')
    expect(registered).toContain('gotify推送测试 [message:text]')
    expect(registered).toContain('gotify推送列表')
    expect(registered).toContain('gotify服务器列表')
    expect(registered).toContain('gotify')
  })

  it('各命令应设置正确的 authority 级别', () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const calls = ctx.command.mock.calls
    const findAuth = (name: string) => {
      const call = calls.find((c: any[]) => c[0] === name)
      return call?.[2]?.authority
    }

    expect(findAuth('gotify开启推送 <serverName:string> <appName:string>')).toBe(2)
    expect(findAuth('gotify关闭推送 <appName:string>')).toBe(2)
    expect(findAuth('gotify删除推送 <appName:string>')).toBe(3)
    expect(findAuth('gotify推送状态')).toBe(2)
    expect(findAuth('gotify推送测试 [message:text]')).toBe(2)
    expect(findAuth('gotify推送列表')).toBe(3)
    expect(findAuth('gotify服务器列表')).toBe(2)
  })
})

// ─── gotify开启推送 ────────────────────────────────────────────

describe('gotify开启推送', () => {
  it('成功创建新订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已开启')
    expect(result).toContain('服务器: home')
    expect(result).toContain('应用: qq-group')
    expect(result).toContain('范围: 群聊')
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      scope: 'group',
      enabled: true,
    })
  })

  it('私聊消息应标记 scope=private', async () => {
    const config = makeConfig()
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession({ guildId: undefined as any, channelId: 'private-1' })
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('范围: 私聊')
    expect(db.rows[0].scope).toBe('private')
  })

  it('同一对 server+app 已存在（已关闭）时应重新开启而非新增', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      enabled: false,
      scope: 'group',
      createdAt: new Date(),
    })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已重新开启')
    expect(result).toContain('服务器: home')
    expect(result).toContain('应用: qq-group')
    // 不应新增行，应原地 set
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({
      id: 1,
      serverName: 'home',
      appName: 'qq-group',
      enabled: true,
    })
  })

  it('同一对 server+app 已存在（已开启）时应提示无需重复绑定', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      enabled: true,
      scope: 'group',
      createdAt: new Date(),
    })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已绑定')
    expect(result).toContain('无需重复绑定')
    expect(db.rows).toHaveLength(1)
    expect(db.create).not.toHaveBeenCalled()
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, '', '')

    expect(result).toContain('用法: gotify开启推送')
  })

  it('服务器不存在时应给出可用列表', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'unknown', 'qq-group')

    expect(result).toContain('未找到服务器 "unknown"')
    expect(result).toContain('home, cloud')
  })

  it('应用不存在时应给出可用列表', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'unknown')

    expect(result).toContain('未找到应用 "unknown"')
  })

  it('应用不属于指定服务器时应提示', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    // alerts 属于 cloud，不属于 home
    const result = await cmd.action({ session, options: {} }, 'home', 'alerts')

    expect(result).toContain('不属于 "home"')
    expect(result).toContain('属于服务器 "cloud"')
  })

  it('defaultEnabled=false 时新订阅应为关闭状态', async () => {
    const config = makeConfig({ defaultEnabled: false })
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已创建（默认关闭）')
    expect(db.rows[0].enabled).toBe(false)
  })

  it('同一频道绑定不同 app 时应各自独立新增', async () => {
    const config = makeConfig()
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')

    await cmd.action({ session, options: {} }, 'home', 'qq-group')
    await cmd.action({ session, options: {} }, 'cloud', 'alerts')

    expect(db.rows).toHaveLength(2)
    expect(db.rows[0]).toMatchObject({ serverName: 'home', appName: 'qq-group', enabled: true })
    expect(db.rows[1]).toMatchObject({ serverName: 'cloud', appName: 'alerts', enabled: true })
  })
})

// ─── gotify关闭推送 ────────────────────────────────────────────

describe('gotify关闭推送', () => {
  it('传 all 时应关闭当前频道所有已开启的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已关闭当前频道全部')
    expect(result).toContain('2')
    expect(db.set).toHaveBeenCalledTimes(2)
    expect(db.rows.every((r) => !r.enabled)).toBe(true)
  })

  it('传精确 app 名时应只关闭匹配的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已关闭 alerts')
    expect(db.set).toHaveBeenCalledTimes(1)
    expect(db.rows[0].enabled).toBe(true)
    expect(db.rows[1].enabled).toBe(false)
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify关闭推送')
    expect(result).toContain('<应用名|all>')
  })

  it('app 名未绑定时应提示并列出已绑定应用', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('未绑定应用 "alerts"')
    expect(result).toContain('qq-group')
  })

  it('all 时若无已开启订阅应提示', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: false, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('没有已开启')
    expect(db.set).not.toHaveBeenCalled()
  })
})

// ─── gotify删除推送 ────────────────────────────────────────────

describe('gotify删除推送', () => {
  it('传 all 时应删除当前频道所有订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已删除当前频道全部')
    expect(result).toContain('2')
    expect(db.rows).toHaveLength(0)
  })

  it('传精确 app 名时应只删除匹配的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已删除 alerts')
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].appName).toBe('qq-group')
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify删除推送')
    expect(result).toContain('<应用名|all>')
  })

  it('app 名未绑定时应提示并列出已绑定应用', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('未绑定应用 "alerts"')
    expect(result).toContain('qq-group')
    expect(db.rows).toHaveLength(1)
  })
})

// ─── gotify推送状态 ────────────────────────────────────────────

describe('gotify推送状态', () => {
  it('应展示当前频道的所有订阅状态', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      enabled: true,
      scope: 'group',
      createdAt: new Date('2024-01-01T00:00:00Z'),
    })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送状态')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('已开启')
    expect(result).toContain('home')
    expect(result).toContain('qq-group')
    expect(result).toContain('群聊')
  })

  it('当引用的配置已删除时应有警告', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'deleted-server',
      appName: 'qq-group',
      enabled: true,
      scope: 'group',
      createdAt: new Date(),
    })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送状态')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('配置缺失')
    expect(result).toContain('未找到')
  })

  it('无订阅时应提示使用开启命令', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送状态')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('当前频道未配置推送')
    expect(result).toContain('gotify开启推送')
  })
})

// ─── gotify推送测试 ────────────────────────────────────────────

describe('gotify推送测试', () => {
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

  it('应使用默认测试消息', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    const result = await cmd.action({ session, options: {} }, undefined)

    expect(result).toContain('✅ home → qq-group')
    expect(fetchCalls).toHaveLength(1)
    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.title).toContain('[测试]')
    expect(body.message).toContain('Gotify 推送测试消息')
  })

  it('应使用自定义消息', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    await cmd.action({ session, options: {} }, '我的自定义测试')

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.message).toBe('我的自定义测试')
  })

  it('服务器缺失时应在结果中提示', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'missing', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('未在配置中找到')
  })

  it('应用缺失时应在结果中提示', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'missing', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('应用 "missing"')
  })

  it('无订阅时应提示', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('当前频道没有已开启的推送绑定')
  })

  it('推送失败时应显示 ❌', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Server Error',
      text: async () => 'error',
    }) as any

    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送测试 [message:text]')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('❌')
  })
})

// ─── gotify推送列表 ────────────────────────────────────────────

describe('gotify推送列表', () => {
  it('应列出所有订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'g1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'g2', serverName: 'cloud', appName: 'alerts', enabled: false, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送列表')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('共 2 条')
    expect(result).toContain('启用 1 条')
    expect(result).toContain('g1')
    expect(result).toContain('g2')
  })

  it('无订阅时应提示', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify推送列表')
    const result = await cmd.action({ session, options: {} })

    expect(result).toContain('暂无推送订阅')
  })
})

// ─── gotify服务器列表 ──────────────────────────────────────────

describe('gotify服务器列表', () => {
  it('应展示所有服务器及其应用', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify服务器列表')
    const result = await cmd.action({ options: {} })

    expect(result).toContain('home')
    expect(result).toContain('https://gotify.home.local')
    expect(result).toContain('qq-group')
    expect(result).toContain('cloud')
    expect(result).toContain('alerts')
  })

  it('应正确显示应用的优先级（应用 0 时使用服务器默认值）', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify服务器列表')
    const result = await cmd.action({ options: {} })

    // qq-group 优先级为 0，应该用 home 的 defaultPriority=5
    expect(result).toMatch(/📢 qq-group \(优先级: 5\)/)
    // alerts 优先级为 8，应该用 8
    expect(result).toMatch(/📢 alerts \(优先级: 8\)/)
  })

  it('无配置时应提示', async () => {
    const config = makeConfig({ servers: [], apps: [] })
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify服务器列表')
    const result = await cmd.action({ options: {} })

    expect(result).toContain('未配置任何 Gotify 服务器')
  })

  it('服务器无应用时应有提示', async () => {
    const config = makeConfig({
      servers: [{ name: 'lonely', url: 'https://lonely.com', defaultPriority: 5 }],
      apps: [],
    })
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify服务器列表')
    const result = await cmd.action({ options: {} })

    expect(result).toContain('(无应用)')
  })
})

// ─── 根命令 gotify ─────────────────────────────────────────────

describe('根命令 gotify', () => {
  it('应显示帮助信息', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify')
    const result = await cmd.action({ options: {} })

    expect(result).toContain('Gotify 推送管理')
    expect(result).toContain('gotify开启推送')
    expect(result).toContain('gotify关闭推送')
    expect(result).toContain('gotify推送状态')
  })
})
