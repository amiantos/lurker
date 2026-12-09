// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';

// The Merge buffers prompt (#1007): what MergeBuffersModal opens with. Held
// here, not in a component, because it is opened from two places that share
// no parent: `/merge` in the composer, and Settings › Data.
export interface MergePromptState {
  open: boolean;
  // The network both buffers are on, when the opener knows it. Null: the modal
  // asks.
  networkId: number | null;
  // The buffer that stays, by id, when the opener is in it (`/merge`).
  intoId: number | null;
  // The buffer that goes, as typed (`/merge bob_`). A name and not an id: a
  // closed buffer has no id this client knows, and the server finds it by name.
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
