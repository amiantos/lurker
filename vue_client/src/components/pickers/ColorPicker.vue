<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Shell around ColorPickerBody: an anchored card on desktop, an AppModal sheet
  on mobile. Every way out commits a changed draft, like the blur of the text
  field beside it, except Escape.
-->

<template>
  <Teleport to="body">
    <AppModal v-if="isMobile" size="sm" word="color" @close="finish">
      <!-- Replaces AppModal's header: its X reads as cancel, but closing commits. -->
      <template #head>
        <header class="sheet-head">
          <h2>color</h2>
          <div class="sheet-actions">
            <button
              class="icon-btn"
              type="button"
              :disabled="!dirty"
              title="revert to the color you opened with"
              aria-label="revert to the color you opened with"
              @click="revert"
            >
              <Undo2Icon />
            </button>
            <button class="btn-primary done" type="button" @click="finish">done</button>
          </div>
        </header>
      </template>
      <!-- AppModal maps Escape to `close`, which commits; intercept it to cancel. -->
      <div @keydown.esc.stop.prevent="cancel">
        <ColorPickerBody v-model="draft" :initial="value" :setting-key="settingKey" />
      </div>
    </AppModal>
    <div
      v-else
      ref="cardEl"
      class="picker-card"
      :style="{ left: `${pos.x}px`, top: `${pos.y}px` }"
      tabindex="-1"
      role="dialog"
      aria-label="color picker"
      @keydown.esc.stop.prevent="cancel"
      @keydown.enter="onEnter"
    >
      <ColorPickerBody v-model="draft" :initial="value" :setting-key="settingKey" />
      <footer class="foot">
        <button
          class="icon-btn"
          type="button"
          :disabled="!dirty"
          title="revert to the color you opened with"
          aria-label="revert to the color you opened with"
          @click="revert"
        >
          <Undo2Icon />
        </button>
        <button class="btn-primary done" type="button" @click="finish">done</button>
      </footer>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Undo2Icon } from '@lucide/vue';
import AppModal from '../AppModal.vue';
import ColorPickerBody from './ColorPickerBody.vue';
import { useViewport } from '../../composables/useViewport.js';

const props = defineProps<{
  value: string;
  /** The swatch button that opened the picker. */
  anchor: HTMLElement | null;
  settingKey?: string;
}>();

const emit = defineEmits<{
  commit: [value: string];
  close: [];
}>();

const { isMobile } = useViewport();
const draft = ref(props.value);
const dirty = computed(() => draft.value.trim() !== props.value.trim());
// Opening blurs the text field beside the swatch, whose @change commit lands
// after mount. An untouched draft follows it, or committing the stale opening
// value would undo that edit.
watch(
  () => props.value,
  (next, prev) => {
    if (draft.value === prev) draft.value = next;
  },
);

// The scroll, resize and observer paths can all call finish() before the
// parent unmounts the picker; a second commit would double-write.
let closed = false;
function finish(): void {
  if (closed) return;
  closed = true;
  if (dirty.value) emit('commit', draft.value.trim());
  emit('close');
  props.anchor?.focus();
}
function cancel(): void {
  if (closed) return;
  closed = true;
  emit('close');
  props.anchor?.focus();
}
function revert(): void {
  draft.value = props.value;
}
// Enter commits from the text field only. On a button, finishing on keydown
// would unmount the picker before the click it triggers fires.
function onEnter(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null;
  if (!(t instanceof HTMLInputElement) || t.type !== 'text') return;
  e.preventDefault();
  finish();
}

const cardEl = ref<HTMLElement | null>(null);
const pos = ref({ x: 0, y: 0 });

