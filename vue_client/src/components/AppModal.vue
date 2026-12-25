<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Standard modal shell: a centered card over the look.modal.overlay backdrop.
  The `head` slot replaces the entire header.
-->

<template>
  <div
    class="modal"
    :class="`overlay-${overlayStyle}`"
    tabindex="-1"
    ref="modalEl"
    @keydown.esc="$emit('close')"
  >
    <WordBackdrop v-if="overlayStyle === 'wordmark'" :word="backdropWord" />

    <div
      class="card"
      :class="[`size-${size}`, { 'fill-height': fillHeight }]"
      tabindex="-1"
      ref="cardEl"
    >
      <slot name="head">
        <header v-if="title || $slots.title || $slots.subtitle || $slots.actions" class="head">
          <div class="title-wrap">
            <slot name="title">
              <h2 v-if="title">{{ title }}</h2>
            </slot>
            <p v-if="$slots.subtitle" class="subtitle"><slot name="subtitle" /></p>
          </div>
          <div class="head-actions">
            <slot name="actions" />
            <button
              class="link close-btn"
              type="button"
              :title="closeTitle"
              @click="$emit('close')"
            >
              <XIcon />
            </button>
          </div>
        </header>
      </slot>
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import WordBackdrop from './WordBackdrop.vue';
import { useSettingsStore } from '../stores/settings.js';
import { useViewport } from '../composables/useViewport.js';
import { useBackCloses } from '../composables/useBackCloses.js';
import { XIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    word?: string;
    title?: string;
    size?: string;
    closeTitle?: string;
    // Pins the card to full height on desktop so changing content doesn't resize it.
    fillHeight?: boolean;
  }>(),
  {
    word: '',
    title: '',
    size: 'lg',
    closeTitle: 'close',
    fillHeight: false,
  },
);

const emit = defineEmits<{ close: [] }>();
useBackCloses(() => emit('close'));

const modalEl = ref<HTMLElement | null>(null);
const cardEl = ref<HTMLElement | null>(null);

const settings = useSettingsStore();
const { isMobile } = useViewport();

// Reads are clamped to this set: a stale stored value would yield an
// overlay-* class with no CSS.
const OVERLAY_STYLES = ['wordmark', 'dimmed', 'clear'] as const;
type OverlayStyle = (typeof OVERLAY_STYLES)[number];

// A mobile modal is a full-frame opaque sheet, so the setting applies on desktop only.
const overlayStyle = computed<OverlayStyle>(() => {
  if (isMobile.value) return 'wordmark';
  const raw = String(settings.effective('look.modal.overlay') || '');
  return (OVERLAY_STYLES as readonly string[]).includes(raw) ? (raw as OverlayStyle) : 'wordmark';
});

const backdropWord = computed(() => (props.word || props.title || '').trim());

onMounted(() => {
  // Focus the root so esc is caught when the body has nothing focusable.
  modalEl.value?.focus();
});
</script>

<style scoped>
.modal {
  /* dvh tracks the dynamic viewport (#85). */
  position: fixed;
  inset: 0;
  height: 100dvh;
  display: flex;
  justify-content: center;
  /* Scrollable modals lock their height (.fill-height) instead of
     top-anchoring, so a filtering list never shifts the header. */
  align-items: center;
  z-index: var(--z-modal);
  overflow: hidden;
  outline: none;
}

.modal.overlay-wordmark {
  background: var(--bg);
}
.modal.overlay-dimmed {
  background: var(--scrim);
}
.modal.overlay-clear {
  background: transparent;
}

.card {
  position: relative;
  width: min(720px, 92vw);
  max-height: 85dvh;
  display: flex;
  flex-direction: column;
  background: var(--popup-bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-popover);
  /* A custom property so scrolling children can break out with
     margin: 0 calc(-1 * var(--card-pad-x)) and put their scrollbar on the card border. */
  --card-pad-x: var(--space-9);
  padding: var(--space-9) var(--card-pad-x);
  outline: none;
}
.card.size-sm {
  width: min(520px, 92vw);
}
.card.size-md {
  width: min(640px, 92vw);
}
.card.size-lg {
  width: min(720px, 92vw);
}
.card.size-xl {
  width: min(900px, 92vw);
}

/* Must follow the .card.size-* rules: same specificity, so source order decides. */
@media (max-width: 768px) {
  .modal {
    align-items: stretch;
    padding: 0;
  }
  .card,
  .card.size-sm,
  .card.size-md,
  .card.size-lg,
  .card.size-xl {
    width: 100%;
    max-height: none;
    height: 100%;
    border: none;
    border-radius: 0;
  }
}

@media (min-width: 769px) {
  .card.fill-height {
    height: 85dvh;
  }
}

.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-6);
  padding: 0 0 var(--space-5);
  margin-bottom: var(--space-6);
  border-bottom: 1px solid var(--border);
}
.title-wrap {
  min-width: 0;
  flex: 1;
}
.title-wrap :slotted(h2),
.title-wrap h2 {
  margin: 0;
  color: var(--accent);
  font-weight: var(--font-weight);
  text-transform: lowercase;
  letter-spacing: 0.02em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.subtitle {
  margin: var(--space-4) 0 0;
  color: var(--fg-muted);
}
.head-actions {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-shrink: 0;
}
.close-btn {
  background: none;
  border: none;
  color: var(--fg-muted);
  cursor: pointer;
  font: inherit;
  font-size: var(--icon-lg);
  padding: var(--space-2) var(--space-4);
}
.close-btn:hover {
  color: var(--accent);
}
</style>
