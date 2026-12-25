// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed, ref } from 'vue';
import { useActiveBuffer } from './useActiveBuffer.js';

// Open state and per-buffer scoping for the Search and Highlights modals (#496).
// Refs are per call, so the desktop and mobile shells do not share visibility.
export function useBufferSearchScope() {
  const { active, isServerBuffer, isSystemBuffer } = useActiveBuffer();

  const showSearch = ref(false);
  const showHighlights = ref(false);
  const searchScope = ref<string | null>(null);
  const highlightScope = ref<string | null>(null);

  // `in:<target> on:<network>`. `on:` is dropped when the network name has
  // whitespace, since the filter parser splits tokens on spaces. Null for
  // server and system buffers.
  const bufferScope = computed<string | null>(() => {
    const a = active.value;
    if (!a || isServerBuffer.value || isSystemBuffer.value || !a.target) return null;
    const netName = (a.network as { name?: string } | null)?.name;
    const onTok = netName && !/\s/.test(netName) ? ` on:${netName}` : '';
    return `in:${a.target}${onTok}`;
  });

  function openSearch(scoped: boolean): void {
    searchScope.value = scoped ? bufferScope.value : null;
    showSearch.value = true;
  }
  function openHighlights(scoped: boolean): void {
    highlightScope.value = scoped ? bufferScope.value : null;
    showHighlights.value = true;
  }

  return {
    showSearch,
    showHighlights,
    searchScope,
    highlightScope,
    openSearch,
    openHighlights,
  };
}
