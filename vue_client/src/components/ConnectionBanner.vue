<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Zero-height slot: the box floats over the messages and takes no touches.
  The `blocked` state (#1681) is shown only by the `blocked-only` instance App
  mounts over every route and modal; its box carries a link, so it takes touches.
-->

<template>
  <div class="connection-banner" :class="{ app: blockedOnly }" role="status">
    <Transition name="drop">
      <div v-if="mine" class="box" :class="trouble">
        <span class="dot" aria-hidden="true"></span>
        <span>
          {{ WORDS[trouble] }}
          <a
            v-if="trouble === 'blocked'"
            :href="PROXY_GUIDE"
            target="_blank"
            rel="noopener noreferrer"
            >Setup guide</a
          >
        </span>
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useConnectionBanner, type ConnectionTrouble } from '../composables/useConnectionBanner.js';

const props = defineProps<{ blockedOnly?: boolean }>();

const WORDS: Record<ConnectionTrouble, string> = {
  offline: 'No internet connection',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  // The browser hides the handshake status, so a refused upgrade (Host check)
  // and one the proxy never forwarded are indistinguishable: the copy names both.
  blocked:
    "The live connection won't open. Check that your reverse proxy forwards WebSockets and the Host header.",
};
const PROXY_GUIDE = 'https://docs.lurker.chat/SELF_HOSTING#alternative-any-reverse-proxy';

const { shown, trouble } = useConnectionBanner();
const mine = computed(() => shown.value && (trouble.value === 'blocked') === !!props.blockedOnly);
</script>

<style scoped>
.connection-banner {
  display: flex;
  justify-content: center;
  align-items: flex-start;
  flex: 0 0 auto;
  height: 0;
  padding: 0 var(--space-6);
  z-index: var(--z-raised);
  pointer-events: none;
}
.connection-banner.app {
  position: fixed;
  top: env(safe-area-inset-top, 0px);
  left: 0;
  right: 0;
  z-index: var(--z-toast);
}
/* A flex item, not absolutely placed, so it can fill the padded width and
   wrap: the longest text overflows a narrow phone at a large font size. */
.box {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  max-width: 100%;
  margin-top: var(--space-4);
  padding: var(--space-3) var(--space-6);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  color: var(--fg);
  text-align: center;
}
.dot {
  flex: 0 0 auto;
  width: var(--space-4);
  height: var(--space-4);
  border-radius: var(--radius-pill);
  background: var(--warn);
}
.box.offline .dot,
.box.blocked .dot {
  background: var(--bad);
}
.box.blocked {
  pointer-events: auto;
  text-align: start;
}
.drop-enter-active,
.drop-leave-active {
  transition:
    opacity 200ms ease-out,
    transform 200ms ease-out;
}
.drop-enter-from,
.drop-leave-to {
  opacity: 0;
  transform: translateY(calc(-1 * var(--space-6)));
}
@media (prefers-reduced-motion: reduce) {
  .drop-enter-active,
  .drop-leave-active {
    transition: none;
  }
}
</style>
