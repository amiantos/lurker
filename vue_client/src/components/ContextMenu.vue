<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <Teleport to="body">
    <div
      v-if="state.open"
      ref="menuEl"
      class="context-menu"
      :style="positionStyle"
      role="menu"
      @click.stop
      @contextmenu.prevent
    >
      <template v-for="(item, i) in state.items" :key="i">
        <div v-if="item.divider" class="divider" role="separator"></div>
        <div v-else-if="item.heading" class="heading" role="presentation">{{ item.heading }}</div>
        <div v-else-if="item.note" class="note" role="note">{{ item.note }}</div>
        <button
          v-else-if="item.submenu"
          type="button"
          class="item parent"
          :class="{ open: sub?.index === i }"
          role="menuitem"
          aria-haspopup="menu"
          :aria-expanded="sub?.index === i"
          :disabled="item.disabled"
          @click="toggleSub(i, $event)"
          @pointerenter="onParentEnter(i, $event)"
        >
          <span v-if="item.icon" class="icon"><component :is="item.icon" /></span>
          <span class="label">{{ item.label }}</span>
          <span class="icon chevron"><ChevronRightIcon /></span>
        </button>
        <button
          v-else
          type="button"
          class="item"
          role="menuitem"
          :disabled="item.disabled"
          @click="activate(item)"
          @pointerenter="onPlainEnter($event)"
        >
          <span v-if="item.icon" class="icon"><component :is="item.icon" /></span>
          <span class="label">{{ item.label }}</span>
        </button>
      </template>
    </div>
    <div
      v-if="state.open && sub"
      ref="subEl"
      class="context-menu submenu"
      :style="{ left: `${sub.x}px`, top: `${sub.y}px` }"
      role="menu"
      @click.stop
      @contextmenu.prevent
      @pointerenter="cancelSubClose"
    >
      <template v-for="(item, i) in sub.items" :key="i">
        <div v-if="item.divider" class="divider" role="separator"></div>
        <div v-else-if="item.heading" class="heading" role="presentation">{{ item.heading }}</div>
        <div v-else-if="item.note" class="note" role="note">{{ item.note }}</div>
        <button
          v-else
          type="button"
          class="item"
          role="menuitem"
          :disabled="item.disabled"
          @click="activate(item)"
        >
          <span v-if="item.icon" class="icon"><component :is="item.icon" /></span>
          <span class="label">{{ item.label }}</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useContextMenu, type ContextMenuItem } from '../composables/useContextMenu.js';
import { ChevronRightIcon } from '@lucide/vue';
import { overlayOpened } from '../lib/overlayHistory.js';

const menu = useContextMenu();
const { state } = menu;
const menuEl = ref<HTMLElement | null>(null);
// Starts at the raw cursor coords, then clamped into the viewport once measured.
const clamped = ref({ x: 0, y: 0 });

// Back closes the menu before whatever it was opened over (#870).
let backClosed: (() => void) | null = null;
watch(
  () => state.open,
  (isOpen) => {
    backClosed?.();
    backClosed = isOpen ? overlayOpened(() => menu.close(), { floor: false }) : null;
  },
);

const positionStyle = computed(() => ({
  left: `${clamped.value.x}px`,
  top: `${clamped.value.y}px`,
}));

// Watches the coords too: a right-click while the menu is up moves it.
watch(
  () => [state.open, state.x, state.y] as const,
  async ([isOpen]) => {
    if (!isOpen) return;
    clamped.value = { x: state.x, y: state.y };
    await nextTick();
    const el = menuEl.value;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 4;
    let x = state.x;
    let y = state.y;
    if (x + rect.width + pad > window.innerWidth) x = window.innerWidth - rect.width - pad;
    if (y + rect.height + pad > window.innerHeight) y = window.innerHeight - rect.height - pad;
    if (x < pad) x = pad;
    if (y < pad) y = pad;
    clamped.value = { x, y };
  },
);

