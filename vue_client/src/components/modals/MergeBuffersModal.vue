<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Merges one buffer's history into another's (#1007). The server announces the
  result with a `buffer-renamed` frame, so nothing here touches the buffer list.
-->

<template>
  <FormModal
    word="merge"
    title="merge buffers"
    submit-label="Merge"
    :can-submit="canSubmit"
    :busy="busy"
    :error="error"
    @submit="submit"
    @close="merge.closePrompt()"
  >
    <div class="fields">
      <label v-if="showNetwork" class="field">
        <span class="label-text">Network</span>
        <select v-model="networkId">
          <option v-for="n in networkChoices" :key="n.id" :value="n.id">{{ n.name }}</option>
        </select>
      </label>
      <label class="field">
        <span class="label-text">Keep</span>
        <select v-model="intoId">
          <option :value="null" disabled>choose a buffer</option>
          <option v-for="b in intoChoices" :key="b.id" :value="b.id">{{ b.target }}</option>
        </select>
      </label>
      <label class="field">
        <span class="label-text">Merge into it</span>
        <select v-model="fromChoice" :disabled="intoId == null">
          <option value="" disabled>choose a buffer</option>
          <!-- A typed name no open buffer has is a closed buffer; the server finds it by name. -->
          <option v-if="typedOnly" :value="TYPED">{{ prompt.fromName }} (closed)</option>
          <option v-for="b in fromChoices" :key="b.id" :value="String(b.id)">{{ b.target }}</option>
        </select>
      </label>
      <p v-if="summary" class="hint">{{ summary }}</p>
      <p class="hint">A channel you are in can't be merged away. Part it first.</p>
    </div>
  </FormModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import FormModal from '../FormModal.vue';
import { api, type ApiError } from '../../api.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useMergeBuffersStore } from '../../stores/mergeBuffers.js';
import { sameName } from '../../utils/foldName.js';
import { isMergeable, mergeRefusal, mergeSources } from '../../lib/mergeBuffers.js';

// Not a number, so it can't collide with a buffer id.
const TYPED = 'typed';

const merge = useMergeBuffersStore();
const buffers = useBuffersStore();
const networks = useNetworksStore();
const prompt = computed(() => merge.prompt);

const mergeable = computed(() =>
  buffers.list.filter(isMergeable).toSorted((a, b) => a.target.localeCompare(b.target)),
);
// One buffer is enough: the other may be a closed one, named with /merge.
const networkChoices = computed(() =>
  networks.networks.filter((n) => mergeable.value.some((b) => b.networkId === n.id)),
);

const networkId = ref<number | null>(prompt.value.networkId ?? networkChoices.value[0]?.id ?? null);
const showNetwork = computed(
  () => prompt.value.networkId == null && networkChoices.value.length > 1,
);

const intoChoices = computed(() => mergeable.value.filter((b) => b.networkId === networkId.value));
const intoId = ref<number | null>(prompt.value.intoId);
const into = computed(() => intoChoices.value.find((b) => b.id === intoId.value) ?? null);
const fromChoices = computed(() => (into.value ? mergeSources(into.value, mergeable.value) : []));

const typedMatch = computed(() => {
  const name = prompt.value.fromName;
  if (!name) return null;
  return fromChoices.value.find((b) => sameName(b.networkId, b.target, name)) ?? null;
});
// Any open buffer on the network with the name rules out the closed one, even one that is
// not a valid source.
const typedOnly = computed(() => {
  const name = prompt.value.fromName;
  if (!name || !into.value) return false;
  return !buffers.list.some(
    (b) => b.networkId === into.value!.networkId && sameName(b.networkId, b.target, name),
  );
});
const fromChoice = ref(
  typedMatch.value ? String(typedMatch.value.id) : prompt.value.fromName ? TYPED : '',
);

watch(networkId, () => {
  intoId.value = null;
  fromChoice.value = prompt.value.fromName ? TYPED : '';
});
watch(intoId, () => {
  // The typed name survives a change of the kept buffer.
  if (typedMatch.value && (fromChoice.value === TYPED || fromChoice.value === '')) {
    fromChoice.value = String(typedMatch.value.id);
    return;
  }
  if (fromChoice.value === TYPED && typedOnly.value) return;
  if (!fromChoices.value.some((b) => String(b.id) === fromChoice.value)) fromChoice.value = '';
});

const fromName = computed(() => {
  if (fromChoice.value === TYPED) return prompt.value.fromName;
  return fromChoices.value.find((b) => String(b.id) === fromChoice.value)?.target ?? '';
});
const canSubmit = computed(() => !!into.value && !!fromName.value);
const summary = computed(() =>
  canSubmit.value
    ? `Everything in ${fromName.value} moves into ${into.value!.target}, and ${fromName.value} goes away. This can't be undone.`
    : '',
);

const busy = ref(false);
const error = ref('');

async function submit() {
  if (!canSubmit.value || busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await api('/api/buffers/merge', {
      method: 'POST',
      body:
        fromChoice.value === TYPED
          ? { intoBufferId: intoId.value, from: prompt.value.fromName }
          : { intoBufferId: intoId.value, fromBufferId: Number(fromChoice.value) },
    });
    merge.closePrompt();
  } catch (e) {
    const err = e as ApiError;
    const code = (err.data as { code?: string } | null)?.code;
    error.value = mergeRefusal(code, err.message || 'The merge failed.');
  } finally {
    busy.value = false;
  }
}

onBeforeUnmount(() => merge.closePrompt());
</script>

<style scoped>
.fields {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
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
select {
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-3) var(--space-4);
  font: inherit;
}
select:focus {
  outline: 1px solid var(--accent);
}
.hint {
  margin: 0;
  color: var(--fg-muted);
}
</style>
