// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Whether a hidden tab may play a notification sound: not while a sibling tab
// is visible, and only one of several hidden tabs.
//
// Web Locks rather than a BroadcastChannel roll call: a lock is released
// however its tab ends, so no sibling goes stale.

const VISIBLE_LOCK = 'lurker.tab-visible';
// Long enough for every sibling to have received the same frame.
const CLAIM_MS = 2000;

let wired = false;

function locks(): LockManager | null {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
}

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
 * False while a sibling tab is visible or another hidden tab claimed `key`
 * first. True without Web Locks (an insecure origin).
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

export function resetTabSiblingsForTests(): void {
  wired = false;
}
