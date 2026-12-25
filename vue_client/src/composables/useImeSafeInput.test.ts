// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The read and write halves run against both bindings. Without v-model nothing
// is left to freeze, so a test of the fixed binding alone passes trivially; the
// v-model harness is the positive control: its cases assert the freeze.

import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, vModelText, withDirectives, type Ref } from 'vue';
import { blockImeEnter, isImeKey, useImeSafeInput } from './useImeSafeInput.js';

function mountImeSafe(model: Ref<string>) {
  return mount(
    defineComponent({
      setup() {
        const onInput = useImeSafeInput(model);
        return () => h('input', { value: model.value, onInput });
      },
    }),
    { attachTo: document.body },
  );
}

// `v-model="model"` on a native input, as the SFC compiler emits it.
// vModelText's created hook reads its assigner off `onUpdate:modelValue`;
// without that prop the harness fails for the wrong reason.
function mountVModel(model: Ref<string>) {
  return mount(
    defineComponent({
      setup() {
        return () =>
          withDirectives(
            h('input', {
              'onUpdate:modelValue': (v: string) => {
                model.value = v;
              },
            }),
            [[vModelText, model.value]],
          );
      },
    }),
    { attachTo: document.body },
  );
}

// One composed word as a soft keyboard delivers it: compositionstart, then an
// input event per keystroke with the DOM value already updated, and no
// compositionend.
async function composeWord(el: HTMLInputElement, word: string) {
  el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
  for (let i = 1; i <= word.length; i++) {
    el.value = word.slice(0, i);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await nextTick();
}

describe('useImeSafeInput', () => {
  describe('the read half — DOM to model', () => {
    it('tracks the field while a composition is in flight', async () => {
      const model = ref('');
      const wrapper = mountImeSafe(model);

      await composeWord(wrapper.find('input').element as HTMLInputElement, 'zebra');

      expect(model.value).toBe('zebra');
      wrapper.unmount();
    });

    it('control: v-model freezes the model for the whole word', async () => {
      const model = ref('');
      const wrapper = mountVModel(model);

      await composeWord(wrapper.find('input').element as HTMLInputElement, 'zebra');

      expect(model.value).toBe('');
      wrapper.unmount();
    });
  });

  describe('the write half — model to DOM', () => {
    it('lets a programmatic clear reach the field mid-composition', async () => {
      const model = ref('');
      const wrapper = mountImeSafe(model);
      const el = wrapper.find('input').element as HTMLInputElement;
      await composeWord(el, 'zebra');

      model.value = '';
      await nextTick();

      expect(el.value).toBe('');
      wrapper.unmount();
    });

    it('control: v-model leaves the cleared text on screen', async () => {
      const model = ref('');
      const wrapper = mountVModel(model);
      const el = wrapper.find('input').element as HTMLInputElement;
      await composeWord(el, 'zebra');

      // The read half froze the model at '', so there is nothing to clear:
      // give it a value the DOM does not have instead.
      model.value = 'mango';
      await nextTick();

      expect(el.value).toBe('zebra');
      wrapper.unmount();
    });
  });

  // The model holds live preedit, so the Enter that confirms a CJK candidate
  // would run a submit handler for real.
  describe("the IME's own Enter", () => {
    const key = (init: KeyboardEventInit) =>
      new KeyboardEvent('keydown', { key: 'Enter', ...init });

    it('is recognised while a composition is live', () => {
      expect(isImeKey(key({ isComposing: true }))).toBe(true);
    });

    it('is recognised from keyCode 229 after compositionend', () => {
      // Safari fires the confirming Enter once isComposing is already false.
      expect(isImeKey(Object.assign(key({}), { keyCode: 229 }))).toBe(true);
    });

    it('leaves a real Enter alone', () => {
      expect(isImeKey(key({}))).toBe(false);
    });

    it('cancels implicit form submission only for the IME', () => {
      const composing = key({ isComposing: true, cancelable: true });
      blockImeEnter(composing);
      expect(composing.defaultPrevented).toBe(true);

      const real = key({ cancelable: true });
      blockImeEnter(real);
      expect(real.defaultPrevented).toBe(false);
    });
  });

  it('leaves the caret alone when the model already matches', async () => {
    // patchDOMProp skips the write when el.value already equals the incoming
    // value, so a re-render does not reset the selection mid-word.
    const model = ref('');
    const wrapper = mountImeSafe(model);
    const el = wrapper.find('input').element as HTMLInputElement;

    await composeWord(el, 'zebra');
    el.setSelectionRange(2, 2);
    await nextTick();

    expect(el.selectionStart).toBe(2);
    wrapper.unmount();
  });
});
