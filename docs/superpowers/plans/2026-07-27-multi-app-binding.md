# 一个群绑定多个 Gotify App 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让一个 Koishi 频道（群/私聊）能同时绑定多个 Gotify app，推送侧和监听侧对称支持。

**Architecture:** 底层消息路由（`listener.ts` / `middleware.ts`）已按数组查询并循环分发，天然支持一对多。瓶颈只在「开启」命令的覆盖逻辑和「关闭/删除」命令的无参数设计。本计划只动命令层（`commands.ts` / `listener-commands.ts`），路由层零改动。

**Tech Stack:** TypeScript, Koishi 4, Jest + ts-jest, 内存 db mock 测试模式

**Spec:** `docs/superpowers/specs/2026-07-27-multi-app-binding-design.md`

---

## 测试调用约定（所有任务通用）

现有测试调用模式（来自 `tests/unit/commands.test.ts`）：

```ts
const cmd = findCommand(ctx, '完整命令签名')
const result = await cmd.action({ session, options: {} }, ...args)
// result 是命令返回的字符串
```

`findCommand` 用**完整命令签名字符串**定位命令（如 `'gotify关闭推送 <appName:string>'`），不是简短名。所以改命令签名后，测试里的 `findCommand` 参数也要同步更新。

`db.rows` 是内存数组，直接 push 种子数据；`db.set` / `db.remove` / `db.create` 是 jest.fn，可断言调用次数。

---

## Task 1: 推送侧——开启命令改为查重 + 新增

**Files:**
- Modify: `src/commands.ts:35-111`（`gotify开启推送` 的 action）
- Test: `tests/unit/commands.test.ts:95-123`（更新「已存在订阅时应更新而非创建」用例）

**背景：** 现有逻辑查当前频道**任意**已有订阅就覆盖第一条 → 改为查「同 server+app」精确匹配，命中则提示/重开，未命中则新增。

### Step 1: 更新现有测试「已存在订阅时应更新而非创建」→ 改名为「同一对 server+app 已存在（已关闭）时应重新开启」

- [ ] **修改 `tests/unit/commands.test.ts:95-123`**

把现有用例改为测「同 server+app 已关闭 → 重新开启」语义。注意种子数据现在用的是 `home/qq-group`，但命令调用改成了 `cloud/alerts`（旧行为是覆盖成 cloud/alerts）。新行为下，`cloud/alerts` 与种子 `home/qq-group` 是不同 app，应当**新增**而非覆盖。所以这个用例本身要拆成两个：本步先改造成「同 app 重开」。

替换整个 `it('已存在订阅时应更新而非创建' ...)` 用例（95-123 行）为：

```ts
  it('同一对 server+app 已存在（已关闭）时应重新开启而非新增', async () => {
    const config = makeConfig()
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
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已重新开启')
    expect(result).toContain('服务器: home')
    expect(result).toContain('应用: qq-group')
    // 不应新增行，应原地 set
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0]).toMatchObject({
      id: 1,
      serverName: 'home',
      appName: 'qq-group',
      enabled: true,
    })
  })

  it('同一对 server+app 已存在（已开启）时应提示无需重复绑定', async () => {
    const config = makeConfig()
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
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'home', 'qq-group')

    expect(result).toContain('已绑定')
    expect(result).toContain('无需重复绑定')
    expect(db.rows).toHaveLength(1)
    expect(db.create).not.toHaveBeenCalled()
  })
```

### Step 2: 新增测试「绑定不同 app 时各自独立新增」

- [ ] **在 `describe('gotify开启推送')` 块末尾（`commands.test.ts:188` 行 `defaultEnabled=false` 用例之后）追加：**

