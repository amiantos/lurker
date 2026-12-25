// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Opens AccountLimitsModal when a held account hits an account restriction
// (shared/accountRestrictions.ts). The server permits a second connection to
// an allowed host, so hiding the add-network + is a nudge, not a gate.

import { computed, ref } from 'vue';
import { useAuthStore } from '../stores/auth.js';
import { useNetworksStore } from '../stores/networks.js';
import { foldHost } from '../../../shared/accountRestrictions.js';

const isOpen = ref(false);

// Run on sign-out (useSessionReset.ts) so an open modal is not shown to the
// next account.
export function resetAccountLimits(): void {
  isOpen.value = false;
}

export function useAccountLimits() {
  const auth = useAuthStore();
  const networks = useNetworksStore();

  // True when every allowed host already has a network. False with no list
  // or while a listed host is unused: the picker handles those.
  const addNetworkHeld = computed<boolean>(() => {
    const allowed = auth.allowedNetworkHosts;
    if (allowed === null || allowed.length === 0) return false;
    const have = new Set(networks.networks.map((n) => foldHost(n.host)));
    return allowed.every((h) => have.has(foldHost(h)));
  });

  function open(): void {
    isOpen.value = true;
  }
  function close(): void {
    isOpen.value = false;
  }
  return { isOpen, addNetworkHeld, open, close };
}
