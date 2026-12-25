<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The composer popover behind NickPicker (`@`), ChannelPicker (`#`) and
  HistoryPicker (`>`) (#212).

  iOS focus: `@mousedown.prevent` on the panel and every row keeps focus in the
  textarea, and rows are a plain <div role=button>, not a focusable <button>,
  acting on `click`. Emitting on pointerdown would close the panel mid-touch
  and send the synthesized mousedown to whatever is underneath.

  `pinned` keeps the panel up with no rows (#1369) and takes no part in
  keyboard nav.
-->

<template>
  <div
    v-if="visible"
    ref="panelEl"
    class="vertical-popover"
    :style="panelStyle"
    @pointerdown.stop
    @mousedown.prevent.stop
  >
    <div class="rows">
      <div
        v-for="(row, i) in displayRows"
        :key="keyFor(row, i)"
        role="button"
        class="row"
        :class="{ active: i === activeIndex }"
        @mousedown.prevent
        @click="pick(i)"
        @mouseenter="activeIndex = i"
      >
        <slot name="row" :row="row" :index="i" :active="i === activeIndex" />
      </div>
    </div>
    <div v-if="pinned" class="pinned" :class="{ alone: displayRows.length === 0 }">
      <slot name="footer" />
    </div>
  </div>
</template>

<script setup lang="ts" generic="Row">
import { ref, computed, onMounted, onBeforeUnmount, watch, nextTick } from 'vue';
import type { PopoverNav } from './popoverNav.js';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    rows?: readonly Row[];
    // Positioning only; a tap on it dismisses unless it is also in `ignore`.
    anchor?: HTMLElement | null;
    // Elements whose taps do not dismiss the panel.
    ignore?: readonly (HTMLElement | null)[];
    // Bottom-up, so the primary candidate sits nearest the input.
    reverse?: boolean;
    rowKey?: (row: Row, index: number) => string | number;
    // A prop, not a slot check: a computed never notices a slot coming or going.
    pinned?: boolean;
  }>(),
  {
    open: false,
    rows: () => [],
    anchor: null,
    ignore: () => [],
    reverse: false,
    rowKey: undefined,
    pinned: false,
  },
);

const emit = defineEmits<{
  select: [row: Row];
  close: [];
}>();

const panelEl = ref<HTMLElement | null>(null);
const panelBottom = ref(8);

const displayRows = computed<readonly Row[]>(() =>
  props.reverse ? props.rows.toReversed() : props.rows,
);
const visible = computed(() => props.open && (displayRows.value.length > 0 || props.pinned));

function keyFor(row: Row, index: number): string | number {
  return props.rowKey ? props.rowKey(row, index) : index;
}

// Index into displayRows, 0 = top.
const activeIndex = ref(0);
function defaultActive(): number {
  return Math.max(displayRows.value.length - 1, 0);
}

function pick(index: number): void {
  const row = displayRows.value[index];
  if (row !== undefined) emit('select', row);
}

// Called from MessageInput's keydown handler: the textarea keeps focus, so the
// panel never receives keys.
function moveActive(delta: number): void {
  const n = displayRows.value.length;
  if (n === 0) return;
  activeIndex.value = Math.min(Math.max(activeIndex.value + delta, 0), n - 1);
  // Not a watch(activeIndex): hover sets it too, and a hovered row is already visible.
  nextTick(scrollActiveIntoView);
}

function confirmActive(): void {
  pick(activeIndex.value);
}

function hasCandidates(): boolean {
  return displayRows.value.length > 0;
}

defineExpose<PopoverNav>({ moveActive, confirmActive, hasCandidates });

function scrollActiveIntoView(): void {
  const el = panelEl.value?.querySelector('.row.active');
  if (el) (el as HTMLElement).scrollIntoView({ block: 'nearest' });
}

function recomputePosition(): void {
  // visualViewport.height keeps the panel above the iOS soft keyboard.
  const anchor = props.anchor;
  if (!anchor) {
    panelBottom.value = 8;
    return;
  }
  const rect = anchor.getBoundingClientRect();
  const vv = window.visualViewport;
  const viewportHeight = vv ? vv.height : window.innerHeight;
  const distance = viewportHeight - rect.top;
  panelBottom.value = Math.max(distance + 4, 8);
}

// The anchor grows as a draft wraps while a pinned panel is up (#1369), so
// its top is followed, not read once on open.
let anchorSize: ResizeObserver | null = null;
watch(
  () => (visible.value ? props.anchor : null),
  (el) => {
    anchorSize?.disconnect();
    anchorSize = null;
    if (!el || typeof ResizeObserver === 'undefined') return;
    anchorSize = new ResizeObserver(recomputePosition);
    anchorSize.observe(el);
  },
);

const panelStyle = computed(() => ({ bottom: `${panelBottom.value}px` }));

function onDocPointerDown(e: PointerEvent): void {
  if (!visible.value) return;
  const target = e.target as Node;
  if (panelEl.value?.contains(target)) return;
  for (const el of props.ignore) {
    if (el?.contains(target)) return;
  }
  emit('close');
}

function onKey(e: KeyboardEvent): void {
  if (!visible.value) return;
  if (e.key === 'Escape') emit('close');
}

onMounted(() => {
  recomputePosition();
  window.addEventListener('resize', recomputePosition);
  window.visualViewport?.addEventListener('resize', recomputePosition);
  window.visualViewport?.addEventListener('scroll', recomputePosition);
  document.addEventListener('pointerdown', onDocPointerDown);
  document.addEventListener('keydown', onKey);
});

onBeforeUnmount(() => {
  anchorSize?.disconnect();
  window.removeEventListener('resize', recomputePosition);
  window.visualViewport?.removeEventListener('resize', recomputePosition);
  window.visualViewport?.removeEventListener('scroll', recomputePosition);
  document.removeEventListener('pointerdown', onDocPointerDown);
  document.removeEventListener('keydown', onKey);
});

watch(displayRows, () => {
  activeIndex.value = defaultActive();
  nextTick(scrollActiveIntoView);
});

watch(
  () => props.open,
  (v) => {
    if (!v) return;
    activeIndex.value = defaultActive();
    recomputePosition();
    nextTick(scrollActiveIntoView);
  },
);
</script>

<style scoped>
.vertical-popover {
  position: fixed;
  left: var(--space-4);
  right: var(--space-4);
  max-width: 480px;
  margin: 0 auto;
  max-height: 50vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover-up);
  z-index: var(--z-popover);
}
.rows {
  min-height: 0;
  overflow-y: auto;
}
.pinned {
  flex: none;
  border-top: 1px solid var(--border);
}
.pinned.alone {
  border-top: 0;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-6);
  min-height: 44px;
  cursor: pointer;
  user-select: none;
}
/* No :hover rule: hover sets activeIndex, so .active covers mouse and keyboard. */
.row.active {
  background: var(--bg-soft);
}
</style>