const subEl = ref<HTMLElement | null>(null);
const sub = ref<{ index: number; items: ContextMenuItem[]; x: number; y: number } | null>(null);
let subCloseTimer: ReturnType<typeof setTimeout> | null = null;

function cancelSubClose(): void {
  if (subCloseTimer) clearTimeout(subCloseTimer);
  subCloseTimer = null;
}
function closeSub(): void {
  cancelSubClose();
  sub.value = null;
}
async function openSub(index: number, rowEl: HTMLElement): Promise<void> {
  cancelSubClose();
  if (sub.value?.index === index) return;
  const items = state.items[index]?.submenu;
  if (!items?.length) return;
  const row = rowEl.getBoundingClientRect();
  sub.value = { index, items, x: row.right, y: row.top };
  await nextTick();
  const el = subEl.value;
  if (!el || sub.value?.index !== index) return;
  const rect = el.getBoundingClientRect();
  const pad = 4;
  // Aligns its first row with the row that opened it.
  const inset = el.firstElementChild
    ? el.firstElementChild.getBoundingClientRect().top - rect.top
    : 0;
  let x = row.right;
  if (x + rect.width + pad > window.innerWidth) x = row.left - rect.width;
  if (x + rect.width + pad > window.innerWidth) x = window.innerWidth - rect.width - pad;
  if (x < pad) x = pad;
  let y = row.top - inset;
  if (y + rect.height + pad > window.innerHeight) y = window.innerHeight - rect.height - pad;
  if (y < pad) y = pad;
  sub.value = { index, items, x, y };
}
function toggleSub(index: number, e: MouseEvent): void {
  if (sub.value?.index === index) closeSub();
  else void openSub(index, e.currentTarget as HTMLElement);
}
// Mouse only: a touch's pointerenter is its tap, and the click that follows
// would toggle the submenu shut again.
function onParentEnter(index: number, e: PointerEvent): void {
  if (e.pointerType !== 'mouse') return;
  void openSub(index, e.currentTarget as HTMLElement);
}
// Delayed: the pointer crosses other rows on its way to the submenu.
function onPlainEnter(e: PointerEvent): void {
  if (e.pointerType !== 'mouse' || !sub.value || subCloseTimer) return;
  subCloseTimer = setTimeout(closeSub, 250);
}
function inMenu(node: EventTarget | null): boolean {
  return node instanceof Node && (!!menuEl.value?.contains(node) || !!subEl.value?.contains(node));
}
watch([() => state.open, () => state.items], closeSub);

function activate(item: ContextMenuItem): void {
  if (item.disabled) return;
  try {
    item.onClick?.();
  } finally {
    menu.close();
  }
}

// On touch, the tap that dismisses the menu does nothing else (#1492).
// Cancelling the touchend stops the synthesized mousedown/click and focus; a
// click listener would be too late for the focus. Mouse and pen never arm it.
// A drag's touchend is not cancellable, so scrolling is unaffected.
let swallowTap = false;

function onWindowPointerDown(e: PointerEvent): void {
  // The last gesture's touchend can go missing (touched node left the DOM
  // mid-press), so disarm on every new gesture.
  swallowTap = false;
  if (!state.open) return;
  if (inMenu(e.target)) return;
  if (e.pointerType === 'touch') {
    // The trigger is not spared: a message's trigger is its whole row, and the
    // nicks, links and chips inside it act on their own click.
    menu.close();
    swallowTap = true;
    return;
  }
  // The trigger's own click follows and toggles the menu closed via open();
  // closing here first would make that click reopen it.
  if (state.triggerEl && state.triggerEl.contains(e.target as Node)) return;
  menu.close();
}
function onWindowTouchEnd(e: TouchEvent): void {
  if (!swallowTap) return;
  swallowTap = false;
  if (e.type === 'touchend' && e.cancelable) e.preventDefault();
}
function onWindowKey(e: KeyboardEvent): void {
  if (!state.open || e.key !== 'Escape') return;
  if (sub.value) closeSub();
  else menu.close();
}
// Listens for the gesture (wheel/touchmove), not 'scroll': a busy channel's
// auto-scroll fires 'scroll' on every new message and would close the menu.
function onWindowUserScroll(e: Event): void {
  if (!state.open) return;
  if (inMenu(e.target)) return;
  menu.close();
}
function onWindowResize(): void {
  if (state.open) menu.close();
}

