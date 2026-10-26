import { stripMarkdownImages, extractGotifyImageUrls, buildKoishiElements } from '../../src/listener-utils'
import type { GotifyWSMessage } from '../../src/listener-utils'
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

/** 构造 Gotify WS 消息 */
function makeMsg(overrides: Partial<GotifyWSMessage> = {}): GotifyWSMessage {
  return {
    id: 1,
    appid: 5,
    message: '',
    title: 'Test',
    priority: 5,
    date: '2026-06-10T12:00:00Z',
    ...overrides,
  }
}

// ─── stripMarkdownImages ─────────────────────────────────────

describe('stripMarkdownImages', () => {
  it('应剥离单个 Markdown 图片语法', () => {
    const input = '[jj] 来自: 主页 / X\n![](https://pbs.twimg.com/media/ABC?format=jpg&name=medium)'
    const result = stripMarkdownImages(input)
    expect(result).toBe('[jj] 来自: 主页 / X')
  })

  it('应剥离带 alt 文本的 Markdown 图片', () => {
    const input = '标题文字 ![图片描述](https://example.com/img.jpg) 尾部文字'
    const result = stripMarkdownImages(input)
    expect(result).toBe('标题文字  尾部文字')
  })

  it('应剥离多个 Markdown 图片', () => {
    const input = '第一段 ![a](https://a.com/a.jpg) 中间 ![b](https://b.com/b.png) 结尾'
    const result = stripMarkdownImages(input)
    expect(result).toBe('第一段  中间  结尾')
  })

  it('应清理剥离后的多余空行（3+换行压缩为2）', () => {
    const input = '标题\n\n\n![](https://example.com/img.jpg)\n\n\n尾部'
    const result = stripMarkdownImages(input)
    expect(result).toBe('标题\n\n尾部')
  })

  it('应 trim 首尾空白', () => {
    const input = '  ![](https://example.com/img.jpg)  '
    const result = stripMarkdownImages(input)
    expect(result).toBe('')
  })

  it('纯文本不含图片时应原样返回（trim 后）', () => {
    const input = '  纯文本消息  '
    const result = stripMarkdownImages(input)
    expect(result).toBe('纯文本消息')
  })

  it('空字符串应返回空', () => {
    expect(stripMarkdownImages('')).toBe('')
  })

  it('仅有 Markdown 图片时应返回空', () => {
    const input = '![](https://example.com/img.jpg)'
    const result = stripMarkdownImages(input)
    expect(result).toBe('')
  })

  it('应处理真实 Twitter/Gotify 消息格式', () => {
    // 模拟实际 Gotify 推送的消息
    const input = '[jj] 来自: 主页 / X\n![](https://pbs.twimg.com/media/HKTaRZxWoAAhpLn?format=jpg&name=medium)'
    const result = stripMarkdownImages(input)
    expect(result).toBe('[jj] 来自: 主页 / X')
    expect(result).not.toContain('![')
    expect(result).not.toContain('pbs.twimg.com')
  })

  it('应处理 URL 中含特殊字符的 Markdown 图片', () => {
    const input = '文字 ![](https://example.com/img.jpg?width=800&height=600&format=jpg) 更多文字'
    const result = stripMarkdownImages(input)
    expect(result).toBe('文字  更多文字')
  })

  it('不应误删非 Markdown 的方括号内容', () => {
    const input = '[jj] 来自: 主页 / X [其他标签]'
    const result = stripMarkdownImages(input)
    expect(result).toBe('[jj] 来自: 主页 / X [其他标签]')
  })

  it('应正确处理混合内容：文字 + 多图 + 文字', () => {
    const input = '前置文字\n![img1](https://a.com/1.jpg)\n中间文字\n![img2](https://b.com/2.png)\n后置文字'
    const result = stripMarkdownImages(input)
    // 每处 ![](url) 被替换为空，留下 \n\n，但3+换行才压缩
    expect(result).toBe('前置文字\n\n中间文字\n\n后置文字')
  })
})

// ─── extractGotifyImageUrls ──────────────────────────────────

