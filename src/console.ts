import { Context } from 'koishi'
import { DataService } from '@koishijs/plugin-console'
import { resolve } from 'path'
import type { Config } from './config'
import { fetchApplications, resolveServer, resolveApp, resolveEffectivePriority } from './gotify'
import type { ListenerControl } from './listener'
import type {
  BindingOpResult,
  BindingSavePayload,
  ConsoleApp,
  ConsoleBinding,
  ConsoleBot,
  ConsoleGroup,
  ConsoleServer,
  GroupsResult,
  GotifyConsoleData,
} from './console-types'

// 控制台 RPC 事件与服务数据字段的类型声明（客户端 send() 可获得对应类型提示）
declare module '@koishijs/plugin-console' {
  interface Events {
    'gotify-push/groups'(platform: string, selfId: string): Promise<GroupsResult>
    'gotify-push/save'(payload: BindingSavePayload): Promise<BindingOpResult>
    'gotify-push/toggle'(type: 'push' | 'listen', id: number, enabled: boolean): Promise<BindingOpResult>
    'gotify-push/delete'(type: 'push' | 'listen', id: number): Promise<BindingOpResult>
    'gotify-push/refresh'(): Promise<void>
  }
  namespace Console {
    interface Services {
      'gotify-push': GotifyDataProvider
    }
  }
}

/** Token 打码：保留前 4 位，其余以 * 代替；极短 token 至多保留一半，确保不完整泄漏 */
export function maskToken(token: string): string {
  if (!token) return '(空)'
  const keep = Math.min(token.length > 8 ? 4 : 2, Math.max(0, token.length - 1))
  return token.slice(0, keep) + '****'
}

// satori 的 Universal.Status 是数字枚举（0=offline, 1=online, 2=connect, 3=disconnect, 4=reconnect），
// 部分适配器也可能给出字符串，统一归一化为小写字符串供前端展示
const STATUS_NAMES: Record<string, string> = {
  0: 'offline', 1: 'online', 2: 'connect', 3: 'disconnect', 4: 'reconnect',
}

function normalizeBotStatus(status: unknown): string {
  const raw = String(status)
  return STATUS_NAMES[raw] ?? STATUS_NAMES[raw.toLowerCase()] ?? raw.toLowerCase()
}

/** 绑定表行（查询结果的字段子集） */
interface BindingRow {
  id: number
  platform: string
  selfId: string
  channelId: string
  guildId: string
  serverName: string
  appName: string
  appid?: number
  enabled: boolean
  scope: string
  createdAt: Date
}

function mapBinding(row: BindingRow, type: 'push' | 'listen', config: Config, ctx: Context): ConsoleBinding {
  const server = resolveServer(config.servers, row.serverName)
  const app = resolveApp(config.apps, row.appName)
  const bot = [...ctx.bots].find((b) => b.platform === row.platform && b.selfId === row.selfId)
  return {
    id: row.id,
    type,
    platform: row.platform,
    selfId: row.selfId,
    channelId: row.channelId,
    guildId: row.guildId,
    serverName: row.serverName,
    appName: row.appName,
    ...(type === 'listen' ? { appid: row.appid ?? 0 } : {}),
    enabled: row.enabled,
    scope: row.scope,
    createdAt: new Date(row.createdAt).toISOString(),
    configValid: !!server && !!app,
    botStatus: bot ? normalizeBotStatus(bot.status) : null,
  }
}

/** 汇总控制台数据服务载荷：配置概览 + bot 状态 + 全部绑定 */
export async function buildConsoleData(
  ctx: Context,
  config: Config,
  listener: ListenerControl,
): Promise<GotifyConsoleData> {
  const [pushRows, listenRows] = await Promise.all([
    ctx.database.get('gotify_subscription', {}) as Promise<BindingRow[]>,
    ctx.database.get('gotify_listener', {}) as Promise<BindingRow[]>,
  ])

  const statusMap = new Map(listener.getStatus().map((s) => [s.serverName, s]))
  const servers: ConsoleServer[] = config.servers.map((server) => {
    const status = statusMap.get(server.name)
    return {
      name: server.name,
      url: server.url,
      defaultPriority: server.defaultPriority,
      hasClientToken: !!(server.clientToken && server.clientToken.trim()),
      connected: status?.connected ?? false,
      reconnecting: status?.reconnecting ?? false,
    }
  })

  const apps: ConsoleApp[] = config.apps.map((app) => {
    const server = resolveServer(config.servers, app.server)
    return {
      name: app.name,
      server: app.server,
      priority: app.priority,
      effectivePriority: server ? resolveEffectivePriority(server, app) : app.priority,
      tokenMasked: maskToken(app.token),
    }
  })

  const bots: ConsoleBot[] = [...ctx.bots].map((bot) => {
    const status = normalizeBotStatus(bot.status)
    return {
      platform: bot.platform,
      selfId: bot.selfId,
      status,
      online: status === 'online',
    }
  })

  return {
    servers,
    apps,
    bots,
    bindings: {
      push: pushRows.map((row) => mapBinding(row, 'push', config, ctx)),
      listen: listenRows.map((row) => mapBinding(row, 'listen', config, ctx)),
    },
  }
}

