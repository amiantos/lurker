<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The push trail (#1272): connected clients, and the outcome of each
  notification the server tried to send in the last week.
-->

<template>
  <!-- The settings layout gives a fixed-position card a containing block, so
       rendered in place it would cover only the pane's column. -->
  <Teleport to="body">
    <AppModal word="push" title="push log" size="lg" fill-height @close="$emit('close')">
      <div class="push-trail">
        <p v-if="error" class="error">{{ error }}</p>

        <h3>current clients</h3>
        <p class="desc">
          Push fires only while none of these is visible. A tab you left in front, or the app open
          on your phone, is the usual reason a notification stayed put.
        </p>
        <p v-if="clientsState === 'loading'" class="desc">Loading…</p>
        <p v-else-if="clientsState === 'failed'" class="error">Could not load the client list.</p>
        <ul v-else-if="store.clients.length" class="rows">
          <li v-for="(c, i) in store.clients" :key="i" class="client-row">
            <span class="who">{{ clientLabel(c.userAgent) }}</span>
            <MetaLine :parts="clientMeta(c)" />
          </li>
        </ul>
        <p v-else class="desc">No client is connected.</p>

        <h3>recent pushes</h3>
        <p class="desc">
          Every notification this server tried to send you in the last week, and what became of it.
          A "sent" line means the push service took it; after that it's the device's.
        </p>
        <ul v-if="store.log.length" class="rows">
          <PushLogRow v-for="row in store.log" :key="row.id" :row="row" />
        </ul>
        <p v-else-if="store.logLoaded" class="desc">Nothing in the last week.</p>
        <p v-if="store.logHasMore" class="older">
          <button
            type="button"
            class="btn-secondary"
            :disabled="olderBusy || refreshing"
            @click="onOlder"
          >
            {{ olderBusy ? 'loading…' : 'show older' }}
          </button>
        </p>
      </div>
    </AppModal>
  </Teleport>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import MetaLine from '../MetaLine.vue';
import PushLogRow from '../PushLogRow.vue';
import { usePushSubscriptionsStore } from '../../stores/pushSubscriptions.js';
import { formatRelative } from '../../utils/timestamp.js';
import { clientLabel } from '../../utils/pushLog.js';
import type { MetaPart } from '../../utils/metaLine.js';

defineEmits<{ close: [] }>();

const store = usePushSubscriptionsStore();
const error = ref('');
const olderBusy = ref(false);
// "show older" waits for the first-page refresh: both share the store's
// sequence counter, so paging meanwhile would discard the fresh page.
const refreshing = ref(true);
// An empty list reads as a finding here, so it is shown only once loaded.
const clientsState = ref<'loading' | 'loaded' | 'failed'>('loading');

function clientMeta(c: { visible: boolean; connectedAt?: string | null }): MetaPart[] {
  return [
    c.visible ? 'visible' : 'in the background',
    c.connectedAt && `since ${formatRelative(c.connectedAt)}`,
  ];
}

onMounted(() => {
  store
    .fetchLog()
    .catch((e: any) => {
      error.value = e.message || 'failed to load the push log';
    })
    .finally(() => {
      refreshing.value = false;
    });
  store.fetchClients().then(
    () => (clientsState.value = 'loaded'),
    () => (clientsState.value = 'failed'),
  );
});

async function onOlder() {
  olderBusy.value = true;
  try {
    await store.fetchOlderLog();
  } catch (e: any) {
    error.value = e.message || 'failed to load older rows';
  } finally {
    olderBusy.value = false;
  }
}
</script>

<style scoped>
/* Breaks out to the card's edges so the scrollbar sits against the border. */
.push-trail {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x);
}
h3 {
  margin: var(--space-9) 0 var(--space-3);
  padding-bottom: var(--space-3);
  border-bottom: 1px solid var(--border);
  color: var(--fg-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-weight: 600;
}
h3:first-of-type {
  margin-top: 0;
}
.desc {
  margin: 0 0 var(--space-4);
  color: var(--fg-muted);
}
.error {
  color: var(--bad);
  margin: 0 0 var(--space-3);
}
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
}
.client-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  column-gap: var(--space-6);
  padding: var(--space-3) 0;
  border-top: 1px solid var(--border);
}
.client-row:first-child {
  border-top: none;
}
.client-row :deep(.meta-line) {
  color: var(--fg-muted);
}
.older {
  margin: var(--space-4) 0 0;
}
</style>
