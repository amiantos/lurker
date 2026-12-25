// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';

// The Merge buffers prompt (#1007). A store because its two openers, `/merge`
// in the composer and Settings › Data, share no parent.
export interface MergePromptState {
  open: boolean;
  // Null: the modal asks.
  networkId: number | null;
  // The buffer that stays, when the opener is in it.
  intoId: number | null;
  // A name, not an id: a closed buffer has no id this client knows, and the
  // server finds it by name.
  fromName: string;
}

const NO_PROMPT: MergePromptState = { open: false, networkId: null, intoId: null, fromName: '' };

export const useMergeBuffersStore = defineStore('mergeBuffers', {
  state: () => ({
    prompt: { ...NO_PROMPT } as MergePromptState,
  }),
  actions: {
    openPrompt(seed: Partial<Omit<MergePromptState, 'open'>> = {}) {
      this.prompt = { ...NO_PROMPT, ...seed, open: true };
    },
    closePrompt() {
      this.prompt = { ...NO_PROMPT };
    },
  },
});
