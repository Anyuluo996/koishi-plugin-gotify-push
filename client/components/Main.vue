<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { message, messageBox, send, store } from '@koishijs/client'
import type {
  BindingSavePayload,
  ConsoleBinding,
  ConsoleBot,
  ConsoleGroup,
  ConsoleServer,
  GroupsResult,
  GotifyConsoleData,
} from '../../src/console-types'

const data = computed(() => store['gotify-push'] as GotifyConsoleData | undefined)

/* ---------- 汇总统计 ---------- */

const summary = computed(() => {
  const d = data.value
  if (!d) return null
  const enabled = (list: ConsoleBinding[]) => list.filter((b) => b.enabled).length
  return {
    servers: d.servers.length,
    connected: d.servers.filter((s) => s.connected).length,
    apps: d.apps.length,
    pushTotal: d.bindings.push.length,
    pushEnabled: enabled(d.bindings.push),
    listenTotal: d.bindings.listen.length,
    listenEnabled: enabled(d.bindings.listen),
  }
})

/** 某服务器名下的应用列表 */
function appsOf(serverName: string) {
  return (data.value?.apps ?? []).filter((a) => a.server === serverName)
}

/* ---------- 服务器 / 应用概览 ---------- */

function serverStatusColor(server: ConsoleServer): string {
  if (server.connected) return 'var(--el-color-success)'
  if (server.reconnecting) return 'var(--el-color-warning)'
  return 'var(--el-color-info)'
}

function serverStatusText(server: ConsoleServer): string {
  if (server.connected) return '已连接'
  if (server.reconnecting) return '重连中'
  if (server.hasClientToken) return '未连接'
  return '未监听'
}

const BOT_STATUS_LABELS: Record<string, string> = {
  online: '在线',
  offline: '离线',
  connect: '连接中',
  disconnect: '已断开',
  reconnect: '重连中',
}

function botStatusLabel(bot: ConsoleBot): string {
  return BOT_STATUS_LABELS[bot.status] ?? bot.status
}

/* ---------- bot 与群列表 ---------- */

const botKey = (bot: ConsoleBot) => `${bot.platform}/${bot.selfId}`
const selectedBotKey = ref('')
const groups = ref<ConsoleGroup[]>([])
const groupsLoading = ref(false)
const groupsMessage = ref('')
const groupFilter = ref('')

const selectedBot = computed<ConsoleBot | null>(() => {
  const bots = data.value?.bots ?? []
  return bots.find((b) => botKey(b) === selectedBotKey.value) ?? null
})

// 默认选中第一个在线的 bot
watch(
  () => data.value?.bots,
  (bots) => {
    if (!bots?.length) return
    if (!selectedBotKey.value || !bots.some((b) => botKey(b) === selectedBotKey.value)) {
      selectedBotKey.value = botKey(bots.find((b) => b.online) ?? bots[0])
    }
  },
  { immediate: true },
)

// 切换 bot 后清空旧 bot 的群列表，防止旧 channelId 搭配新 bot 创建错位绑定
watch(selectedBotKey, () => {
  groups.value = []
  groupsMessage.value = ''
  groupFilter.value = ''
})

async function fetchGroups() {
  const bot = selectedBot.value
  if (!bot) return
  groupsLoading.value = true
  groupsMessage.value = ''
  try {
    const result = await send('gotify-push/groups', bot.platform, bot.selfId) as GroupsResult
    if (!result?.ok) {
      groups.value = []
      groupsMessage.value = result?.message || '获取群列表失败'
    } else {
      // 已有绑定的群排前面，再按名称排序
      groups.value = [...result.groups].sort((a, b) => {
        const delta = (b.pushCount + b.listenCount) - (a.pushCount + a.listenCount)
        if (delta !== 0) return delta
        return (a.name || a.id).localeCompare(b.name || b.id)
      })
    }
  } catch (error) {
    groupsMessage.value = `获取群列表失败: ${(error as Error).message}`
  } finally {
    groupsLoading.value = false
  }
}

const filteredGroups = computed(() => {
  const keyword = groupFilter.value.trim().toLowerCase()
  if (!keyword) return groups.value
  return groups.value.filter(
    (g) => g.id.toLowerCase().includes(keyword) || (g.name || '').toLowerCase().includes(keyword),
  )
})