/** 控制台数据服务：客户端连接时拉取全量，变更时 refresh() 增量广播 */
class GotifyDataProvider extends DataService<GotifyConsoleData> {
  constructor(ctx: Context, private opts: { config: Config; listener: ListenerControl }) {
    super(ctx, 'gotify-push')
  }

  async get(): Promise<GotifyConsoleData> {
    return buildConsoleData(this.ctx, this.opts.config, this.opts.listener)
  }
}

/** 通知所有在线控制台客户端刷新数据 */
function refreshProvider(ctx: Context): void {
  try {
    ctx.console?.services['gotify-push']?.refresh().catch((error) => {
      ctx.logger('gotify-push').warn(`控制台数据刷新失败: ${(error as Error).message}`)
    })
  } catch (error) {
    // 控制台未安装时静默跳过；其余异常记录但不影响调用方
    ctx.logger('gotify-push').warn(`控制台数据刷新异常: ${(error as Error).message}`)
  }
}

const TABLE_BY_TYPE = {
  push: 'gotify_subscription',
  listen: 'gotify_listener',
} as const

/** 新增（或重新开启）一条推送/监听绑定；校验逻辑与同名指令一致 */
export async function saveBinding(ctx: Context, config: Config, payload: BindingSavePayload): Promise<BindingOpResult> {
  const { type, platform, selfId, channelId, guildId, serverName, appName } = payload
  if (type !== 'push' && type !== 'listen') return { ok: false, message: '未知的绑定类型' }
  if (!platform || !selfId || !channelId || !serverName || !appName) {
    return { ok: false, message: '参数不完整：缺少 bot 或频道信息' }
  }
  const table = TABLE_BY_TYPE[type]
  const typeLabel = type === 'push' ? '推送' : '监听'

  const server = resolveServer(config.servers, serverName)
  if (!server) return { ok: false, message: `未找到服务器 "${serverName}"` }

  if (type === 'listen' && !(server.clientToken && server.clientToken.trim())) {
    return { ok: false, message: `服务器 "${serverName}" 未配置 Client Token，无法监听\n请在插件设置中为该服务器填写 Client Token` }
  }

  const app = resolveApp(config.apps, appName)
  if (!app) return { ok: false, message: `未找到应用 "${appName}"` }
  if (app.server !== serverName) {
    return { ok: false, message: `应用 "${appName}" 属于服务器 "${app.server}"，不属于 "${serverName}"` }
  }

  // 监听绑定时解析 Gotify 侧 appid（按 token 匹配；失败保持 0，由旧数据兜底路由）
  let appid = 0
  if (type === 'listen' && server.clientToken) {
    const apps = await fetchApplications(server.url, server.clientToken)
    if (apps !== null) {
      appid = apps.find((a) => a.token === app.token)?.id ?? 0
    }
  }

  const scope = guildId ? 'group' : 'private'

  // 查重：同一 bot + 频道 + server + app
  const existing = await ctx.database.get(table, { platform, selfId, channelId, serverName, appName })
  if (existing.length > 0) {
    if (existing[0].enabled) {
      return { ok: false, message: `该频道已绑定 ${serverName}/${appName}（且已开启），无需重复绑定` }
    }
    const data: Record<string, unknown> = { enabled: true, scope, guildId: guildId || '' }
    if (type === 'listen' && appid > 0) data.appid = appid
    await ctx.database.set(table, existing[0].id, data)
    return { ok: true, message: `已重新开启${typeLabel}：${serverName}/${appName}` }
  }

  const enabled = type === 'push' ? config.defaultEnabled : true
  await ctx.database.create(table, {
    platform,
    selfId,
    channelId,
    guildId: guildId || '',
    serverName,
    appName,
    ...(type === 'listen' ? { appid } : {}),
    enabled,
    scope,
    createdAt: new Date(),
  })

  const message = type === 'push' && !enabled
    ? `已创建推送订阅（默认关闭）：${serverName}/${appName}`
    : `已开启${typeLabel}：${serverName}/${appName}`
  return { ok: true, message }
}

/** 启用/停用一条绑定 */
export async function toggleBinding(
  ctx: Context,
  type: 'push' | 'listen',
  id: number,
  enabled: boolean,
): Promise<BindingOpResult> {
  if (type !== 'push' && type !== 'listen') return { ok: false, message: '未知的绑定类型' }
  const table = TABLE_BY_TYPE[type]
  const rows = await ctx.database.get(table, { id })
  if (rows.length === 0) return { ok: false, message: `绑定 #${id} 不存在（可能已被删除）` }
  if (!!rows[0].enabled === enabled) {
    return { ok: true, message: `绑定 #${id} 已是${enabled ? '开启' : '关闭'}状态` }
  }
  await ctx.database.set(table, id, { enabled })
  return { ok: true, message: `已${enabled ? '开启' : '关闭'}绑定 #${id}` }
}

