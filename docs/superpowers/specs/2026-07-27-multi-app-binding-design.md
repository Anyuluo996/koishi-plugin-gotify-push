# 一个群同时绑定多个 Gotify App —— 设计文档

**日期**: 2026-07-27
**状态**: 已确认，待实现
**范围**: 推送侧（Koishi → Gotify）+ 监听侧（Gotify → Koishi）对称改动

## 1. 背景与问题

当前插件虽然底层消息路由已支持一对多，但「开启」命令人为限制了一个频道只能绑定一个 app：

- `commands.ts:66-87`（推送开启）：查到当前频道已有绑定就**覆盖更新第一条**记录
- `listener-commands.ts:44-83`（监听开启）：同样的覆盖逻辑

结果：用户想让一个群同时推送/监听多个 Gotify app 时，新绑定会覆盖旧绑定。

## 2. 关键观察：底层路由已就绪

本次改动最省心的部分——路由层**完全无需改动**：

- **监听侧** `listener.ts:88-100`：已用 `ctx.database.get('gotify_listener', { serverName, appName, enabled: true })` 查数组，并 `for (const listener of listeners)` 循环路由到每个绑定频道
- **推送侧** `middleware.ts:31-128`：已查当前频道的所有 enabled 订阅并循环推送

瓶颈**只在「开启」命令的覆盖逻辑**，以及「关闭/删除」命令的无参数设计。

## 3. 设计决策（已与用户确认）

| 决策点 | 选择 |
|--------|------|
| 改动范围 | 推送侧 + 监听侧对称改 |
| 重复绑定处理 | 拒绝重复，提示「已绑定」 |
| 关闭/删除语义 | 严格模式：必须传 app 名或 `all` |
| 无参行为 | 必须传参，不传参报用法错误 |

## 4. 命令接口变更

| 命令 | 现签名 | 新签名 | 行为变化 |
|------|--------|--------|---------|
| `gotify开启推送` | `<server> <app>` | 不变 | 去覆盖 → 查重+新增 |
| `gotify关闭推送` | 无参 | `<appName\|all>` | 必填，按 app 关闭或 all 关全部 |
| `gotify删除推送` | 无参 | `<appName\|all>` | 必填，按 app 删除或 all 删全部 |
| `gotify监听开启` | `<server> <app>` | 不变 | 去覆盖 → 查重+新增 |
| `gotify监听关闭` | 无参 | `<appName\|all>` | 必填，按 app 关闭或 all 关全部 |
| `gotify监听删除` | 无参 | `<appName\|all>` | 必填，按 app 删除或 all 删全部 |

`gotify推送状态` / `gotify监听状态` / `gotify推送列表` / `gotify监听列表`：签名不变。

## 5. 开启命令逻辑（推送侧为例，监听侧对称）

```ts
// 校验 server / app（保留现有逻辑）
// ...

// 查重：同一频道 + 同一 server + 同一 app
const existing = await ctx.database.get('gotify_subscription', {
  platform: session.platform,
  channelId: session.channelId,
  serverName,
  appName,
})

if (existing.length > 0) {
  if (existing[0].enabled) {
    return `⚠️ 当前频道已绑定 ${serverName}/${appName}（且已开启），无需重复绑定`
  }
  // 存在但已关闭 → 重新开启
  await ctx.database.set('gotify_subscription', existing[0].id, {
    enabled: true,
    scope,
    guildId: session.guildId || '',
  })
  return `✅ 已重新开启 ${serverName}/${appName}`
}

// 不存在 → 新增（一个频道可累积多条不同 app 的绑定）
await ctx.database.create('gotify_subscription', {
  platform: session.platform,
  selfId: session.selfId,
  channelId: session.channelId,
  guildId: session.guildId || '',
  serverName,
  appName,
  enabled: config.defaultEnabled,
  scope,
  createdAt: new Date(),
})
```

监听侧（`gotify_listener` 表）完全对称，`enabled` 创建时固定为 `true`（监听无 `defaultEnabled` 配置项）。

## 6. 关闭/删除命令逻辑（推送侧为例，监听侧对称）

