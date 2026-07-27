import { registerListenerCommands } from '../../src/listener-commands'
import { makeConfig, makeDb, makeSession, makeCtx, findCommand } from './_helpers'

describe('gotify监听开启', () => {
  it('成功创建新监听绑定', async () => {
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
      channelId: 'group-1',
      serverName: 'home',
      appName: 'qq-group',
      scope: 'group',
      enabled: true,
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
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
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
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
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
    db.rows.push({ id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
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
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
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
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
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
