import { registerListenerCommands } from '../../src/listener-commands'
import { makeConfig, makeDb, makeSession, makeCtx, findCommand } from './_helpers'

// 监听开启现在会拉取 /application 解析 appid，mock 掉网络
const originalFetch = global.fetch
const fetchMock = jest.fn(async (url: any) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: async () => [{ id: 7, name: 'qq-group', token: 'TOKEN_HOME' }],
  text: async () => '',
}))

beforeAll(() => {
  global.fetch = fetchMock as any
})

afterAll(() => {
  global.fetch = originalFetch
})

describe('gotify监听开启', () => {
  it('成功创建新监听绑定（含 appid 解析）', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已开启监听')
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
      appid: 7, // 按配置 token 解析出的 Gotify 应用 ID
    })
  })

  it('同一对 server+app 已存在（已关闭）时应重新开启而非新增', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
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
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已重新开启')
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({ id: 1, enabled: true })
  })

  it('重新开启时 appid 解析失败不降级已有 appid', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
    const db = makeDb()
    db.rows.push({
      id: 1,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      appid: 7, // 之前已回填
      enabled: false,
      scope: 'group',
      createdAt: new Date(),
    })
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    // /application 本次拉取失败
    fetchMock.mockImplementationOnce(async (): Promise<any> => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: async () => ({}),
      text: async () => '',
    }))

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已重新开启')
    expect(db.rows[0]).toMatchObject({ enabled: true, appid: 7 }) // 保留原 appid
  })

  it('同一对 server+app 已存在（已开启）时应提示无需重复绑定', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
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
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已绑定')
    expect(result).toContain('无需重复绑定')
    expect(db.create).not.toHaveBeenCalled()
  })

  it('同一频道绑定不同 app 时应各自独立新增', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
        { name: 'cloud', url: 'https://gotify.cloud.com', defaultPriority: 3, clientToken: 'CLIENT_CLOUD' },
      ],
    })
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')

    await cmd.action({ session, options: {} }, 'home', 'qq-group')
    await cmd.action({ session, options: {} }, 'cloud', 'alerts')

    expect(db.rows).toHaveLength(2)
    expect(db.rows[0]).toMatchObject({ serverName: 'home', appName: 'qq-group', enabled: true })
    expect(db.rows[1]).toMatchObject({ serverName: 'cloud', appName: 'alerts', enabled: true })
  })

  it('服务器未配置 Client Token 时应拒绝', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: '' },
      ],
    })
    const ctx = makeCtx({ db: makeDb() })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听开启 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('未配置 Client Token')
  })
})

// ─── gotify监听关闭 ────────────────────────────────────────────

describe('gotify监听关闭', () => {
  it('传 all 时应关闭当前频道所有已开启的监听', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听关闭 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已关闭当前频道全部')
    expect(result).toContain('2')
    expect(db.rows.every((r) => !r.enabled)).toBe(true)
  })

  it('传精确 app 名时应只关闭匹配的监听', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听关闭 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已关闭 alerts')
    expect(db.rows[0].enabled).toBe(true)
    expect(db.rows[1].enabled).toBe(false)
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听关闭 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify监听关闭')
    expect(result).toContain('<应用名|all>')
  })

  it('app 名未绑定时应提示并列出已绑定应用', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听关闭 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('未绑定应用 "alerts"')
    expect(result).toContain('qq-group')
  })
})

// ─── gotify监听删除 ────────────────────────────────────────────

describe('gotify监听删除', () => {
  it('传 all 时应删除当前频道所有监听', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听删除 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已删除当前频道全部')
    expect(db.rows).toHaveLength(0)
  })

  it('传精确 app 名时应只删除匹配的监听', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听删除 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已删除 alerts')
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].appName).toBe('qq-group')
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerListenerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify监听删除 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify监听删除')
    expect(result).toContain('<应用名|all>')
  })
})

describe('gotify历史', () => {
  function seedHistory(db: ReturnType<typeof makeDb>, count: number) {
    for (let i = 1; i <= count; i++) {
      db.rows.push({
        id: i,
        msgId: 1000 + i,
        serverName: 'home',
        appid: 42,
        appName: i === 1 ? '' : '网盘推送',
        title: `标题${i}`,
        message: `内容${i}，这是一条比较长的消息内容用于摘要测试`,
        extras: '',
        priority: 5,
        date: new Date(Date.now() - i * 60000).toISOString(),
        deliveredCount: i === 1 ? 0 : 2,
        createdAt: new Date(),
      })
    }
  }

  it('默认显示第一页历史，含应用名/标题/摘要/投递情况', async () => {
    const db = makeDb()
    seedHistory(db, 3)
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史 [page:number]')
    const result = await cmd.action({ session: makeSession(), options: {} }, undefined)

    expect(result).toContain('推送历史（第 1 页')
    expect(result).toContain('[网盘推送] 标题2')
    expect(result).toContain('已推送 2 个频道')
    expect(result).toContain('未推送(无绑定频道)')
    expect(result).toContain('未知应用(appid:42)')
  })

  it('无记录时提示等待推送', async () => {
    const ctx = makeCtx({ db: makeDb() })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史 [page:number]')
    const result = await cmd.action({ session: makeSession(), options: {} }, undefined)

    expect(result).toContain('暂无推送历史')
  })

  it('超出范围的页码提示已到最后一页', async () => {
    const db = makeDb()
    seedHistory(db, 2)
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史 [page:number]')
    const result = await cmd.action({ session: makeSession(), options: {} }, 5)

    expect(result).toContain('第 5 页不存在')
  })

  it('非法页码（NaN）回落到第 1 页', async () => {
    const db = makeDb()
    seedHistory(db, 2)
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史 [page:number]')
    const result = await cmd.action({ session: makeSession(), options: {} }, NaN)

    expect(result).toContain('第 1 页')
    expect(result).toContain('标题1')
  })

  it('查询失败时返回错误信息', async () => {
    const db = makeDb()
    db.get = jest.fn(async () => {
      throw new Error('db down')
    }) as any
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史 [page:number]')
    const result = await cmd.action({ session: makeSession(), options: {} }, 1)

    expect(result).toContain('查询历史记录失败')
    expect(result).toContain('db down')
  })
})

describe('gotify历史清理', () => {
  it('执行清理并汇报结果', async () => {
    const db = makeDb()
    const removeCalls: any[] = []
    db.remove = jest.fn(async (table: string, query: any) => {
      removeCalls.push({ table, query })
      return table === 'gotify_history' ? 4 : 6
    }) as any
    const ctx = makeCtx({ db })
    const config = makeConfig({ listenHistoryRetention: 7, listenBackfillWindow: 24 })
    registerListenerCommands(ctx, config)

    const cmd = findCommand(ctx, 'gotify历史清理')
    const result = await cmd.action({ session: makeSession(), options: {} })

    expect(result).toContain('清理完成')
    expect(result).toContain('保留窗口: 7 天')
    expect(result).toContain('清除推送历史: 4 条')
    expect(result).toContain('清除投递记录: 6 条')
    expect(removeCalls.map((c) => c.table)).toEqual(['gotify_history', 'gotify_delivery'])
  })

  it('清理异常时返回失败信息', async () => {
    const db = makeDb()
    db.remove = jest.fn(async () => {
      throw new Error('boom')
    }) as any
    const ctx = makeCtx({ db })
    registerListenerCommands(ctx, makeConfig())

    const cmd = findCommand(ctx, 'gotify历史清理')
    const result = await cmd.action({ session: makeSession(), options: {} })

    expect(result).toContain('清理失败')
    expect(result).toContain('boom')
  })
})
