<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Admin panel shell. The router guard redirects non-admins to /settings, so this
  is only ever mounted for an admin.
-->

<template>
  <div class="admin-page">
    <header class="bar">
      <RouterLink to="/" class="back">← back</RouterLink>
      <h1>admin</h1>
    </header>

    <div class="body">
      <AdminSidebar :active-tab-id="activeTabId" />

      <main class="content" ref="contentEl">
        <component v-if="activePaneComponent" :is="activePaneComponent" />
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue';
import type { Component } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useSocket } from '../composables/useSocket.js';
import { DEFAULT_ADMIN_TAB, isAdminTab } from '../utils/adminRegistry.js';
import AdminSidebar from '../components/AdminSidebar.vue';
import UsersPane from '../components/admin-panes/UsersPane.vue';
import InvitesPane from '../components/admin-panes/InvitesPane.vue';
import UploadersPane from '../components/admin-panes/UploadersPane.vue';
import NetworksPane from '../components/admin-panes/NetworksPane.vue';
import StoragePane from '../components/admin-panes/StoragePane.vue';
import LockoutsPane from '../components/admin-panes/LockoutsPane.vue';
import DccPane from '../components/admin-panes/DccPane.vue';
import GeneralPane from '../components/admin-panes/GeneralPane.vue';
import { useConfigStore } from '../stores/config.js';
import NotificationsPane from '../components/admin-panes/NotificationsPane.vue';

useSocket();

const route = useRoute();
const router = useRouter();

const PANES: Record<string, Component> = {
  users: UsersPane,
  invites: InvitesPane,
  uploaders: UploadersPane,
  networks: NetworksPane,
  notifications: NotificationsPane,
  storage: StoragePane,
  lockouts: LockoutsPane,
  general: GeneralPane,
  dcc: DccPane,
};

const config = useConfigStore();

const activeTabId = computed((): string => {
  const param = route.params.tab;
  const id = Array.isArray(param) ? param[0] : param;
  return isAdminTab(id, config.isNode) ? id : DEFAULT_ADMIN_TAB;
});

const activePaneComponent = computed(() => PANES[activeTabId.value] || null);

// Redirects bare /admin or an unknown tab so the URL names the visible pane.
watch(
  [() => route.params.tab, activeTabId],
  ([param, active]) => {
    if (param !== active) {
      // A duplicated navigation (the route guard resolving the same target)
      // rejects.
      router.replace({ name: 'admin', params: { tab: active } }).catch(() => {});
    }
  },
  { immediate: true },
);

// Panes share one scroller, so scrollTop would carry over between tabs.
const contentEl = ref<HTMLElement | null>(null);
watch(activeTabId, async () => {
  await nextTick();
  const root = contentEl.value;
  if (root) root.scrollTop = 0;
});
</script>

<style scoped>
.admin-page {
  height: 100dvh;
  display: flex;
  flex-direction: column;
}

.bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
  position: relative;
}
.bar h1 {
  position: absolute;
  left: 14em;
  right: 0;
  margin: 0;
  padding: 0 16px;
  max-width: calc(70ch + 32px);
  text-align: center;
  pointer-events: none;
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-size: inherit;
  font-weight: 600;
}
@media (max-width: 720px) {
  .bar h1 {
    left: 0;
    padding: 0;
    max-width: none;
  }
}
.bar .back {
  color: var(--accent);
  text-decoration: none;
  min-height: 36px;
  display: inline-flex;
  align-items: center;
  padding: 0 4px;
}
.bar .back:hover {
  color: var(--fg);
}

.body {
  flex: 1;
  min-height: 0;
  display: flex;
}
.content {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
}
@media (max-width: 720px) {
  .body {
    flex-direction: column;
  }
}
</style>
