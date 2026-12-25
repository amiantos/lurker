<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Instance-wide settings with no pane of their own.
-->

<template>
  <section id="admin-general" class="settings-pane">
    <h2>general</h2>
    <p class="section-desc">Settings for the whole instance.</p>
    <p v-if="error" class="error inline">{{ error }}</p>

    <h3 class="subhead">video calls</h3>
    <label class="field">
      <span>Jitsi server</span>
      <input
        type="url"
        inputmode="url"
        autocomplete="off"
        spellcheck="false"
        placeholder="https://meet.jit.si"
        v-model="draft"
        :disabled="busy || store.jitsiUrl === undefined"
        @change="onJitsiChange"
      />
      <small>
        Where /jitsi starts video calls. Empty uses the public meet.jit.si. Anyone can choose a
        different server for themselves in Settings.
      </small>
    </label>
    <p v-if="jitsiError" class="error inline">{{ jitsiError }}</p>
  </section>
</template>

<script setup lang="ts">
import { ref, watch, onMounted } from 'vue';
import { useAdminStore } from '../../stores/admin.js';
import { useConfigStore } from '../../stores/config.js';
import { normalizeJitsiBase } from '../../../../shared/jitsi.js';

const store = useAdminStore();
const error = ref('');
const busy = ref(false);

onMounted(async () => {
  try {
    await store.fetchGeneral();
  } catch (e: any) {
    error.value = e.message || 'failed to load';
  }
});

// Separate from the stored value so a refused save leaves what was typed.
const draft = ref('');
watch(
  () => store.jitsiUrl,
  (url) => {
    draft.value = url ?? '';
  },
);
// Picks up a change made by another admin or session, from the config frame every client gets.
watch(
  () => useConfigStore().jitsiUrl,
  (url) => {
    if (store.jitsiUrl !== undefined) store.jitsiUrl = url;
  },
);

const jitsiError = ref('');
async function onJitsiChange() {
  const typed = draft.value.trim();
  jitsiError.value = '';
  if (typed && !normalizeJitsiBase(typed)) {
    jitsiError.value = 'not a Jitsi address: expected https://host';
    return;
  }
  busy.value = true;
  try {
    await store.setJitsiUrl(typed);
    draft.value = store.jitsiUrl ?? '';
  } catch (err: any) {
    jitsiError.value = err.message || 'failed to update the Jitsi server';
  } finally {
    busy.value = false;
  }
}
</script>

<style src="../settings-panes/panes.css"></style>
<style scoped>
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  color: var(--fg-muted);
  margin-bottom: var(--space-3);
}
.field input {
  color: var(--fg);
  width: 100%;
  box-sizing: border-box;
}
</style>
