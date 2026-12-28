import {
  buildConsoleData,
  deleteBinding,
  fetchGroups,
  maskToken,
  registerConsole,
  saveBinding,
  toggleBinding,
} from '../../src/console'
import { makeConfig, makeCtx } from './_helpers'

// 监听绑定保存时会拉取 /application 解析 appid，mock 掉网络
const originalFetch = global.fetch
beforeAll(() => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => [{ id: 7, name: 'qq-group', token: 'TOKEN_HOME' }],
    text: async () => '',
  })) as any
})
afterAll(() => {
  global.fetch = originalFetch
})

/** 分表版数据库 mock（gotify_subscription / gotify_listener 需要按表隔离） */
function makeConsoleDb() {
  let autoInc = 1
  const tables: Record<string, any[]> = {}
  const rowsOf = (table: string) => (tables[table] ??= [])
  const match = (row: any, query: any) => Object.keys(query).every((k) => row[k] === query[k])

  return {
    rowsOf,
    allRows: () => Object.values(tables).flat(),
    get: jest.fn(async (table: string, query: any) => rowsOf(table).filter((r) => match(r, query))),
    set: jest.fn(async (table: string, id: number, data: any) => {
      const row = rowsOf(table).find((r) => r.id === id)
      if (row) Object.assign(row, data)
    }),
    remove: jest.fn(async (table: string, query: any) => {
      const list = rowsOf(table)
      for (let i = list.length - 1; i >= 0; i--) {
        if (match(list[i], query)) list.splice(i, 1)
      }
    }),
    create: jest.fn(async (table: string, data: any) => {
      const row = { id: autoInc++, ...data }
      rowsOf(table).push(row)
      return row
    }),
  }
}
type ConsoleDb = ReturnType<typeof makeConsoleDb>

/** 构造带 console 服务的 ctx（数据库 + bots + console RPC 捕获） */
function makeConsoleCtx(opts: { db: ConsoleDb; bots?: any[] }) {
  const listeners: Record<string, Function> = {}
  const entryCalls: any[] = []
  const provider = { refresh: jest.fn(async () => {}) }
  const ctx = makeCtx({ db: opts.db as any })
  ctx.bots = opts.bots ?? []
  ctx.console = {
    addEntry: jest.fn((...args: any[]) => entryCalls.push(args)),
    addListener: jest.fn((name: string, cb: Function) => {
      listeners[name] = cb
    }),
    services: { 'gotify-push': provider },
  }
  ctx.inject = jest.fn((_deps: any, cb?: Function) => {
    if (typeof cb === 'function') cb(ctx)
  })
  return { ctx, listeners, entryCalls, provider }
}

/** 监听器状态 mock（默认两台服务器均未连接） */
const makeListener = (statuses: Array<{ serverName: string; connected?: boolean; reconnecting?: boolean }> = []) => ({
  getStatus: () => statuses.map((s) => ({ connected: false, reconnecting: false, ...s })),
})

describe('maskToken', () => {
  it('长 token 保留前 4 位，短 token 保留前 2 位', () => {
    expect(maskToken('AbCdEfGhIjKl')).toBe('AbCd****')
    expect(maskToken('AbC')).toBe('Ab****')
  })

  it('空 token 返回占位符', () => {
    expect(maskToken('')).toBe('(空)')
  })
})