```ts
  it('同一频道绑定不同 app 时应各自独立新增', async () => {
    const config = makeConfig()
    const db = makeDb()
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify开启推送 <serverName:string> <appName:string>')

    await cmd.action({ session, options: {} }, 'home', 'qq-group')
    await cmd.action({ session, options: {} }, 'cloud', 'alerts')

    expect(db.rows).toHaveLength(2)
    expect(db.rows[0]).toMatchObject({ serverName: 'home', appName: 'qq-group', enabled: true })
    expect(db.rows[1]).toMatchObject({ serverName: 'cloud', appName: 'alerts', enabled: true })
  })
```

### Step 3: 运行测试，确认失败

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify开启推送" 2>&1 | tail -30`
- [ ] **Expected:** 三个用例中，前两个失败（旧实现返回「已更新推送配置」而非「已重新开启」/「已绑定」），第三个失败（旧实现第二次调用会覆盖，rows 仍为 1）。

### Step 4: 实现——改写 `commands.ts` 开启命令的查重逻辑

- [ ] **修改 `src/commands.ts:65-87`**

定位现有代码（65-87 行）：

```ts
      // 查找已有订阅
      const existing = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (existing.length > 0) {
        // 更新已有订阅
        await ctx.database.set('gotify_subscription', existing[0].id, {
          serverName,
          appName,
          enabled: true,
          scope,
          guildId: session.guildId || '',
        })
        return [
          `✅ 已更新推送配置`,
          `服务器: ${serverName}`,
          `应用: ${appName}`,
          `范围: ${scopeLabel}`,
          `优先级: ${resolveEffectivePriority(server, app)}`,
        ].join('\n')
      }

      // 创建新订阅
      await ctx.database.create('gotify_subscription', {
```

替换为（查重条件加 `serverName + appName`，分支改为「已开启提示 / 已关闭重开」）：

```ts
      // 查重：同一频道 + 同一 server + 同一 app
      const existing = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
        serverName,
        appName,
      })

      if (existing.length > 0) {
        if (existing[0].enabled) {
          return [
            `⚠️ 当前频道已绑定 ${serverName}/${appName}（且已开启），无需重复绑定`,
            ``,
            `使用 gotify推送状态 查看当前频道所有绑定`,
          ].join('\n')
        }
        // 已存在但已关闭 → 重新开启
        await ctx.database.set('gotify_subscription', existing[0].id, {
          enabled: true,
          scope,
          guildId: session.guildId || '',
        })
        return [
          `✅ 已重新开启`,
          `服务器: ${serverName}`,
          `应用: ${appName}`,
          `范围: ${scopeLabel}`,
          `优先级: ${resolveEffectivePriority(server, app)}`,
        ].join('\n')
      }

      // 创建新订阅（一个频道可累积多个不同 app 的绑定）
      await ctx.database.create('gotify_subscription', {
```

### Step 5: 运行测试，确认通过

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify开启推送" 2>&1 | tail -20`
- [ ] **Expected:** `gotify开启推送` describe 块全部 PASS。

### Step 6: 提交

```bash
git add src/commands.ts tests/unit/commands.test.ts
git commit -m "feat(push): enable command supports multiple app bindings per channel"
```

---

## Task 2: 推送侧——关闭命令改为按 app 精确操作

**Files:**
- Modify: `src/commands.ts:113-141`（`gotify关闭推送` 的声明与 action）+ 根命令帮助 `src/commands.ts:8-32`
- Test: `tests/unit/commands.test.ts:191-238`（关闭推送用例块）

**背景：** 现命令无参数，关闭当前频道所有订阅 → 改为 `<appName:string>` 必填，支持 `all` 关闭全部或精确 app。

### Step 1: 更新命令注册断言与现有关闭用例

- [ ] **修改 `tests/unit/commands.test.ts:23-24`（命令注册断言）**

把：
```ts
    expect(registered).toContain('gotify关闭推送')
```
改为：
```ts
    expect(registered).toContain('gotify关闭推送 <appName:string>')
```

- [ ] **修改 `tests/unit/commands.test.ts:43`（authority 断言）**

