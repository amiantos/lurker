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

type ScopedValues = Record<number, Record<string, SettingValue>>;

/** Values set for one network or one buffer (#1768), by its id. */
export interface ScopedSettings {
  networks: ScopedValues;
  buffers: ScopedValues;
}

/** Where a setting is read: a buffer and the network it is on. */
export interface SettingScope {
  networkId?: number | null;
  bufferId?: number | null;
}

/** The one network or buffer a scoped write is for. */
export type SettingScopeTarget = { networkId: number } | { bufferId: number };

/** Which level a value comes from. */
export type SettingSource = 'buffer' | 'network' | 'global' | 'default';

export function scopeOf(
  buffer: { id?: number | null; networkId?: number | null } | null | undefined,
): SettingScope {
  return { networkId: buffer?.networkId ?? null, bufferId: buffer?.id ?? null };
}

function asScoped(raw: unknown): ScopedSettings {
  const part = (v: unknown): ScopedValues =>
    v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as ScopedValues) } : {};
  const held = (raw ?? {}) as { networks?: unknown; buffers?: unknown };
  return { networks: part(held.networks), buffers: part(held.buffers) };
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    values: {} as Record<string, SettingValue>,
    scoped: { networks: {}, buffers: {} } as ScopedSettings,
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
    /**
     * The level a scoped value for `key` comes from here, or null when the
     * user's own value applies. A key the registry gives no scope never has one.
     */
    scopedSource(state) {
      return (key: string, scope: SettingScope | null | undefined): 'buffer' | 'network' | null => {
        const level = getOption(key)?.scope;
        if (!level || !scope) return null;
        if (
          level === 'buffer' &&
          scope.bufferId != null &&
          Object.hasOwn(state.scoped.buffers[scope.bufferId] ?? {}, key)
        ) {
          return 'buffer';
        }
        if (
          scope.networkId != null &&
          Object.hasOwn(state.scoped.networks[scope.networkId] ?? {}, key)
        ) {
          return 'network';
        }
        return null;
      };
    },
    /** The value set for the buffer, else for its network; undefined when neither has one. */
    scopedValue(state) {
      return (key: string, scope: SettingScope | null | undefined): SettingValue | undefined => {
        const source = this.scopedSource(key, scope);
        if (source === 'buffer') return state.scoped.buffers[scope!.bufferId!]![key];
        if (source === 'network') return state.scoped.networks[scope!.networkId!]![key];
        return undefined;
      };
    },
    /** `effective` as read in one buffer: its value, else its network's, else the user's. */
    effectiveFor() {
      return (key: string, scope: SettingScope | null | undefined) => {
        const scoped = this.scopedValue(key, scope);
        return scoped !== undefined ? scoped : this.effective(key);
      };
    },
    sourceFor(state) {
      return (key: string, scope: SettingScope | null | undefined): SettingSource =>
        this.scopedSource(key, scope) ?? (key in state.values ? 'global' : 'default');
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
        const { values, themes, scoped } = await api('/api/settings/bootstrap');
        this.values = { ...values };
        this.scoped = asScoped(scoped);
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
    /** Sets `changes` and clears `resets` for one network or one buffer. */
    async patchScoped(
      target: SettingScopeTarget,
      changes: Record<string, SettingValue>,
      resets: string[] = [],
    ) {
      const { scoped } = await api('/api/settings/scoped', {
        method: 'PATCH',
        body: { ...target, changes, resets },
      });
      this.scoped = asScoped(scoped);
    },
    // As applySnapshot, for the scoped values. Absent on a server that predates
    // them, and the caller does not pass absence on.
    applyScopedSnapshot(scoped: unknown) {
      if (!this.loaded) return;
      this.scoped = asScoped(scoped);
    },
    applyScopedRemote(frame: {
      networkId?: number | null;
      bufferId?: number | null;
      changes?: Record<string, SettingValue>;
      resets?: string[];
    }) {
      const level = frame.bufferId != null ? 'buffers' : 'networks';
      const id = frame.bufferId ?? frame.networkId;
      if (typeof id !== 'number') return;
      const held = { ...this.scoped[level][id], ...frame.changes };
      for (const key of frame.resets || []) delete held[key];
      const next = { ...this.scoped[level] };
      if (Object.keys(held).length) next[id] = held;
      else delete next[id];
      this.scoped = { ...this.scoped, [level]: next };
    },
    // A merge: the surviving buffer keeps its own values and takes the rest of
    // the absorbed buffer's, as the server does. No frame restates them.
    absorbBuffer(absorbedId: number, survivorId: number) {
      const absorbed = this.scoped.buffers[absorbedId];
      if (!absorbed) return;
      const buffers = { ...this.scoped.buffers };
      delete buffers[absorbedId];
      buffers[survivorId] = { ...absorbed, ...buffers[survivorId] };
      this.scoped = { ...this.scoped, buffers };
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
