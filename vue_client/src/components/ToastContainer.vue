<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <Teleport to="body">
    <div v-if="toasts.items.length" class="toast-stack" role="status" aria-live="polite">
      <div
        v-for="t in toasts.items"
        :key="t.id"
        class="toast"
        :class="[`kind-${t.kind}`, { clickable: !!t.networkId && !!t.target }]"
        @click="onClick(t)"
      >
        <div class="row">
          <span class="title">{{ t.title }}</span>
          <button
            v-if="t.dismissible !== false"
            class="x"
            title="dismiss"
            @click.stop="toasts.dismiss(t.id)"
          >
            <XIcon />
          </button>
        </div>
        <div v-if="t.body" class="body">{{ t.body }}</div>
        <div v-if="t.actions?.length" class="actions">
          <button
            v-for="(a, i) in t.actions"
            :key="i"
            class="action"
            :class="a.tone"
            @click.stop="onAction(t, i)"
          >
            {{ a.label }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { useToastsStore } from '../stores/toasts.js';
import type { Toast } from '../stores/toasts.js';
import { useBuffersStore } from '../stores/buffers.js';
import { emitJumpIntent } from '../composables/useJumpIntent.js';
import { XIcon } from '@lucide/vue';

const toasts = useToastsStore();
const buffers = useBuffersStore();

function onClick(t: Toast) {
  if (!t.networkId || !t.target) return;
  if (t.messageId != null) {
    // The active chat shell runs the jump (#444).
    emitJumpIntent({
      kind: 'jump',
      networkId: t.networkId,
      target: t.target,
      messageId: t.messageId,
    });
  } else if (!buffers.isOpen(t.networkId, t.target)) {
    // Activating a closed buffer would recreate an empty shell. The jump pipeline
    // doesn't fit: it rejects a :server: target and recreates a parted channel (#444).
    toasts.push({ kind: 'info', title: 'Buffer is closed', body: '', ttlMs: 4000 });
  } else {
    buffers.activate(t.networkId, t.target);
  }
  toasts.dismiss(t.id);
}

function onAction(t: Toast, index: number) {
  toasts.runAction(t.id, index);
  toasts.dismiss(t.id);
}
</script>

<style scoped>
.toast-stack {
  position: fixed;
  top: var(--space-6);
  right: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  z-index: var(--z-toast);
  pointer-events: none;
  max-width: min(360px, calc(100vw - var(--space-9)));
}
.toast {
  pointer-events: auto;
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-left: 4px solid var(--toast-accent, var(--accent));
  padding: var(--space-5) var(--space-6);
  box-shadow: var(--shadow-popover);
  color: var(--fg);
  animation: toast-in 160ms ease-out;
}
.toast.kind-highlight {
  --toast-accent: var(--warn);
}
.toast.kind-dm,
.toast.kind-notify {
  --toast-accent: var(--accent);
}
.toast.kind-always_notify {
  --toast-accent: var(--good);
}
.toast.kind-kicked {
  --toast-accent: var(--bad);
}
.toast.kind-info {
  --toast-accent: var(--fg-muted);
}
.toast.kind-warn {
  --toast-accent: var(--warn);
}
.toast.kind-error {
  --toast-accent: var(--bad);
}
.toast.clickable {
  cursor: pointer;
}
.toast.clickable:hover {
  background: var(--bg-soft);
}
.row {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.title {
  flex: 1;
  font-weight: 600;
  color: var(--toast-accent, var(--accent));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.toast.kind-info .title {
  color: var(--fg);
}
.x {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  padding: 0 var(--space-1);
  line-height: 1;
}
.x:hover {
  color: var(--fg);
}
.body {
  color: var(--fg);
  margin-top: var(--space-2);
  white-space: pre-wrap;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.actions {
  display: flex;
  gap: var(--space-3);
  margin-top: var(--space-4);
}
.action {
  background: var(--toast-accent, var(--accent));
  border: none;
  border-radius: var(--radius-sm);
  color: var(--bg);
  cursor: pointer;
  font: inherit;
  font-weight: 600;
  padding: var(--space-2) var(--space-5);
}
.action:hover {
  filter: brightness(1.08);
}
.action.good {
  background: var(--good);
}
.action.bad {
  background: var(--bad);
}
/* "Later" defers the question, so it must not compete with the answers. */
.action.muted {
  background: none;
  color: var(--fg-muted);
}
.action.muted:hover {
  color: var(--fg);
  filter: none;
}
@keyframes toast-in {
  from {
    opacity: 0;
    transform: translateX(8px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
</style>