把：
```ts
    expect(findAuth('gotify关闭推送')).toBe(2)
```
改为：
```ts
    expect(findAuth('gotify关闭推送 <appName:string>')).toBe(2)
```

- [ ] **替换整个 `describe('gotify关闭推送')` 块（191-238 行）为：**

```ts
// ─── gotify关闭推送 ────────────────────────────────────────────

describe('gotify关闭推送', () => {
  it('传 all 时应关闭当前频道所有已开启的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已关闭当前频道全部')
    expect(result).toContain('2')
    expect(db.set).toHaveBeenCalledTimes(2)
    expect(db.rows.every((r) => !r.enabled)).toBe(true)
  })

  it('传精确 app 名时应只关闭匹配的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已关闭 alerts')
    expect(db.set).toHaveBeenCalledTimes(1)
    expect(db.rows[0].enabled).toBe(true)
    expect(db.rows[1].enabled).toBe(false)
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify关闭推送')
    expect(result).toContain('<应用名|all>')
  })

  it('app 名未绑定时应提示并列出已绑定应用', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('未绑定应用 "alerts"')
    expect(result).toContain('qq-group')
  })

  it('all 时若无已开启订阅应提示', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: false, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify关闭推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('没有已开启')
    expect(db.set).not.toHaveBeenCalled()
  })
})
```

### Step 2: 运行测试，确认失败

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify关闭推送" 2>&1 | tail -20`
- [ ] **Expected:** `findCommand` 因签名变更找不到命令而报错（`Command ... not found`），所有用例失败。

### Step 3: 实现——改写 `commands.ts` 关闭命令

- [ ] **修改 `src/commands.ts:113-141`**

定位现有代码：

```ts
  // 关闭推送
  ctx.command('gotify关闭推送', '关闭当前频道的推送', { authority: 2 })
    .alias('gotify关闭')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (subs.length === 0) {
        return '当前频道未配置推送\n使用 gotify开启推送 <服务器名> <应用名> 来开启'
      }

      const disabled = subs.filter((s) => !s.enabled)
      if (disabled.length === subs.length) {
        return '当前频道推送已处于关闭状态'
      }

      // 关闭所有该频道的订阅
      for (const sub of subs) {
        if (sub.enabled) {
          await ctx.database.set('gotify_subscription', sub.id, { enabled: false })
        }
      }

      return '✅ 已关闭当前频道推送\n使用 gotify开启推送 可重新开启'
    })
```

替换为：

```ts
  // 关闭推送
  ctx.command('gotify关闭推送 <appName:string>', '关闭当前频道指定应用的推送（传 all 关闭全部）', { authority: 2 })
    .alias('gotify关闭')
    .action(async ({ session }, appName) => {
      if (!session) return '无法获取会话信息'
      if (!appName) {
        return '用法: gotify关闭推送 <应用名|all>\n\n使用 gotify推送状态 查看当前频道已绑定的应用'
      }

      if (appName === 'all') {
        const enabledSubs = await ctx.database.get('gotify_subscription', {
          platform: session.platform,
          channelId: session.channelId,
          enabled: true,
        })
        if (enabledSubs.length === 0) {
          return '当前频道没有已开启的推送绑定'
        }
        for (const sub of enabledSubs) {
          await ctx.database.set('gotify_subscription', sub.id, { enabled: false })
        }
        return `✅ 已关闭当前频道全部 ${enabledSubs.length} 个推送绑定`
      }

      // 精确匹配 app
      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      if (subs.length === 0) {
        const allSubs = await ctx.database.get('gotify_subscription', {
          platform: session.platform,
          channelId: session.channelId,
        })
        const bound = allSubs.map((s) => s.appName).join(', ') || '无'
        return `当前频道未绑定应用 "${appName}"\n已绑定的应用: ${bound}`
      }
      for (const sub of subs) {
        await ctx.database.set('gotify_subscription', sub.id, { enabled: false })
      }
      return `✅ 已关闭 ${appName} 的推送`
    })
```

