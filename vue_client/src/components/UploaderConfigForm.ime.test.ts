// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The save button goes live once the driver fields are complete, so the Enter
// that confirms a CJK candidate in Name would implicitly submit the form under
// the driver's default name (#622).

import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import UploaderConfigForm from './UploaderConfigForm.vue';
import type { UploaderDriver } from '../utils/uploaders.js';

const DRIVER: UploaderDriver = {
  driver: 'test',
  label: 'Test Driver',
  creatable: true,
  configSchema: [
    { key: 'endpoint', label: 'Endpoint', type: 'string', required: true, description: '' },
  ],
};

// The required driver field is filled so the submit button is enabled.
function mountReady() {
  const wrapper = mount(UploaderConfigForm, {
    props: { driver: DRIVER },
    attachTo: document.body,
  });
  const [nameEl, endpointEl] = wrapper.findAll('input').map((n) => n.element as HTMLInputElement);
  endpointEl.value = 'https://example.test';
  endpointEl.dispatchEvent(new Event('input', { bubbles: true }));
  return { wrapper, nameEl };
}

function pressEnter(el: HTMLInputElement, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    ...init,
  });
  el.dispatchEvent(e);
  return e;
}

// happy-dom does not implement implicit form submission, so a 'save' emit
// assertion would pass without the binding. defaultPrevented is what stops a
// real browser submitting.
describe('UploaderConfigForm under IME composition', () => {
  it("cancels the Enter that confirms a candidate, so the form can't submit", async () => {
    const { wrapper, nameEl } = mountReady();
    await wrapper.vm.$nextTick();

    nameEl.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    nameEl.value = 'nihao';
    nameEl.dispatchEvent(new Event('input', { bubbles: true }));

    expect(pressEnter(nameEl, { isComposing: true }).defaultPrevented).toBe(true);
    expect(wrapper.emitted('save')).toBeUndefined();
    wrapper.unmount();
  });

  it('leaves a real Enter alone, so the form still submits from the keyboard', async () => {
    const { wrapper, nameEl } = mountReady();
    await wrapper.vm.$nextTick();

    nameEl.value = 'my uploader';
    nameEl.dispatchEvent(new Event('input', { bubbles: true }));

    expect(pressEnter(nameEl).defaultPrevented).toBe(false);
    wrapper.unmount();
  });

  it('gates the driver fields the same way', () => {
    const { wrapper } = mountReady();
    const endpointEl = wrapper.findAll('input')[1].element as HTMLInputElement;

    expect(pressEnter(endpointEl, { isComposing: true }).defaultPrevented).toBe(true);
    expect(pressEnter(endpointEl).defaultPrevented).toBe(false);
    wrapper.unmount();
  });
});
