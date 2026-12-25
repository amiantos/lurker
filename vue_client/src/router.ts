// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { createRouter, createWebHistory, START_LOCATION, type RouteRecordRaw } from 'vue-router';
import { useAuthStore } from './stores/auth.js';
import { useConfigStore } from './stores/config.js';
import { useToastsStore } from './stores/toasts.js';
import { isChunkLoadError, safeSessionStorage, shouldReloadFor } from './lib/chunkReload.js';
import { installOverlayHistory } from './lib/overlayHistory.js';

// One loader for all chat routes: RouterView reuses the component only when
// they resolve to the same object.
const chatShell = () => import('./views/Chat.vue');

const routes: RouteRecordRaw[] = [
  { path: '/login', name: 'login', component: () => import('./views/Login.vue') },
  { path: '/invite/:token', name: 'invite', component: () => import('./views/InviteAccept.vue') },
  {
    path: '/recover/:token',
    name: 'recover',
    component: () => import('./views/AccountRecovery.vue'),
  },
  // Buffers are addressed by server id (#744), which survives renames and
  // part/rejoin and keeps channel and DM names out of the URL and Referer.
  // Separate records, not aliases: an alias must declare the same params as its
  // record (vue-router R0102).
  { path: '/', name: 'chat', component: chatShell, meta: { requiresAuth: true } },
  // The system buffer (#355) exists before the server answers, so it has a
  // named path, reachable while disconnected.
  { path: '/system', name: 'system', component: chatShell, meta: { requiresAuth: true } },
  { path: '/buffer/:id', name: 'buffer', component: chatShell, meta: { requiresAuth: true } },
  {
    path: '/buffer/:id/members',
    name: 'buffer-members',
    component: chatShell,
    meta: { requiresAuth: true },
  },
  // Reply threads were removed; a saved link to one opens its buffer.
  {
    path: '/buffer/:id/thread/:root',
    redirect: (to) => ({ name: 'buffer', params: { id: to.params.id } }),
  },
  {
    path: '/buffer/:id/threads',
    redirect: (to) => ({ name: 'buffer', params: { id: to.params.id } }),
  },
  {
    path: '/settings/:category?',
    name: 'settings',
    component: () => import('./views/Settings.vue'),
    meta: { requiresAuth: true },
  },
  {
    path: '/admin/:tab?',
    name: 'admin',
    component: () => import('./views/Admin.vue'),
    meta: { requiresAuth: true, requiresAdmin: true },
  },
  {
    // OAuth approval page (#891). The server sends frame-ancestors 'none' only
    // on a document load of this path, so an in-app navigation reloads into it.
    path: '/oauth/authorize',
    name: 'oauth-authorize',
    component: () => import('./views/OAuthAuthorize.vue'),
    meta: { requiresAuth: true },
    beforeEnter: (to, from) => {
      if (from === START_LOCATION) return true;
      window.location.assign(to.fullPath);
      return false;
    },
  },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
});

// Installed first, so a back it refuses runs no other guard (#870).
installOverlayHistory(router);

router.beforeEach(async (to) => {
  const auth = useAuthStore();
  if (!auth.checked) await auth.fetchMe();
  if (to.meta.requiresAuth && !auth.user) return { name: 'login', query: { next: to.fullPath } };
  if (to.name === 'login' && auth.user) return { name: 'chat' };

  // Retries a failed boot config fetch, which App.vue runs only once; without
  // it a hosted tenant stays on the standalone defaults. Not awaited, so it
  // never blocks navigation.
  const config = useConfigStore();
  if (!config.checked) void config.fetch().catch(() => {});

  // Only decides what renders; every admin API is requireAdmin-gated.
  if (to.meta.requiresAdmin && !auth.isAdmin) return { name: 'settings' };
});

// A lazy-route chunk that fails to load leaves the route dead for this
// document, so reload into the target (#571).
router.onError((err, to) => {
  if (!isChunkLoadError(err)) return;
  const path = to?.fullPath;
  if (!path) return;
  if (shouldReloadFor(path, Date.now(), safeSessionStorage())) {
    window.location.assign(path);
    return;
  }
  // A second reload for the same path would boot-loop.
  useToastsStore().push({
    title: "Couldn't open that page",
    body: 'Part of the app failed to load. Reopening Lurker should fix it.',
    kind: 'error',
    ttlMs: 8000,
  });
});

export default router;
