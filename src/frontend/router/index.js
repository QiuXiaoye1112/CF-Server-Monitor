import { createRouter, createWebHashHistory } from 'vue-router'
import { normalizeAdminEntryUrl } from './adminEntryUrl'
import { recoverRouteChunkError } from './chunkRecovery'

// 归一化必须先于 createWebHashHistory()：hash history 在创建时就用当前 URL 快照 base 与初始路由，
// 之后再 replaceState 只改地址栏。放在同一模块内执行，避免依赖 import 的求值顺序。
normalizeAdminEntryUrl()

const routes = [
  {
    path: '/',
    name: 'Dashboard',
    component: () => import('../views/Dashboard.vue')
  },
  {
    path: '/admin',
    name: 'Admin',
    component: () => import('../views/admin/index.vue')
  },
  {
    path: '/server/:id',
    name: 'Server',
    component: () => import('../views/ServerDetail.vue')
  }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes
})

router.onError((error, to) => recoverRouteChunkError(error, to, router))

export default router