### Step 4: 运行测试，确认通过

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify关闭推送" 2>&1 | tail -15`
- [ ] **Expected:** PASS（5 个用例全过）。

### Step 5: 提交

```bash
git add src/commands.ts tests/unit/commands.test.ts
git commit -m "feat(push): close command takes app name or all"
```

---

## Task 3: 推送侧——删除命令改为按 app 精确操作

**Files:**
- Modify: `src/commands.ts:143-164`（`gotify删除推送` 的声明与 action）
- Test: `tests/unit/commands.test.ts:240-272`（删除推送用例块）

### Step 1: 更新命令注册断言与删除用例

- [ ] **修改 `tests/unit/commands.test.ts:25`（命令注册断言）**

把：
```ts
    expect(registered).toContain('gotify删除推送')
```
改为：
```ts
    expect(registered).toContain('gotify删除推送 <appName:string>')
```

- [ ] **修改 `tests/unit/commands.test.ts:44`（authority 断言）**

把：
```ts
    expect(findAuth('gotify删除推送')).toBe(3)
```
改为：
```ts
    expect(findAuth('gotify删除推送 <appName:string>')).toBe(3)
```

- [ ] **替换整个 `describe('gotify删除推送')` 块（240-272 行）为：**

```ts
// ─── gotify删除推送 ────────────────────────────────────────────

describe('gotify删除推送', () => {
  it('传 all 时应删除当前频道所有订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'all')

    expect(result).toContain('已删除当前频道全部')
    expect(result).toContain('2')
    expect(db.rows).toHaveLength(0)
  })

  it('传精确 app 名时应只删除匹配的订阅', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push(
      { id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() },
      { id: 2, platform: 'onebot', channelId: 'group-1', serverName: 'cloud', appName: 'alerts', enabled: true, scope: 'group', createdAt: new Date() },
    )
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('已删除 alerts')
    expect(db.rows).toHaveLength(1)
    expect(db.rows[0].appName).toBe('qq-group')
  })

  it('缺参数时应提示用法', async () => {
    const config = makeConfig()
    const ctx = makeCtx({ db: makeDb() })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, '')

    expect(result).toContain('用法: gotify删除推送')
    expect(result).toContain('<应用名|all>')
  })

  it('app 名未绑定时应提示并列出已绑定应用', async () => {
    const config = makeConfig()
    const db = makeDb()
    db.rows.push({ id: 1, platform: 'onebot', channelId: 'group-1', serverName: 'home', appName: 'qq-group', enabled: true, scope: 'group', createdAt: new Date() })
    const ctx = makeCtx({ db })
    registerCommands(ctx, config)

    const session = makeSession()
    const cmd = findCommand(ctx, 'gotify删除推送 <appName:string>')
    const result = await cmd.action({ session, options: {} }, 'alerts')

    expect(result).toContain('未绑定应用 "alerts"')
    expect(result).toContain('qq-group')
    expect(db.rows).toHaveLength(1)
  })
})
```

### Step 2: 运行测试，确认失败

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify删除推送" 2>&1 | tail -15`
- [ ] **Expected:** FAIL（命令签名变更导致 `findCommand` 找不到）。

### Step 3: 实现——改写 `commands.ts` 删除命令

- [ ] **修改 `src/commands.ts:143-164`**

定位现有代码：

```ts
  // 删除推送配置
  ctx.command('gotify删除推送', '删除当前频道的推送配置', { authority: 3 })
    .alias('gotify删除')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (subs.length === 0) {
        return '当前频道未配置推送'
      }

      await ctx.database.remove('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
      })

      return `✅ 已删除当前频道的 ${subs.length} 条推送配置`
    })
```

替换为：