describe('buildConsoleData', () => {
  it('汇总服务器/应用/绑定，Token 打码且配置缺失被标记', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
        { name: 'cloud', url: 'https://gotify.cloud.com', defaultPriority: 3 },
      ],
      apps: [
        { name: 'qq-group', server: 'home', token: 'LONG_TOKEN_12345678', priority: 0 },
        { name: 'alerts', server: 'cloud', token: 'TOKEN_CLOUD', priority: 8 },
        { name: 'lost', server: 'nowhere', token: 'X', priority: 1 },
      ],
    })
    const db = makeConsoleDb()
    db.rowsOf('gotify_subscription').push(
      {
        id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'g1', guildId: 'g1',
        serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date('2026-01-01'),
      },
      {
        id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'g2', guildId: 'g2',
        serverName: 'ghost-server', appName: 'missing-app', enabled: false, scope: 'group', createdAt: new Date('2026-01-02'),
      },
    )
    const ctx = makeCtx({ db: db as any })
    ctx.bots = [{ platform: 'onebot', selfId: 'bot-1', status: 'online' }]

    const data = await buildConsoleData(ctx, config, makeListener([
      { serverName: 'home', connected: true },
    ]))

    // 服务器：home 连接中，cloud 未配置 token → 无监听
    expect(data.servers).toHaveLength(2)
    const home = data.servers.find((s) => s.name === 'home')!
    expect(home).toMatchObject({ connected: true, reconnecting: false, hasClientToken: true })
    const cloud = data.servers.find((s) => s.name === 'cloud')!
    expect(cloud).toMatchObject({ connected: false, hasClientToken: false })

    // 应用：token 打码，缺失服务器的应用优先级回退为配置值
    expect(data.apps).toHaveLength(3)
    expect(data.apps[0].tokenMasked).toBe('LONG****')
    expect(data.apps[0].effectivePriority).toBe(5)
    expect(data.apps[2].effectivePriority).toBe(1)
    expect(JSON.stringify(data.apps)).not.toContain('LONG_TOKEN_12345678')

    // bot 状态
    expect(data.bots).toEqual([{ platform: 'onebot', selfId: 'bot-1', status: 'online', online: true }])

    // 绑定：configValid 与 botStatus
    expect(data.bindings.push).toHaveLength(2)
    expect(data.bindings.push[0]).toMatchObject({
      id: 1, type: 'push', configValid: true, botStatus: 'online', channelId: 'g1',
    })
    expect(data.bindings.push[1].configValid).toBe(false)
    expect(data.bindings.listen).toHaveLength(0)
  })
})

describe('saveBinding', () => {
  const basePayload = {
    type: 'push' as const,
    platform: 'onebot',
    selfId: 'bot-1',
    channelId: 'group-1',
    guildId: 'group-1',
    serverName: 'home',
    appName: 'qq-group',
  }

  it('新增推送绑定成功（defaultEnabled=true → enabled）', async () => {
    const db = makeConsoleDb()
    const ctx = makeCtx({ db: db as any })
    const result = await saveBinding(ctx, makeConfig(), basePayload)

    expect(result.ok).toBe(true)
    expect(result.message).toContain('已开启推送')
    expect(db.rowsOf('gotify_subscription')).toHaveLength(1)
    expect(db.rowsOf('gotify_subscription')[0]).toMatchObject({
      platform: 'onebot', selfId: 'bot-1', channelId: 'group-1',
      serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', guildId: 'group-1',
    })
  })

  it('服务器不存在时拒绝', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    const result = await saveBinding(ctx, makeConfig(), { ...basePayload, serverName: 'ghost' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('未找到服务器')
  })

  it('应用与服务器归属不匹配时拒绝', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    const result = await saveBinding(ctx, makeConfig(), { ...basePayload, appName: 'alerts' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('属于服务器 "cloud"')
  })

  it('监听绑定缺 ClientToken 时拒绝', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    const result = await saveBinding(ctx, makeConfig(), { ...basePayload, type: 'listen' })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('Client Token')
  })

  it('监听绑定成功并解析 appid', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
    const db = makeConsoleDb()
    const ctx = makeCtx({ db: db as any })
    const result = await saveBinding(ctx, config, { ...basePayload, type: 'listen' })

    expect(result.ok).toBe(true)
    expect(result.message).toContain('已开启监听')
    expect(db.rowsOf('gotify_listener')[0]).toMatchObject({ appid: 7, enabled: true, serverName: 'home', appName: 'qq-group' })
  })

  it('已存在但关闭的绑定 → 重新开启而非新增', async () => {
    const config = makeConfig({
      servers: [
        { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5, clientToken: 'CLIENT_HOME' },
      ],
    })
    const db = makeConsoleDb()
    db.rowsOf('gotify_listener').push({
      id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', guildId: 'group-1',
      serverName: 'home', appName: 'qq-group', appid: 0, enabled: false, scope: 'group', createdAt: new Date(),
    })
    const ctx = makeCtx({ db: db as any })
    const result = await saveBinding(ctx, config, { ...basePayload, type: 'listen' })

    expect(result.ok).toBe(true)
    expect(result.message).toContain('重新开启')
    expect(db.rowsOf('gotify_listener')).toHaveLength(1)
    expect(db.rowsOf('gotify_listener')[0].enabled).toBe(true)
    expect(db.rowsOf('gotify_listener')[0].appid).toBe(7)
  })

  it('重复绑定已开启的配置时拒绝', async () => {
    const db = makeConsoleDb()
    db.rowsOf('gotify_subscription').push({
      id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'group-1', guildId: 'group-1',
      serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date(),
    })
    const ctx = makeCtx({ db: db as any })
    const result = await saveBinding(ctx, makeConfig(), basePayload)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('无需重复绑定')
    expect(db.rowsOf('gotify_subscription')).toHaveLength(1)
  })

  it('defaultEnabled=false 时推送订阅创建为关闭态', async () => {
    const db = makeConsoleDb()
    const ctx = makeCtx({ db: db as any })
    const result = await saveBinding(ctx, makeConfig({ defaultEnabled: false }), basePayload)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('默认关闭')
    expect(db.rowsOf('gotify_subscription')[0].enabled).toBe(false)
  })
})

