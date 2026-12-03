<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  A live readout of the viewport and the mobile shell's geometry, for QA of
  soft-keyboard layout bugs. Off unless localStorage 'lurker.debug.viewport'
  is '1' (see App.vue). It takes no pointer events and follows the visual
  viewport, so it stays on screen when the browser scrolls the page under it.
-->
<template>
  <div class="viewport-debug" aria-hidden="true" :style="{ top: `${snap.vvTop}px` }">
    <span v-for="row in rows" :key="row[0]">{{ row[0] }} {{ row[1] }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

function unit(value: string): number {
  const el = document.createElement('div');
  el.style.cssText = `position:fixed;top:0;left:0;width:0;visibility:hidden;height:${value}`;
  document.body.appendChild(el);
  const h = el.getBoundingClientRect().height;
  el.remove();
  return h;
}

function box(selector: string): string {
  const el = document.querySelector(selector);
  if (!el) return 'none';
  const r = el.getBoundingClientRect();
  return `${Math.round(r.top)}→${Math.round(r.bottom)} (${Math.round(r.height)})`;
}

function read() {
  const vv = window.visualViewport;
  const se = document.scrollingElement;
  const active = document.activeElement;
  return {
    vvTop: vv ? vv.offsetTop : 0,
    inner: `${window.innerWidth}×${window.innerHeight}`,
    client: document.documentElement.clientHeight,
    vv: vv
      ? `h ${Math.round(vv.height)} top ${Math.round(vv.offsetTop)} page ${Math.round(vv.pageTop)} ×${vv.scale.toFixed(2)}`
      : 'none',
    scroll: `win ${Math.round(window.scrollY)} doc ${Math.round(se ? se.scrollTop : 0)} body ${Math.round(document.body.scrollTop)}`,
    units: `dvh ${Math.round(unit('100dvh'))} svh ${Math.round(unit('100svh'))} lvh ${Math.round(unit('100lvh'))}`,
    shell: box('.mchat, .chat'),
    composer: box('.composer-host'),
    keyboard: document.documentElement.getAttribute('data-keyboard-open') === 'true',
    focus: active ? active.tagName.toLowerCase() : 'none',
    standalone: window.matchMedia('(display-mode: standalone)').matches,
  };
}

const snap = ref(read());
// The furthest the page has been scrolled since load: a scroll that the
// browser makes and then takes back would otherwise never show.
const maxScroll = ref(0);

const rows = computed(() => [
  ['inner', snap.value.inner],
  ['client', snap.value.client],
  ['vv', snap.value.vv],
  ['scroll', `${snap.value.scroll} max ${maxScroll.value}`],
  ['units', snap.value.units],
  ['shell', snap.value.shell],
  ['composer', snap.value.composer],
  ['kb', `${snap.value.keyboard ? 'open' : 'closed'} focus ${snap.value.focus}`],
  ['mode', snap.value.standalone ? 'standalone' : 'browser'],
]);

// Sampled on the scroll itself, not the timer: the scroll guard
// (useVisualViewport) takes a scroll back within a few milliseconds.
function trackScroll() {
  const vv = window.visualViewport;
  maxScroll.value = Math.max(
    maxScroll.value,
    Math.round(window.scrollY),
    Math.round(document.body.scrollTop),
    Math.round(vv ? vv.pageTop : 0),
  );
}

function update() {
  snap.value = read();
  trackScroll();
}

let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  timer = setInterval(update, 250);
  // Capture, so this runs ahead of the guard's own listener.
  window.addEventListener('scroll', trackScroll, { capture: true, passive: true });
  window.visualViewport?.addEventListener('scroll', trackScroll);
});
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
  window.removeEventListener('scroll', trackScroll, { capture: true });
  window.visualViewport?.removeEventListener('scroll', trackScroll);
});
</script>

<style scoped>
.viewport-debug {
  position: fixed;
  left: 0;
  z-index: var(--z-popover);
  display: flex;
  flex-direction: column;
  padding: var(--space-1) var(--space-2);
  background: var(--bg);
  border: 1px solid var(--border);
  color: var(--fg-muted);
  opacity: 0.85;
  pointer-events: none;
}
</style>