describe('extractGotifyImageUrls', () => {
  it('应从 Markdown 图片语法提取 URL', () => {
    const msg = makeMsg({ message: '看图 ![](https://example.com/img.jpg) 好看' })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual(['https://example.com/img.jpg'])
  })

  it('应从多个 Markdown 图片提取所有 URL', () => {
    const msg = makeMsg({ message: '![a](https://a.com/1.jpg) 和 ![b](https://b.com/2.png)' })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual(['https://a.com/1.jpg', 'https://b.com/2.png'])
  })

  it('应去重相同的 URL', () => {
    const msg = makeMsg({ message: '![x](https://same.com/img.jpg) ![y](https://same.com/img.jpg)' })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual(['https://same.com/img.jpg'])
  })

  it('应从 extras.client::display.images 提取字符串 URL', () => {
    const msg = makeMsg({
      message: '文字消息',
      extras: {
        'client::display': {
          images: ['https://example.com/a.jpg', 'https://example.com/b.png'],
        },
      },
    })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual(['https://example.com/a.jpg', 'https://example.com/b.png'])
  })

  it('应从 extras.client::display.images 提取对象 URL', () => {
    const msg = makeMsg({
      message: '文字消息',
      extras: {
        'client::display': {
          images: [{ url: 'https://example.com/obj.jpg' }],
        },
      },
    })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual(['https://example.com/obj.jpg'])
  })

  it('应合并 Markdown 和 extras 中的 URL 并去重', () => {
    const msg = makeMsg({
      message: '![img](https://shared.com/img.jpg) ![alt](https://unique.com/a.jpg)',
      extras: {
        'client::display': {
          images: ['https://shared.com/img.jpg', 'https://unique.com/b.png'],
        },
      },
    })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual([
      'https://shared.com/img.jpg',
      'https://unique.com/a.jpg',
      'https://unique.com/b.png',
    ])
  })

  it('消息中没有图片时应返回空数组', () => {
    const msg = makeMsg({ message: '纯文字消息' })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toEqual([])
  })

  it('extras 不存在或格式不对时应仅从 Markdown 提取', () => {
    const msg1 = makeMsg({ message: '![x](https://a.com/x.jpg)', extras: undefined })
    expect(extractGotifyImageUrls(msg1)).toEqual(['https://a.com/x.jpg'])

    const msg2 = makeMsg({ message: '![x](https://a.com/x.jpg)', extras: {} })
    expect(extractGotifyImageUrls(msg2)).toEqual(['https://a.com/x.jpg'])

    const msg3 = makeMsg({ message: '![x](https://a.com/x.jpg)', extras: { 'client::display': {} } })
    expect(extractGotifyImageUrls(msg3)).toEqual(['https://a.com/x.jpg'])
  })

  it('应处理真实 Twitter 图片 URL', () => {
    const msg = makeMsg({
      message: '来自: 主页 / X\n![](https://pbs.twimg.com/media/HKTaRZxWoAAhpLn?format=jpg&name=medium)',
    })
    const urls = extractGotifyImageUrls(msg)
    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe('https://pbs.twimg.com/media/HKTaRZxWoAAhpLn?format=jpg&name=medium')
  })
})

// ─── buildKoishiElements ─────────────────────────────────────

