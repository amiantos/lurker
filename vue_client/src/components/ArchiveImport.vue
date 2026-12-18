<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  Pick a .lurk and restore it into this (empty) account: the import half of
  Settings > data, and the first-run flow's "coming from another client?".
  The page reloads once it's in, so there is no done state to show.
-->

<template>
  <div class="archive-import">
    <p v-if="tooLargeMessage" class="error">{{ tooLargeMessage }}</p>
    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="notice" class="note">{{ notice }}</p>

    <template v-if="!file">
      <button type="button" class="btn-secondary" @click="picker?.click()">choose a file…</button>
      <input
        ref="picker"
        type="file"
        accept=".lurk,.zip"
        aria-label="Import file"
        hidden
        @change="onFileChosen"
      />
    </template>
    <template v-else>
      <div class="chosen">
        <span>{{ file.name }}</span>
        <span class="note">({{ formatBytes(file.size) }})</span>
      </div>
      <div v-if="!notice" class="actions">
        <button
          type="button"
          class="btn-primary"
          :disabled="importing || tooLarge || (confirm && !confirmed)"
          @click="onImport"
        >
          {{ importing ? `importing… ${progress}%` : 'import' }}
        </button>
        <button v-if="!importing" type="button" class="btn-secondary" @click="onCancelFile">
          cancel
        </button>
      </div>
      <label v-if="confirm && !importing && !notice" class="confirm">
        <input v-model="confirmed" type="checkbox" />
        I understand this will populate my empty account with the imported data.
      </label>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, apiMultipart } from '../api.js';
import { resetSession } from '../composables/useSessionReset.js';
import { uploadInChunks } from '../lib/chunkedUpload.js';
import { formatBytes } from '../utils/formatBytes.js';

/** The import half of GET /api/exports/preview. */
export interface ImportLimits {
  // The largest archive this instance can actually receive in one request —
  // the 500 MB limit, lowered to whatever proxy sits in front of it (#649).
  maxImportBytes?: number;
  // In chunks no proxy limit applies, so the whole 500 MB; and the chunk size
  // (#650). Absent on a server without upload sessions.
  maxChunkedImportBytes?: number;
  uploadChunkBytes?: number;
}

const props = defineProps<{
  /** Null until the parent has them, or when asking failed. */
  limits: ImportLimits | null;
  /** Ask for a tick before importing. */
  confirm?: boolean;
}>();
/** True while an import runs: leaving now would lose its answer. */
const importing = defineModel<boolean>('importing', { default: false });

const router = useRouter();
const file = ref<File | null>(null);
const picker = ref<HTMLInputElement | null>(null);
const error = ref('');
const notice = ref('');
const progress = ref(0);
const confirmed = ref(false);

// An archive this instance can't receive (#649). Derived, not set once at pick
// time: `limits` arrives asynchronously while the file input is already
// interactive, so a file chosen before it lands would otherwise disable the
// import button with no explanation of why — a dead end whose only exit is
// cancel. As a computed, the message appears the moment the cap is known.
//
// A cap we never learned (the preview fetch failed) means no client-side gate,
// which is a graceful degradation rather than a hole: the server enforces the
// same number and now answers with a real 413 naming it (#649) instead of the
// edge reset that made this worth pre-flighting in the first place.
const cap = computed(() => props.limits?.maxChunkedImportBytes ?? props.limits?.maxImportBytes);
const tooLarge = computed(() => Boolean(cap.value && file.value && file.value.size > cap.value));
const tooLargeMessage = computed(() =>
  tooLarge.value
    ? `This archive is ${formatBytes(file.value!.size)}, but this instance can ` +
      `only accept ${formatBytes(cap.value!)}. Uploading it would ` +
      `fail partway through.`
    : '',
);

function pick(next: File | null): void {
  file.value = next;
  error.value = '';
  notice.value = '';
  confirmed.value = false;
  // The over-limit warning is NOT set here — see tooLargeMessage. It has to
  // survive `limits` landing after the file was picked.
}

function onFileChosen(e: Event): void {
  const chosen = (e.target as HTMLInputElement).files?.[0];
  if (chosen) pick(chosen);
}

function onCancelFile(): void {
  pick(null);
}

async function onImport(): Promise<void> {
  if (!file.value || importing.value) return;
  importing.value = true;
  error.value = '';
  notice.value = '';
  progress.value = 0;
  try {
    const archive = file.value;
    const onProgress = (p: number) => {
      progress.value = p;
    };
    // Asked for again if they never came: sent blind, a large archive would go
    // whole into whatever proxy limit it should have been chunked under.
    const limits = props.limits ?? (await api<ImportLimits>('/api/exports/preview'));
    let result;
    // In chunks whatever the size: that way notices a dead connection, and waits
    // out an import longer than the proxy's patience.
    if (limits.uploadChunkBytes) {
      result = await uploadInChunks(archive, {
        purpose: 'import',
        filename: archive.name,
        onProgress,
      });
    } else {
      const fd = new FormData();
      fd.append('archive', archive, archive.name);
      result = await apiMultipart('/api/imports', fd, { onProgress });
    }
    const counts = result.counts || {};
    const summary = [
      `${counts.networks || 0} network(s)`,
      `${(counts.messages || 0).toLocaleString()} message(s)`,
    ].join(', ');
    notice.value = `Imported ${summary}. Reloading…`;
    // `importing` stays true: this account is done here until the reload. The
    // stores are wiped at the last moment, since that closes the first-run flow
    // and this notice with it.
    setTimeout(() => {
      resetSession();
      router.replace('/');
      window.location.reload();
    }, 800);
  } catch (e: any) {
    error.value = e.message || 'import failed';
    importing.value = false;
  }
}
</script>

<style scoped>
.archive-import {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-4);
}
.error {
  color: var(--bad);
  margin: 0;
}
.note {
  color: var(--fg-muted);
  margin: 0;
}
.chosen {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-6);
}
.actions {
  display: flex;
  gap: 1ch;
  align-items: center;
}
.confirm {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
</style>
