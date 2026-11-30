// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { api } from '../api.js';
import { downloadTextFile } from '../utils/download.js';
import { THEMED_KEYS } from '../../../shared/settingsRegistry.js';
import { parseThemeFile } from '../../../shared/themeFile.js';
import type { SavedTheme } from './themes.js';
import { useThemesStore } from './themes.js';
import { useSettingsStore } from './settings.js';

vi.mock('../api.js', () => ({
  api: vi.fn<(path: string, opts?: { method?: string; body?: unknown }) => Promise<unknown>>(),
}));
vi.mock('../utils/download.js', () => ({
  downloadTextFile: vi.fn<(name: string, text: string) => void>(),
}));
vi.stubGlobal('APP_VERSION', '9.9.9');

// A server that keeps what is POSTed, as /api/themes does.
function fakeServer(saved: SavedTheme[] = []) {
  vi.mocked(api).mockImplementation((path, opts) => {
    if (path === '/api/themes' && opts?.method === 'POST') {
      const body = opts.body as { name: string; values: SavedTheme['values'] };
      const theme: SavedTheme = {
        id: saved.length + 1,
        name: body.name,
        values: body.values,
        createdAt: '',
        updatedAt: '',
      };
      saved.push(theme);
      return Promise.resolve({ theme });
    }
    if (path === '/api/themes') return Promise.resolve({ items: [...saved] });
    return Promise.reject(new Error(`unexpected ${path}`));
  });
  return saved;
}

function posts() {
  return vi.mocked(api).mock.calls.filter(([, opts]) => opts?.method === 'POST');
}

const file = (name: unknown, values: Record<string, unknown>) => JSON.stringify({ name, values });

describe('theme files (#1507)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(api).mockReset();
    vi.mocked(downloadTextFile).mockReset();
  });

  describe('importTheme', () => {
    it('saves the theme under its own name without applying it', async () => {
      const saved = fakeServer();
      const themes = useThemesStore();
      const { theme, dropped } = await themes.importTheme(
        file('Nord', { 'look.color.bg': '#2e3440' }),
      );
      expect(theme.name).toBe('Nord');
      expect(dropped).toEqual([]);
      expect(saved).toHaveLength(1);
      expect(themes.byId('1')?.values).toEqual({ 'look.color.bg': '#2e3440' });
      // One create, and no settings write: the pointer still says what it said.
      expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
        '/api/themes',
        '/api/themes',
      ]);
      expect(themes.activeThemeId).toBe('dark');
    });

    it('numbers a name that is taken or reserved, and never overwrites', async () => {
      const saved = fakeServer();
      const themes = useThemesStore();
      await themes.importTheme(file('Nord', { 'look.color.bg': '#2e3440' }));
      await themes.importTheme(file('nord', { 'look.color.bg': '#000000' }));
      await themes.importTheme(file('Dark', { 'look.color.bg': '#000000' }));
      expect(saved.map((t) => t.name)).toEqual(['Nord', 'nord 2', 'Dark 2']);
      expect(saved[0].values).toEqual({ 'look.color.bg': '#2e3440' });
    });

    it('names a nameless file after the file', async () => {
      const saved = fakeServer();
      await useThemesStore().importTheme(
        file(undefined, { 'look.color.bg': '#000000' }),
        'my look',
      );
      expect(saved[0].name).toBe('my look');
    });

    it('leaves out settings it does not know and reports them', async () => {
      const saved = fakeServer();
      const { dropped } = await useThemesStore().importTheme(
        file('Later', { 'look.color.bg': '#000000', 'look.color.from_the_future': '#fff' }),
      );
      expect(dropped).toEqual(['look.color.from_the_future']);
      expect(saved[0].values).toEqual({ 'look.color.bg': '#000000' });
    });

    it('refuses a file with a color that is not a color, and sends nothing', async () => {
      fakeServer();
      const themes = useThemesStore();
      await expect(
        themes.importTheme(file('Beacon', { 'look.color.bg': 'url(https://example.com/p.gif)' })),
      ).rejects.toThrow('look.color.bg has characters a color cannot contain');
      await expect(themes.importTheme('not json')).rejects.toThrow('that is not a JSON file');
      expect(posts()).toHaveLength(0);
    });

    it('passes on the server’s reason when it refuses the theme', async () => {
      vi.mocked(api).mockRejectedValue(new Error('theme limit reached (50)'));
      await expect(
        useThemesStore().importTheme(file('Nord', { 'look.color.bg': '#2e3440' })),
      ).rejects.toThrow('theme limit reached (50)');
    });
  });

  describe('exportTheme', () => {
    it('writes a saved theme as a file that imports back to the same values', () => {
      const themes = useThemesStore();
      themes.hydrate([
        {
          id: 4,
          name: 'Gruvbox Dark',
          values: { 'look.color.bg': '#282828' },
          createdAt: '',
          updatedAt: '',
        },
      ]);
      const result = themes.exportTheme(themes.byId('4'));
      expect(result).toEqual({ file: 'gruvbox-dark.lurker-theme.json', problem: '' });
      const [fileName, text] = vi.mocked(downloadTextFile).mock.calls[0];
      expect(fileName).toBe(result.file);
      expect(JSON.parse(text)).toMatchObject({
        format: 'lurker-theme',
        version: 1,
        name: 'Gruvbox Dark',
        lurker: '9.9.9',
      });
      const parsed = parseThemeFile(text);
      expect(parsed.ok && parsed.values['look.color.bg']).toBe('#282828');
      // Every themed setting is in the file, not only the ones the theme held.
      expect(parsed.ok && Object.keys(parsed.values)).toEqual([...THEMED_KEYS]);
    });

    it('writes a cleared color as its default, so the file imports', () => {
      const themes = useThemesStore();
      themes.hydrate([
        {
          id: 5,
          name: 'Cleared',
          values: { 'look.color.buffer.unread': '', 'look.color.message.self_fg': '' },
          createdAt: '',
          updatedAt: '',
        },
      ]);
      expect(themes.exportTheme(themes.byId('5')).problem).toBe('');
      const values = JSON.parse(vi.mocked(downloadTextFile).mock.calls[0][1]).values;
      expect(values['look.color.buffer.unread']).toBe('var(--accent)');
      // The one that is empty by default stays empty.
      expect(values['look.color.message.self_fg']).toBe('');
    });

    it('still writes a theme an import would refuse, and says why', () => {
      const themes = useThemesStore();
      themes.hydrate([
        {
          id: 6,
          name: 'Hand Typed',
          values: { 'look.color.bg': 'linear-gradient(red, blue)' },
          createdAt: '',
          updatedAt: '',
        },
      ]);
      const result = themes.exportTheme(themes.byId('6'));
      expect(result.file).toBe('hand-typed.lurker-theme.json');
      expect(result.problem).toBe('look.color.bg uses a function that is not a color');
      expect(vi.mocked(downloadTextFile)).toHaveBeenCalledTimes(1);
    });

    it('with no theme, writes the look on screen, edits included', async () => {
      vi.mocked(api).mockResolvedValue({
        values: { 'look.color.accent': '#ff00ff' },
        themes: [],
      });
      await useSettingsStore().fetchAll();
      const themes = useThemesStore();
      expect(themes.exportTheme(null).file).toBe('monokai-plus.lurker-theme.json');
      const text = vi.mocked(downloadTextFile).mock.calls[0][1];
      expect(JSON.parse(text).name).toBe('Monokai Plus');
      expect(JSON.parse(text).values['look.color.accent']).toBe('#ff00ff');
    });
  });
});