```ts
  // 删除推送配置
  ctx.command('gotify删除推送 <appName:string>', '删除当前频道指定应用的推送配置（传 all 删除全部）', { authority: 3 })
    .alias('gotify删除')
    .action(async ({ session }, appName) => {
      if (!session) return '无法获取会话信息'
      if (!appName) {
        return '用法: gotify删除推送 <应用名|all>\n\n使用 gotify推送状态 查看当前频道已绑定的应用'
      }

      if (appName === 'all') {
        const subs = await ctx.database.get('gotify_subscription', {
          platform: session.platform,
          channelId: session.channelId,
        })
        if (subs.length === 0) {
          return '当前频道未配置推送'
        }
        await ctx.database.remove('gotify_subscription', {
          platform: session.platform,
          channelId: session.channelId,
        })
        return `✅ 已删除当前频道全部 ${subs.length} 个推送配置`
      }

      // 精确匹配 app
      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      if (subs.length === 0) {
        const allSubs = await ctx.database.get('gotify_subscription', {
          platform: session.platform,
          channelId: session.channelId,
        })
        const bound = allSubs.map((s) => s.appName).join(', ') || '无'
        return `当前频道未绑定应用 "${appName}"\n已绑定的应用: ${bound}`
      }
      await ctx.database.remove('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      return `✅ 已删除 ${appName} 的推送配置`
    })
```

### Step 4: 运行测试，确认通过

- [ ] **Run:** `npx jest tests/unit/commands.test.ts -t "gotify删除推送" 2>&1 | tail -15`
- [ ] **Expected:** PASS（4 个用例全过）。

### Step 5: 提交

```bash
git add src/commands.ts tests/unit/commands.test.ts
git commit -m "feat(push): delete command takes app name or all"
```

---

## Task 4: 推送侧——状态命令措辞微调 + 根命令帮助更新

**Files:**
- Modify: `src/commands.ts:8-32`（根命令帮助文本）+ `src/commands.ts:204`（状态命令标题）
- Test: 现有 `gotify推送状态` 测试无需改动（断言的是子串包含，措辞从「条」改「个应用」不影响）

### Step 1: 更新状态命令标题措辞

- [ ] **修改 `src/commands.ts:204`**

定位：
```ts
      return [`当前频道推送状态 (共 ${subs.length} 条):`, '', ...lines].join('\n')
```
替换为：
```ts
      return [`当前频道推送状态（共 ${subs.length} 个应用）:`, '', ...lines].join('\n')
```

### Step 2: 更新根命令帮助文本

- [ ] **修改 `src/commands.ts:8-32`（根命令 action 的返回数组）**

定位帮助文本中的这几行：
```ts
        '  gotify关闭推送                      关闭当前频道推送',
        '  gotify删除推送                      删除当前频道推送配置',
```
替换为：
```ts
        '  gotify关闭推送 <应用名|all>           关闭当前频道指定应用的推送',
        '  gotify删除推送 <应用名|all>           删除当前频道指定应用的推送配置',
```

### Step 3: 运行全套推送测试，确认无回归

- [ ] **Run:** `npx jest tests/unit/commands.test.ts 2>&1 | tail -25`
- [ ] **Expected:** 全部 PASS。`gotify推送状态` 现有用例（断言 `已开启`/`home`/`qq-group`/`群聊` 子串）不受影响。

### Step 4: 提交

```bash
git add src/commands.ts
git commit -m "feat(push): update status wording and help text for multi-app"
```

---

## Task 5: 监听侧——开启命令改为查重 + 新增

**Files:**
- Modify: `src/listener-commands.ts:8-84`（`gotify监听开启` 的 action）
- Test: `tests/unit/listener-commands.test.ts`（需新建，目前不存在）

**背景：** 监听侧目前**没有测试文件**。本任务先建测试骨架并覆盖开启命令的查重逻辑。监听侧逻辑与推送侧对称，但 `enabled` 创建时固定为 `true`（无 `defaultEnabled` 配置）。

### Step 1: 新建监听命令测试文件，写开启命令的失败测试

- [ ] **创建 `tests/unit/listener-commands.test.ts`：**

```ts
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
```

### Step 2: 运行测试，确认失败