// Under the anchor, above it when the bottom would clip, clamped to the viewport.
// Writes `pos` only when it moves: a fresh object per call would re-render the card.
function place(): void {
  const a = props.anchor;
  const el = cardEl.value;
  if (!a || !el) return;
  const r = a.getBoundingClientRect();
  // A swatch scrolled out of its pane counts as a click-away. The pane, not the
  // window: Settings scrolls inside a region under a fixed header.
  const bounds = scrollBounds(a);
  if (r.bottom < bounds.top || r.top > bounds.bottom) {
    finish();
    return;
  }
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const pad = 4;
  const gap = 6;
  let x = r.left;
  let y = r.bottom + gap;
  if (y + h + pad > window.innerHeight) {
    const above = r.top - gap - h;
    y = above >= pad ? above : Math.max(pad, window.innerHeight - h - pad);
  }
  if (x + w + pad > window.innerWidth) x = window.innerWidth - w - pad;
  if (x < pad) x = pad;
  if (x !== pos.value.x || y !== pos.value.y) pos.value = { x, y };
}

// Visible vertical extent of the nearest scrolling ancestor, else the viewport.
function scrollBounds(el: HTMLElement): { top: number; bottom: number } {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if (oy === 'auto' || oy === 'scroll') {
      const pr = p.getBoundingClientRect();
      return { top: Math.max(0, pr.top), bottom: Math.min(window.innerHeight, pr.bottom) };
    }
  }
  return { top: 0, bottom: window.innerHeight };
}

function onWindowPointerDown(e: PointerEvent): void {
  const t = e.target;
  if (!(t instanceof Node)) return;
  if (cardEl.value?.contains(t)) return;
  // A pointerdown on the anchor while open is not a dismissal.
  if (props.anchor?.contains(t)) return;
  finish();
}

// Listeners follow the shell, not the component: a viewport flip while open
// swaps card for sheet, and a stale pointerdown listener would commit on the
// first tap inside the sheet.
let desktopAttached = false;
let resizeObserver: ResizeObserver | null = null;

async function attachDesktop(): Promise<void> {
  if (desktopAttached) return;
  desktopAttached = true;
  await nextTick();
  if (!desktopAttached) return;
  place();
  cardEl.value?.focus();
  window.addEventListener('pointerdown', onWindowPointerDown, { capture: true });
  window.addEventListener('resize', place);
  // Capture: the settings pane scrolls, not the window, and scroll doesn't bubble.
  window.addEventListener('scroll', place, { capture: true, passive: true });
  // Rows appearing as the draft changes alter the card's height.
  if (typeof ResizeObserver !== 'undefined' && cardEl.value) {
    resizeObserver = new ResizeObserver(() => place());
    resizeObserver.observe(cardEl.value);
  }
}
function detachDesktop(): void {
  if (!desktopAttached) return;
  desktopAttached = false;
  window.removeEventListener('pointerdown', onWindowPointerDown, { capture: true });
  window.removeEventListener('resize', place);
  window.removeEventListener('scroll', place, { capture: true });
  resizeObserver?.disconnect();
  resizeObserver = null;
}

onMounted(() => {
  if (!isMobile.value) void attachDesktop();
});
watch(isMobile, (mobile) => {
  if (mobile) detachDesktop();
  else void attachDesktop();
});
onBeforeUnmount(detachDesktop);
</script>

<style scoped>
.picker-card {
  position: fixed;
  width: 300px;
  max-width: calc(100vw - 8px);
  max-height: calc(100dvh - 8px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-6);
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  z-index: var(--z-popover);
  outline: none;
}
.foot {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: var(--space-6);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border);
}
/* Mirrors AppModal's header rules, which are scoped there and don't reach a
   replaced header. */
.sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-6);
  padding: 0 0 var(--space-5);
  margin-bottom: var(--space-6);
  border-bottom: 1px solid var(--border);
}
.sheet-head h2 {
  margin: 0;
  color: var(--accent);
  font-weight: var(--font-weight);
  text-transform: lowercase;
  letter-spacing: 0.02em;
}
.sheet-actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
/* Scoped styles reach slot content this component renders, so these serve
   both the footer and the sheet header. */
.done {
  padding-block: var(--space-2);
}
.icon-btn {
  background: none;
  border: 1px solid var(--border);
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--icon-lg);
  padding: var(--space-2) var(--space-4);
  display: inline-flex;
  align-self: stretch;
  align-items: center;
}
.icon-btn:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.icon-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
