<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="app-shell" :class="{ 'is-paused': auth.isPaused }">
    <PausedBanner v-if="auth.isPaused" />
    <RouterView />
  </div>
  <ToastContainer />
  <ContextMenu />
  <SheepOverlay />
  <AttentionDebug v-if="attentionDebug" />
  <ViewportDebug v-if="viewportDebug" />
</template>

<script setup lang="ts">
import { onMounted } from 'vue';
import { useAuthStore } from './stores/auth.js';
import { useSettingsStore } from './stores/settings.js';
import { useConfigStore } from './stores/config.js';
import { useTheme } from './composables/useTheme.js';
import { usePageTitle } from './composables/usePageTitle.js';
import ToastContainer from './components/ToastContainer.vue';
import ContextMenu from './components/ContextMenu.vue';
import PausedBanner from './components/PausedBanner.vue';
import SheepOverlay from './components/SheepOverlay.vue';
import AttentionDebug from './components/AttentionDebug.vue';
import ViewportDebug from './components/ViewportDebug.vue';

const auth = useAuthStore();
const settings = useSettingsStore();
const config = useConfigStore();

// A readout of the idle tracker, for QA. In the browser console:
//   localStorage.setItem('lurker.debug.attention', '1')   then reload.
let attentionDebug = false;
try {
  attentionDebug = localStorage.getItem('lurker.debug.attention') === '1';
} catch {
  // No storage: no readout.
}

// A readout of the viewport and the shell's geometry, for QA of soft-keyboard
// layout. A phone has no console, so the address bar sets the flag too: open
// the app once with ?debug-viewport=1 (or =0 to turn it off).
let viewportDebug = false;
try {
  const param = new URLSearchParams(location.search).get('debug-viewport');
  if (param === '1') localStorage.setItem('lurker.debug.viewport', '1');
  else if (param === '0') localStorage.removeItem('lurker.debug.viewport');
  viewportDebug = localStorage.getItem('lurker.debug.viewport') === '1';
} catch {
  // No storage: no readout.
}

useTheme();
usePageTitle();

onMounted(async () => {
  // /api/config is public, so it can go out immediately.
  if (!config.checked) config.fetch().catch(() => {});
  // The router guard resolves the session on the first navigation and fetchMe
  // coalesces, so awaiting it here costs no extra request.
  const user = auth.checked ? auth.user : await auth.fetchMe();
  // /api/settings/bootstrap is requireAuth. Firing it before the session is
  // known 401s on every logged-out load of `/` — and because this mount races
  // the guard's redirect, `window.location.pathname` is often still `/` when
  // that 401 lands, which trips api.ts's stale-session bounce and costs a
  // gratuitous full-page reload. Chat (useChatBootstrap) and Settings both
  // fetch settings themselves, so waiting here delays nothing that matters:
  // useTheme watches the store and repaints when the values land.
  if (user && !settings.loaded) settings.fetchAll().catch(() => {});
});
</script>
