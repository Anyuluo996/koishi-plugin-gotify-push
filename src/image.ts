import { Logger } from 'koishi'
import type { Config } from './config'

const logger = new Logger('gotify-push:image')

/** 图片下载结果 */
export interface DownloadedImage {
  /** 图片 URL */
  url: string
  /** 图片 Buffer 数据 */
  data: Buffer
  /** MIME 类型 */
  mimeType: string
}

/** 已知图片 CDN / 域名特征 */
const IMAGE_HOST_PATTERNS: RegExp[] = [
  /pbs\.twimg\.com/i,
  /twimg\.com/i,
  /imgur\.com/i,
  /i\.imgur\.com/i,
  /cdn\.discordapp\.com\/attachments/i,
  /media\.discordapp\.net/i,
  /telegram\.org\/file/i,
  /gchat\.qpic\.cn/i,
  /c2cpicdw\.qpic\.cn/i,
  /mmbiz\.qpic\.cn/i,
  /multimedia\.cqhttp\.link/i,
  /i\.pinimg\.com/i,
  /upload\.wikimedia\.org/i,
  /img\d+\.126\.net/i,
  /wx\.qq\.com/i,
  /i\.pximg\.net/i,
]

/** CDN 反盗链：域名 → 必需的请求头 */
const CDN_HEADERS: Record<string, Record<string, string>> = {
  'i.pximg.net': {
    Referer: 'https://www.pixiv.net/',
  },
  'pbs.twimg.com': {
    Referer: 'https://x.com/',
  },
  'i.pinimg.com': {
    Referer: 'https://www.pinterest.com/',
  },
}

/** 通用浏览器 User-Agent */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/** 根据域名获取需要附加的请求头 */
function getCDNHeaders(url: string): Record<string, string> {
  const parsed = new URL(url)
  const host = parsed.hostname.toLowerCase()
  const headers: Record<string, string> = { 'User-Agent': BROWSER_UA }

  for (const [domain, extra] of Object.entries(CDN_HEADERS)) {
    if (host === domain || host.endsWith('.' + domain)) {
      return { ...headers, ...extra }
    }
  }
  return headers
}

/**
 * 从消息内容中提取所有图片 URL
 * 支持 Markdown ![alt](url)、Koishi h 元素 <img src/url="..."/>、裸图片 URL
 */
export function extractImageUrls(content: string): string[] {
  const urls: string[] = []
  const seen = new Set<string>()

  const addUnique = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      urls.push(url)
    }
  }

  // 1. Markdown 图片: ![alt](url)
  for (const match of content.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) {
    const url = match[2].trim()
    if (isImageUrl(url)) addUnique(url)
  }

  // 2. Koishi / HTML img 元素: <img src="url" /> 或 <img url="url" />
  for (const match of content.matchAll(/<img[^>]+?(?:src|url)="([^"]+)"[^>]*\/?>/g)) {
    const url = match[1].trim()
    if (isImageUrl(url)) addUnique(url)
  }

  // 3. 裸图片 URL
  for (const match of content.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    const url = match[0].trim()
    if (isImageUrl(url)) addUnique(url)
  }

  return urls
}

/** 判断 URL 是否为图片 */
function isImageUrl(url: string): boolean {
  if (/\.(jpg|jpeg|png|gif|webp|bmp|svg|ico)(\?.*)?$/i.test(url)) return true
  return IMAGE_HOST_PATTERNS.some((p) => p.test(url))
}

/** 从 URL 或 Content-Type 推断 MIME 类型 */
function guessMimeType(url: string, contentType?: string): string {
  if (contentType) {
    const ct = contentType.split(';')[0].trim().toLowerCase()
    if (ct.startsWith('image/')) return ct
  }
  const extMap: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
    gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    svg: 'image/svg+xml', ico: 'image/x-icon',
  }
  const extMatch = url.match(/\.(jpg|jpeg|png|gif|webp|bmp|svg|ico)(\?.*)?$/i)
  return (extMatch && extMap[extMatch[1].toLowerCase()]) || 'image/jpeg'
}

/** 代理 dispatcher 缓存（同一代理地址复用实例，失败时移除以便重试） */
const proxyAgentCache = new Map<string, Promise<any>>()

/** 创建（或复用）带代理的 fetch dispatcher */
function getProxyDispatcher(proxyUrl: string): Promise<any> {
  let agent = proxyAgentCache.get(proxyUrl)
  if (!agent) {
    // undici 随 Node.js 18+ 一起安装
    agent = import('undici').then(({ ProxyAgent }) => new ProxyAgent(proxyUrl))
    proxyAgentCache.set(proxyUrl, agent)
    agent.catch(() => proxyAgentCache.delete(proxyUrl))
  }
  return agent
}

/**
 * 下载单张图片（支持代理）
 */
export async function downloadImage(url: string, config: Config): Promise<DownloadedImage | null> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), config.imageDownloadTimeout)

  try {
    const fetchOptions: Record<string, any> = {
      signal: controller.signal,
      redirect: 'follow',
      headers: getCDNHeaders(url),
    }

    // 如果配置了代理，尝试使用 undici ProxyAgent（按代理地址复用）
    if (config.imageProxy) {
      try {
        fetchOptions.dispatcher = await getProxyDispatcher(config.imageProxy)
      } catch (err) {
        logger.warn(`代理初始化失败，将使用直连: ${(err as Error).message}`)
      }
    }

    const response = await fetch(url, fetchOptions)
    clearTimeout(timeoutId)

    if (!response.ok) {
      logger.warn(`下载图片失败: ${response.status} ${response.statusText} - ${url}`)
      return null
    }

    // 检查 Content-Length
    const contentLength = response.headers.get('content-length')
    if (contentLength && parseInt(contentLength) > config.imageMaxSize) {
      logger.warn(`图片体积超出限制: ${contentLength} > ${config.imageMaxSize} - ${url}`)
      return null
    }

    const buffer = Buffer.from(await response.arrayBuffer())

    if (buffer.length > config.imageMaxSize) {
      logger.warn(`图片实际体积超出限制: ${buffer.length} > ${config.imageMaxSize} - ${url}`)
      return null
    }

    const mimeType = guessMimeType(url, response.headers.get('content-type') || '')

    return { url, data: buffer, mimeType }
  } catch (error) {
    clearTimeout(timeoutId)
    if ((error as Error).name === 'AbortError') {
      logger.warn(`下载图片超时: ${url}`)
    } else {
      logger.warn(`下载图片失败: ${url} - ${(error as Error).message}`)
    }
    return null
  }
}

/**
 * 批量下载图片（控制并发数）
 */
export async function downloadImages(
  urls: string[],
  config: Config,
  concurrency = 3,
): Promise<DownloadedImage[]> {
  if (urls.length === 0) return []

  const results: DownloadedImage[] = []
  const queue = [...urls]

  async function worker() {
    while (queue.length > 0) {
      const url = queue.shift()!
      const img = await downloadImage(url, config)
      if (img) results.push(img)
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, () => worker())
  await Promise.allSettled(workers)

  return results
}

/** 构造 Gotify extras（启用 Markdown 渲染） */
export function buildGotifyExtras(images: DownloadedImage[]): Record<string, unknown> {
  if (images.length === 0) return {}
  return { 'client::display': { contentType: 'text/markdown' } }
}

/** 将图片以 Markdown 格式嵌入消息 */
export function buildMarkdownMessage(text: string, images: DownloadedImage[]): string {
  if (images.length === 0) return text
  const imageMarkdown = images.map((img) => `![image](${img.url})`).join('\n')
  return text ? `${text}\n\n${imageMarkdown}` : imageMarkdown
}