```ts
// gotify关闭推送 <appName|all>
if (!appName) {
  return '用法: gotify关闭推送 <应用名|all>\n\n使用 gotify推送状态 查看当前频道已绑定的应用'
}

if (appName === 'all') {
  const subs = await ctx.database.get('gotify_subscription', {
    platform: session.platform,
    channelId: session.channelId,
    enabled: true,
  })
  if (subs.length === 0) return '当前频道没有已开启的推送绑定'
  for (const sub of subs) {
    await ctx.database.set('gotify_subscription', sub.id, { enabled: false })
  }
  return `✅ 已关闭当前频道全部 ${subs.length} 个推送绑定`
}

// 精确匹配 app
const subs = await ctx.database.get('gotify_subscription', {
  platform: session.platform,
  channelId: session.channelId,
  appName,
})
if (subs.length === 0) {
  // 列出当前频道已绑定的 app 供参考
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
```

删除命令（`gotify删除推送` / `gotify监听删除`）逻辑相同，只是用 `ctx.database.remove` 代替 `set(..., { enabled: false })`，`all` 分支删除当前频道所有绑定。

## 7. 状态展示措辞微调

`gotify推送状态` / `gotify监听状态` 的循环逻辑本就支持多条，仅把标题措辞从「共 N 条」改为「共 N 个应用」，让一对多场景更清晰：

```
当前频道推送状态（共 3 个应用）:

✅ 已开启
  服务器: home
  应用: alerts
  ...

✅ 已开启
  服务器: cloud
  应用: log-bot
  ...
```

`gotify推送列表` / `gotify监听列表`（全局视图）无需改动。

## 8. 帮助文本更新

- `commands.ts:8-32` 根命令帮助：四个命令说明补上 `<应用名|all>` 参数
- `index.ts` 的 `usage` 文档表格同步更新

## 9. 向后兼容性

**数据库表结构完全不变**。`gotify_subscription` / `gotify_listener` 本就没有「一个频道一条」的唯一约束，是命令层人为覆盖导致的。

- ✅ 老数据（每频道最多一条）继续正常工作
- ✅ 新增绑定直接 `create` 新行，不影响老行
- ✅ 关闭/删除按 app 精确匹配，老数据那条记录的 `appName` 字段本来就存在
- ✅ 无需迁移脚本

## 10. 测试策略

利用现有 `tests/unit/_helpers.ts` 的 `makeDb` / `makeCtx` / `findCommand` 工具。新增/补充以下场景：

**开启命令**：
- 重复绑定同一对 server+app（已开启）→ 提示「无需重复绑定」，不新增行
- 重复绑定同一对（已关闭）→ 重新开启，不新增行
- 绑定不同 app → 各自新增独立行，互不影响
- 一个频道累积多个绑定后，全部能在状态命令中列出

**关闭/删除命令**：
- 无参 → 返回用法提示
- `all` → 操作当前频道所有绑定
- 精确 app 名 → 只操作匹配的绑定
- 找不到的 app 名 → 提示并列出已绑定 app
- `gotify推送测试` 在多绑定场景下逐个测试（现有逻辑已支持，补充断言）

跑一遍现有 `npm test` 确保无回归。

## 11. 改动文件清单

| 文件 | 改动 |
|------|------|
| `src/commands.ts` | 开启命令去覆盖改查重；关闭/删除加 app 参数；状态措辞；帮助文本 |
| `src/listener-commands.ts` | 开启命令去覆盖改查重；关闭/删除加 app 参数；状态措辞 |
| `src/index.ts` | `usage` 文档表格更新 |
| `src/listener.ts` | **无改动**（路由已就绪） |
| `src/middleware.ts` | **无改动**（路由已就绪） |
| `src/config.ts` | **无改动** |
| `tests/unit/commands.test.ts` | 补充多绑定场景测试 |
| `tests/unit/middleware.test.ts` | 视情况补充（路由逻辑未变，主要回归） |

## 12. 不做的事（YAGNI）

- 不加「批量开启多个 app」的命令（用户可多次执行开启命令）
- 不加按 server 维度的关闭/删除（按 app 粒度已足够）
- 不引入绑定数量上限（数据库本就支持任意多条）
- 不改命令别名
- 不动数据库 schema
