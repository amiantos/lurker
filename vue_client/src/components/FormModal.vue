<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The shell for every add and edit form in the Settings panes. The fields are the
  default slot, so the caller's scoped styles still reach them. The footer stays
  inside the <form> so Enter submits; an IME's confirming Enter does not.
-->

<template>
  <!-- The settings layout gives a fixed-position card a containing block, so
       rendered in place it would cover only the pane's column. -->
  <Teleport to="body">
    <!-- No close while a save is out: its refusal would have nowhere to show
         and its success could close a later form. -->
    <AppModal :word="word" :title="title" :size="size" @close="busy || $emit('close')">
      <form class="modal-form" @submit.prevent="$emit('submit')" @keydown.enter="blockImeEnter">
        <div class="form-body">
          <slot />
          <p v-if="error" class="form-error">{{ error }}</p>
        </div>
        <footer class="modal-footer">
          <slot name="footer">
            <button type="button" class="btn-secondary" :disabled="busy" @click="$emit('close')">
              Cancel
            </button>
            <button type="submit" class="btn-primary" :disabled="busy || !canSubmit">
              {{ submitLabel }}
            </button>
          </slot>
        </footer>
      </form>
    </AppModal>
  </Teleport>
</template>

<script setup lang="ts">
import AppModal from './AppModal.vue';
import { blockImeEnter } from '../composables/useImeSafeInput.js';

withDefaults(
  defineProps<{
    /** The backdrop wallpaper word. */
    word: string;
    title: string;
    submitLabel?: string;
    canSubmit?: boolean;
    busy?: boolean;
    error?: string;
    size?: string;
  }>(),
  { submitLabel: 'Save', canSubmit: true, busy: false, error: '', size: 'md' },
);

defineEmits<{ submit: []; close: [] }>();
</script>

<style scoped>
/* Out to the card's edges so the scrollbar sits on its border. */
.form-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x) var(--space-6);
}
.form-error {
  margin: var(--space-4) 0 0;
  color: var(--bad);
}
/* panes.css scopes .muted to .settings-pane, which a teleported form is outside. */
.form-body :deep(.muted) {
  color: var(--fg-muted);
}
</style>