describe('toggleBinding / deleteBinding', () => {
  function seedRows(db: ConsoleDb) {
    db.rowsOf('gotify_subscription').push({
      id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'g1', guildId: 'g1',
      serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date(),
    })
    db.rowsOf('gotify_listener').push({
      id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'g1', guildId: 'g1',
      serverName: 'home', appName: 'qq-group', appid: 7, enabled: false, scope: 'group', createdAt: new Date(),
    })
  }

  it('切换推送绑定状态', async () => {
    const db = makeConsoleDb()
    seedRows(db)
    const ctx = makeCtx({ db: db as any })
    const result = await toggleBinding(ctx, 'push', 1, false)
    expect(result.ok).toBe(true)
    expect(db.rowsOf('gotify_subscription')[0].enabled).toBe(false)
  })

  it('重复切换返回提示但不改库', async () => {
    const db = makeConsoleDb()
    seedRows(db)
    const ctx = makeCtx({ db: db as any })
    const result = await toggleBinding(ctx, 'push', 1, true)
    expect(result.ok).toBe(true)
    expect(result.message).toContain('已是开启')
  })

  it('绑定不存在时报错', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    const result = await toggleBinding(ctx, 'push', 99, true)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('不存在')
  })

  it('删除监听绑定', async () => {
    const db = makeConsoleDb()
    seedRows(db)
    const ctx = makeCtx({ db: db as any })
    const result = await deleteBinding(ctx, 'listen', 2)
    expect(result.ok).toBe(true)
    expect(db.rowsOf('gotify_listener')).toHaveLength(0)
    expect(db.rowsOf('gotify_subscription')).toHaveLength(1)
  })
})

