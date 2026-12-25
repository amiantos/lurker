// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { socketSend, onSocketOpen } from './useSocket.js';
import { isAttended, onAttentionChange, startAttention } from './useAttention.js';

let wired = false;
let lastVisible: boolean | null = null;

// "Visible" on the wire means the page is showing and has had recent input
// (useAttention).
function currentVisible() {
  if (typeof document === 'undefined') return false;
  return isAttended();
}

function report() {
  const visible = currentVisible();
  if (visible === lastVisible) return;
  lastVisible = visible;
  socketSend({ type: 'presence', visible });
}

export function startPresenceReporter(): void {
  if (wired || typeof document === 'undefined') return;
  wired = true;
  startAttention();
  onAttentionChange(report);
  // The server forgets per-socket presence when a WS closes.
  onSocketOpen(() => {
    lastVisible = null;
    report();
  });
}

export function reportNow(): void {
  lastVisible = null;
  report();
}

export function resetPresence(): void {
  lastVisible = null;
}