describe('buildKoishiElements', () => {
  let originalFetch: typeof global.fetch

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  /** mock fetch 成功下载图片 */
  function mockSuccessfulDownload(buffer: Buffer = Buffer.from('fake-jpeg-data')) {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (key: string) => {
          if (key === 'content-type') return 'image/jpeg'
          if (key === 'content-length') return String(buffer.length)
          return null
        },
      },
      arrayBuffer: async () => buffer.buffer,
    }) as any
  }

  /** mock fetch 失败 */
  function mockFailedDownload() {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => 'forbidden',
    }) as any
  }

  it('应剥离文本中的 Markdown 图片，下载图片转 base64', async () => {
    mockSuccessfulDownload()

    const text = '[jj] 来自: 主页 / X\n![](https://pbs.twimg.com/media/ABC?format=jpg&name=medium)'
    const msg = makeMsg({
      message: '![](https://pbs.twimg.com/media/ABC?format=jpg&name=medium)',
    })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    // 应有 2 个元素：文本（已清理）+ 图片（base64）
    expect(elements).toHaveLength(2)

    // 第一个元素是 <p>，文本不包含 Markdown 图片语法
    const textContent = elements[0].toString()
    expect(textContent).toContain('来自: 主页 / X')
    expect(textContent).not.toContain('![')
    expect(textContent).not.toContain('pbs.twimg.com')

    // 第二个元素是 <image>，base64 data URI
    const imgStr = elements[1].toString()
    expect(imgStr).toContain('data:image/jpeg;base64,')
  })

  it('纯文本无图片时只返回文本元素', async () => {
    const text = '纯文字消息'
    const msg = makeMsg({ message: '纯文字消息' })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    expect(elements).toHaveLength(1)
    expect(elements[0].toString()).toContain('纯文字消息')
  })

  it('图片下载失败时应回退到原始 URL', async () => {
    mockFailedDownload()

    const text = '标题\n![](https://pbs.twimg.com/media/fail.jpg)'
    const msg = makeMsg({ message: '![](https://pbs.twimg.com/media/fail.jpg)' })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    // 文本（已清理）+ 图片（URL 回退）
    expect(elements).toHaveLength(2)
    expect(elements[0].toString()).not.toContain('![')

    const imgStr = elements[1].toString()
    expect(imgStr).toContain('https://pbs.twimg.com/media/fail.jpg')
    expect(imgStr).not.toContain('base64')
  })

  it('图片下载异常时应回退到原始 URL', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any

    const text = '标题\n![](https://example.com/error.jpg)'
    const msg = makeMsg({ message: '![](https://example.com/error.jpg)' })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    expect(elements).toHaveLength(2)
    const imgStr = elements[1].toString()
    expect(imgStr).toContain('https://example.com/error.jpg')
  })

  it('仅有图片无文字时只返回图片元素', async () => {
    mockSuccessfulDownload()

    const text = '![](https://example.com/only-img.jpg)'
    const msg = makeMsg({ message: '![](https://example.com/only-img.jpg)' })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    // cleanedText 为空，不生成 <p>，只有图片
    expect(elements).toHaveLength(1)
    expect(elements[0].toString()).toContain('data:image/jpeg;base64,')
  })

  it('应处理多张图片', async () => {
    mockSuccessfulDownload()

    const text = '多图消息 ![1](https://a.com/1.jpg) ![2](https://b.com/2.png)'
    const msg = makeMsg({ message: '![1](https://a.com/1.jpg) ![2](https://b.com/2.png)' })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    // 1 文本 + 2 图片
    expect(elements).toHaveLength(3)
    expect(elements[0].toString()).toContain('多图消息')
    expect(elements[0].toString()).not.toContain('![')
    expect(elements[1].toString()).toContain('data:image/jpeg;base64,')
    expect(elements[2].toString()).toContain('data:image/jpeg;base64,')
  })

  it('应同时从 extras 和 Markdown 提取图片（去重）', async () => {
    mockSuccessfulDownload()

    const sharedUrl = 'https://shared.com/img.jpg'
    const markdownOnlyUrl = 'https://markdown.com/a.jpg'
    const extrasOnlyUrl = 'https://extras.com/b.png'

    const text = `文字 ${sharedUrl} ${markdownOnlyUrl}`
    const msg = makeMsg({
      message: `![s](${sharedUrl}) ![m](${markdownOnlyUrl})`,
      extras: {
        'client::display': {
          images: [sharedUrl, extrasOnlyUrl],
        },
      },
    })
    const config = makeConfig()

    const elements = await buildKoishiElements(text, msg, config)

    // 找出所有图片元素
    const imgElements = elements.filter((el) => el.attrs?.url)
    // 去重后应该 3 个 URL（shared, markdown, extras）
    expect(imgElements).toHaveLength(3)
  })

  it('应使用配置的代理下载图片', async () => {
    mockSuccessfulDownload()

    const text = '![](https://pbs.twimg.com/media/proxy-test.jpg)'
    const msg = makeMsg({ message: '![](https://pbs.twimg.com/media/proxy-test.jpg)' })
    const config = makeConfig({ imageProxy: 'http://127.0.0.1:17890' })

    const elements = await buildKoishiElements(text, msg, config)

    // 验证 fetch 被调用（代理逻辑在 downloadImage 内部）
    expect(global.fetch).toHaveBeenCalled()
    // 图片应成功下载并转 base64
    expect(elements).toHaveLength(1)
    expect(elements[0].toString()).toContain('data:image/jpeg;base64,')
  })

  it('空文本空消息应返回空数组', async () => {
    const msg = makeMsg({ message: '' })
    const config = makeConfig()

    const elements = await buildKoishiElements('', msg, config)

    expect(elements).toEqual([])
  })
})
