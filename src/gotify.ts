import { Logger } from 'koishi'
import type { GotifyServer, GotifyApp } from './config'

const logger = new Logger('gotify-push')

/** 发送消息到 Gotify 的参数 */
export interface SendMessageParams {
  serverUrl: string
  appToken: string
  title: string
  message: string
  priority: number
  /** Gotify extras（用于 Markdown 渲染等） */
  extras?: Record<string, unknown>
}

/** 发送消息到 Gotify 服务器 */
export async function sendGotifyMessage(params: SendMessageParams): Promise<boolean> {
  const { serverUrl, appToken, title, message, priority, extras } = params
  const baseUrl = serverUrl.replace(/\/+$/, '')
  const url = `${baseUrl}/message?token=${appToken}`

  const body: Record<string, unknown> = { title, message, priority }
  if (extras && Object.keys(extras).length > 0) {
    body.extras = extras
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      const respBody = await response.text().catch(() => '')
      logger.error(`Gotify 推送失败: ${response.status} ${response.statusText} ${respBody}`)
      return false
    }

    return true
  } catch (error) {
    logger.error('Gotify 推送请求失败:', error)
    return false
  }
}

/** 根据名称查找服务器配置 */
export function resolveServer(servers: GotifyServer[], serverName: string): GotifyServer | undefined {
  return servers.find((s) => s.name === serverName)
}

/** 根据名称查找应用配置 */
export function resolveApp(apps: GotifyApp[], appName: string): GotifyApp | undefined {
  return apps.find((a) => a.name === appName)
}

/** 获取应用的有效优先级（应用优先级 > 0 时使用应用值，否则使用服务器默认值） */
export function resolveEffectivePriority(server: GotifyServer, app: GotifyApp): number {
  return app.priority > 0 ? app.priority : server.defaultPriority
}

/** 从 Koishi 消息内容中提取纯文本 */
export function extractPlainText(content: string): string {
  return content
    .replace(/<at id="[^"]*"(?: name="([^"]*)")?\/>/g, (_, name) => `@${name || ''}`)
    .replace(/<img[^>]*?\surl="([^"]+)"[^>]*?\/?>/g, (_, url) => `[图片: ${url}]`)
    .replace(/<img[^>]*\/?>/g, '[图片]')
    .replace(/<audio[^>]*\/>/g, '[语音]')
    .replace(/<video[^>]*\/>/g, '[视频]')
    .replace(/<file[^>]*\/>/g, '[文件]')
    .replace(/<face[^>]*\/>/g, '[表情]')
    .replace(/<[^>]+>/g, '')
    .trim()
}

/** 格式化模板字符串，替换 {variable} 占位符 */
export function formatTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key) => vars[key] ?? '')
}

/** Gotify 应用信息（来自 /application 端点） */
export interface GotifyApplication {
  id: number
  name: string
  token: string
  description: string
  internal: boolean
  image: string
  defaultPriority: number
}

/**
 * 获取 Gotify 服务器的所有应用列表
 * 用于构建 appid → appName 映射，供 WebSocket 消息路由使用
 */
export async function fetchApplications(
  serverUrl: string,
  clientToken: string,
): Promise<GotifyApplication[]> {
  const baseUrl = serverUrl.replace(/\/+$/, '')
  const url = `${baseUrl}/application`

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'X-Gotify-Key': clientToken },
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      logger.error(`获取应用列表失败: ${response.status} ${response.statusText} ${body}`)
      return []
    }

    return await response.json()
  } catch (error) {
    logger.error('获取应用列表请求失败:', error)
    return []
  }
}