- [ ] **Run:** `npx jest tests/unit/listener-commands.test.ts 2>&1 | tail -20`
- [ ] **Expected:** 前 4 个用例失败（旧实现覆盖逻辑：第二次开启同 app 会更新而非提示；不同 app 会覆盖而非新增）。第 1、5 个可能通过（首创建和 token 校验逻辑未变）。

### Step 3: 实现——改写 `listener-commands.ts` 开启命令

- [ ] **修改 `src/listener-commands.ts:43-83`**

定位现有代码：

```ts
      // 查找已有监听绑定
      const existing = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (existing.length > 0) {
        await ctx.database.set('gotify_listener', existing[0].id, {
          serverName,
          appName,
          enabled: true,
          scope,
          guildId: session.guildId || '',
        })
        return [
          '✅ 已更新监听配置',
          `服务器: ${serverName}`,
          `应用: ${appName}`,
          `范围: ${scopeLabel}`,
        ].join('\n')
      }

      // 创建新绑定
      await ctx.database.create('gotify_listener', {
```

替换为：

```ts
      // 查重：同一频道 + 同一 server + 同一 app
      const existing = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
        serverName,
        appName,
      })

      if (existing.length > 0) {
        if (existing[0].enabled) {
          return [
            `⚠️ 当前频道已绑定 ${serverName}/${appName}（且已开启），无需重复绑定`,
            ``,
            `使用 gotify监听状态 查看当前频道所有绑定`,
          ].join('\n')
        }
        // 已存在但已关闭 → 重新开启
        await ctx.database.set('gotify_listener', existing[0].id, {
          enabled: true,
          scope,
          guildId: session.guildId || '',
        })
        return [
          '✅ 已重新开启',
          `服务器: ${serverName}`,
          `应用: ${appName}`,
          `范围: ${scopeLabel}`,
        ].join('\n')
      }

      // 创建新绑定（一个频道可累积多个不同 app 的绑定）
      await ctx.database.create('gotify_listener', {
```

### Step 4: 运行测试，确认通过

- [ ] **Run:** `npx jest tests/unit/listener-commands.test.ts 2>&1 | tail -15`
- [ ] **Expected:** PASS（5 个用例全过）。

### Step 5: 提交

```bash
git add src/listener-commands.ts tests/unit/listener-commands.test.ts
git commit -m "feat(listener): enable command supports multiple app bindings, add tests"
```

---

## Task 6: 监听侧——关闭/删除命令改为按 app 精确操作

**Files:**
- Modify: `src/listener-commands.ts:86-134`（关闭 + 删除命令）
- Test: `tests/unit/listener-commands.test.ts`（追加用例）

### Step 1: 追加关闭/删除命令的测试

- [ ] **在 `tests/unit/listener-commands.test.ts` 末尾追加：**

```ts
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
```

### Step 2: 运行测试，确认失败

- [ ] **Run:** `npx jest tests/unit/listener-commands.test.ts -t "gotify监听关闭|gotify监听删除" 2>&1 | tail -15`
- [ ] **Expected:** FAIL（命令签名变更导致 `findCommand` 找不到 `gotify监听关闭 <appName:string>`）。

### Step 3: 实现——改写 `listener-commands.ts` 关闭命令

- [ ] **修改 `src/listener-commands.ts:86-112`**

定位现有代码：

```ts
  // 关闭监听
  ctx.command('gotify监听关闭', '关闭当前频道的 Gotify 监听', { authority: 2 })
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const listeners = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (listeners.length === 0) {
        return '当前频道未配置监听\n使用 gotify监听开启 <服务器名> <应用名> 来开启'
      }

      const disabled = listeners.filter((l) => !l.enabled)
      if (disabled.length === listeners.length) {
        return '当前频道监听已处于关闭状态'
      }

      for (const listener of listeners) {
        if (listener.enabled) {
          await ctx.database.set('gotify_listener', listener.id, { enabled: false })
        }
      }

      return '✅ 已关闭当前频道监听\n使用 gotify监听开启 可重新开启'
    })
```

