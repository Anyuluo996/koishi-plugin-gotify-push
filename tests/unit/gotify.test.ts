import {
  sendGotifyMessage,
  resolveServer,
  resolveApp,
  resolveEffectivePriority,
  extractPlainText,
  formatTemplate,
} from '../../src/gotify'
import type { GotifyServer, GotifyApp } from '../../src/config'

// ─── sendGotifyMessage ─────────────────────────────────────────

describe('sendGotifyMessage', () => {
  let originalFetch: typeof global.fetch
  let fetchCalls: any[]

  beforeAll(() => {
    originalFetch = global.fetch
  })

  afterAll(() => {
    global.fetch = originalFetch
  })

  beforeEach(() => {
    fetchCalls = []
  })

  function mockFetch(response: { ok: boolean; status?: number; statusText?: string }) {
    global.fetch = jest.fn().mockImplementation(async (url: string, init: any) => {
      fetchCalls.push({ url, init })
      return response
    }) as any
  }

  it('成功推送应返回 true', async () => {
    mockFetch({ ok: true })

    const result = await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com',
      appToken: 'TOKEN123',
      title: '测试标题',
      message: '测试消息',
      priority: 5,
    })

    expect(result).toBe(true)
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0].url).toBe('https://gotify.example.com/message?token=TOKEN123')

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.title).toBe('测试标题')
    expect(body.message).toBe('测试消息')
    expect(body.priority).toBe(5)
    expect(body.extras).toBeUndefined()
  })

  it('应正确处理服务器地址末尾的斜杠', async () => {
    mockFetch({ ok: true })

    await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com///',
      appToken: 'TOKEN',
      title: 'T',
      message: 'M',
      priority: 1,
    })

    expect(fetchCalls[0].url).toBe('https://gotify.example.com/message?token=TOKEN')
  })

  it('HTTP 错误应返回 false', async () => {
    mockFetch({ ok: false, status: 401, statusText: 'Unauthorized' })

    const result = await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com',
      appToken: 'BAD',
      title: 'T',
      message: 'M',
      priority: 1,
    })

    expect(result).toBe(false)
  })

  it('网络异常应返回 false', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as any

    const result = await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com',
      appToken: 'T',
      title: 'T',
      message: 'M',
      priority: 1,
    })

    expect(result).toBe(false)
  })

  it('带 extras 时应包含在请求体中', async () => {
    mockFetch({ ok: true })

    const extras = { 'client::display': { contentType: 'text/markdown' } }
    await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com',
      appToken: 'TOKEN',
      title: 'T',
      message: 'M',
      priority: 5,
      extras,
    })

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.extras).toEqual(extras)
  })

  it('空 extras 对象不应包含在请求体中', async () => {
    mockFetch({ ok: true })

    await sendGotifyMessage({
      serverUrl: 'https://gotify.example.com',
      appToken: 'TOKEN',
      title: 'T',
      message: 'M',
      priority: 5,
      extras: {},
    })

    const body = JSON.parse(fetchCalls[0].init.body)
    expect(body.extras).toBeUndefined()
  })
})

// ─── resolveServer ─────────────────────────────────────────────

describe('resolveServer', () => {
  const servers: GotifyServer[] = [
    { name: 'home', url: 'https://gotify.home.local', defaultPriority: 5 },
    { name: 'cloud', url: 'https://gotify.cloud.com', defaultPriority: 3 },
  ]

  it('应按名称查找服务器', () => {
    const result = resolveServer(servers, 'home')
    expect(result).toBeDefined()
    expect(result!.name).toBe('home')
    expect(result!.url).toBe('https://gotify.home.local')
  })

  it('找不到时应返回 undefined', () => {
    expect(resolveServer(servers, 'nonexistent')).toBeUndefined()
  })

  it('空数组应返回 undefined', () => {
    expect(resolveServer([], 'home')).toBeUndefined()
  })
})

// ─── resolveApp ────────────────────────────────────────────────

