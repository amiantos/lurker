// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSendWithAck, type AckResult } from '../composables/useSocket.js';

// Numbered buffers (#1734): `/number 3` gives a buffer a number, `/go 3` and
// the quick switcher jump to it. Server-authoritative: a change lands on the
// `buffer-numbers-changed` echo, which carries the whole list.

/** What the server says it did: the number the buffer had before, and the
 *  buffer a number was taken from. */
export interface BufferNumberAnswer {
  number: number | null;
  had: number | null;
  takenFrom?: number | null;
}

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
    // `number: null` takes the buffer's number away. Null when not connected.
    // Always asked, whatever this store holds: an earlier change may still be
    // on its way, here or from another device. The answer's `data` is a
    // BufferNumberAnswer.
    set(bufferId: number, number: number | null): Promise<AckResult> | null {
      return socketSendWithAck({ type: 'set-buffer-number', bufferId, number });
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
