import { extractImageUrls, buildMarkdownMessage, buildGotifyExtras, downloadImage, downloadImages } from '../../src/image'
import type { Config } from '../../src/config'

/** 创建最小可用的 Config 对象 */
function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    servers: [],
    apps: [],
    defaultEnabled: true,
    pushTitleFormat: '[{scope}] {channelName}',
    pushMessageFormat: '发送者: {username}\n内容: {content}',
    filterBots: true,
    maxMessageLength: 2000,
    enableImageEmbed: true,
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

// ─── extractImageUrls ─────────────────────────────────────────

describe('extractImageUrls', () => {
  it('应从 Markdown 图片语法提取 URL', () => {
    const content = '标题：来自: 主页 / X\n内容：![img](https://pbs.twimg.com/media/HKVXzNIW4AAkUp6?format=jpg&name=small)'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://pbs.twimg.com/media/HKVXzNIW4AAkUp6?format=jpg&name=small')
  })

  it('应从多个 Markdown 图片提取所有 URL', () => {
    const content = '![a](https://example.com/a.jpg) some text ![b](https://example.com/b.png)'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(2)
    expect(urls[0]).toBe('https://example.com/a.jpg')
    expect(urls[1]).toBe('https://example.com/b.png')
  })

  it('应从 Koishi h 元素 <img url="..."/> 提取 URL', () => {
    const content = '看看这张图 <img url="https://gchat.qpic.cn/gchatpic_new/123/0.jpg"/> 好看吧'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://gchat.qpic.cn/gchatpic_new/123/0.jpg')
  })

  it('应从 <img src="..."> 提取 URL', () => {
    const content = '<img src="https://example.com/photo.png" alt="photo">'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://example.com/photo.png')
  })

  it('应识别裸图片 URL', () => {
    const content = '图片在这里 https://example.com/cat.webp 大家看看'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://example.com/cat.webp')
  })

  it('应识别已知图片 CDN 域名（无扩展名）', () => {
    const content = 'https://pbs.twimg.com/media/ABC123'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)

    const content2 = 'https://i.imgur.com/abc123'
    const urls2 = extractImageUrls(content2)
    expect(urls2).toHaveLength(1)
  })

  it('应去重相同的 URL', () => {
    const content = '![a](https://example.com/same.jpg) ![b](https://example.com/same.jpg)'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
  })

  it('不应提取非图片 URL', () => {
    const content = '访问 https://example.com/page.html 查看详情'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(0)
  })

  it('空内容应返回空数组', () => {
    expect(extractImageUrls('')).toEqual([])
    expect(extractImageUrls('纯文字消息')).toEqual([])
  })

  it('应处理混合格式消息', () => {
    const content = [
      '标题：来自: 主页 / X',
      '内容：![](https://pbs.twimg.com/media/ABC?format=jpg&name=small),',
      '然后还有 <img url="https://gchat.qpic.cn/test.jpg"/>',
      '和裸链接 https://example.com/img.png',
    ].join('\n')

    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(3)
    expect(urls).toContain('https://pbs.twimg.com/media/ABC?format=jpg&name=small')
    expect(urls).toContain('https://gchat.qpic.cn/test.jpg')
    expect(urls).toContain('https://example.com/img.png')
  })

  it('应识别 Discord CDN 图片', () => {
    const content = 'https://cdn.discordapp.com/attachments/123/456/image.png'
    expect(extractImageUrls(content)).toHaveLength(1)
  })

  it('应识别微信/QQ 图片域名', () => {
    const urls = extractImageUrls('https://mmbiz.qpic.cn/mmbiz_png/test/0')
    expect(urls).toHaveLength(1)
  })

  it('应识别带查询参数的图片 URL', () => {
    const content = 'https://example.com/img.jpg?width=800&height=600'
    const urls = extractImageUrls(content)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://example.com/img.jpg?width=800&height=600')
  })

  it('应识别 Pixiv 图片域名 i.pximg.net', () => {
    const content = 'https://i.pximg.net/img-original/img/2026/05/23/04/40/11/145096833_p0.png'
    expect(extractImageUrls(content)).toHaveLength(1)
  })
})

// ─── buildMarkdownMessage ──────────────────────────────────────

describe('buildMarkdownMessage', () => {
  const images = [
    { url: 'https://example.com/a.jpg', data: Buffer.from(''), mimeType: 'image/jpeg' },
    { url: 'https://example.com/b.png', data: Buffer.from(''), mimeType: 'image/png' },
  ]

  it('应将文字和图片组合为 Markdown', () => {
    const result = buildMarkdownMessage('Hello', images)
    expect(result).toBe('Hello\n\n![image](https://example.com/a.jpg)\n![image](https://example.com/b.png)')
  })

  it('仅有图片时应只返回图片 Markdown', () => {
    const result = buildMarkdownMessage('', images)
    expect(result).toBe('![image](https://example.com/a.jpg)\n![image](https://example.com/b.png)')
  })

  it('无图片时应返回原始文字', () => {
    const result = buildMarkdownMessage('Hello', [])
    expect(result).toBe('Hello')
  })

  it('空文字无图片应返回空字符串', () => {
    const result = buildMarkdownMessage('', [])
    expect(result).toBe('')
  })
})

