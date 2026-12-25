<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="app-shell" :class="{ 'is-paused': auth.isPaused }">
    <PausedBanner v-if="auth.isPaused" />
    <RouterView />
  </div>
  <!-- Shown over every route when the connection can't open at all (#1681). -->
  <ConnectionBanner blocked-only />
  <ToastContainer />
  <ContextMenu />
  <!-- Opened from both chat (/merge) and Settings › Data (#1007). -->
  <MergeBuffersModal v-if="mergeBuffers.prompt.open" />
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
import ConnectionBanner from './components/ConnectionBanner.vue';
import ContextMenu from './components/ContextMenu.vue';
import MergeBuffersModal from './components/modals/MergeBuffersModal.vue';
import { useMergeBuffersStore } from './stores/mergeBuffers.js';
import PausedBanner from './components/PausedBanner.vue';
import SheepOverlay from './components/SheepOverlay.vue';
import AttentionDebug from './components/AttentionDebug.vue';
import ViewportDebug from './components/ViewportDebug.vue';

const auth = useAuthStore();
const settings = useSettingsStore();
const config = useConfigStore();
const mergeBuffers = useMergeBuffersStore();

// QA readout of the idle tracker.
let attentionDebug = false;
try {
  attentionDebug = localStorage.getItem('lurker.debug.attention') === '1';
} catch {
  // No storage: no readout.
}

// QA readout of soft-keyboard layout. A phone has no console, so
// ?debug-viewport=1 enables it for one page load; localStorage persists it.
let viewportDebug = new URLSearchParams(location.search).get('debug-viewport') === '1';
try {
  viewportDebug ||= localStorage.getItem('lurker.debug.viewport') === '1';
} catch {
  // No storage: the address bar only.
}

useTheme();
usePageTitle();

onMounted(async () => {
  if (!config.checked) config.fetch().catch(() => {});
  // fetchMe coalesces with the router guard's call, so this costs no extra request.
  const user = auth.checked ? auth.user : await auth.fetchMe();
  // Settings need a session: a logged-out 401 on `/` races the guard's
  // redirect and trips api.ts's stale-session bounce into a full-page reload.
  if (user && !settings.loaded) settings.fetchAll().catch(() => {});
});
</script>
