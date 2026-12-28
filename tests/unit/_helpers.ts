import type { Context, Session } from 'koishi'
import type { Config } from '../../src/config'

/** 构建测试用 Config（默认值） */
export function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    servers: [
      { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5 },
      { name: 'cloud', url: 'https://gotify.cloud.com', defaultPriority: 3 },
    ],
    apps: [
      { name: 'qq-group', server: 'home', token: 'TOKEN_HOME', priority: 0 },
      { name: 'alerts', server: 'cloud', token: 'TOKEN_CLOUD', priority: 8 },
    ],
    defaultEnabled: true,
    pushTitleFormat: '[{scope}] {channelName}',
    pushMessageFormat: '发送者: {username}\n内容: {content}\n时间: {timestamp}',
    filterBots: true,
    maxMessageLength: 2000,
    enableImageEmbed: false,
    imageProxy: '',
    imageDownloadTimeout: 5000,
    imageMaxSize: 5242880,
    listenFormat: '[{appName}] {title}\n{message}',
    listenMaxBackoff: 60,
    listenDedupeSize: 200,
    listenHeartbeatInterval: 30,
    listenHeartbeatTimeout: 90,
    listenBackfill: true,
    listenBackfillLimit: 50,
    listenBackfillWindow: 24,
    listenReconcileInterval: 30,
    listenHistoryRetention: 7,
    ...overrides,
  }
}

/** 数据库 mock：维护一个内存中的表 */
export function makeDb() {
  let autoInc = 1
  const rows: any[] = []
  let lastQuery: any = null
  let lastSetId: any = null
  let lastSetData: any = null
  let lastRemoveQuery: any = null
  let lastCreateData: any = null

  const db = {
    rows,
    autoInc: () => autoInc++,
    get: jest.fn(async (table: string, query: any, options?: any) => {
      lastQuery = { table, query }
      let matched = rows.filter((r) => {
        return Object.keys(query).every((k) => r[k] === query[k])
      })
      if (options?.sort) {
        const entries = Object.entries(options.sort)
        for (const [field, order] of entries) {
          matched = [...matched].sort((a, b) => {
            const cmp = a[field] === b[field] ? 0 : a[field] > b[field] ? 1 : -1
            return order === 'desc' ? -cmp : cmp
          })
        }
      }
      if (options?.offset != null) matched = matched.slice(options.offset)
      if (options?.limit != null) matched = matched.slice(0, options.limit)
      return matched
    }),
    set: jest.fn(async (table: string, id: number, data: any) => {
      lastSetId = { table, id }
      lastSetData = data
      const idx = rows.findIndex((r) => r.id === id)
      if (idx >= 0) {
        rows[idx] = { ...rows[idx], ...data }
      }
    }),
    remove: jest.fn(async (table: string, query: any) => {
      lastRemoveQuery = { table, query }
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Object.keys(query).every((k) => rows[i][k] === query[k])) {
          rows.splice(i, 1)
        }
      }
    }),
    create: jest.fn(async (table: string, data: any) => {
      lastCreateData = { table, data }
      const newRow = { id: autoInc++, ...data }
      rows.push(newRow)
      return newRow
    }),
    // 调试用
    inspect: () => ({ lastQuery, lastSetId, lastSetData, lastRemoveQuery, lastCreateData }),
    reset: () => {
      rows.length = 0
      autoInc = 1
    },
  }
  return db
}

/** 构造 session mock */
export function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    platform: 'onebot',
    selfId: 'bot-1',
    userId: 'user-1',
    channelId: 'group-1',
    guildId: 'group-1',
    content: 'Hello world',
    author: { name: 'TestUser', nick: '测试用户' } as any,
    ...overrides,
  } as any
}

/** 构造 command 注册记录的存储（用于模拟 ctx.command） */
export function makeCommandRegistry() {
  const commands: Array<{
    name: string
    desc: string
    options: any
    action: Function
    aliases: string[]
  }> = []

  const commandBuilder = {
    alias: jest.fn(function (this: any, ...aliases: string[]) {
      this.aliases.push(...aliases)
      return this
    }),
    action: jest.fn(function (this: any, fn: Function) {
      this.action = fn
      commands.push(this)
      return this
    }),
  }

  return { commands, commandBuilder }
}

/** 构造 context mock */
export function makeCtx(opts: {
  db: ReturnType<typeof makeDb>
  commandBuilder?: ReturnType<typeof makeCommandRegistry>['commandBuilder']
}) {
  const registry = opts.commandBuilder ?? makeCommandRegistry().commandBuilder
  const middlewares: Function[] = []

  const ctx = {
    command: jest.fn((name: string, desc: string, options: any) => {
      const cmd: any = {
        name,
        desc,
        options,
        aliases: [],
        action: null as any,
      }
      cmd.alias = registry.alias.bind(cmd)
      cmd.action = registry.action.bind(cmd)
      return cmd
    }),
    middleware: jest.fn((fn: Function) => {
      middlewares.push(fn)
      return () => {
        const i = middlewares.indexOf(fn)
        if (i >= 0) middlewares.splice(i, 1)
      }
    }),
    database: opts.db,
    logger: () => ({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    }),
    plugin: jest.fn(),
    inject: jest.fn((deps: any, cb?: Function) => {
      if (typeof deps === 'string') return
      // console 服务缺席时不触发回调（模拟 cordis 行为）
      if (Array.isArray(deps) && deps.includes('console') && !(ctx as any).console) return
      if (typeof cb === 'function') cb(ctx)
    }),
    _middlewares: middlewares,
  }
  return ctx as any
}

/** 查找指定名字的命令 */
export function findCommand(ctx: any, name: string) {
  const allCalls = ctx.command.mock.calls
  for (let i = allCalls.length - 1; i >= 0; i--) {
    if (allCalls[i][0] === name) {
      const call = allCalls[i]
      const cmdBuilder = (ctx.command as jest.Mock).mock.results[i]
      return cmdBuilder?.value
    }
  }
  return undefined
}