// ─── buildGotifyExtras ─────────────────────────────────────────

describe('buildGotifyExtras', () => {
  it('有图片时应返回 Markdown extras', () => {
    const images = [{ url: 'https://example.com/a.jpg', data: Buffer.from(''), mimeType: 'image/jpeg' }]
    const extras = buildGotifyExtras(images)
    expect(extras).toEqual({
      'client::display': { contentType: 'text/markdown' },
    })
  })

  it('无图片时应返回空对象', () => {
    expect(buildGotifyExtras([])).toEqual({})
  })
})

// ─── downloadImage ─────────────────────────────────────────────

describe('downloadImage', () => {
  let originalFetch: typeof global.fetch

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  it('成功下载图片', async () => {
    const fakeBuffer = Buffer.from('fake-image-data')
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-type') return 'image/jpeg'
          if (key === 'content-length') return String(fakeBuffer.length)
          return null
        },
      },
      arrayBuffer: async () => fakeBuffer.buffer,
    }) as any

    const config = makeConfig()
    const result = await downloadImage('https://example.com/test.jpg', config)

    expect(result).not.toBeNull()
    expect(result!.url).toBe('https://example.com/test.jpg')
    expect(result!.mimeType).toBe('image/jpeg')
  })

  it('HTTP 错误时应返回 null', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => 'not found',
    }) as any

    const config = makeConfig()
    const result = await downloadImage('https://example.com/missing.jpg', config)
    expect(result).toBeNull()
  })

  it('图片超限时应返回 null', async () => {
    const hugeBuffer = Buffer.alloc(10_000_000)
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-length') return String(hugeBuffer.length)
          if (key === 'content-type') return 'image/jpeg'
          return null
        },
      },
      arrayBuffer: async () => hugeBuffer.buffer,
    }) as any

    const config = makeConfig({ imageMaxSize: 1000 })
    const result = await downloadImage('https://example.com/huge.jpg', config)
    expect(result).toBeNull()
  })

  it('网络异常时应返回 null', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any

    const config = makeConfig()
    const result = await downloadImage('https://example.com/error.jpg', config)
    expect(result).toBeNull()
  })

  it('应从 URL 扩展名推断 MIME 类型', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: async () => Buffer.from('x').buffer,
    }) as any

    const config = makeConfig()
    const png = await downloadImage('https://example.com/img.png', config)
    expect(png!.mimeType).toBe('image/png')

    const gif = await downloadImage('https://example.com/img.gif', config)
    expect(gif!.mimeType).toBe('image/gif')

    const webp = await downloadImage('https://example.com/img.webp', config)
    expect(webp!.mimeType).toBe('image/webp')
  })

  it('下载 Pixiv 图片应携带 Referer 头', async () => {
    const fetchSpy = jest.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => Buffer.from('x').buffer,
    }) as any
    global.fetch = fetchSpy

    const config = makeConfig()
    await downloadImage('https://i.pximg.net/img-original/img/2026/05/23/04/40/11/145096833_p0.png', config)

    const callArgs = fetchSpy.mock.calls[0]
    expect(callArgs[1].headers.Referer).toBe('https://www.pixiv.net/')
    expect(callArgs[1].headers['User-Agent']).toContain('Chrome')
  })

  it('下载 Twitter 图片应携带 Referer 头', async () => {
    const fetchSpy = jest.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'image/jpeg' },
      arrayBuffer: async () => Buffer.from('x').buffer,
    }) as any
    global.fetch = fetchSpy

    const config = makeConfig()
    await downloadImage('https://pbs.twimg.com/media/ABC123?format=jpg&name=medium', config)

    const callArgs = fetchSpy.mock.calls[0]
    expect(callArgs[1].headers.Referer).toBe('https://x.com/')
  })
})

// ─── downloadImages ────────────────────────────────────────────

describe('downloadImages', () => {
  let originalFetch: typeof global.fetch

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  it('空 URL 列表应返回空数组', async () => {
    const config = makeConfig()
    const result = await downloadImages([], config)
    expect(result).toEqual([])
  })

  it('应过滤失败的下载', async () => {
    let callCount = 0
    global.fetch = jest.fn().mockImplementation(() => {
      callCount++
      if (callCount === 1) {
        return Promise.resolve({
          ok: false,
          status: 500,
          statusText: 'Error',
          text: async () => 'error',
        })
      }
      return Promise.resolve({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => Buffer.from('ok').buffer,
      })
    }) as any

    const config = makeConfig()
    const result = await downloadImages(
      ['https://example.com/fail.jpg', 'https://example.com/ok.jpg'],
      config,
    )
    expect(result).toHaveLength(1)
    expect(result[0].url).toBe('https://example.com/ok.jpg')
  })
})
