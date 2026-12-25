<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Icon-only action button for the settings panes' row lists. `label` is both the
  tooltip and the accessible name.
-->
<template>
  <button
    type="button"
    class="icon-btn"
    :class="{ danger }"
    :disabled="disabled"
    :title="label"
    :aria-label="label"
  >
    <component :is="icon" />
  </button>
</template>

<script setup lang="ts">
import type { LucideIcon } from '@lucide/vue';

defineProps<{
  icon: LucideIcon;
  label: string;
  danger?: boolean;
  disabled?: boolean;
}>();
</script>

<style scoped>
/* The glyph is shorter than a text line, so the height is stated to match the
   text buttons beside it in a .btn-bar. */
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-height: calc(1lh + 2 * var(--space-2) + 2px);
  background: none;
  border: 1px solid var(--border);
  color: var(--accent);
  padding: var(--space-2) var(--space-4);
  cursor: pointer;
  font: inherit;
}
.icon-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--fg);
}
.icon-btn.danger {
  color: var(--bad);
}
.icon-btn.danger:hover:not(:disabled) {
  border-color: var(--bad);
  color: var(--bad);
}
.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
</style>
