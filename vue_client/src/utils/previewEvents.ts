// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useIgnoresStore } from '../stores/ignores.js';
import { isChannelTarget } from '../../../shared/channels.js';

export interface PrimableEvent {
  type?: string;
  text?: string | null;
  nick?: string;
  userhost?: string | null;
  networkId?: number | string | null;
  target?: string | null;
}

/**
 * The message bodies that can render an attachment. Only `message` and `action` mount one, and
 * ignores apply at render time, so both are filtered here to keep the server from fetching links
 * nobody will see.
 */
export function previewableEventTexts(
  events: unknown,
  fallbackNetworkId?: number | string | null,
  fallbackTarget?: string | null,
): (string | null | undefined)[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const ignores = useIgnoresStore();
  const out: (string | null | undefined)[] = [];
  for (const raw of events) {
    const e = raw as PrimableEvent | null;
    if (!e || (e.type !== 'message' && e.type !== 'action')) continue;
    if (!e.text) continue;
    // A frame carries its network and target once; a live event carries its own.
    const networkId = e.networkId ?? fallbackNetworkId;
    const target = e.target ?? fallbackTarget ?? '';
    if (networkId != null && target) {
      const verdict = ignores.evaluate(networkId, {
        nick: e.nick ?? '',
        userhost: e.userhost ?? null,
        target,
        text: e.text,
        type: e.type,
        // The same derivation as MessageList.
        isDm: !isChannelTarget(target) && !target.startsWith(':server:'),
      });
      if (verdict.hide) continue;
    }
    out.push(e.text);
  }
  return out;
}
