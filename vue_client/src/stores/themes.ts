// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Built-in and saved themes, and the resolver for the active one. A themed key
// resolves per-key override, then active theme, then registry default.

import { defineStore } from 'pinia';
import { api } from '../api.js';
import type { SettingValue } from '../../../shared/settingsRegistry.js';
import { THEMED_KEYS } from '../utils/settingsRegistry.js';
import type { ThemePreset } from '../../../shared/themePresets.js';
import { builtinThemes, getBuiltinTheme } from '../../../shared/themePresets.js';
import {
  buildThemeFile,
  freeThemeName,
  parseThemeFile,
  serializeThemeFile,
  themeFileName,
} from '../../../shared/themeFile.js';
import { downloadTextFile } from '../utils/download.js';
import { prefersDark } from '../utils/prefersDark.js';
import { useSettingsStore } from './settings.js';

export interface SavedTheme {
  id: number;
  name: string;
  values: Record<string, SettingValue>;
  createdAt: string;
  updatedAt: string;
}

function asPreset(t: SavedTheme): ThemePreset {
  return { id: String(t.id), name: t.name, builtin: false, values: t.values };
}

export const useThemesStore = defineStore('themes', {
  state: () => ({
    saved: [] as SavedTheme[],
    loaded: false,
  }),
  getters: {
    /** Built-ins first, then saved themes, which the server keeps name-sorted. */
    all(state): ThemePreset[] {
      return [...builtinThemes(), ...state.saved.map(asPreset)];
    },
    byId(): (id: string) => ThemePreset | null {
      return (id: string) => this.all.find((t) => t.id === id) || null;
    },
    /** In system mode the pointer is chosen per device by prefers-color-scheme. */
    activePointerKey(): string {
      const settings = useSettingsStore();
      if (settings.effective('look.theme.mode') === 'system') {
        return prefersDark.value ? 'look.theme.dark' : 'look.theme.light';
      }
      return 'look.theme.active';
    },
    /** A dangling pointer falls back to built-in Dark. */
    activeThemeId(): string {
      const settings = useSettingsStore();
      const id = String(settings.effective(this.activePointerKey) ?? 'dark');
      return this.byId(id) ? id : 'dark';
    },
    activeTheme(): ThemePreset {
      return this.byId(this.activeThemeId) || getBuiltinTheme('dark')!;
    },
    /** Null for built-in Dark, whose values are the registry defaults. */
    activeThemeValues(): Record<string, SettingValue> | null {
      return this.activeThemeId === 'dark' ? null : this.activeTheme.values;
    },
  },
  actions: {
    /** Seeded from the settings bootstrap, so a pointer never precedes the list. */
    hydrate(items: SavedTheme[]) {
      this.saved = items;
      this.loaded = true;
    },
    async fetchAll() {
      const { items } = await api('/api/themes');
      this.hydrate(items);
    },
    /** Every themed key at its rendered value: the theme plus overrides. */
    snapshotCurrent(): Record<string, SettingValue> {
      const settings = useSettingsStore();
      const out: Record<string, SettingValue> = {};
      for (const key of THEMED_KEYS) {
        const value = settings.effective(key);
        if (value !== undefined) out[key] = value as SettingValue;
      }
      return out;
    },
    /**
     * Clears every themed override in the same PATCH, so the theme applies
     * atomically. In system mode this sets the slot this device is rendering.
     */
    async applyTheme(id: string) {
      const settings = useSettingsStore();
      await settings.patchMany({ [this.activePointerKey]: id }, [...THEMED_KEYS]);
    },
    /** Snapshot before applyTheme, which clears the overrides being saved. */
    async saveCurrentAs(name: string): Promise<SavedTheme> {
      const values = this.snapshotCurrent();
      const created = await this.create(name, values);
      await this.applyTheme(String(created.id));
      return created;
    },
    async saveCurrentInto(id: number): Promise<SavedTheme> {
      const values = this.snapshotCurrent();
      const updated = await this.update(id, { values });
      await this.applyTheme(String(id));
      return updated;
    },
    async create(name: string, values: Record<string, SettingValue>): Promise<SavedTheme> {
      const { theme } = await api('/api/themes', { method: 'POST', body: { name, values } });
      await this.fetchAll();
      return theme;
    },
    async update(
      id: number,
      fields: { name?: string; values?: Record<string, SettingValue> },
    ): Promise<SavedTheme> {
      const { theme } = await api(`/api/themes/${id}`, { method: 'PUT', body: fields });
      await this.fetchAll();
      return theme;
    },
    /**
     * Null exports the look on screen, the active theme plus overrides, under
     * the active theme's name (#1507).
     */
    exportTheme(theme: ThemePreset | null): { file: string; problem: string } {
      const name = (theme ?? this.activeTheme).name;
      const values = theme ? theme.values : this.snapshotCurrent();
      const file = themeFileName(name);
      const text = serializeThemeFile(buildThemeFile(name, values, APP_VERSION));
      downloadTextFile(file, text);
      // A hand-typed colour can be invalid. The file is written anyway;
      // `problem` says what an import of it would refuse.
      const parsed = parseThemeFile(text);
      return { file, problem: parsed.ok ? '' : parsed.error };
    },
    /**
     * Saves without applying: someone else's file should not repaint the app
     * unseen. A name in use gets a number, so importing never overwrites.
     * Throws with the reason when the file is refused.
     */
    async importTheme(
      text: string,
      fallbackName = '',
    ): Promise<{ theme: SavedTheme; dropped: string[] }> {
      const parsed = parseThemeFile(text);
      if (!parsed.ok) throw new Error(parsed.error);
      const name = freeThemeName(
        parsed.name || fallbackName,
        this.saved.map((t) => t.name),
      );
      const theme = await this.create(name, parsed.values);
      return { theme, dropped: parsed.dropped };
    },
    async remove(id: number) {
      await api(`/api/themes/${id}`, { method: 'DELETE' });
      // The server resets any pointer left dangling.
      await this.fetchAll();
    },
  },
});
