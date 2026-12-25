// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { api } from '../api.js';
import { REGISTRY, getDefault, getOption } from '../utils/settingsRegistry.js';
import type { SettingValue } from '../../../shared/settingsRegistry.js';
import { useThemesStore } from './themes.js';

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    values: {} as Record<string, SettingValue>,
    loaded: false,
    loading: null as Promise<void> | null,
  }),
  getters: {
    registry: () => REGISTRY,
    /**
     * What a key renders as without a per-key override: the active theme's
     * value for `themed` keys, the registry default otherwise.
     */
    baseline() {
      return (key: string): SettingValue | undefined => {
        if (getOption(key)?.themed) {
          const themed = useThemesStore().activeThemeValues?.[key];
          if (themed !== undefined) return themed;
        }
        return getDefault(key);
      };
    },
    effective(state) {
      return (key: string) => (key in state.values ? state.values[key] : this.baseline(key));
    },
    isModified(state) {
      return (key: string) => {
        if (!(key in state.values)) return false;
        // A stored row can equal the baseline: the server only auto-drops such
        // rows for non-themed keys.
        return !valuesEqual(state.values[key], this.baseline(key));
      };
    },
    /** Themed keys overridden away from the active theme. */
    themeDriftKeys(state): string[] {
      return Object.keys(state.values).filter(
        (key) => getOption(key)?.themed && !valuesEqual(state.values[key], this.baseline(key)),
      );
    },
  },
  actions: {
    async fetchAll() {
      if (this.loading) return this.loading;
      this.loading = (async () => {
        const { values, themes } = await api('/api/settings/bootstrap');
        this.values = { ...values };
        // Saved themes ride the bootstrap so the theme resolver never sees a
        // pointer at a theme still in flight.
        if (Array.isArray(themes)) useThemesStore().hydrate(themes);
        this.loaded = true;
      })();
      try {
        await this.loading;
        this.syncDetectedTimezone().catch(() => {});
      } finally {
        this.loading = null;
      }
    },
    // The server formats times with system.timezone while no client is connected
    // (the auto-away message), so the browser's zone is pushed on every bootstrap.
    async syncDetectedTimezone() {
      let detected: string | undefined;
      try {
        detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        return;
      }
      if (!detected) return;
      const current = this.values['system.timezone'];
      if (current === detected) return;
      try {
        await this.setValue('system.timezone', detected);
      } catch {
        // Non-critical.
      }
    },
    async setValue(key: string, value: SettingValue) {
      // A themed key written at its baseline is persisted as a reset, not a row:
      // the row would resurface as an override when the active theme changes.
      const opt = getOption(key);
      if (opt?.themed && valuesEqual(value, this.baseline(key))) {
        await this.patchMany({}, [key]);
        return;
      }
      await this.patchMany({ [key]: value });
    },
    /**
     * One PATCH for writes and deletions, so applying a theme sets its pointer
     * and clears every themed override atomically.
     */
    async patchMany(changes: Record<string, SettingValue>, resets: string[] = []) {
      const { values } = await api('/api/settings', {
        method: 'PATCH',
        body: { changes, resets },
      });
      this.values = { ...values };
    },
    async reset(key: string) {
      const { values } = await api(`/api/settings/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      });
      this.values = { ...values };
    },
    // The override map from a connect snapshot (#1464), which catches up
    // `settings` frames missed while disconnected. Ignored until the bootstrap
    // lands: values alone could point the resolver at a theme still in flight.
    applySnapshot(values: Record<string, SettingValue>) {
      if (!this.loaded) return;
      this.values = { ...values };
    },
    applyRemote({
      changes,
      resets,
    }: {
      changes?: Record<string, SettingValue>;
      resets?: string[];
    }) {
      const next = { ...this.values };
      for (const [key, value] of Object.entries(changes || {})) {
        const def = getDefault(key);
        // A deletion also arrives as { key: default } in `changes`, for clients
        // that predate `resets`. Themed keys are exempt: a default-valued override
        // is real under a non-default theme, so only `resets` removes those.
        if (!getOption(key)?.themed && def !== undefined && valuesEqual(value, def)) {
          delete next[key];
        } else {
          next[key] = value;
        }
      }
      for (const key of resets || []) delete next[key];
      this.values = next;
    },
  },
});