describe('fetchGroups', () => {
  it('bot 不存在时返回失败', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    ctx.bots = []
    const result = await fetchGroups(ctx, 'onebot', 'bot-1')
    expect(result.ok).toBe(false)
    expect(result.groups).toEqual([])
  })

  it('实时拉取群列表并附上绑定计数', async () => {
    const db = makeConsoleDb()
    db.rowsOf('gotify_subscription').push({
      id: 1, platform: 'onebot', selfId: 'bot-1', channelId: 'g1', guildId: 'g1',
      serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date(),
    })
    db.rowsOf('gotify_listener').push({
      id: 2, platform: 'onebot', selfId: 'bot-1', channelId: 'g2', guildId: 'g2',
      serverName: 'home', appName: 'qq-group', appid: 7, enabled: true, scope: 'group', createdAt: new Date(),
    })
    const ctx = makeCtx({ db: db as any })
    ctx.bots = [
      {
        platform: 'onebot',
        selfId: 'bot-1',
        getGuildList: jest.fn(async () => ({
          data: [
            { id: 'g1', name: '测试群一' },
            { id: 'g2', name: '测试群二' },
            { id: 'g3', name: '测试群三' },
          ],
        })),
      },
    ]

    const result = await fetchGroups(ctx, 'onebot', 'bot-1')
    expect(result.ok).toBe(true)
    expect(result.groups).toHaveLength(3)
    expect(result.groups[0]).toMatchObject({ id: 'g1', name: '测试群一', pushCount: 1, listenCount: 0 })
    expect(result.groups[1]).toMatchObject({ id: 'g2', pushCount: 0, listenCount: 1 })
    expect(result.groups[2]).toMatchObject({ id: 'g3', pushCount: 0, listenCount: 0 })
  })

  it('适配器抛错时返回失败信息', async () => {
    const ctx = makeCtx({ db: makeConsoleDb() as any })
    ctx.bots = [
      {
        platform: 'onebot',
        selfId: 'bot-1',
        getGuildList: jest.fn(async () => {
          throw new Error('bot offline')
        }),
      },
    ]
    const result = await fetchGroups(ctx, 'onebot', 'bot-1')
    expect(result.ok).toBe(false)
    expect(result.message).toContain('bot offline')
  })
})

describe('registerConsole', () => {
  it('注册页面入口与全部 RPC 监听器', () => {
    const { ctx, listeners, entryCalls } = makeConsoleCtx({ db: makeConsoleDb() })
    registerConsole(ctx, makeConfig(), makeListener())

    expect(entryCalls).toHaveLength(1)
    expect(listeners['gotify-push/groups']).toBeInstanceOf(Function)
    expect(listeners['gotify-push/save']).toBeInstanceOf(Function)
    expect(listeners['gotify-push/toggle']).toBeInstanceOf(Function)
    expect(listeners['gotify-push/delete']).toBeInstanceOf(Function)
    expect(listeners['gotify-push/refresh']).toBeInstanceOf(Function)
  })

  it('save 成功后触发数据服务刷新', async () => {
    const db = makeConsoleDb()
    const { ctx, listeners, provider } = makeConsoleCtx({ db })
    registerConsole(ctx, makeConfig(), makeListener())

    const payload = {
      type: 'push' as const,
      platform: 'onebot',
      selfId: 'bot-1',
      channelId: 'group-1',
      guildId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
    }
    const result = await listeners['gotify-push/save'](payload)
    expect(result.ok).toBe(true)
    expect(provider.refresh).toHaveBeenCalled()
  })

  it('save 失败时不触发刷新', async () => {
    const db = makeConsoleDb()
    const { ctx, listeners, provider } = makeConsoleCtx({ db })
    registerConsole(ctx, makeConfig(), makeListener())

    const result = await listeners['gotify-push/save']({
      type: 'push', platform: 'onebot', selfId: 'bot-1', channelId: 'g', guildId: 'g',
      serverName: 'ghost', appName: 'qq-group',
    })
    expect(result.ok).toBe(false)
    expect(provider.refresh).not.toHaveBeenCalled()
  })

  it('notifyStatusChange 走数据服务刷新（控制台未安装时不抛错）', () => {
    const { ctx } = makeConsoleCtx({ db: makeConsoleDb() })
    const control = registerConsole(ctx, makeConfig(), makeListener())
    expect(() => control.notifyStatusChange()).not.toThrow()

    // 控制台缺席（ctx.console 为 undefined）也不应抛错
    const bareCtx = makeCtx({ db: makeConsoleDb() as any })
    const bareControl = registerConsole(bareCtx, makeConfig(), makeListener())
    expect(() => bareControl.notifyStatusChange()).not.toThrow()
  })
})
