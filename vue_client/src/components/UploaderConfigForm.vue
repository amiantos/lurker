<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Renders itself from a driver's `configSchema`; there is no per-driver markup (#514).
  The footer stays inside the <form> so Enter still submits.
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
  existing?: { label: string; config: Record<string, string>; secretsSet: Record<string, boolean> };
  busy?: boolean;
  error?: string;
}>();

const emit = defineEmits<{
  (e: 'save', payload: { label: string; values: Record<string, string> }): void;
  (e: 'cancel'): void;
}>();

// Seeded once at setup; callers `:key` this component on its target. A watcher
// on `props.existing` (an inline literal, new on every parent re-render) would
// wipe the form when a failed save sets the error.
const label = ref(props.existing?.label ?? '');
const values = ref<Record<string, string>>(
  props.existing ? valuesFrom(props.driver, props.existing.config) : emptyValues(props.driver),
);

// Not v-model: `incomplete` reads these during IME composition. Name keeps
// v-model (read only at submit) but still gates Enter, or an IME confirm-Enter
// would submit under the driver's default name.
function onFieldInput(key: string, e: Event) {
  values.value[key] = imeSafeValue(e);
}

const incomplete = computed(() =>
  missingRequired(props.driver, values.value, props.existing?.secretsSet ?? {}),
);

function placeholderFor(field: UploaderConfigField): string {
  if (field.type !== 'secret') return '';
  return props.existing?.secretsSet[field.key] ? '•••••••• (stored — leave blank to keep)' : '';
}

function onSubmit() {
  // A blank secret is dropped, which keeps the stored one. A blank string is
  // sent as '' to clear the field; omitted, the server would keep the old value.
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

/* Hierarchy by color and weight only (one-font-size rule). */
.fields label > span:first-child {
  color: var(--fg);
}

.optional {
  color: var(--fg-muted);
  font-style: normal;
}

.field-desc {
  margin-top: var(--space-2);
  color: var(--fg-muted);
}

.form-error {
  margin: 0;
  color: var(--bad);
}
</style>
