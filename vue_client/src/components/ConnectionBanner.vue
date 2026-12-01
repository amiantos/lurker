<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Says, in words, when the link to the lurker service is down: a capsule that
  drops in over the top of the messages. The apps' ConnectionBanner, with their
  words and their grace.

  It takes no room and no touches: the slot has no height and the messages
  scroll under the capsule. And it waits. A state has to last GRACE_MS before
  the capsule shows, so the connect on a normal page load and the reconnect
  after an app switch never flash it.
-->

<template>
  <div class="connection-banner" role="status">
    <Transition name="drop">
      <div v-if="shown" class="capsule" :class="lastState">
        <span class="dot" aria-hidden="true"></span>
        {{ WORDS[lastState] }}
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { connected, everConnected } from '../composables/useSocket.js';

type Down = 'offline' | 'connecting' | 'reconnecting';

const WORDS: Record<Down, string> = {
  offline: 'No internet connection',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
};

// The apps' value. Long enough to swallow a normal connect and a brief blip,
// short enough that a real outage is named almost at once.
const GRACE_MS = 600;

// navigator.onLine is only trustworthy when it says no: true means a network
// interface is up, not that anything answers.
const online = ref(typeof navigator === 'undefined' || navigator.onLine !== false);
const syncOnline = () => {
  online.value = navigator.onLine !== false;
};

const state = computed<Down | null>(() => {
  if (connected.value) return null;
  if (!online.value) return 'offline';
  return everConnected.value ? 'reconnecting' : 'connecting';
});

const shown = ref(false);
// What it last said, kept through the exit so the words don't go before the
// capsule does.
const lastState = ref<Down>('connecting');
let grace: ReturnType<typeof setTimeout> | null = null;

function clearGrace(): void {
  if (grace) {
    clearTimeout(grace);
    grace = null;
  }
}

// Keyed on "should it be up at all": a change of words while the grace runs
// must not start the grace over, and once up the capsule rewords in place.
watch(
  state,
  (now) => {
    if (now === null) {
      clearGrace();
      shown.value = false;
      return;
    }
    lastState.value = now;
    if (shown.value || grace) return;
    grace = setTimeout(() => {
      grace = null;
      shown.value = true;
    }, GRACE_MS);
  },
  { immediate: true },
);

onMounted(() => {
  syncOnline();
  window.addEventListener('online', syncOnline);
  window.addEventListener('offline', syncOnline);
});
onBeforeUnmount(() => {
  clearGrace();
  window.removeEventListener('online', syncOnline);
  window.removeEventListener('offline', syncOnline);
});
</script>

<style scoped>
.connection-banner {
  position: relative;
  flex: 0 0 auto;
  height: 0;
  z-index: var(--z-raised);
  pointer-events: none;
}
.capsule {
  position: absolute;
  top: var(--space-4);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-6);
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-popover);
  color: var(--fg);
  white-space: nowrap;
}
.dot {
  flex: 0 0 auto;
  width: var(--space-4);
  height: var(--space-4);
  border-radius: var(--radius-pill);
  background: var(--warn);
}
.capsule.offline .dot {
  background: var(--bad);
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
  transform: translate(-50%, calc(-1 * var(--space-6)));
}
@media (prefers-reduced-motion: reduce) {
  .drop-enter-active,
  .drop-leave-active {
    transition: none;
  }
}
</style>
