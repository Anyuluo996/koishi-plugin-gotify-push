import { Context } from 'koishi'
import type { Config } from './config'
import { sendGotifyMessage, resolveServer, resolveApp, resolveEffectivePriority } from './gotify'

/** 注册所有 Gotify 推送命令 */
export function registerCommands(ctx: Context, config: Config) {
  // 根命令 - 显示帮助
  ctx.command('gotify', 'Gotify 消息推送管理')
    .alias('推送管理')
    .action(() => {
      return [
        'Gotify 推送管理',
        '',
        '推送命令（Koishi → Gotify）:',
        '  gotify开启推送 <服务器名> <应用名>  开启当前频道推送',
        '  gotify关闭推送 <应用名|all>           关闭当前频道指定应用的推送',
        '  gotify删除推送 <应用名|all>           删除当前频道指定应用的推送配置',
        '  gotify推送状态                      查看当前频道推送状态',
        '  gotify推送测试 [消息]               测试推送功能',
        '  gotify推送列表                      查看所有推送订阅',
        '  gotify服务器列表                    查看已配置的服务器',
        '',
        '监听命令（Gotify → Koishi）:',
        '  gotify监听开启 <服务器名> <应用名>  绑定当前频道到 Gotify 应用',
        '  gotify监听关闭 <应用名|all>           关闭当前频道指定应用的监听',
        '  gotify监听删除 <应用名|all>           删除当前频道指定应用的监听配置',
        '  gotify监听状态                      查看当前频道监听状态',
        '  gotify监听列表                      查看所有监听绑定',
        '',
        '提示: 所有命令需要管理员权限 (authority ≥ 2)',
      ].join('\n')
    })

  // 开启推送
  ctx.command('gotify开启推送 <serverName:string> <appName:string>', '开启当前频道推送到指定 Gotify 应用', { authority: 2 })
    .alias('gotify开启')
    .action(async ({ session }, serverName, appName) => {
      if (!session) return '无法获取会话信息'
      if (!serverName || !appName) {
        return '用法: gotify开启推送 <服务器名> <应用名>\n\n使用 gotify服务器列表 查看可用的服务器和应用'
      }

      // 校验服务器
      const server = resolveServer(config.servers, serverName)
      if (!server) {
        const available = config.servers.map((s) => s.name).join(', ')
        return `未找到服务器 "${serverName}"\n可用服务器: ${available || '无（请先在插件设置中添加服务器）'}`
      }

      // 校验应用
      const app = resolveApp(config.apps, appName)
      if (!app) {
        const available = config.apps.map((a) => a.name).join(', ')
        return `未找到应用 "${appName}"\n可用应用: ${available || '无（请先在插件设置中添加应用）'}`
      }

      // 校验应用与服务器归属
      if (app.server !== serverName) {
        return `应用 "${appName}" 属于服务器 "${app.server}"，不属于 "${serverName}"\n请使用: gotify开启推送 ${app.server} ${appName}`
      }

      const scope = session.guildId ? 'group' : 'private'
      const scopeLabel = scope === 'group' ? '群聊' : '私聊'

      // 查重：同一 bot + 频道 + server + app
      const existing = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        selfId: session.selfId,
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

      const statusLabel = config.defaultEnabled ? '✅ 已开启' : '⏸ 已创建（默认关闭）'

      return [
        `${statusLabel}`,
        `服务器: ${serverName}`,
        `应用: ${appName}`,
        `范围: ${scopeLabel}`,
        `优先级: ${resolveEffectivePriority(server, app)}`,
      ].join('\n')
    })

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

  // 推送状态
  ctx.command('gotify推送状态', '查看当前频道的推送状态', { authority: 2 })
    .alias('gotify状态')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        channelId: session.channelId,
      })

      if (subs.length === 0) {
        return [
          '当前频道未配置推送',
          '',
          '使用以下命令开启:',
          '  gotify开启推送 <服务器名> <应用名>',
          '',
          '使用 gotify服务器列表 查看可用的服务器和应用',
        ].join('\n')
      }

      const lines = subs.map((sub) => {
        const statusLabel = sub.enabled ? '✅ 已开启' : '❌ 已关闭'
        const scopeLabel = sub.scope === 'group' ? '群聊' : '私聊'
        const serverValid = resolveServer(config.servers, sub.serverName)
        const appValid = resolveApp(config.apps, sub.appName)
        const warning = !serverValid || !appValid ? ' ⚠️ 配置缺失' : ''

        return [
          `${statusLabel}${warning}`,
          `  服务器: ${sub.serverName}${serverValid ? '' : ' (未找到)'}`,
          `  应用: ${sub.appName}${appValid ? '' : ' (未找到)'}`,
          `  范围: ${scopeLabel}`,
          `  创建时间: ${new Date(sub.createdAt).toLocaleString('zh-CN')}`,
        ].join('\n')
      })

      return [`当前频道推送状态（共 ${subs.length} 个应用）:`, '', ...lines].join('\n')
    })

  // 推送测试
  ctx.command('gotify推送测试 [message:text]', '测试推送功能', { authority: 2 })
    .alias('gotify测试')
    .action(async ({ session }, message) => {
      if (!session) return '无法获取会话信息'

      const subs = await ctx.database.get('gotify_subscription', {
        platform: session.platform,
        selfId: session.selfId,
        channelId: session.channelId,
        enabled: true,
      })

      if (subs.length === 0) {
        return '当前频道没有已开启的推送绑定\n使用 gotify开启推送 <服务器名> <应用名> 来开启'
      }

      const results: string[] = []

      for (const sub of subs) {
        const server = resolveServer(config.servers, sub.serverName)
        const app = resolveApp(config.apps, sub.appName)

        if (!server) {
          results.push(`❌ 服务器 "${sub.serverName}" 未在配置中找到`)
          continue
        }
        if (!app) {
          results.push(`❌ 应用 "${sub.appName}" 未在配置中找到`)
          continue
        }

        const priority = resolveEffectivePriority(server, app)
        const testMessage = message || '这是一条来自 Koishi 的 Gotify 推送测试消息'

        const success = await sendGotifyMessage({
          serverUrl: server.url,
          appToken: app.token,
          title: `[测试] ${server.name} / ${app.name}`,
          message: testMessage,
          priority,
        })

        if (success) {
          results.push(`✅ ${sub.serverName} → ${sub.appName} (优先级: ${priority})`)
        } else {
          results.push(`❌ ${sub.serverName} → ${sub.appName} 推送失败`)
        }
      }

      return `推送测试结果:\n${results.join('\n')}`
    })

  // 推送列表（全局）
  ctx.command('gotify推送列表', '查看所有推送订阅', { authority: 3 })
    .alias('gotify列表')
    .action(async ({ session }) => {
      if (!session) return '无法获取会话信息'

      const subs = await ctx.database.get('gotify_subscription', {})

      if (subs.length === 0) {
        return '暂无推送订阅'
      }

      const enabledCount = subs.filter((s) => s.enabled).length
      const lines = subs.map((sub, i) => {
        const status = sub.enabled ? '✅' : '❌'
        const scope = sub.scope === 'group' ? '群聊' : '私聊'
        return `${i + 1}. ${status} [${sub.platform}] ${sub.channelId} → ${sub.serverName}/${sub.appName} (${scope})`
      })

      return [`推送订阅列表 (共 ${subs.length} 条, 启用 ${enabledCount} 条):`, '', ...lines].join('\n')
    })

  // 服务器列表
  ctx.command('gotify服务器列表', '查看已配置的 Gotify 服务器和应用', { authority: 2 })
    .alias('gotify服务器')
    .action(() => {
      if (config.servers.length === 0) {
        return '未配置任何 Gotify 服务器\n请在插件设置中添加 Gotify 服务器和应用'
      }

      const serverLines = config.servers.map((server) => {
        const serverApps = config.apps.filter((a) => a.server === server.name)
        const appLines =
          serverApps.length > 0
            ? serverApps
                .map((a) => {
                  const priority = a.priority > 0 ? a.priority : server.defaultPriority
                  return `    📢 ${a.name} (优先级: ${priority})`
                })
                .join('\n')
            : '    (无应用)'

        return `📡 ${server.name}\n    地址: ${server.url}\n    默认优先级: ${server.defaultPriority}\n${appLines}`
      })

      return ['Gotify 服务器配置:', '', ...serverLines].join('\n')
    })
}
