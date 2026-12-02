// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Theme files from Settings (#1507): the Export button on a row, and Import,
// whose only result on screen is the line it prints. Mounted because the file
// comes through an <input>'s change event and nothing else reaches that path.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../api.js', () => ({
  api: vi.fn<(path: string, opts?: { method?: string; body?: unknown }) => Promise<unknown>>(),
}));
vi.mock('../../utils/download.js', () => ({
  downloadTextFile: vi.fn<(name: string, text: string) => void>(),
}));
vi.stubGlobal('APP_VERSION', '9.9.9');

import { api } from '../../api.js';
import { downloadTextFile } from '../../utils/download.js';
import { useThemesStore, type SavedTheme } from '../../stores/themes.js';
import ThemesSection from './ThemesSection.vue';

function fakeServer(): SavedTheme[] {
  const saved: SavedTheme[] = [];
  vi.mocked(api).mockImplementation((path, opts) => {
    if (path === '/api/themes' && opts?.method === 'POST') {
      const body = opts.body as { name: string; values: SavedTheme['values'] };
      const theme = { id: saved.length + 1, ...body, createdAt: '', updatedAt: '' };
      saved.push(theme);
      return Promise.resolve({ theme });
    }
    if (path === '/api/themes') return Promise.resolve({ items: [...saved] });
    return Promise.reject(new Error(`unexpected ${path}`));
  });
  return saved;
}

// Hand the hidden input a file, as the picker would.
async function choose(wrapper: VueWrapper, name: string, text: string) {
  const input = wrapper.find('input[type="file"]');
  const file = new File([text], name, { type: 'application/json' });
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
  await input.trigger('change');
  await flushPromises();
}

function rowButton(wrapper: VueWrapper, theme: string, label: string) {
  const row = wrapper.findAll('li.device').find((li) => li.find('.name').text() === theme);
  const button = row?.findAll('button').find((b) => b.text() === label);
  if (!button) throw new Error(`no ${label} button on ${theme}`);
  return button;
}

describe('ThemesSection theme files', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(api).mockReset();
    vi.mocked(downloadTextFile).mockReset();
  });

  it('imports a file as a new theme in the list, and says it is not applied yet', async () => {
    const saved = fakeServer();
    const wrapper = mount(ThemesSection);
    await choose(
      wrapper,
      'nord.lurker-theme.json',
      JSON.stringify({ name: 'Nord', values: { 'look.color.bg': '#2e3440', 'look.later': 1 } }),
    );
    expect(saved.map((t) => t.name)).toEqual(['Nord']);
    expect(wrapper.text()).toContain('Imported Nord. Apply it to use it.');
    expect(wrapper.text()).toContain(
      '1 setting this version of Lurker does not have was left out.',
    );
    expect(wrapper.find('.error').exists()).toBe(false);
    // In the list, with Apply: the active theme is still the one it was.
    expect(rowButton(wrapper, 'Nord', 'Apply').exists()).toBe(true);
    expect(useThemesStore().activeThemeId).toBe('dark');
  });

  it('shows why a file was refused and saves nothing', async () => {
    const saved = fakeServer();
    const wrapper = mount(ThemesSection);
    await choose(
      wrapper,
      'beacon.json',
      JSON.stringify({ name: 'Beacon', values: { 'look.color.bg': 'url(https://example.com/p)' } }),
    );
    expect(saved).toEqual([]);
    expect(wrapper.find('.error').text()).toBe(
      'look.color.bg has characters a color cannot contain',
    );
    expect(wrapper.text()).not.toContain('Imported');
  });

  it('names a nameless file after the file', async () => {
    const saved = fakeServer();
    const wrapper = mount(ThemesSection);
    await choose(wrapper, 'my-look.json', JSON.stringify({ values: { 'look.color.bg': '#000' } }));
    expect(saved[0].name).toBe('my look');
  });

  it('exports a saved theme from its row', async () => {
    fakeServer();
    const wrapper = mount(ThemesSection);
    await choose(
      wrapper,
      'nord.lurker-theme.json',
      JSON.stringify({ name: 'Nord', values: { 'look.color.bg': '#2e3440' } }),
    );
    await rowButton(wrapper, 'Nord', 'Export').trigger('click');
    const [fileName, text] = vi.mocked(downloadTextFile).mock.calls[0];
    expect(fileName).toBe('nord.lurker-theme.json');
    expect(JSON.parse(text)).toMatchObject({
      format: 'lurker-theme',
      name: 'Nord',
      lurker: '9.9.9',
      values: { 'look.color.bg': '#2e3440' },
    });
  });

  // #1516
  it('links to themes.lurker.chat', () => {
    const wrapper = mount(ThemesSection);
    expect(wrapper.find('.section-desc a').attributes('href')).toBe('https://themes.lurker.chat');
  });

  // #1517: a built-in ships with every Lurker, so its row has no Export.
  it('offers no Export on a built-in theme', () => {
    const wrapper = mount(ThemesSection);
    expect(() => rowButton(wrapper, 'Monokai Plus Light', 'Export')).toThrow(
      'no Export button on Monokai Plus Light',
    );
    expect(rowButton(wrapper, 'Monokai Plus Light', 'Apply').exists()).toBe(true);
  });
});
