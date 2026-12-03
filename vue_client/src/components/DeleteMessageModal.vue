<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The confirm for the menu's Delete (#1591): the line, an optional reason, and
  the one button that sends the redact. `/delete [reason]` is the same ask
  typed out and never comes here. No reason field on an end-to-end encrypted
  channel: a reason would travel as cleartext, so the server leaves it off the
  wire (ircManager.redact) and there is nothing to type one for.
-->

<template>
  <AppModal word="delete" title="delete message" size="md" @close="redactions.closePrompt()">
    <form class="modal-form" @submit.prevent="confirm">
      <div class="body">
        <p v-if="quote" class="quote">{{ quote }}</p>
        <label v-if="takesReason" class="field">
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
import AppModal from './AppModal.vue';
import { useRedactionsStore } from '../stores/redactions.js';
import { useE2eChannelsStore } from '../stores/e2eChannels.js';
import { blockImeEnter, useImeSafeInput } from '../composables/useImeSafeInput.js';
import { socketSend } from '../composables/useSocket.js';
import { stripFormatting } from '../../../shared/textMatch.js';

const redactions = useRedactionsStore();
const e2eChannels = useE2eChannelsStore();
const prompt = computed(() => redactions.prompt);

const takesReason = computed(
  () => !e2eChannels.isEnabled(prompt.value.networkId, prompt.value.target),
);

// Whose line and what it says, as plain text: an op deleting someone else's
// line should see the name, and colour codes are noise here.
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
  const given = takesReason.value ? reason.value.trim() : '';
  // The socket is down: stay open, with the reason, and say so.
  notSent.value = !socketSend({
    type: 'redact',
    messageId: id,
    ...(given ? { reason: given } : {}),
  });
  if (!notSent.value) redactions.closePrompt();
}

onMounted(() => {
  // With a pointer only (as ReactModal): Enter then deletes, with or without
  // a reason typed. On a touch screen a focused field would raise the keyboard
  // over a two-button sheet.
  if (!window.matchMedia?.('(hover: hover)').matches) return;
  setTimeout(() => (inputEl.value ?? confirmEl.value)?.focus(), 0);
});

// The prompt belongs to the view it was opened in: leaving chat (or the
// desktop/mobile swap) must not bring it back later for the old line.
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