/** 删除一条绑定 */
export async function deleteBinding(ctx: Context, type: 'push' | 'listen', id: number): Promise<BindingOpResult> {
  if (type !== 'push' && type !== 'listen') return { ok: false, message: '未知的绑定类型' }
  const table = TABLE_BY_TYPE[type]
  const rows = await ctx.database.get(table, { id })
  if (rows.length === 0) return { ok: false, message: `绑定 #${id} 不存在（可能已被删除）` }
  await ctx.database.remove(table, { id })
  return { ok: true, message: `已删除绑定 #${id}（${rows[0].serverName}/${rows[0].appName}）` }
}

/** 拉取指定 bot 的群列表（实时请求平台），并附上每个群的绑定计数 */
export async function fetchGroups(
  ctx: Context,
  platform: string,
  selfId: string,
): Promise<GroupsResult> {
  const bot = [...ctx.bots].find((b) => b.platform === platform && b.selfId === selfId)
  if (!bot) return { ok: false, message: `未找到 bot ${platform}/${selfId}`, groups: [] }

  let guilds: Array<{ id: string; name?: string }>
  try {
    const result = await bot.getGuildList()
    // 兼容分页包装与裸数组两种返回
    const raw = Array.isArray(result) ? result : result?.data
    if (!Array.isArray(raw)) return { ok: false, message: '适配器返回的群列表格式异常', groups: [] }
    guilds = raw.map((g) => ({ id: String(g.id), name: g.name }))
  } catch (error) {
    return { ok: false, message: `获取群列表失败: ${(error as Error).message}`, groups: [] }
  }

  // 附上每个群的绑定计数（按当前 bot 过滤）
  const [pushRows, listenRows] = await Promise.all([
    ctx.database.get('gotify_subscription', { platform, selfId }),
    ctx.database.get('gotify_listener', { platform, selfId }),
  ])

  const groups: ConsoleGroup[] = guilds.map((g) => ({
    id: g.id,
    name: g.name || '',
    pushCount: pushRows.filter((r) => r.channelId === g.id).length,
    listenCount: listenRows.filter((r) => r.channelId === g.id).length,
  }))
  return { ok: true, groups }
}

/** 控制台集成句柄 */
export interface ConsoleControl {
  /** 监听连接状态变化时调用：向在线客户端推送最新数据 */
  notifyStatusChange: () => void
}

/**
 * 注册控制台集成：页面入口 + 数据服务 + RPC 监听器
 * 未安装控制台（@koishijs/plugin-console）时本函数不产生任何效果
 */
export function registerConsole(ctx: Context, config: Config, listener: ListenerControl): ConsoleControl {
  // 数据服务自带 inject console，由 cordis 等控制台就绪后再实例化
  ctx.plugin(GotifyDataProvider, { config, listener })

  ctx.inject(['console'], (ctx) => {
    // 注册控制台页面入口：开发模式用 vite 即时编译 client 源码，生产模式加载打包产物
    ctx.console.addEntry(process.env.KOISHI_BASE
      ? [
        process.env.KOISHI_BASE + '/dist/index.js',
        process.env.KOISHI_BASE + '/dist/style.css',
      ]
      : {
        dev: resolve(__dirname, '../client/index.ts'),
        prod: resolve(__dirname, '../dist'),
      })

    // 统一兜底：数据库/驱动层异常转化为友好消息，避免原始 SQL 报文透传给前端
    const guarded = async (action: () => Promise<BindingOpResult>): Promise<BindingOpResult> => {
      try {
        return await action()
      } catch (error) {
        ctx.logger('gotify-push').warn(`控制台操作失败: ${(error as Error).message}`)
        return { ok: false, message: `操作失败：${(error as Error).message}` }
      }
    }

    ctx.console.addListener('gotify-push/groups', async (platform, selfId) => {
      try {
        return await fetchGroups(ctx, platform, selfId)
      } catch (error) {
        ctx.logger('gotify-push').warn(`获取群列表失败: ${(error as Error).message}`)
        return { ok: false, message: `获取群列表失败：${(error as Error).message}`, groups: [] }
      }
    })

    ctx.console.addListener('gotify-push/save', async (payload) => {
      const result = await guarded(() => saveBinding(ctx, config, payload))
      if (result.ok) refreshProvider(ctx)
      return result
    })

    ctx.console.addListener('gotify-push/toggle', async (type, id, enabled) => {
      const result = await guarded(() => toggleBinding(ctx, type, id, enabled))
      if (result.ok) refreshProvider(ctx)
      return result
    })

    ctx.console.addListener('gotify-push/delete', async (type, id) => {
      const result = await guarded(() => deleteBinding(ctx, type, id))
      if (result.ok) refreshProvider(ctx)
      return result
    })

    ctx.console.addListener('gotify-push/refresh', async () => {
      refreshProvider(ctx)
    })

    ctx.logger('gotify-push').info('控制台页面已注册')
  })

  return {
    notifyStatusChange: () => refreshProvider(ctx),
  }
}
