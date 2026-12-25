<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Confirm for the menu's Delete (#1591). On an end-to-end encrypted channel the
  server drops the reason (ircManager.redact): it would travel as cleartext.
-->

<template>
  <AppModal word="delete" title="delete message" size="md" @close="redactions.closePrompt()">
    <form class="modal-form" @submit.prevent="confirm">
      <div class="body">
        <p v-if="quote" class="quote">{{ quote }}</p>
        <label class="field">
          <span class="label-text">Reason</span>
          <input
            ref="inputEl"
            :value="reason"
            @input="onReasonInput"
            @keydown.enter="blockImeEnter"
            type="text"
            placeholder="optional"
            autocomplete="off"
          />
        </label>
        <p v-if="notSent" class="hint failed" role="alert">Not connected. Nothing was sent.</p>
        <p v-else class="hint">This can't be undone.</p>
      </div>
      <footer class="modal-footer">
        <button type="button" class="btn-secondary" @click="redactions.closePrompt()">
          Cancel
        </button>
        <button ref="confirmEl" type="submit" class="btn-primary danger">Delete</button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import { useRedactionsStore } from '../../stores/redactions.js';
import { blockImeEnter, useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { socketSend } from '../../composables/useSocket.js';
import { stripFormatting } from '../../../../shared/textMatch.js';

const redactions = useRedactionsStore();
const prompt = computed(() => redactions.prompt);

const quote = computed(() => {
  const text = stripFormatting(prompt.value.text);
  if (!text) return '';
  return prompt.value.nick ? `<${prompt.value.nick}> ${text}` : text;
});

const reason = ref('');
const notSent = ref(false);
const onReasonInput = useImeSafeInput(reason);
const inputEl = ref<HTMLInputElement | null>(null);
const confirmEl = ref<HTMLButtonElement | null>(null);

function confirm() {
  const id = prompt.value.messageId;
  if (id == null) return;
  const given = reason.value.trim();
  // Socket down: stay open and say so.
  notSent.value = !socketSend({
    type: 'redact',
    messageId: id,
    ...(given ? { reason: given } : {}),
  });
  if (!notSent.value) redactions.closePrompt();
}

onMounted(() => {
  // Pointer devices only: on touch, focus would raise the keyboard over the sheet.
  if (!window.matchMedia?.('(hover: hover)').matches) return;
  setTimeout(() => (inputEl.value ?? confirmEl.value)?.focus(), 0);
});

// Leaving the view (or the desktop/mobile swap) must not bring the prompt back later.
onBeforeUnmount(() => redactions.closePrompt());
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  padding-bottom: var(--space-7);
}
.quote {
  margin: 0;
  color: var(--fg-muted);
  border-left: 2px solid var(--border);
  padding-left: var(--space-4);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.label-text {
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
input {
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-3) var(--space-4);
  font: inherit;
}
input:focus {
  outline: 1px solid var(--accent);
}
.hint {
  margin: 0;
  color: var(--fg-muted);
}
.hint.failed {
  color: var(--bad);
}
</style>
