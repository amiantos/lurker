<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Says, in words, when the link to the lurker service is down: a small box that
  drops in over the top of the messages. The apps' ConnectionBanner, with their
  words and their grace (useConnectionBanner decides when), drawn as this
  client draws its floating boxes.

  It takes no room and no touches: the slot has no height and the messages
  scroll under the box.

  The box that says the connection can't open at all (#1681) is the app's, not
  a screen's: App mounts one with `blocked-only`, over every route and modal,
  since a fresh install meets this state inside the first-run flow and a
  screen's status light can't say why. That box carries a link, so it takes
  touches. A screen's own banner leaves that state to it.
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
  // The browser hides the handshake's status from the page, so this can't tell
  // a refused upgrade (the Host check) from one the proxy never forwarded. It
  // names both.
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
/* The app's: over whatever is on screen, the first-run modal included. */
.connection-banner.app {
  position: fixed;
  top: env(safe-area-inset-top, 0px);
  left: 0;
  right: 0;
  z-index: var(--z-toast);
}
/* The card the message hover bar and the toasts are: background, border,
   drop shadow, square corners. A flex item, not absolutely placed, so it can
   be as wide as the screen less the padding and wrap past that: at a large
   font size on a narrow phone the longest words don't fit on a line. */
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
