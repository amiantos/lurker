<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  v-model editor for an account restriction set, shared by the Users and
  Invites panes. "Any network" is its own switch because an empty host list is
  a real value (no networks at all), distinct from null (any).
-->

<template>
  <div class="restrictions-fields">
    <label class="check">
      <input :checked="any" type="checkbox" :disabled="disabled" @change="onAny" />
      <span>any network</span>
    </label>
    <label v-if="!any">
      <span>networks</span>
      <input
        :value="hosts"
        :disabled="disabled"
        placeholder="hostnames, comma-separated"
        spellcheck="false"
        autocapitalize="off"
        @input="onHosts"
      />
    </label>
    <label class="check">
      <input
        :checked="modelValue.uploads"
        type="checkbox"
        :disabled="disabled"
        @change="onUploads"
      />
      <span>may upload</span>
    </label>
    <!-- The server's own check, so the message matches the save's 400. -->
    <p v-if="problem" class="warn">{{ problem }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { hostListProblem, type AccountRestrictions } from '../../../shared/accountRestrictions.js';

const props = defineProps<{ modelValue: AccountRestrictions; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: AccountRestrictions] }>();

const any = computed(() => props.modelValue.networks === null);
const problem = computed(() =>
  props.modelValue.networks === null ? null : hostListProblem(props.modelValue.networks),
);

// The host text is re-seeded only when the parent swaps the set, not on each
// keystroke, or the caret would jump as the text was normalized.
const hosts = ref(props.modelValue.networks?.join(', ') ?? '');
watch(
  () => props.modelValue.networks,
  (networks, previous) => {
    if (networks === null) return;
    if (previous !== undefined && sameList(networks, parseHosts(hosts.value))) return;
    hosts.value = networks.join(', ');
  },
);

function parseHosts(text: string): string[] {
  return text
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
}
function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((h, i) => h === b[i]);
}

function onAny(e: Event): void {
  const on = (e.target as HTMLInputElement).checked;
  emit('update:modelValue', {
    ...props.modelValue,
    networks: on ? null : parseHosts(hosts.value),
  });
}
function onHosts(e: Event): void {
  hosts.value = (e.target as HTMLInputElement).value;
  emit('update:modelValue', { ...props.modelValue, networks: parseHosts(hosts.value) });
}
function onUploads(e: Event): void {
  emit('update:modelValue', {
    ...props.modelValue,
    uploads: (e.target as HTMLInputElement).checked,
  });
}
</script>

<style scoped>
.restrictions-fields {
  display: contents;
}
.restrictions-fields label {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}
.restrictions-fields input:not([type='checkbox']) {
  width: 28ch;
}
.restrictions-fields .warn {
  color: var(--warn);
  margin: 0;
  flex-basis: 100%;
}
</style>
