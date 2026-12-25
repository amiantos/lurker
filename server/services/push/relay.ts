// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The admin's opt-in to push.lurker.chat (lurker-dev/RELAY_PLAN.md §5a). While
// off, the relay is not advertised and no relay endpoint is filed or sent to.

import db from '../../db/index.js';
import { pushRelayEnabled, setPushRelayEnabled } from '../../db/instanceSettings.js';
import { countWebPushWhere, deleteWebPushWhere } from '../../db/pushSubscriptions.js';

// relayOrigin.ts imports nothing, so the database layer can use it without a cycle.
import { RELAY_ORIGIN, isRelayEndpoint } from './relayOrigin.js';
export { RELAY_ORIGIN, isRelayEndpoint } from './relayOrigin.js';

export function relayAllows(endpoint: string): boolean {
  return !isRelayEndpoint(endpoint) || pushRelayEnabled();
}

export function advertisedRelay(): string | null {
  return pushRelayEnabled() ? RELAY_ORIGIN : null;
}

/** Excludes disabled rows. */
export function relayDeviceCount(): number {
  return countWebPushWhere(isRelayEndpoint);
}

/**
 * Off deletes every relay subscription, across all users, so the server stops
 * sending to the relay. Returns how many were deleted.
 */
export function setRelayEnabled(enabled: boolean): number {
  // One transaction: a failed delete must not leave the switch off with rows filed.
  return db.transaction(() => {
    setPushRelayEnabled(enabled);
    return enabled ? 0 : deleteWebPushWhere(isRelayEndpoint);
  })();
}
