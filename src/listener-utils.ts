import { h } from 'koishi'
import type { Config } from './config'
import { downloadImage } from './image'

/** Gotify WebSocket 消息格式 */
export interface GotifyWSMessage {
  id: number
  appid: number
  message: string
  title: string
  priority: number | null
  extras?: Record<string, unknown>
  date: string
}

/**
 * 从文本中剥离 Markdown 图片语法，清理多余空行
 *
 * 将 `![alt](url)` 整段替换为空，连续3+换行压缩为2个
 */
export function stripMarkdownImages(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 从 Gotify 消息中提取所有图片 URL（Markdown + extras）
 * 自动去重
 */
export function extractGotifyImageUrls(msg: Pick<GotifyWSMessage, 'message' | 'extras'>): string[] {
  const urls: string[] = []
  const seen = new Set<string>()

  const addUnique = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      urls.push(url)
    }
  }

  // 1. Markdown 图片: ![alt](url)
  const imgRegex = /!\[([^\]]*)\]\(([^)]+)\)/g
  let match: RegExpExecArray | null
  while ((match = imgRegex.exec(msg.message)) !== null) {
    addUnique(match[2])
  }

  // 2. extras['client::display'].images
  const extras = msg.extras
  if (extras) {
    const display = extras['client::display'] as Record<string, any> | undefined
    if (display?.images && Array.isArray(display.images)) {
      for (const img of display.images) {
        const url = typeof img === 'string' ? img : img?.url
        if (url) addUnique(url)
      }
    }
  }

  return urls
}

/**
 * 构造 Koishi 消息元素
 *
 * 1. 从格式化文本中剥离 Markdown 图片语法
 * 2. 下载图片（走代理）→ 转 base64 data URI
 * 3. 下载失败时回退到原始 URL
 */
export async function buildKoishiElements(
  text: string,
  msg: GotifyWSMessage,
  config: Config,
): Promise<h[]> {
  const imageUrls = extractGotifyImageUrls(msg)
  const cleanedText = stripMarkdownImages(text)

  const parts: h[] = []
  if (cleanedText) {
    parts.push(h('p', cleanedText))
  }

  for (const url of imageUrls) {
    try {
      const downloaded = await downloadImage(url, config)
      if (downloaded) {
        const base64 = downloaded.data.toString('base64')
        parts.push(h('image', { url: `data:${downloaded.mimeType};base64,${base64}` }))
      } else {
        parts.push(h('image', { url }))
      }
    } catch {
      parts.push(h('image', { url }))
    }
  }

  return parts
}