describe('resolveApp', () => {
  const apps: GotifyApp[] = [
    { name: 'qq-group', server: 'home', token: 'T1', priority: 0 },
    { name: 'alerts', server: 'cloud', token: 'T2', priority: 8 },
  ]

  it('应按名称查找应用', () => {
    const result = resolveApp(apps, 'qq-group')
    expect(result).toBeDefined()
    expect(result!.name).toBe('qq-group')
    expect(result!.server).toBe('home')
  })

  it('找不到时应返回 undefined', () => {
    expect(resolveApp(apps, 'missing')).toBeUndefined()
  })
})

// ─── resolveEffectivePriority ──────────────────────────────────

describe('resolveEffectivePriority', () => {
  const server: GotifyServer = { name: 'test', url: 'https://test.com', defaultPriority: 5 }

  it('应用优先级 > 0 时应使用应用值', () => {
    const app: GotifyApp = { name: 'a', server: 'test', token: 'T', priority: 8 }
    expect(resolveEffectivePriority(server, app)).toBe(8)
  })

  it('应用优先级为 0 时应使用服务器默认值', () => {
    const app: GotifyApp = { name: 'a', server: 'test', token: 'T', priority: 0 }
    expect(resolveEffectivePriority(server, app)).toBe(5)
  })

  it('应用优先级为负数时应使用服务器默认值', () => {
    const app: GotifyApp = { name: 'a', server: 'test', token: 'T', priority: -1 }
    expect(resolveEffectivePriority(server, app)).toBe(5)
  })
})

// ─── extractPlainText ──────────────────────────────────────────

describe('extractPlainText', () => {
  it('应提取纯文本消息', () => {
    expect(extractPlainText('Hello World')).toBe('Hello World')
  })

  it('应转换 @ 元素为 @名称', () => {
    expect(extractPlainText('<at id="123" name="张三"/>你好')).toBe('@张三你好')
  })

  it('应处理无 name 的 @ 元素', () => {
    expect(extractPlainText('<at id="123"/>你好')).toBe('@你好')
  })

  it('应转换图片元素（url 属性）', () => {
    expect(extractPlainText('<img url="https://example.com/a.jpg"/>')).toBe('[图片: https://example.com/a.jpg]')
    expect(extractPlainText('<img/>')).toBe('[图片]')
  })

  it('应转换语音、视频、文件、表情元素', () => {
    expect(extractPlainText('<audio src="x"/>')).toBe('[语音]')
    expect(extractPlainText('<video src="x"/>')).toBe('[视频]')
    expect(extractPlainText('<file src="x"/>')).toBe('[文件]')
    expect(extractPlainText('<face id="1"/>')).toBe('[表情]')
  })

  it('应去除所有未知 HTML 标签', () => {
    expect(extractPlainText('<b>bold</b>')).toBe('bold')
    expect(extractPlainText('<unknown>text</unknown>')).toBe('text')
  })

  it('应处理混合内容', () => {
    const content = '<at id="1" name="A"/> 看看<img url="https://x.com/y.jpg"/> 好看吗'
    const result = extractPlainText(content)
    expect(result).toBe('@A 看看[图片: https://x.com/y.jpg] 好看吗')
  })

  it('空字符串应返回空字符串', () => {
    expect(extractPlainText('')).toBe('')
  })

  it('应去除首尾空白', () => {
    expect(extractPlainText('  hello  ')).toBe('hello')
  })
})

// ─── formatTemplate ────────────────────────────────────────────

describe('formatTemplate', () => {
  it('应替换所有匹配的占位符', () => {
    const template = '[{scope}] {channelName} - {username}'
    const vars = { scope: '群聊', channelName: '测试群', username: '张三' }
    expect(formatTemplate(template, vars)).toBe('[群聊] 测试群 - 张三')
  })

  it('未匹配的占位符应替换为空字符串', () => {
    const template = 'Hello {name}, {unknown}'
    const vars = { name: 'World' }
    expect(formatTemplate(template, vars)).toBe('Hello World, ')
  })

  it('无占位符时应原样返回', () => {
    expect(formatTemplate('plain text', {})).toBe('plain text')
  })

  it('空模板应返回空字符串', () => {
    expect(formatTemplate('', { a: 'b' })).toBe('')
  })

  it('空变量对象应保留原始占位符结构但替换为空', () => {
    expect(formatTemplate('{a}{b}', {})).toBe('')
  })
})
