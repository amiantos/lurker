// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Shared composing state: MessageInput writes, StatusBar reads.
// `chunks`: estimated PRIVMSGs on the wire (0 = empty). With `multiline`
// (draft/multiline batches, #381) it is the batch count instead.
// `typedLines`: newline-separated lines on the wire path (#1119); 0 on the
// multiline path and for non-PRIVMSG bodies.

import { reactive, readonly } from 'vue';

export interface ComposingState {
  chunks: number;
  isAction: boolean;
  multiline?: boolean;
  typedLines?: number;
}

const state = reactive<Required<ComposingState>>({
  chunks: 0,
  isAction: false,
  typedLines: 0,
  multiline: false,
});

export function setComposingState({
  chunks,
  isAction,
  multiline = false,
  typedLines = 0,
}: ComposingState): void {
  state.chunks = chunks;
  state.isAction = isAction;
  state.multiline = multiline;
  state.typedLines = typedLines;
}

export function useComposing(): Readonly<ComposingState> {
  return readonly(state);
}