/* ---------- 群配置展开面板 ---------- */

/** 已展开的群（key = botKey + '/' + channelId），跨刷新保留 */
const expandedGroups = ref(new Set<string>())

function groupDetailKey(group: ConsoleGroup): string {
  return (selectedBotKey.value || '') + '/' + group.id
}

function toggleGroupDetail(group: ConsoleGroup) {
  const key = groupDetailKey(group)
  const next = new Set(expandedGroups.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expandedGroups.value = next
}

/** 该群（当前 bot）已有的指定方向绑定 */
function bindingsOfGroup(group: ConsoleGroup, type: 'push' | 'listen'): ConsoleBinding[] {
  const bot = selectedBot.value
  if (!bot) return []
  const list = data.value?.bindings?.[type] ?? []
  return list.filter((b) => b.platform === bot.platform && b.selfId === bot.selfId && b.channelId === group.id)
}

/* ---------- 绑定管理 ---------- */

const activeTab = ref<'push' | 'listen'>('push')
const bindingFilter = ref('')

const activeBindings = computed<ConsoleBinding[]>(() => {
  const list = data.value?.bindings?.[activeTab.value] ?? []
  const keyword = bindingFilter.value.trim().toLowerCase()
  if (!keyword) return list
  return list.filter((row) =>
    [row.platform, row.selfId, row.channelId, row.serverName, row.appName]
      .some((v) => v.toLowerCase().includes(keyword)),
  )
})

/** 从已加载的群列表里解析频道名，未加载时退回频道 ID */
function channelLabel(row: ConsoleBinding): string {
  const group = groups.value.find((g) => g.id === row.channelId)
  if (group?.name) return `${group.name} (${row.channelId})`
  return row.channelId
}

function fmtTime(iso: string): string {
  const t = new Date(iso)
  return Number.isNaN(t.getTime()) ? '-' : t.toLocaleString('zh-CN', { hour12: false })
}

async function onToggle(row: ConsoleBinding, enabled: boolean) {
  try {
    const result = await send('gotify-push/toggle', row.type, row.id, enabled)
    if (result?.ok) {
      message.success(result.message)
    } else {
      message.error(result?.message || '操作失败')
    }
  } catch (error) {
    message.error(`操作失败: ${(error as Error).message}`)
  }
}

async function onDelete(row: ConsoleBinding) {
  try {
    await messageBox.confirm(
      `确定删除「${row.serverName}/${row.appName}」在 ${row.channelId} 的${row.type === 'push' ? '推送' : '监听'}绑定？`,
      '删除确认',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    const result = await send('gotify-push/delete', row.type, row.id)
    if (result?.ok) {
      message.success(result.message)
    } else {
      message.error(result?.message || '删除失败')
    }
  } catch (error) {
    message.error(`删除失败: ${(error as Error).message}`)
  }
}

/* ---------- 新增绑定对话框 ---------- */

const dialogVisible = ref(false)
const dialogType = ref<'push' | 'listen'>('push')
const dialogTarget = ref('')
const dialogServer = ref('')
const dialogApp = ref('')

function openBindingDialog(group: ConsoleGroup | null, type: 'push' | 'listen') {
  const bot = group ? selectedBot.value : (data.value?.bots ?? [])[0] ?? null
  if (!bot) {
    message.warning('当前没有可用的 bot')
    return
  }
  dialogType.value = type
  dialogTarget.value = group ? `${group.name || group.id} (${group.id})` : ''
  dialogServer.value = ''
  dialogApp.value = ''
  manualTarget.value = ''
  manualScope.value = 'group'
  pendingPayload.value = group
    ? { platform: bot.platform, selfId: bot.selfId, channelId: group.id, guildId: group.id }
    : { platform: bot.platform, selfId: bot.selfId, channelId: '', guildId: '' }
  dialogVisible.value = true
}

const pendingPayload = ref<{ platform: string; selfId: string; channelId: string; guildId: string }>()
/** 无群上下文（从绑定区新增）时手动填写频道 ID 与会话类型 */
const manualTarget = ref('')
const manualScope = ref<'group' | 'private'>('group')
const submitting = ref(false)

const serverOptions = computed(() => data.value?.servers ?? [])
const appOptions = computed(() => (data.value?.apps ?? []).filter((a) => a.server === dialogServer.value))

watch(dialogServer, () => {
  if (!appOptions.value.some((a) => a.name === dialogApp.value)) dialogApp.value = ''
})

async function submitBinding() {
  if (!pendingPayload.value || submitting.value) return
  if (!dialogServer.value || !dialogApp.value) {
    message.warning('请选择服务器与应用')
    return
  }
  // 无群上下文时使用手动填写的频道 ID（群聊：channelId/guildId 同值；私聊：guildId 留空）
  if (!pendingPayload.value.channelId) {
    const target = manualTarget.value.trim()
    if (!target) {
      message.warning('请填写目标频道 ID')
      return
    }
    pendingPayload.value.channelId = target
    pendingPayload.value.guildId = manualScope.value === 'group' ? target : ''
  }
  const payload: BindingSavePayload = {
    type: dialogType.value,
    ...pendingPayload.value,
    serverName: dialogServer.value,
    appName: dialogApp.value,
  }
  submitting.value = true
  try {
    const result = await send('gotify-push/save', payload)
    if (result?.ok) {
      message.success(result.message)
      dialogVisible.value = false
    } else {
      message.error(result?.message || '绑定失败')
    }
  } catch (error) {
    message.error(`绑定失败: ${(error as Error).message}`)
  } finally {
    submitting.value = false
  }
}

/* ---------- 整体刷新 ---------- */

const refreshing = ref(false)

async function refreshAll() {
  refreshing.value = true
  try {
    await send('gotify-push/refresh')
    message.success('已请求刷新')
  } catch (error) {
    message.error(`刷新失败: ${(error as Error).message}`)
  } finally {
    refreshing.value = false
  }
}
</script>

<template>
  <k-layout class="gotify-console">
    <!-- 页头 -->
    <header class="gc-header">
      <div class="gc-header__main">
        <h1 class="gc-title">Gotify 推送</h1>
        <p v-if="summary" class="gc-meta">
          <span :class="{ 'is-on': summary.connected }">
            {{ summary.connected }}/{{ summary.servers }} 服务器在线
          </span>
          <i class="gc-meta-sep" />
          <span>{{ summary.apps }} 个应用</span>
          <i class="gc-meta-sep" />
          <span>推送 {{ summary.pushEnabled }}/{{ summary.pushTotal }}</span>
          <i class="gc-meta-sep" />
          <span>监听 {{ summary.listenEnabled }}/{{ summary.listenTotal }}</span>
        </p>
      </div>
      <el-button text bg :loading="refreshing" @click="refreshAll">刷新</el-button>
    </header>

    <template v-if="data">
      <!-- 服务器 -->
      <section class="gc-section">
        <div class="gc-section-head">
          <h2 class="gc-heading">服务器</h2>
          <span class="gc-section-hint">连接状态实时更新 · Token 不下发</span>
        </div>
        <div class="gc-panel">
          <div v-for="server in data.servers" :key="server.name" class="gc-server">
            <span class="gc-dot" :style="{ background: serverStatusColor(server) }" />
            <div class="gc-stack">
              <span class="gc-strong">
                {{ server.name }}
                <em class="gc-status" :class="'is-' + (server.connected ? 'ok' : server.reconnecting ? 'warn' : 'off')">
                  {{ serverStatusText(server) }}
                </em>
              </span>
              <span class="gc-mono gc-muted">{{ server.url }} · 默认优先级 {{ server.defaultPriority }}</span>
            </div>
            <div class="gc-server-apps">
              <span v-for="app in appsOf(server.name)" :key="app.name" class="gc-chip" :title="app.tokenMasked">
                {{ app.name }}<em>P{{ app.effectivePriority }}</em>
              </span>
              <span v-if="!server.hasClientToken" class="gc-badge gc-badge--warn">未配置 ClientToken · 无法监听</span>
            </div>
          </div>
          <div v-if="!data.servers.length" class="gc-empty">未配置 Gotify 服务器，请在插件设置中添加</div>
          <div v-if="!data.apps.length" class="gc-empty">未配置 Gotify 应用，请在插件设置中添加</div>
        </div>
      </section>

      <!-- 群聊 -->
      <section class="gc-section">
        <div class="gc-section-head">
          <h2 class="gc-heading">群聊</h2>
          <div class="gc-toolbar">
            <el-select
              v-model="selectedBotKey"
              placeholder="选择 bot"
              size="small"
              style="width: 190px"
            >
              <el-option
                v-for="bot in data.bots"
                :key="botKey(bot)"
                :value="botKey(bot)"
                :label="`${bot.platform}/${bot.selfId} · ${botStatusLabel(bot)}`"
              >
                <span>{{ bot.platform }}/{{ bot.selfId }}</span>
                <span class="gc-option-status" :class="bot.online ? 'is-on' : 'is-off'">
                  {{ botStatusLabel(bot) }}
                </span>
              </el-option>
            </el-select>
            <el-button size="small" type="primary" plain :loading="groupsLoading" @click="fetchGroups">
              获取群列表
            </el-button>
            <el-input
              v-model="groupFilter"
              placeholder="搜索群名称 / 群号"
              size="small"
              clearable
              style="width: 190px"
            />
          </div>
        </div>

        <div v-if="groupsMessage" class="gc-alert">{{ groupsMessage }}</div>
        <div class="gc-panel">
          <div v-if="!filteredGroups.length && !groupsLoading" class="gc-empty">
            暂无群列表——选择 bot 后点击「获取群列表」实时拉取（需 bot 在线）
          </div>
          <div v-for="group in filteredGroups" :key="group.id" class="gc-group">
            <div class="gc-row gc-row--group" :class="{ 'is-open': expandedGroups.has(groupDetailKey(group)) }">
              <button class="gc-group-lead" type="button" @click="toggleGroupDetail(group)">
                <span class="gc-caret" :class="{ 'is-open': expandedGroups.has(groupDetailKey(group)) }">▸</span>
                <span class="gc-stack">
                  <span class="gc-strong">{{ group.name || '未命名群' }}</span>
                  <span class="gc-mono gc-muted">{{ group.id }}</span>
                </span>
              </button>
              <div class="gc-counts">
                <span class="gc-count" :class="{ 'is-on': group.pushCount > 0 }">推送 {{ group.pushCount }}</span>
                <span class="gc-count" :class="{ 'is-on': group.listenCount > 0 }">监听 {{ group.listenCount }}</span>
              </div>
              <div class="gc-row-actions">
                <el-button text size="small" @click="openBindingDialog(group, 'push')">推送</el-button>
                <el-button text size="small" @click="openBindingDialog(group, 'listen')">监听</el-button>
                <el-button
                  text
                  size="small"
                  :type="expandedGroups.has(groupDetailKey(group)) ? 'primary' : 'default'"
                  @click="toggleGroupDetail(group)"
                >
                  配置
                </el-button>
              </div>
            </div>

            <div v-if="expandedGroups.has(groupDetailKey(group))" class="gc-group-detail">
              <div class="gc-detail">
                <div class="gc-detail-title">推送配置 <span class="gc-detail-dir">Koishi → Gotify</span></div>
                <div v-for="row in bindingsOfGroup(group, 'push')" :key="'p' + row.id" class="gc-detail-row">
                  <el-switch
                    :model-value="row.enabled"
                    size="small"
                    @change="(value: boolean) => onToggle(row, value)"
                  />
                  <span class="gc-strong">{{ row.serverName }} / {{ row.appName }}</span>
                  <span v-if="!row.configValid" class="gc-badge gc-badge--danger">配置缺失</span>
                  <el-button text size="small" type="danger" class="gc-detail-del" @click="onDelete(row)">删除</el-button>
                </div>
                <div v-if="!bindingsOfGroup(group, 'push').length" class="gc-detail-empty">未配置推送</div>
                <el-button text size="small" type="primary" @click="openBindingDialog(group, 'push')">+ 新增推送</el-button>
              </div>
              <div class="gc-detail">
                <div class="gc-detail-title">监听配置 <span class="gc-detail-dir">Gotify → Koishi</span></div>
                <div v-for="row in bindingsOfGroup(group, 'listen')" :key="'l' + row.id" class="gc-detail-row">
                  <el-switch
                    :model-value="row.enabled"
                    size="small"
                    @change="(value: boolean) => onToggle(row, value)"
                  />
                  <span class="gc-strong">{{ row.serverName }} / {{ row.appName }}</span>
                  <span v-if="!row.configValid" class="gc-badge gc-badge--danger">配置缺失</span>
                  <el-button text size="small" type="danger" class="gc-detail-del" @click="onDelete(row)">删除</el-button>
                </div>
                <div v-if="!bindingsOfGroup(group, 'listen').length" class="gc-detail-empty">未配置监听</div>
                <el-button text size="small" type="primary" @click="openBindingDialog(group, 'listen')">+ 新增监听</el-button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 绑定 -->
      <section class="gc-section">
        <div class="gc-section-head">
          <h2 class="gc-heading">绑定</h2>
          <div class="gc-toolbar">
            <div class="gc-segment">
              <button
                type="button"
                :class="{ 'is-active': activeTab === 'push' }"
                @click="activeTab = 'push'"
              >
                推送 {{ summary?.pushTotal ?? 0 }}
              </button>
              <button
                type="button"
                :class="{ 'is-active': activeTab === 'listen' }"
                @click="activeTab = 'listen'"
              >
                监听 {{ summary?.listenTotal ?? 0 }}
              </button>
            </div>
            <el-input
              v-model="bindingFilter"
              placeholder="搜索频道 / 服务器 / 应用"
              size="small"
              clearable
              style="width: 190px"
            />
            <el-button size="small" @click="openBindingDialog(null, 'push')">+ 推送</el-button>
            <el-button size="small" @click="openBindingDialog(null, 'listen')">+ 监听</el-button>
          </div>
        </div>

        <div class="gc-panel">
          <div v-if="!activeBindings.length" class="gc-empty">
            {{ activeTab === 'push' ? '暂无推送绑定——群聊列表或上方按钮均可添加' : '暂无监听绑定——群聊列表或上方按钮均可添加' }}
          </div>
          <div v-for="row in activeBindings" :key="row.type + row.id" class="gc-binding">
            <el-switch
              :model-value="row.enabled"
              size="small"
              @change="(value: boolean) => onToggle(row, value)"
            />
            <div class="gc-stack gc-binding-target">
              <span class="gc-strong gc-ellipsis">{{ channelLabel(row) }}</span>
              <span class="gc-mono gc-muted">
                {{ row.platform }}/{{ row.selfId }} · {{ row.scope === 'group' ? '群聊' : '私聊' }}
              </span>
            </div>
            <div class="gc-stack">
              <span class="gc-strong">{{ row.serverName }} / {{ row.appName }}</span>
              <span class="gc-mono gc-muted">创建于 {{ fmtTime(row.createdAt) }}</span>
            </div>
            <div class="gc-binding-badges">
              <span v-if="!row.configValid" class="gc-badge gc-badge--danger">配置缺失</span>
              <span v-else-if="!row.botStatus" class="gc-badge gc-badge--warn">bot 离线</span>
              <span v-else-if="!row.enabled" class="gc-badge gc-badge--off">已停用</span>
            </div>
            <el-button text size="small" type="danger" @click="onDelete(row)">删除</el-button>
          </div>
        </div>
      </section>
    </template>

    <div v-else class="gc-empty">数据加载中…</div>

    <!-- 新增绑定对话框 -->
    <el-dialog
      v-model="dialogVisible"
      :title="`新增${dialogType === 'push' ? '推送' : '监听'}绑定`"
      width="420px"
    >
      <div class="gc-dialog">
        <div class="gc-dialog-row">
          <span class="gc-dialog-label">目标频道</span>
          <span v-if="dialogTarget" class="gc-strong">{{ dialogTarget }}</span>
        </div>
        <template v-if="!dialogTarget">
          <div class="gc-dialog-row">
            <span class="gc-dialog-label">频道 ID</span>
            <el-input
              v-model="manualTarget"
              placeholder="群号（群聊）或用户 ID（私聊）"
              style="width: 240px"
            />
          </div>
          <div class="gc-dialog-row">
            <span class="gc-dialog-label">会话类型</span>
            <el-radio-group v-model="manualScope">
              <el-radio value="group">群聊</el-radio>
              <el-radio value="private">私聊</el-radio>
            </el-radio-group>
          </div>
        </template>
        <div class="gc-dialog-row">
          <span class="gc-dialog-label">Gotify 服务器</span>
          <el-select v-model="dialogServer" placeholder="选择服务器" style="width: 240px">
            <el-option
              v-for="server in serverOptions"
              :key="server.name"
              :value="server.name"
              :label="server.name"
            />
          </el-select>
        </div>
        <div class="gc-dialog-row">
          <span class="gc-dialog-label">Gotify 应用</span>
          <el-select
            v-model="dialogApp"
            placeholder="选择应用"
            :disabled="!dialogServer"
            style="width: 240px"
          >
            <el-option
              v-for="app in appOptions"
              :key="app.name"
              :value="app.name"
              :label="app.name"
            />
          </el-select>
        </div>
        <div v-if="dialogType === 'listen'" class="gc-hint">
          监听绑定要求服务器已配置 Client Token，该应用的推送会实时转发到目标频道
        </div>
      </div>
      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitBinding">确定绑定</el-button>
      </template>
    </el-dialog>
  </k-layout>
</template>

<style lang="scss">
.gotify-console {
  // 内容居中，宽屏下左右留白
  max-width: 1080px;
  margin: 0 auto;
  width: 100%;

  --gc-line: var(--el-border-color-lighter);
  --gc-line-faint: var(--el-border-color-extra-light);
  --gc-fill: var(--el-fill-color-light);
  --gc-fill-soft: var(--el-fill-color-lighter);
  --gc-ok: var(--el-color-success);
  --gc-warn: var(--el-color-warning);
  --gc-off: var(--el-text-color-disabled);
  --gc-danger: var(--el-color-danger);
  --gc-mono: ui-monospace, 'SF Mono', 'Cascadia Code', Consolas, 'JetBrains Mono', monospace;

  /* ---------- 页头 ---------- */

  .gc-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--gc-line);
    margin-bottom: 4px;
  }

  .gc-title {
    margin: 0;
    font-size: 17px;
    font-weight: 650;
    letter-spacing: 0.01em;
    line-height: 1.3;
  }

  .gc-meta {
    margin: 6px 0 0;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 12.5px;
    color: var(--el-text-color-secondary);

    > .is-on {
      color: var(--gc-ok);
    }
  }

  .gc-meta-sep {
    width: 3px;
    height: 3px;
    border-radius: 50%;
    background: var(--el-text-color-disabled);
    display: inline-block;
  }

  /* ---------- 区块骨架 ---------- */

  .gc-section {
    margin-top: 22px;
  }

  .gc-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }

  .gc-heading {
    margin: 0;
    font-size: 13px;
    font-weight: 650;
    letter-spacing: 0.04em;
  }

  .gc-section-hint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  .gc-toolbar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .gc-panel {
    border: 1px solid var(--gc-line-faint);
    border-radius: 8px;
    overflow: hidden;

    > * + * {
      border-top: 1px solid var(--gc-line-faint);
    }
  }

  /* ---------- 通用元素 ---------- */

  .gc-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .gc-stack {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .gc-strong {
    font-weight: 550;
    color: var(--el-text-color-primary);
    font-size: 13px;
  }

  .gc-mono {
    font-family: var(--gc-mono);
    font-size: 11.5px;
  }

  .gc-muted {
    color: var(--el-text-color-secondary);
  }

  .gc-ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gc-empty {
    padding: 22px 16px;
    text-align: center;
    font-size: 12.5px;
    color: var(--el-text-color-secondary);
  }

  .gc-alert {
    padding: 8px 12px;
    margin-bottom: 8px;
    border-radius: 6px;
    background: var(--el-color-warning-light-9);
    color: var(--el-color-warning);
    font-size: 12.5px;
    white-space: pre-wrap;
  }

  .gc-badge {
    display: inline-block;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    line-height: 18px;
    white-space: nowrap;

    &--danger {
      background: var(--el-color-danger-light-9);
      color: var(--el-color-danger);
    }

    &--warn {
      background: var(--el-color-warning-light-9);
      color: var(--el-color-warning);
    }

    &--off {
      background: var(--el-fill-color);
      color: var(--el-text-color-secondary);
    }
  }

  /* ---------- 服务器行 ---------- */

  .gc-server {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 12px 16px;
    flex-wrap: wrap;

    &:hover {
      background: var(--gc-fill-soft);
    }
  }

  .gc-status {
    font-style: normal;
    font-weight: 450;
    font-size: 12px;
    margin-left: 8px;

    &.is-ok {
      color: var(--gc-ok);
    }

    &.is-warn {
      color: var(--gc-warn);
    }

    &.is-off {
      color: var(--gc-off);
    }
  }

  .gc-server-apps {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-left: auto;
  }

  .gc-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid var(--gc-line);
    font-size: 12px;
    color: var(--el-text-color-regular);

    em {
      font-style: normal;
      font-size: 10.5px;
      color: var(--el-text-color-secondary);
    }
  }

  /* ---------- 群行 ---------- */

  .gc-group:last-child > .gc-row--group {
    border-bottom: none;
  }

  .gc-row {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 9px 16px;
    transition: background 0.15s ease-out;
  }

  .gc-row--group {
    border-bottom: 1px solid var(--gc-line-faint);

    &:hover {
      background: var(--gc-fill-soft);
    }

    &.is-open {
      background: var(--gc-fill-soft);
    }
  }

  .gc-group-lead {
    display: flex;
    align-items: center;
    gap: 12px;
    flex: 1;
    min-width: 0;
    padding: 0;
    border: none;
    background: none;
    text-align: left;
    cursor: pointer;
    color: inherit;
    font: inherit;
  }

  .gc-caret {
    display: inline-block;
    width: 12px;
    flex-shrink: 0;
    font-size: 11px;
    color: var(--el-text-color-secondary);
    transition: transform 0.15s ease-out;

    &.is-open {
      transform: rotate(90deg);
    }
  }

  .gc-counts {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }

  .gc-count {
    padding: 1px 8px;
    border-radius: 999px;
    border: 1px solid var(--gc-line);
    font-size: 11px;
    color: var(--el-text-color-secondary);
    font-family: var(--gc-mono);

    &.is-on {
      border-color: var(--gc-ok);
      color: var(--gc-ok);
    }
  }

  .gc-row-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  /* ---------- 群配置展开 ---------- */

  .gc-group-detail {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
    gap: 0 28px;
    padding: 12px 16px 14px 44px;
    background: var(--gc-fill-soft);
  }

  .gc-detail {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 7px;
  }

  .gc-detail + .gc-detail {
    border-left: 1px solid var(--gc-line);
    padding-left: 28px;
  }

  .gc-detail-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--el-text-color-regular);
  }

  .gc-detail-dir {
    font-weight: 400;
    font-size: 11px;
    color: var(--el-text-color-secondary);
    margin-left: 6px;
  }

  .gc-detail-row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
  }

  .gc-detail-empty {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  /* ---------- 绑定行 ---------- */

  .gc-binding {
    display: grid;
    grid-template-columns: auto minmax(0, 1.4fr) minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 16px;
    padding: 9px 16px;

    &:hover {
      background: var(--gc-fill-soft);
    }
  }

  .gc-binding-badges {
    display: flex;
    gap: 6px;
    justify-content: flex-end;
  }

  /* ---------- 分段 tab ---------- */

  .gc-segment {
    display: inline-flex;
    padding: 2px;
    border-radius: 7px;
    background: var(--gc-fill);
    gap: 2px;

    button {
      border: none;
      background: none;
      padding: 3px 12px;
      border-radius: 5px;
      font-size: 12px;
      cursor: pointer;
      color: var(--el-text-color-secondary);
      font-family: inherit;
      transition: all 0.15s ease-out;

      &:hover {
        color: var(--el-text-color-primary);
      }

      &.is-active {
        background: var(--el-bg-color);
        color: var(--el-text-color-primary);
        font-weight: 550;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
      }
    }
  }

  .gc-option-status {
    float: right;
    font-size: 11px;

    &.is-on {
      color: var(--gc-ok);
    }

    &.is-off {
      color: var(--gc-danger);
    }
  }

  /* ---------- 对话框 ---------- */

  .gc-dialog {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .gc-dialog-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .gc-dialog-label {
    width: 100px;
    flex-shrink: 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
  }

  .gc-hint {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }
}
</style>
