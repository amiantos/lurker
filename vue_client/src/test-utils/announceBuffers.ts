// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { useBuffersStore, type Buffer } from '../stores/buffers.js';

// Actions that ask for a buffer or end one. A test of these wants to see what
// the client does with a buffer the server has not announced.
const NOT_A_TOUCH = new Set([
  'ensure',
  'activate',
  'activateWhenHere',
  'openBuffer',
  'openDm',
  'claimPendingOpen',
  'requestJoin',
  'confirmPendingJoin',
  'cancelPendingJoin',
  'joinOrActivate',
  'joinOrToast',
  'setTyping',
  'drop',
  'dropBuffer',
  'rename',
]);

let nextId = 700_000;

/** The buffer of this name, announced under a fresh id if the test has not
 *  announced it yet. */
export function announced(networkId: number | string, target: string): Buffer {
  const store = useBuffersStore();
  return store.findByTarget(networkId, target) ?? store.ensure(networkId, target, nextId++)!;
}

/**
 * Stands in for the server in a store test. The client holds a buffer only
 * once a frame has named it by id (CLIENT_PROTOCOL §5.2), so a test that feeds
 * the store by name needs that frame first. With this on, the first action to
 * name a buffer is preceded by its announcement under a fresh id. Pass another
 * store to watch its actions instead (one keyed by buffer, such as drafts).
 *
 * Not for a test of how a buffer comes to exist: announce those by hand with
 * `ensure(networkId, target, id)`, after calling the function this returns.
 */
export function announceBuffersOnTouch(
  watched: {
    $onAction(cb: (ctx: { name: string; args: unknown[] }) => void): () => void;
  } = useBuffersStore(),
): () => void {
  return watched.$onAction(({ name, args }) => {
    if (NOT_A_TOUCH.has(name)) return;
    const [first, second] = args;
    const named =
      typeof second === 'string'
        ? { networkId: first, target: second }
        : first && typeof first === 'object'
          ? (first as { networkId?: unknown; target?: unknown })
          : null;
    if (!named || typeof named.target !== 'string' || named.networkId == null) return;
    if (typeof named.networkId !== 'number' && typeof named.networkId !== 'string') return;
    // A call that carries the buffer's id announces it itself.
    if (args.some((a) => a && typeof a === 'object' && typeof (a as any).bufferId === 'number')) {
      return;
    }
    announced(named.networkId, named.target);
  });
}
