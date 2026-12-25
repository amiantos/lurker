<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The attach menu behind the paperclip: upload a file, take a photo, or reuse a
  starred or recent upload.

  iOS focus contract: `div role=button` with @mousedown.prevent, acting on `click`,
  never pointerdown.
  Losing focus dismisses the soft keyboard and loses the caret the URL is inserted at.
-->

<template>
  <div ref="panelEl" class="upload-menu" @pointerdown.stop @mousedown.prevent.stop>
    <div class="head">
      <div v-if="showList" class="modes" role="group" aria-label="Which uploads to show">
        <div
          v-for="m in MODES"
          :key="m.value"
          role="button"
          class="mode"
          :class="{ active: uploads.menuMode === m.value }"
          tabindex="0"
          :aria-pressed="uploads.menuMode === m.value"
          @mousedown.prevent
          @click="onMode(m.value)"
          @keydown.enter.prevent="onMode(m.value)"
          @keydown.space.prevent="onMode(m.value)"
        >
          {{ m.label }}
        </div>
      </div>
      <span v-else class="title">attach</span>
      <div
        role="button"
        class="close"
        tabindex="0"
        title="Close"
        aria-label="Close"
        @mousedown.prevent
        @click="emit('close')"
        @keydown.enter.prevent="emit('close')"
        @keydown.space.prevent="emit('close')"
      >
        <XIcon />
      </div>
    </div>

    <template v-if="showList">
      <!-- Above the grid, not replacing it: a failed refresh keeps the last list usable. -->
      <p v-if="uploads.menuError" class="note error">{{ uploads.menuError }}</p>
      <p v-else-if="emptyStarred" class="note">
        Nothing starred yet. Star an upload in the uploads browser to keep it here.
      </p>
      <!-- The active tab does not move until its rows arrive, so dim while loading. -->
      <div class="grid" :class="{ loading: uploads.menuLoading }" :aria-busy="uploads.menuLoading">
        <div
          v-for="u in uploads.menuItems"
          :key="u.id"
          role="button"
          class="cell"
          tabindex="0"
          :title="u.filename || u.url"
          :aria-label="`Insert ${u.filename || u.url}`"
          @mousedown.prevent
          @click="pick(u)"
          @keydown.enter.prevent="pick(u)"
          @keydown.space.prevent="pick(u)"
        >
          <img v-if="u.thumbnail_url" :src="u.thumbnail_url" class="art" alt="" loading="lazy" />
          <div v-else class="art art-icon">
            <component :is="iconForMime(u.mime)" />
          </div>
        </div>
      </div>
    </template>

    <!-- These two let the tap blur the composer: the native sheet dismisses the soft
         keyboard anyway, and preventing the blur only delays it.
         `@mousedown.stop` is required: the panel root's `@mousedown.prevent` would
         otherwise cancel the focus change during bubbling. -->
    <div class="actions">
      <button type="button" class="action" @mousedown.stop @click="onUploadFile">
        <FolderOpenIcon /> Upload file
      </button>
      <!-- Touch only: desktop browsers ignore `capture`. -->
      <button v-if="!canHover" type="button" class="action" @mousedown.stop @click="onOpenCamera">
        <CameraIcon /> Camera
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { useUploadsStore } from '../../stores/uploads.js';
import type { UploadItem, UploadMenuMode } from '../../stores/uploads.js';
import { useViewport } from '../../composables/useViewport.js';
import { pickComposerFile, pickComposerCamera } from '../../composables/useComposerOverlay.js';
import { iconForMime } from '../../utils/uploaders.js';
import { CameraIcon, FolderOpenIcon, XIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    // Elements whose taps must not dismiss the panel: the toggle button, whose click
    // would otherwise reopen it right after the document listener closed it.
    ignore?: readonly (HTMLElement | null)[];
  }>(),
  { ignore: () => [] },
);

const emit = defineEmits<{ close: [] }>();

const MODES: Array<{ label: string; value: UploadMenuMode }> = [
  { label: 'starred', value: 'favorites' },
  { label: 'recent', value: 'recent' },
];

const uploads = useUploadsStore();
const { canHover } = useViewport();
const panelEl = ref<HTMLElement | null>(null);

