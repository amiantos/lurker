<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!-- The name of a custom category (#1531): a new one, or a rename. Opened
     through the categories store's editor state, as the nick note editor is. -->
<template>
  <AppModal
    word="category"
    :title="renaming ? 'rename category' : 'new category'"
    size="sm"
    @close="close"
  >
    <form class="modal-form" @submit.prevent="confirm">
      <div class="body">
        <input
          ref="inputEl"
          type="text"
          :value="draft"
          :maxlength="CATEGORY_NAME_MAX"
          autocomplete="off"
          autocapitalize="words"
          spellcheck="false"
          aria-label="Category name"
          placeholder="e.g. Work"
          @input="onDraftInput"
        />
        <p v-if="failed" class="meta">Not connected to the server. Try again in a moment.</p>
        <p v-else-if="taken" class="meta">There is already a category named {{ taken.name }}.</p>
        <p v-else-if="placing" class="meta">{{ placing }} will be moved into it.</p>
      </div>
      <footer class="modal-footer">
        <button type="button" class="btn-secondary" @click="close">Cancel</button>
        <button type="submit" class="btn-primary" :disabled="!canSave">
          {{ renaming ? 'Rename' : 'Create' }}
        </button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppModal from '../AppModal.vue';
import { useCategoriesStore, CATEGORY_NAME_MAX } from '../../stores/categories.js';
import { useImeSafeInput } from '../../composables/useImeSafeInput.js';

const categories = useCategoriesStore();
const inputEl = ref<HTMLInputElement | null>(null);

// Read once: the dialog is for the category it was opened on.
const renaming =
  categories.editor.renameId != null ? categories.byId(categories.editor.renameId) : null;
const place = categories.editor.place;
const placing = place?.target ?? '';

const draft = ref(renaming?.name ?? '');
const onDraftInput = useImeSafeInput(draft);
const name = computed(() => draft.value.replace(/\s+/g, ' ').trim());
// Another category's name is taken; this one's own, in another case, is not.
const taken = computed(() => {
  const other = name.value ? categories.byName(name.value) : undefined;
  return other && other.id !== renaming?.id ? other : null;
});
const failed = ref(false);
const canSave = computed(() => !!name.value && !taken.value && name.value !== renaming?.name);

function close() {
  categories.closeEditor();
}

function confirm() {
  if (!canSave.value) return;
  // Not sent (the socket is down): the dialog stays, with the name in it.
  failed.value = !(renaming
    ? categories.rename(renaming.id, name.value)
    : categories.create(name.value, place));
  if (!failed.value) close();
}

onMounted(() => {
  setTimeout(() => {
    inputEl.value?.focus();
    inputEl.value?.select();
  }, 0);
});
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  padding-bottom: var(--space-7);
}
input {
  background: var(--bg-soft);
  color: var(--fg);
  border: 1px solid var(--border);
  padding: var(--space-4) var(--space-5);
  font: inherit;
}
input:focus {
  outline: 1px solid var(--accent);
}
.meta {
  margin: 0;
  color: var(--fg-muted);
}
</style>
