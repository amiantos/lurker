// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Binds a text input to a ref with `:value` + `@input` instead of v-model: vModelText
// neither reads nor writes during IME composition, which on an Android soft keyboard
// with suggestions on covers every word (#624).
// The model then holds live preedit, so a field that acts on Enter needs isImeKey.
// The `input` event alone suffices only where nothing splices into the field
// mid-composition; the composer (MessageInput.vue) needs its own backstops.

import type { Ref } from 'vue';

/** For fields that cannot hand over a ref: a `reactive()` form object, a `v-for` row. */
export function imeSafeValue(e: Event): string {
  const el = e.target as HTMLInputElement | HTMLTextAreaElement | null;
  return el ? el.value : '';
}

export function useImeSafeInput(model: Ref<string>) {
  return (e: Event) => {
    model.value = imeSafeValue(e);
  };
}

/**
 * Safari fires the Enter that confirms a CJK composition after compositionend:
 * isComposing is false, keyCode is still 229.
 */
export function isImeKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

/** For `@keydown.enter`. Not `.prevent`: a real Enter must still submit the form. */
export function blockImeEnter(e: KeyboardEvent): void {
  if (isImeKey(e)) e.preventDefault();
}
