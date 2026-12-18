<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <AppModal
    :word="fileName ? 'upload' : 'flood'"
    :title="
      fileName
        ? 'Upload file'
        : multiline
          ? `message will send as ${chunks} messages`
          : `message will flood ${chunks} lines`
    "
    size="md"
    @close="$emit('cancel')"
  >
    <p v-if="!fileName" class="desc">
      <template v-if="multiline">
        This will send as {{ chunks }} separate messages. Upload it as a <code>.txt</code> file
        instead?
      </template>
      <template v-else>
        IRC will split this into {{ chunks }} separate lines. Upload it as a <code>.txt</code> file
        instead?
      </template>
    </p>
    <pre class="preview">{{ fileName || content }}</pre>
    <p v-if="uploaderLabel" class="desc">Upload to {{ uploaderLabel }}</p>
    <label v-if="linkDomains?.length" class="expiry link-domain">
      Link domain
      <select v-model="domain" :disabled="uploading" @change="primaryBtn?.focus()">
        <option value="">Default ({{ linkDomains[0] }})</option>
        <option v-for="name in linkDomains.slice(1)" :key="name" :value="name">{{ name }}</option>
      </select>
    </label>
    <label v-if="expirationOptions?.length" class="expiry">
      Delete after
      <select v-model="choice" :disabled="uploading" @change="primaryBtn?.focus()">
        <option value="">
          {{
            expiration
              ? 'Default (' +
                (expirationOptions.find(([value]) => value === expiration)?.[1] ?? expiration) +
                ')'
              : 'Uploader default'
          }}
        </option>
        <option v-for="[value, label] in expirationOptions" :key="value" :value="value">
          {{ label }}
        </option>
      </select>
    </label>
    <footer class="modal-footer">
      <button type="button" class="btn-secondary" @click="$emit('cancel')">Cancel</button>
      <button
        ref="primaryBtn"
        type="button"
        class="btn-primary"
        :disabled="uploading"
        @click="$emit('confirm', choice || undefined, domain || undefined)"
      >
        {{ uploading ? 'Uploading…' : fileName ? 'Upload' : 'Upload as .txt' }}
      </button>
    </footer>
  </AppModal>
</template>

<script setup lang="ts">
import { ref, onMounted } from 'vue';
import AppModal from './AppModal.vue';

withDefaults(
  defineProps<{
    fileName?: string;
    uploaderLabel?: string;
    linkDomains?: string[];
    expirationOptions?: [value: string, label: string][];
    expiration?: string;
    content: string;
    chunks: number;
    multiline?: boolean;
    uploading?: boolean;
  }>(),
  {
    multiline: false,
    uploading: false,
  },
);

defineEmits<{ confirm: [expiration?: string, linkDomain?: string]; cancel: [] }>();

const choice = ref('');
const domain = ref('');

const primaryBtn = ref<HTMLButtonElement | null>(null);

onMounted(() => {
  // Focus the primary action so Enter confirms, matching the user's intent
  // (they already hit Send once to get here).
  primaryBtn.value?.focus();
});
</script>

<style scoped>
.expiry {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
  margin-bottom: var(--space-6);
}
.expiry select {
  max-width: 100%;
  background: var(--bg-soft);
  color: inherit;
  font: inherit;
  border: 1px solid var(--border);
  padding: var(--space-2);
  max-width: 100%;
}
.desc {
  margin: 0 0 var(--space-6);
  color: var(--fg-muted);
}
.desc code {
  background: var(--bg-soft);
  padding: 1px var(--space-2);
  border-radius: var(--radius-sm);
}
.preview {
  margin: 0 0 var(--space-6);
  padding: var(--space-4) var(--space-6);
  background: var(--bg-soft);
  border: 1px solid var(--border);
  overflow: auto;
  flex: 1;
  min-height: 0;
  max-height: 40vh;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  color: var(--fg-muted);
}
</style>
