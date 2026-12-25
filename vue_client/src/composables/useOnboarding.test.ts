// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useOnboarding, resetOnboarding, ONBOARDING_SETTING } from './useOnboarding.js';
import { useSettingsStore } from '../stores/settings.js';
import { useNetworksStore } from '../stores/networks.js';
import { useAuthStore } from '../stores/auth.js';
import { useConfigStore } from '../stores/config.js';
import type { Network } from '../stores/networks.js';

function setup(opts: {
  settingsLoaded?: boolean;
  networksLoaded?: boolean;
  configChecked?: boolean;
  networks?: number;
  completed?: boolean;
  paused?: boolean;
}) {
  const settings = useSettingsStore();
  const networks = useNetworksStore();
  const auth = useAuthStore();
  const config = useConfigStore();

  config.checked = opts.configChecked ?? true;
  settings.loaded = opts.settingsLoaded ?? true;
  if (opts.completed) settings.values[ONBOARDING_SETTING] = true;
  networks.loaded = opts.networksLoaded ?? true;
  networks.networks = Array.from(
    { length: opts.networks ?? 0 },
    (_, i) => ({ id: i + 1 }) as Network,
  );
  auth.user = { id: 1, username: 'alice', role: 'user', is_paused: opts.paused ?? false };

  const setValue = vi.spyOn(settings, 'setValue').mockResolvedValue(undefined);
  return { onboarding: useOnboarding(), setValue };
}

beforeEach(() => {
  setActivePinia(createPinia());
  // isOpen and the `decided` latch are module-scoped and survive between tests.
  resetOnboarding();
});

describe('useOnboarding.evaluate', () => {
  it('opens for a brand-new account: loaded, no networks, flag unset', () => {
    const { onboarding } = setup({});
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(true);
  });

  // An empty `networks` array also means "not fetched yet"; keying off length
  // alone would flash the welcome screen at every established user on boot.
  it('does not open while the networks fetch is still in flight', () => {
    const { onboarding } = setup({ networksLoaded: false });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
  });

  it('does not open while settings are still in flight', () => {
    const { onboarding } = setup({ settingsLoaded: false });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
  });

  // The config store defaults to 'standalone'; opening before it has answered
  // would hide the SASL fields on a hosted cell, whose datacenter IP some
  // networks refuse unauthenticated.
  it('does not open before the edition is known', () => {
    const { onboarding } = setup({ configChecked: false });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
  });

  it('does not open once the flow has been completed or skipped', () => {
    const { onboarding } = setup({ completed: true });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
  });

  it('latches on the completed verdict so a viewport swap re-check is a no-op', () => {
    const { onboarding } = setup({ completed: true });
    onboarding.evaluate();

    // With the flag wiped, only the latch keeps the flow closed.
    useSettingsStore().values = {};
    onboarding.evaluate();

    expect(onboarding.isOpen.value).toBe(false);
  });

  // A paused account is read-only server-side; the create ending the flow would 403.
  it('does not open for a paused account, and does not burn the flag', () => {
    const { onboarding, setValue } = setup({ paused: true });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
    expect(setValue).not.toHaveBeenCalled();
  });

  // An established user predates the flag, so it reads as unset; without the
  // backfill, deleting their last network would open the welcome flow.
  it('backfills the flag for an existing user instead of opening', () => {
    const { onboarding, setValue } = setup({ networks: 3 });
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(false);
    expect(setValue).toHaveBeenCalledWith(ONBOARDING_SETTING, true);
  });
});

describe('useOnboarding.dismiss', () => {
  // Esc and the modal's × land here and persist nothing, unlike "Skip setup".
  it('closes without persisting the flag, so the flow returns next login', () => {
    const { onboarding, setValue } = setup({});
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(true);

    onboarding.dismiss();

    expect(onboarding.isOpen.value).toBe(false);
    expect(setValue).not.toHaveBeenCalled();
  });

  // The shells remount useChatBootstrap on every Desktop<->Mobile viewport swap,
  // which re-runs evaluate().
  it('stays closed when a viewport swap re-runs evaluate', () => {
    const { onboarding } = setup({});
    onboarding.evaluate();
    onboarding.dismiss();

    onboarding.evaluate();

    expect(onboarding.isOpen.value).toBe(false);
  });
});

describe('useOnboarding.complete', () => {
  it('closes the flow and persists the flag', async () => {
    const { onboarding, setValue } = setup({});
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(true);

    await onboarding.complete();

    expect(onboarding.isOpen.value).toBe(false);
    expect(setValue).toHaveBeenCalledWith(ONBOARDING_SETTING, true);
  });

  it('still closes when the flag write fails', async () => {
    const { onboarding, setValue } = setup({});
    setValue.mockRejectedValueOnce(new Error('offline'));
    onboarding.evaluate();

    await expect(onboarding.complete()).resolves.toBeUndefined();

    expect(onboarding.isOpen.value).toBe(false);
  });
});

describe('resetOnboarding', () => {
  // isOpen and `decided` are module state, which resetSession()'s $reset() sweep
  // over the Pinia stores does not reach.
  it('clears an open flow so it cannot survive a logout into the next session', () => {
    const { onboarding } = setup({});
    onboarding.evaluate();
    expect(onboarding.isOpen.value).toBe(true);

    resetOnboarding();

    expect(onboarding.isOpen.value).toBe(false);
  });

  it('clears the decided latch so the next user gets their own first run', () => {
    const { onboarding } = setup({});
    onboarding.evaluate();
    onboarding.dismiss();

    resetOnboarding();
    setActivePinia(createPinia());
    const next = setup({});

    next.onboarding.evaluate();

    expect(next.onboarding.isOpen.value).toBe(true);
  });
});
