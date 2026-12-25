<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <AppModal word="join" :title="`join channel — ${networkLabel}`" size="sm" @close="$emit('close')">
    <form class="modal-form" @submit.prevent="onJoin">
      <div class="body">
        <input
          ref="inputEl"
          :value="channel"
          @input="onChannelInput"
          @keydown.enter="blockImeEnter"
          class="chan-input"
          type="text"
          placeholder="#channel"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <button type="button" class="browse" @click="onBrowse">
          <HashIcon />
          Browse Channel List
        </button>
      </div>
      <footer class="modal-footer">
        <button type="button" class="btn-secondary" @click="$emit('close')">Cancel</button>
        <button type="submit" class="btn-primary" :disabled="!normalized">Join</button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import { useNetworksStore } from '../../stores/networks.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useChannelListModal } from '../../composables/useChannelListModal.js';
import { ensureChannelPrefix } from '../../../../shared/channels.js';
import { blockImeEnter, useImeSafeInput } from '../../composables/useImeSafeInput.js';
import { HashIcon } from '@lucide/vue';

const props = defineProps<{ networkId: number }>();
const emit = defineEmits<{ close: [] }>();

const networks = useNetworksStore();
const buffers = useBuffersStore();
const channelListModal = useChannelListModal();

const inputEl = ref<HTMLInputElement | null>(null);
const channel = ref('');
const onChannelInput = useImeSafeInput(channel);

const networkLabel = computed(() => {
  const net = networks.networks.find((n) => n.id === props.networkId);
  return net?.name || `net:${props.networkId}`;
});

// Empty for a name with whitespace or a lone prefix, which the server would reject.
const normalized = computed(() => {
  const raw = channel.value.trim();
  if (!raw || /\s/.test(raw)) return '';
  const withPrefix = ensureChannelPrefix(raw);
  return withPrefix.length > 1 ? withPrefix : '';
});

function onJoin() {
  const target = normalized.value;
  if (!target) return;
  buffers.joinOrToast(props.networkId, target);
  emit('close');
}

function onBrowse() {
  const id = props.networkId;
  emit('close');
  channelListModal.open(id);
}

onMounted(() => {
  setTimeout(() => inputEl.value?.focus(), 0);
});
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
}
.chan-input {
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-4) var(--space-5);
  font: inherit;
}
.chan-input:focus {
  outline: 1px solid var(--accent);
}
.browse {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  background: transparent;
  border: 1px solid var(--border);
  color: var(--accent);
  font: inherit;
  padding: var(--space-3) var(--space-5);
  cursor: pointer;
}
.browse:hover {
  border-color: var(--accent);
  color: var(--fg);
}
</style>
