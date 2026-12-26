// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';

// Numbered buffers (#1734): `/number 3` gives a buffer a number, `/go 3` and
// the quick switcher jump to it. Server-authoritative: a change lands on the
// `buffer-numbers-changed` echo, which carries the whole list.

export interface BufferNumberEntry {
  bufferId: number;
  number: number;
}

export const useBufferNumbersStore = defineStore('bufferNumbers', {
  state: () => ({
    // In number order, as the server sends them.
    entries: [] as BufferNumberEntry[],
  }),
  getters: {
    numberOf: (state) => (bufferId: number | null | undefined) =>
      bufferId == null
        ? null
        : (state.entries.find((e) => e.bufferId === bufferId)?.number ?? null),
    bufferIdFor: (state) => (number: number) =>
      state.entries.find((e) => e.number === number)?.bufferId ?? null,
  },
  actions: {
    apply(entries: unknown) {
      this.entries = Array.isArray(entries)
        ? entries.filter(
            (e): e is BufferNumberEntry =>
              typeof e?.bufferId === 'number' && typeof e?.number === 'number',
          )
        : [];
    },
    // `number: null` takes the buffer's number away. False when not connected.
    set(bufferId: number, number: number | null): boolean {
      return socketSend({ type: 'set-buffer-number', bufferId, number });
    },
    // bufferLifecycle hooks: they cover the gap before the server's echo.
    closeBuffer(bufferId: number) {
      this.entries = this.entries.filter((e) => e.bufferId !== bufferId);
    },
    // The survivor keeps its own number, else takes the absorbed buffer's.
    absorbBuffer(absorbedId: number, survivorId: number) {
      const kept = this.entries.some((e) => e.bufferId === survivorId);
      this.entries = kept
        ? this.entries.filter((e) => e.bufferId !== absorbedId)
        : this.entries.map((e) => (e.bufferId === absorbedId ? { ...e, bufferId: survivorId } : e));
    },
  },
});
