import { Context } from 'koishi'
import type { Config } from './config'
import { resolveServer, resolveApp } from './gotify'

/** 注册所有 Gotify 监听命令（Gotify → Koishi 方向） */
export function registerListenerCommands(ctx: Context, config: Config) {
  // 开启监听
  ctx.command('gotify监听开启 <serverName:string> <appName:string>', '绑定当前频道到 Gotify 应用（接收该应用消息）', { authority: 2 })
    .alias('gotify监听')
    .action(async ({ session }, serverName, appName) => {
      if (!session) return '无法获取会话信息'
      if (!serverName || !appName) {
        return '用法: gotify监听开启 <服务器名> <应用名>\n\n使用 gotify服务器列表 查看可用的服务器和应用'
      }

      // 校验服务器
      const server = resolveServer(config.servers, serverName)
      if (!server) {
        const available = config.servers.map((s) => s.name).join(', ')
        return `未找到服务器 "${serverName}"\n可用服务器: ${available || '无'}`
      }

      // 校验服务器配了 Client Token
      if (!server.clientToken) {
        return `服务器 "${serverName}" 未配置 Client Token，无法监听\n请在插件设置中为该服务器填写 Client Token`
      }

      // 校验应用
      const app = resolveApp(config.apps, appName)
      if (!app) {
        const available = config.apps.map((a) => a.name).join(', ')
        return `未找到应用 "${appName}"\n可用应用: ${available || '无'}`
      }

      // 校验应用与服务器归属
      if (app.server !== serverName) {
        return `应用 "${appName}" 属于服务器 "${app.server}"，不属于 "${serverName}"\n请使用: gotify监听开启 ${app.server} ${appName}`
      }

      const scope = session.guildId ? 'group' : 'private'
      const scopeLabel = scope === 'group' ? '群聊' : '私聊'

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
        platform: session.platform,
        selfId: session.selfId,
        channelId: session.channelId,
        guildId: session.guildId || '',
        serverName,
        appName,
        enabled: true,
        scope,
        createdAt: new Date(),
      })

      return [
        '✅ 已开启监听',
        `服务器: ${serverName}`,
        `应用: ${appName}`,
        `范围: ${scopeLabel}`,
      ].join('\n')
    })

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

  // 监听状态
  ctx.command('gotify监听状态', '查看当前频道的监听状态', { authority: 2 })
    .alias('gotify监听状态')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const listeners = await ctx.database.get('gotify_listener', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (listeners.length === 0) {
        return [
          '当前频道未配置监听',
          '',
          '使用以下命令开启:',
          '  gotify监听开启 <服务器名> <应用名>',
          '',
          '使用 gotify服务器列表 查看可用的服务器和应用',
        ].join('\n')
      }

      const lines = listeners.map((listener) => {
        const statusLabel = listener.enabled ? '✅ 已开启' : '❌ 已关闭'
        const scopeLabel = listener.scope === 'group' ? '群聊' : '私聊'
        const server = resolveServer(config.servers, listener.serverName)
        const app = resolveApp(config.apps, listener.appName)
        const noToken = server && !server.clientToken ? ' ⚠️ 缺少 ClientToken' : ''
        const warning = !server || !app ? ' ⚠️ 配置缺失' : noToken

        return [
          `${statusLabel}${warning}`,
          `  服务器: ${listener.serverName}${server ? '' : ' (未找到)'}`,
          `  应用: ${listener.appName}${app ? '' : ' (未找到)'}`,
          `  范围: ${scopeLabel}`,
          `  创建时间: ${new Date(listener.createdAt).toLocaleString('zh-CN')}`,
        ].join('\n')
      })

      return [`当前频道监听状态（共 ${listeners.length} 个应用）:`, '', ...lines].join('\n')
    })

  // 监听列表（全局）
  ctx.command('gotify监听列表', '查看所有监听绑定', { authority: 3 })
    .alias('gotify监听列表')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const listeners = await ctx.database.get('gotify_listener', {})

      if (listeners.length === 0) {
        return '暂无监听绑定'
      }

      const enabledCount = listeners.filter((l) => l.enabled).length
      const lines = listeners.map((listener, i) => {
        const status = listener.enabled ? '✅' : '❌'
        const scope = listener.scope === 'group' ? '群聊' : '私聊'
        return `${i + 1}. ${status} [${listener.platform}] ${listener.channelId} ← ${listener.serverName}/${listener.appName} (${scope})`
      })

      return [`监听绑定列表 (共 ${listeners.length} 条, 启用 ${enabledCount} 条):`, '', ...lines].join('\n')
    })
}
