// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

// The link to the lurker service as the UI words it: connected, connecting for
// the first time, or reconnecting after having been connected. Fed the
// `connected` ref by the caller rather than importing it, so a component that
// shows the phase can be mounted in a test without the socket module.
export type ConnectionPhase = 'connected' | 'connecting' | 'reconnecting';

// Module scope, not per view: a view mounted (or remounted) during an outage
// must still know a connection existed before it, or it would say
// "Connecting…" for what is a reconnect.
const everConnected = ref(false);

export function useConnectionPhase(connected: Ref<boolean>): ComputedRef<ConnectionPhase> {
  watch(
    connected,
    (up) => {
      if (up) everConnected.value = true;
    },
    { immediate: true },
  );
  return computed(() => {
    if (connected.value) return 'connected';
    return everConnected.value ? 'reconnecting' : 'connecting';
  });
}

// Test hook: forget that a connection ever existed.
export function resetConnectionPhase(): void {
  everConnected.value = false;
}