// The scroll, key and resize listeners attach only while open. The pointerdown
// and touchend ones stay for the component's life: the swallow outlives the
// menu, and WebKit decides whether a touchend is cancellable at touchstart, so
// one added mid-gesture may come too late.
// pointerdown, not mousedown: iOS can spend a tap on a new row transferring
// hover without synthesizing a mousedown.
watch(
  () => state.open,
  (isOpen) => {
    if (isOpen) {
      window.addEventListener('keydown', onWindowKey);
      window.addEventListener('resize', onWindowResize);
      window.addEventListener('wheel', onWindowUserScroll, { capture: true, passive: true });
      window.addEventListener('touchmove', onWindowUserScroll, { capture: true, passive: true });
    } else {
      window.removeEventListener('keydown', onWindowKey);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('wheel', onWindowUserScroll, true);
      window.removeEventListener('touchmove', onWindowUserScroll, true);
    }
  },
);

onMounted(() => {
  window.addEventListener('pointerdown', onWindowPointerDown, true);
  window.addEventListener('touchend', onWindowTouchEnd, { capture: true, passive: false });
  window.addEventListener('touchcancel', onWindowTouchEnd, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onWindowPointerDown, true);
  window.removeEventListener('touchend', onWindowTouchEnd, true);
  window.removeEventListener('touchcancel', onWindowTouchEnd, true);
  window.removeEventListener('keydown', onWindowKey);
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('wheel', onWindowUserScroll, true);
  window.removeEventListener('touchmove', onWindowUserScroll, true);
  cancelSubClose();
});
</script>

<style scoped>
.context-menu {
  position: fixed;
  z-index: var(--z-menu);
  min-width: 160px;
  /* `auto` on a fixed element near the right edge shrink-wraps to the space
     left and wraps labels before the clamp can measure the real width. */
  width: max-content;
  /* A menu taller than the window scrolls (#1528). 8px is the clamp's pad twice. */
  max-height: calc(100dvh - 8px);
  overflow-y: auto;
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  padding: var(--space-2) var(--space-1);
  color: var(--fg);
  user-select: none;
}
.item {
  display: flex;
  align-items: center;
  gap: var(--space-5);
  width: 100%;
  padding: var(--space-4) var(--space-10) var(--space-4) var(--space-7);
  background: none;
  border: none;
  border-radius: var(--radius-sm);
  color: inherit;
  font: inherit;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}
.item:hover:not(:disabled) {
  background: var(--bg-soft);
}
.item:hover:not(:disabled) .icon {
  color: var(--fg);
}
.item:disabled {
  color: var(--fg-muted);
  cursor: default;
}
.item.parent .chevron {
  margin-inline-start: auto;
  margin-inline-end: calc(-1 * var(--space-6));
}
.item.parent.open:not(:disabled) {
  background: var(--bg-soft);
}
.submenu {
  z-index: calc(var(--z-menu) + 1);
}
.icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--icon-size);
  flex-shrink: 0;
  color: var(--fg-muted);
}
.heading {
  padding: var(--space-3) var(--space-7) var(--space-2);
  color: var(--fg-muted);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  user-select: none;
}
.note {
  padding: var(--space-2) var(--space-7) var(--space-3);
  color: var(--fg-muted);
  font-style: italic;
  user-select: none;
}
.divider {
  height: 1px;
  background: var(--border);
  margin: var(--space-2) 0;
}
</style>
