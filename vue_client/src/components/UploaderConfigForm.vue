<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The uploader config form (#514). Renders itself from a driver's `configSchema`,
  which is why there is no per-driver markup anywhere in the client: an S3 form
  (7 fields, required + optional, string + secret) and a Zipline form (2) are the
  same component with different input.

  Shared by the user pane (settings) and the admin pane (instance uploaders) —
  the two differ in policy, not in how a driver is configured.

  Secrets: an existing secret is shown as a "stored" placeholder, never a value.
  Leaving it blank on save keeps what's stored; typing replaces it.

  Laid out for an AppModal card (UploaderModal, its one caller): the fields
  scroll and the actions are the card's pinned footer. The footer stays inside
  the <form>, so Enter still submits.
-->

<template>
  <form class="modal-form" @submit.prevent="onSubmit">
    <div class="fields">
      <label>
        <span>Name</span>
        <input
          v-model="label"
          type="text"
          maxlength="64"
          :placeholder="driver.label"
          :disabled="busy"
          @keydown.enter="blockImeEnter"
        />
      </label>

      <label v-for="field in driver.configSchema" :key="field.key">
        <span>
          {{ field.label }}
          <em v-if="!field.required" class="optional">optional</em>
        </span>
        <input
          :value="values[field.key]"
          @input="onFieldInput(field.key, $event)"
          @keydown.enter="blockImeEnter"
          :type="field.type === 'secret' ? 'password' : 'text'"
          :placeholder="placeholderFor(field)"
          :autocomplete="field.type === 'secret' ? 'new-password' : 'off'"
          :disabled="busy"
        />
        <span class="field-desc">{{ field.description }}</span>
      </label>

      <label v-if="domains.length > 1">
        <span>Default link domain</span>
        <select :value="domains[0]" :disabled="busy" @change="chooseDomain">
          <option v-for="name in domains" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>

      <p v-if="error" class="form-error">{{ error }}</p>
    </div>

    <footer class="modal-footer">
      <button class="btn-secondary" type="button" :disabled="busy" @click="emit('cancel')">
        Cancel
      </button>
      <button class="btn-primary" type="submit" :disabled="busy || incomplete">
        {{ existing ? 'Save' : 'Add uploader' }}
      </button>
    </footer>
  </form>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import {
  type UploaderDriver,
  type UploaderConfigField,
  emptyValues,
  valuesFrom,
  missingRequired,
} from '../utils/uploaders.js';
import { blockImeEnter, imeSafeValue } from '../composables/useImeSafeInput.js';

const props = defineProps<{
  driver: UploaderDriver;
  /** Editing an existing uploader: its non-secret config + which secrets are set. */
  existing?: { label: string; config: Record<string, string>; secretsSet: Record<string, boolean> };
  busy?: boolean;
  error?: string;
}>();

const emit = defineEmits<{
  (e: 'save', payload: { label: string; values: Record<string, string> }): void;
  (e: 'cancel'): void;
}>();

// Seeded ONCE, at setup. Callers must `:key` this component on the thing it's
// editing (the driver id when adding, the uploader id when editing) so switching
// target remounts it with fresh state.
//
// Deliberately NOT a watcher on `props.existing`: parents pass that as an inline
// object literal, so its identity changes on EVERY parent re-render — and a
// re-render is exactly what happens when a save fails and the parent sets an
// error. A watcher would re-seed the form at that moment and silently wipe what
// the user typed, right as we tell them to fix it.
const label = ref(props.existing?.label ?? '');
const values = ref<Record<string, string>>(
  props.existing ? valuesFrom(props.driver, props.existing.config) : emptyValues(props.driver),
);

// One handler for every driver field, since these are a v-for over the driver's
// schema rather than named refs. Bound off the element because `incomplete`
// below reads them as you type to gate the save button.
//
// The Name field above keeps v-model on purpose — nothing reads it until submit
// — but still takes the Enter gate, because those are two separate questions.
// It is a single-line input in a <form> whose submit button goes live as soon as
// the DRIVER fields are complete, which is before you have finished the name if
// you type it last. An IME's confirm-Enter there implicitly submits, and the
// uploader is created early under the driver's default name (onSubmit falls back
// to it) rather than the one still sitting in the preedit.
function onFieldInput(key: string, e: Event) {
  values.value[key] = imeSafeValue(e);
}

// The first hostname is the saved default, including for older clients.
const domains = computed(() => [
  ...new Set(
    (values.value.linkDomains ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  ),
]);

function chooseDomain(event: Event) {
  const selected = (event.target as HTMLSelectElement).value;
  values.value.linkDomains = [selected, ...domains.value.filter((name) => name !== selected)].join(
    ', ',
  );
}

const incomplete = computed(() =>
  missingRequired(props.driver, values.value, props.existing?.secretsSet ?? {}),
);

function placeholderFor(field: UploaderConfigField): string {
  if (field.type !== 'secret') return '';
  // Distinguishes "there's a key here, I just can't show it to you" from "empty".
  return props.existing?.secretsSet[field.key] ? '•••••••• (stored — leave blank to keep)' : '';
}

function onSubmit() {
  // A blank secret is dropped: it means "keep the stored one", since the stored
  // value is never shown to be edited. A blank string is sent as '', which is how
  // an edit clears an optional field; left out, the server would keep the old
  // value (updateUploaderConfig merges).
  const payload: Record<string, string> = {};
  for (const field of props.driver.configSchema) {
    const v = String(values.value[field.key] ?? '').trim();
    if (v || field.type !== 'secret') payload[field.key] = v;
  }
  emit('save', { label: label.value.trim() || props.driver.label, values: payload });
}
</script>

<style scoped>
.fields {
  display: flex;
  flex-direction: column;
  gap: var(--space-7);
}
/* The fields are what scrolls, so a seven-field S3 form on a short screen
   keeps its footer in reach. */
.fields {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: var(--space-6);
}

.fields label {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

/* Hierarchy by color/weight only — no font-size anywhere (one-font-size rule). */
.fields label > span:first-child {
  color: var(--fg);
}

.optional {
  color: var(--fg-muted);
  font-style: normal;
}

/* A little further from its box than the label above is, so it reads as a note
   on the field and not as the next field's label. */
.field-desc {
  margin-top: var(--space-2);
  color: var(--fg-muted);
}

/* The modal is outside .settings-pane, whose .error.inline this used to wear. */
.form-error {
  margin: 0;
  color: var(--bad);
}
</style>