替换为：

```ts
  // 关闭监听
  ctx.command('gotify监听关闭 <appName:string>', '关闭当前频道指定应用的监听（传 all 关闭全部）', { authority: 2 })
    .action(async ({ session }, appName) => {
      if (!session) return '无法获取会话信息'
      if (!appName) {
        return '用法: gotify监听关闭 <应用名|all>\n\n使用 gotify监听状态 查看当前频道已绑定的应用'
      }

      if (appName === 'all') {
        const enabledListeners = await ctx.database.get('gotify_listener', {
          platform: session.platform,
          channelId: session.channelId,
          enabled: true,
        })
        if (enabledListeners.length === 0) {
          return '当前频道没有已开启的监听绑定'
        }
        for (const listener of enabledListeners) {
          await ctx.database.set('gotify_listener', listener.id, { enabled: false })
        }
        return `✅ 已关闭当前频道全部 ${enabledListeners.length} 个监听绑定`
      }

      // 精确匹配 app
      const listeners = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      if (listeners.length === 0) {
        const allListeners = await ctx.database.get('gotify_listener', {
          platform: session.platform,
          channelId: session.channelId,
        })
        const bound = allListeners.map((l) => l.appName).join(', ') || '无'
        return `当前频道未绑定应用 "${appName}"\n已绑定的应用: ${bound}`
      }
      for (const listener of listeners) {
        await ctx.database.set('gotify_listener', listener.id, { enabled: false })
      }
      return `✅ 已关闭 ${appName} 的监听`
    })
```

### Step 4: 实现——改写 `listener-commands.ts` 删除命令

- [ ] **修改 `src/listener-commands.ts:114-134`**

定位现有代码：

```ts
  // 删除监听配置
  ctx.command('gotify监听删除', '删除当前频道的监听配置', { authority: 3 })
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const listeners = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (listeners.length === 0) {
        return '当前频道未配置监听'
      }

      await ctx.database.remove('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
      })

      return `✅ 已删除当前频道的 ${listeners.length} 条监听配置`
    })
```

替换为：

```ts
  // 删除监听配置
  ctx.command('gotify监听删除 <appName:string>', '删除当前频道指定应用的监听配置（传 all 删除全部）', { authority: 3 })
    .action(async ({ session }, appName) => {
      if (!session) return '无法获取会话信息'
      if (!appName) {
        return '用法: gotify监听删除 <应用名|all>\n\n使用 gotify监听状态 查看当前频道已绑定的应用'
      }

      if (appName === 'all') {
        const listeners = await ctx.database.get('gotify_listener', {
          platform: session.platform,
          channelId: session.channelId,
        })
        if (listeners.length === 0) {
          return '当前频道未配置监听'
        }
        await ctx.database.remove('gotify_listener', {
          platform: session.platform,
          channelId: session.channelId,
        })
        return `✅ 已删除当前频道全部 ${listeners.length} 个监听配置`
      }

      // 精确匹配 app
      const listeners = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      if (listeners.length === 0) {
        const allListeners = await ctx.database.get('gotify_listener', {
          platform: session.platform,
          channelId: session.channelId,
        })
        const bound = allListeners.map((l) => l.appName).join(', ') || '无'
        return `当前频道未绑定应用 "${appName}"\n已绑定的应用: ${bound}`
      }
      await ctx.database.remove('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
        appName,
      })
      return `✅ 已删除 ${appName} 的监听配置`
    })
```

### Step 5: 运行测试，确认通过

- [ ] **Run:** `npx jest tests/unit/listener-commands.test.ts 2>&1 | tail -15`
- [ ] **Expected:** PASS（全部用例，含 Task 5 的开启命令用例）。

### Step 6: 提交

```bash
git add src/listener-commands.ts tests/unit/listener-commands.test.ts
git commit -m "feat(listener): close/delete commands take app name or all"
```

