// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Fetches a channel's ban, exception, invite-exception or quiet list (#727).
// The query goes through the reply router with a ModeListCollector as its
// asker, so its replies render nowhere and reach no bouncer client.
//
// Numerics: 367/368 bans, 348/349 exceptions, 346/347 invite-exceptions,
// 728/729 quiets. Setter and timestamp are optional; 728 puts the mode letter
// before the mask. A non-op asking for +e or +I gets 482 instead of a list.
//
// The router gives a channel error to the oldest query that could take it and
// doesn't track MODE changes, so a 482 for a `MODE #c +b mask` sent just before
// this query reads as this list's refusal. The modal patches an open list from
// live MODE instead of refetching after a change.

import type { ReplyClient } from './replyRouter.js';
import { unixSecondsToIso } from '../../utils/unixTime.js';

export interface ModeListEntry {
  mask: string;
  /** Who set it, as the server gives it: a nick or a full `nick!user@host`. */
  setBy: string | null;
  /** ISO time, or null when the server didn't say. */
  setAt: string | null;
}

export type ModeListResult =
  | { ok: true; entries: ModeListEntry[] }
  | {
      ok: false;
      // 'refused': an error numeric (482, 403, …). 'no-reply': the router timed
      // out or the socket closed. The others are decided before anything is sent.
      error:
        | 'refused'
        | 'no-reply'
        | 'not-connected'
        | 'not-a-channel'
        | 'not-a-list-mode'
        | 'unsupported-list-mode';
      numeric?: string;
      text?: string;
    };

export class ModeListCollector implements ReplyClient {
  private readonly entries: ModeListEntry[] = [];
  private readonly seen = new Set<string>();
  private done = false;

  constructor(
    private readonly numerics: { item: string; end: string },
    private readonly finish: (result: ModeListResult) => void,
  ) {}

  onReply(command: string, params: readonly string[]): void {
    if (this.done) return;
    if (command === this.numerics.item) {
      const at = command === '728' ? 3 : 2;
      const mask = params[at];
      if (!mask) return;
      // Some servers send a non-op the same scrubbed mask twice (irssi
      // mode-lists.c). Masks match case-insensitively.
      const key = mask.toLowerCase();
      if (this.seen.has(key)) return;
      this.seen.add(key);
      this.entries.push({
        mask,
        setBy: params[at + 1] || null,
        setAt: unixSecondsToIso(params[at + 2]),
      });
      return;
    }
    if (command === this.numerics.end) {
      this.settle({ ok: true, entries: this.entries });
      return;
    }
    // Any other line is an error that ended the query. A server may still send
    // the end numeric after it; `done` drops that.
    this.settle({ ok: false, error: 'refused', numeric: command, text: params.at(-1) });
  }

  // Only a client's `MODE #chan` is answered from cache.
  replyFromCache(): void {}

  replyAborted(): void {
    this.settle({ ok: false, error: 'no-reply' });
  }

  private settle(result: ModeListResult): void {
    if (this.done) return;
    this.done = true;
    this.finish(result);
  }
}
