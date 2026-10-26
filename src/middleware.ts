import { Context, Logger } from 'koishi'
import type { Session } from 'koishi'
import type { Config } from './config'
import { sendGotifyMessage, resolveServer, resolveApp, resolveEffectivePriority, extractPlainText, formatTemplate } from './gotify'
import { extractImageUrls, downloadImages, buildGotifyExtras, buildMarkdownMessage } from './image'

const logger = new Logger('gotify-push')

/** gotify_subscription 表的行 */
interface SubRow {
  id: number
  platform: string
  selfId: string
  channelId: string
  guildId: string
  serverName: string
  appName: string
  enabled: boolean
  scope: string
  createdAt: Date
}

/** 注册消息转发中间件 */
export function registerMiddleware(ctx: Context, config: Config) {
  ctx.middleware(async (session, next) => {
    // 异步转发消息，不阻塞正常消息处理
    forwardMessage(ctx, config, session).catch((err) => {
      logger.error('消息转发异常:', err)
    })

    return next()
  })
}

/** 异步转发消息到 Gotify */
async function forwardMessage(ctx: Context, config: Config, session: Session): Promise<void> {
  // 过滤机器人自身消息
  if (config.filterBots && session.selfId === session.userId) {
    return
  }

  // 查询当前频道是否有启用的推送订阅（含 selfId，同群多 bot 时各自独立）
  let subs: SubRow[]
  try {
    subs = await ctx.database.get('gotify_subscription', {
      platform: session.platform,
      selfId: session.selfId,
      channelId: session.channelId,
      enabled: true,
    })
  } catch {
    return
  }

  if (subs.length === 0) {
    return
  }

  const rawContent = session.content || ''
  const plainContent = extractPlainText(rawContent)

  // 跳过完全空的消息
  if (!plainContent && !rawContent) {
    return
  }

  // 截断过长内容
  const truncatedContent =
    plainContent.length > config.maxMessageLength
      ? plainContent.substring(0, config.maxMessageLength) + '...(已截断)'
      : plainContent

  // 提取并下载图片（如果启用）
  let imageUrls: string[] = []
  let downloadedImages: Awaited<ReturnType<typeof downloadImages>> = []

  if (config.enableImageEmbed) {
    imageUrls = extractImageUrls(rawContent)
    if (imageUrls.length > 0) {
      try {
        downloadedImages = await downloadImages(imageUrls, config)
        if (downloadedImages.length > 0) {
          logger.info(`成功下载 ${downloadedImages.length}/${imageUrls.length} 张图片`)
        }
      } catch (error) {
        logger.warn('图片下载失败，将以纯文本模式推送:', (error as Error).message)
      }
    }
  }

  // 构建公共变量
  const scope = session.guildId ? '群聊' : '私聊'
  const channelName = (session as any).channelName || (session as any).guildName || session.channelId || '未知频道'
  const username = session.author?.nick || session.author?.name || session.username || session.userId
  const timestamp = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })

  // 逐个处理订阅
  for (const sub of subs) {
    const server = resolveServer(config.servers, sub.serverName)
    const app = resolveApp(config.apps, sub.appName)

    if (!server || !app) {
      logger.warn(`订阅引用了不存在的配置: 服务器=${sub.serverName}, 应用=${sub.appName}`)
      continue
    }

    const vars = {
      scope,
      channelName,
      username,
      content: truncatedContent,
      timestamp,
      serverName: sub.serverName,
      appName: sub.appName,
    }

    const title = formatTemplate(config.pushTitleFormat, vars)
    const priority = resolveEffectivePriority(server, app)

    // 构造消息体
    let message: string
    let extras: Record<string, unknown> | undefined

    if (downloadedImages.length > 0) {
      // 有图片时：使用 Markdown 格式，图片用 URL 引用
      const baseMessage = formatTemplate(config.pushMessageFormat, vars)
      message = buildMarkdownMessage(baseMessage, downloadedImages)
      extras = buildGotifyExtras(downloadedImages)
    } else {
      // 无图片时：纯文本
      message = formatTemplate(config.pushMessageFormat, vars)
    }

    // 发送到 Gotify
    await sendGotifyMessage({
      serverUrl: server.url,
      appToken: app.token,
      title,
      message,
      priority,
      extras,
    })
  }
}
