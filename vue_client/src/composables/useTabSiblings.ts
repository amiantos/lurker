// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What this browser's other Lurker tabs are doing, for the one decision that
// needs it: a hidden tab about to play a notification sound. Every tab
// gets the same event, so a hidden tab must stay quiet while a sibling is
// in front (that one alerts, or is showing the line), and of several hidden
// tabs only one may sound.
//
// Web Locks, not a BroadcastChannel roll call: a lock goes with its tab
// however the tab ends, so there is no stale sibling to time out.

const VISIBLE_LOCK = 'lurker.tab-visible';
// How long a hidden tab holds its claim on one event. Long enough for every
// sibling to have received the same frame.
const CLAIM_MS = 2000;

let wired = false;

function locks(): LockManager | null {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
}

/** Hold the visible-tab lock for as long as this tab is visible. Idempotent. */
export function startVisibleTabLock(): void {
  const manager = locks();
  if (wired || !manager || typeof document === 'undefined') return;
  wired = true;
  let release: (() => void) | null = null;
  const sync = () => {
    if (!document.hidden && !release) {
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      manager.request(VISIBLE_LOCK, { mode: 'shared' }, () => held).catch(() => {});
    } else if (document.hidden && release) {
      release();
      release = null;
    }
  };
  document.addEventListener('visibilitychange', sync);
  sync();
}

/**
 * May this hidden tab sound for the event `key` names? No while a sibling tab
 * is visible, and no when another hidden tab claimed the event first. A
 * browser without Web Locks (an insecure origin) cannot tell, and plays.
 */
export async function claimHiddenSound(key: string): Promise<boolean> {
  const manager = locks();
  if (!manager) return true;
  try {
    const { held } = await manager.query();
    if (held?.some((lock) => lock.name === VISIBLE_LOCK)) return false;
    return await new Promise<boolean>((resolve, reject) => {
      manager
        .request(`lurker.sound:${key}`, { ifAvailable: true }, async (lock) => {
          resolve(!!lock);
          if (lock) await new Promise((done) => setTimeout(done, CLAIM_MS));
        })
        .catch(reject);
    });
  } catch {
    return true;
  }
}

/** Tests only. */
export function resetTabSiblingsForTests(): void {
  wired = false;
}
