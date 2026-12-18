// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// What the form sends on save. An edit is merged into the stored config
// (updateUploaderConfig), so a field the payload leaves out keeps its old value.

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
    { key: 'prefix', label: 'Prefix', type: 'string', required: false, description: '' },
    { key: 'token', label: 'Token', type: 'secret', required: false, description: '' },
  ],
};

async function saveAfterClearing(key: string): Promise<Record<string, string>> {
  const wrapper = mount(UploaderConfigForm, {
    props: {
      driver: DRIVER,
      existing: {
        label: 'Mine',
        config: { endpoint: 'https://example.test', prefix: 'lurker' },
        secretsSet: { token: true },
      },
    },
  });
  const index = DRIVER.configSchema.findIndex((f) => f.key === key) + 1; // after Name
  const input = wrapper.findAll('input')[index];
  await input.setValue('');
  await wrapper.find('form').trigger('submit');
  // @vue/test-utils 2.6 types emitted() from the component's own emits.
  const event = wrapper.emitted('save')?.[0]?.[0];
  wrapper.unmount();
  if (!event) throw new Error('the form did not emit save');
  return event.values;
}

describe('UploaderConfigForm save payload', () => {
  it('sends a cleared optional field as empty, so the edit clears it', async () => {
    expect(await saveAfterClearing('prefix')).toEqual({
      endpoint: 'https://example.test',
      prefix: '',
    });
  });

  it('leaves out a blank secret, which keeps the stored one', async () => {
    const values = await saveAfterClearing('token');
    expect(values).not.toHaveProperty('token');
    expect(values.prefix).toBe('lurker');
  });
});

it('saves the chosen default first and falls back when it is removed', async () => {
  const wrapper = mount(UploaderConfigForm, {
    props: {
      driver: {
        ...DRIVER,
        configSchema: [
          {
            key: 'linkDomains',
            label: 'Link domains',
            type: 'string',
            required: false,
            description: '',
          },
        ],
      },
    },
  });
  const input = wrapper.findAll('input')[1];
  expect(wrapper.find('select').exists()).toBe(false);
  await input.setValue('one.test, TWO.test, one.test, three.test');
  expect(wrapper.findAll('option')).toHaveLength(3);
  await wrapper.get('select').setValue('two.test');
  await wrapper.get('form').trigger('submit');
  expect(wrapper.emitted('save')?.[0]?.[0].values.linkDomains).toBe(
    'two.test, one.test, three.test',
  );
  await input.setValue('one.test, three.test');
  expect(wrapper.get('select').element.value).toBe('one.test');
  wrapper.unmount();
});