---

## Task 7: 监听侧——状态措辞微调 + usage 文档更新 + 全量回归

**Files:**
- Modify: `src/listener-commands.ts:175`（状态命令标题）+ `src/index.ts:38-46`（usage 表格）

### Step 1: 更新监听状态命令标题措辞

- [ ] **修改 `src/listener-commands.ts:175`**

定位：
```ts
      return [`当前频道监听状态 (共 ${listeners.length} 条):`, '', ...lines].join('\n')
```
替换为：
```ts
      return [`当前频道监听状态（共 ${listeners.length} 个应用）:`, '', ...lines].join('\n')
```

### Step 2: 更新 `index.ts` usage 文档表格

- [ ] **修改 `src/index.ts:38-46`（usage 字符串里的监听命令表格）**

定位：
```ts
| \`gotify监听开启 <服务器名> <应用名>\` | 绑定当前频道到 Gotify 应用 | 2 (管理员) |
| \`gotify监听关闭\` | 关闭当前频道监听 | 2 (管理员) |
| \`gotify监听删除\` | 删除当前频道监听配置 | 3 (主人) |
```
替换为：
```ts
| \`gotify监听开启 <服务器名> <应用名>\` | 绑定当前频道到 Gotify 应用 | 2 (管理员) |
| \`gotify监听关闭 <应用名>\|all\` | 关闭指定应用监听（all=全部） | 2 (管理员) |
| \`gotify监听删除 <应用名>\|all\` | 删除指定应用监听配置（all=全部） | 3 (主人) |
```

- [ ] **修改 `src/index.ts:28-36`（usage 字符串里的推送命令表格）**

定位：
```ts
| \`gotify关闭推送\` | 关闭当前频道推送 | 2 (管理员) |
| \`gotify删除推送\` | 删除当前频道推送配置 | 3 (主人) |
```
替换为：
```ts
| \`gotify关闭推送 <应用名>\|all\` | 关闭指定应用推送（all=全部） | 2 (管理员) |
| \`gotify删除推送 <应用名>\|all\` | 删除指定应用推送配置（all=全部） | 3 (主人) |
```

### Step 3: 全量测试 + 类型检查 + 构建

- [ ] **Run:** `npx jest 2>&1 | tail -25`
- [ ] **Expected:** 所有测试 PASS（commands.test.ts + listener-commands.test.ts + 其他既有测试无回归）。
- [ ] **Run:** `npx tsc --noEmit -p tsconfig.test.json 2>&1 | tail -10`
- [ ] **Expected:** 无类型错误。
- [ ] **Run:** `npm run build 2>&1 | tail -10`
- [ ] **Expected:** 构建成功，`lib/` 更新。

### Step 4: 提交 + 收尾

```bash
git add src/listener-commands.ts src/index.ts
git commit -m "docs: update listener status wording and usage docs for multi-app"
```

---

## 自审检查（计划作者已完成）

**Spec 覆盖：**
- ✅ §4 命令接口变更表 → Task 1-6 逐条覆盖
- ✅ §5 开启命令查重逻辑 → Task 1（推送）/ Task 5（监听）
- ✅ §6 关闭/删除逻辑 → Task 2-3（推送）/ Task 6（监听）
- ✅ §7 状态措辞 → Task 4（推送）/ Task 7（监听）
- ✅ §8 帮助文本 → Task 4（根命令）/ Task 7（usage）
- ✅ §9 向后兼容 → 全程不动 schema，老数据测试在既有用例中保留
- ✅ §10 测试策略 → 每个任务 TDD，先写测试再实现
- ✅ §11 路由层（listener.ts/middleware.ts）零改动 → 计划中确实未触碰

**类型一致性：** 命令签名 `gotify关闭推送 <appName:string>` 在测试断言、实现、findCommand 参数中三处一致；推送侧与监听侧签名对称。

**无占位符：** 每个步骤都有完整代码块和精确行号定位。
