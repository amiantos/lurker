<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <div class="paused-banner" role="status">
    <span class="paused-banner__text"><strong>Account paused.</strong> {{ detail }}</span>
    <a v-if="config.isNode" class="paused-banner__link" :href="BILLING_URL">Reactivate</a>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useConfigStore } from '../stores/config.js';

const config = useConfigStore();

// Relative: the cell's host proxies /billing to the control plane.
const BILLING_URL = '/billing';

const detail = computed(() =>
  config.isNode
    ? 'You can read your history, but sending is disabled until you reactivate.'
    : 'You can read your history, but sending is disabled. Contact the administrator to restore access.',
);
</script>

<style scoped>
.paused-banner {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  gap: var(--space-6);
  padding: var(--space-3) var(--space-6);
  background: var(--warn);
  color: var(--bg);
  text-align: center;
}
.paused-banner__link {
  color: var(--bg);
  font-weight: 600;
  text-decoration: underline;
  white-space: nowrap;
}
</style>
