// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// First-run flow gate (#300). Module-scoped singleton; the shells render one
// <OnboardingFlow> off `isOpen`.

import { ref } from 'vue';
import { useSettingsStore } from '../stores/settings.js';
import type { SettingValue } from '../../../shared/settingsRegistry.js';
import { useNetworksStore } from '../stores/networks.js';
import { useAuthStore } from '../stores/auth.js';
import { useConfigStore } from '../stores/config.js';

export const ONBOARDING_SETTING = 'onboarding.completed';
// Set once the look question is answered or skipped; a flow offered again
// starts after it.
export const LOOK_ANSWERED_SETTING = 'onboarding.look_answered';

const isOpen = ref(false);

// Module state, not component state: the shells remount the flow on a
// Desktop<->Mobile swap, and it should come back at the step after.
const lookAnswered = ref(false);

// Latches evaluate()'s verdict. The shells remount on every viewport swap, and
// a flow dismissed with Esc must not reopen while its conditions still hold.
let decided = false;

// Module state is invisible to resetSession()'s $reset() sweep. Uncleared, a
// half-filled form (including a typed SASL password) would render into the
// next user's session.
export function resetOnboarding(): void {
  isOpen.value = false;
  lookAnswered.value = false;
  decided = false;
}

export function useOnboarding() {
  // Opens only when the user has no networks and `onboarding.completed` is unset.
  // An empty `networks` array means nothing before `networks.loaded`, and a user
  // who deletes their last network is not a first run. A failed load opens nothing.
  function evaluate(): void {
    if (decided) return;
    const settings = useSettingsStore();
    const networks = useNetworksStore();
    const config = useConfigStore();
    // Not a verdict: `decided` stays unset so a later call can reach one. `config`
    // is required because the SASL step keys off config.isNode, and the edition
    // reads 'standalone' until the fetch answers, hiding SASL on a hosted cell.
    if (!settings.loaded || !networks.loaded || !config.checked) return;
    if (settings.effective(ONBOARDING_SETTING) === true) {
      decided = true;
      return;
    }

    // A paused account is read-only, so the create ending the flow would 403. The
    // flag stays unset so the flow is offered once the account is live.
    if (useAuthStore().isPaused) return;

    decided = true;

    if (networks.networks.length > 0) {
      // An established user who predates the flag: backfill it.
      void complete();
      return;
    }
    isOpen.value = true;
  }

  // Esc and the modal's × close the flow for this session only; it is offered
  // again next login. Only complete() is permanent.
  function dismiss(): void {
    isOpen.value = false;
  }

  // Finishing and skipping both land here.
  async function complete(also: Record<string, SettingValue> = {}): Promise<void> {
    isOpen.value = false;
    const settings = useSettingsStore();
    const alone = Object.keys(also).length === 0;
    if (alone && settings.effective(ONBOARDING_SETTING) === true) return;
    try {
      // One write either way: two would each answer with the whole settings
      // map, and the later answer would drop what the other wrote.
      if (alone) await settings.setValue(ONBOARDING_SETTING, true);
      else await settings.patchMany({ ...also, [ONBOARDING_SETTING]: true });
    } catch {
      // Non-critical: the next boot offers the flow again.
    }
  }

  return { isOpen, lookAnswered, evaluate, dismiss, complete };
}