// openMenu falls back from starred to recent, so an empty list in recent mode
// means the account has no uploads.
const showList = computed(
  () => uploads.canInsert && (uploads.menuItems.length > 0 || uploads.menuMode === 'favorites'),
);

// Starred mode with nothing starred: the tab was picked with no stars, or the last
// starred upload was unstarred while the menu was open.
const emptyStarred = computed(
  () => uploads.menuMode === 'favorites' && !uploads.menuItems.length && !uploads.menuLoading,
);

function onMode(mode: UploadMenuMode): void {
  if (uploads.menuMode === mode) return;
  // selectMenuMode persists the choice past this open; loadMenu would not.
  void uploads.selectMenuMode(mode);
}

function pick(u: UploadItem): void {
  // insertUrlAtCaret refocuses the textarea, which keeps the iOS keyboard up.
  uploads.requestInsert(u.url);
  emit('close');
}

// Close first, or the panel is still there when the user cancels the file dialog.
function onUploadFile(): void {
  emit('close');
  pickComposerFile();
}

function onOpenCamera(): void {
  emit('close');
  pickComposerCamera();
}

function onDocPointerDown(e: PointerEvent): void {
  const target = e.target as Node;
  if (panelEl.value?.contains(target)) return;
  for (const el of props.ignore) {
    if (el?.contains(target)) return;
  }
  emit('close');
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close');
}

onMounted(() => {
  // Refetched on every open: uploads and stars also happen on other devices.
  void uploads.openMenu();
  document.addEventListener('pointerdown', onDocPointerDown);
  document.addEventListener('keydown', onKey);
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocPointerDown);
  document.removeEventListener('keydown', onKey);
});
</script>

<style scoped>
.upload-menu {
  position: absolute;
  right: var(--space-6);
  bottom: var(--space-3);
  background: var(--popup-bg);
  border: 1px solid var(--border);
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  z-index: var(--z-raised);
  /* A definite width, not max-width: the grid's 1fr tracks need one to share. */
  width: min(320px, calc(100vw - 2 * var(--space-6)));
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-6);
  color: var(--fg-muted);
}
.modes {
  display: flex;
  gap: var(--space-4);
  min-width: 0;
}
.mode {
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
  border-bottom: 1px solid transparent;
}
.mode:hover {
  color: var(--fg);
}
.mode.active {
  color: var(--fg);
  border-bottom-color: var(--accent);
}
.mode:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}
.close {
  cursor: pointer;
  user-select: none;
  touch-action: manipulation;
}
.close:hover {
  color: var(--accent);
}
.close:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 2px;
}
.note {
  margin: 0;
  color: var(--fg-muted);
}
.note.error {
  color: var(--bad);
}
.grid {
  display: grid;
  /* auto-fill, not auto-fit: a single thumb stays thumb-sized instead of stretching. */
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: var(--space-2);
  max-height: min(320px, 45vh);
  overflow-y: auto;
}
.grid.loading {
  opacity: 0.5;
  transition: opacity 0.12s ease;
}
.cell {
  cursor: pointer;
  line-height: 0;
  touch-action: manipulation;
}
.art {
  width: 100%;
  /* Matches the server thumbnail's centre cover-crop. */
  aspect-ratio: 1;
  object-fit: cover;
  background: var(--bg-soft);
  border: 1px solid var(--border);
}
.art-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--fg-muted);
  line-height: 1;
}
.cell:hover .art {
  border-color: var(--accent);
}
.cell:focus-visible {
  outline: none;
}
.cell:focus-visible .art {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

/* Real <button>s: focus is meant to leave the textarea here. */
.actions {
  display: flex;
  gap: var(--space-2);
}
.action {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  /* iOS minimum tap target. */
  min-height: 44px;
  padding: var(--space-3) var(--space-4);
  background: none;
  border: 1px solid var(--border);
  color: var(--fg-muted);
  font: inherit;
  cursor: pointer;
  touch-action: manipulation;
}
.action:hover {
  color: var(--fg);
  border-color: var(--accent);
}
.action:focus-visible {
  outline: 1px solid var(--accent);
  outline-offset: 1px;
}
</style>
