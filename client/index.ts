/// <reference path="../src/console.ts" />
import { Context } from '@koishijs/client'
import Main from './components/Main.vue'
import './icon'

export default (ctx: Context) => {
  ctx.page({
    path: '/gotify-push',
    name: 'Gotify 推送',
    icon: 'gotify',
    // 声明依赖的数据服务字段，未加载完成前导航项置灰
    fields: ['gotify-push'],
    component: Main,
    order: 10,
  })
}
