// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-peer rate limiter for traffic a peer can make the server answer: inbound
// CTCP and FiSH key exchanges.

const OUTGOING_GAP_MS = 30_000;
const INCOMING_WINDOW_MS = 60_000;
const INCOMING_MAX_PER_WINDOW = 3;
const INCOMING_BACKOFF_MS = 5 * 60_000;

interface IncomingBucket {
  /** Epoch ms, within the sliding window. */
  recent: number[];
  /** Epoch ms the backoff ends, or null when not in backoff. */
  backoffUntil: number | null;
}

export class RateLimiter {
  private lastSent = new Map<string, number>();
  private incoming = new Map<string, IncomingBucket>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  // `maxKeys` caps each map so a peer churning nicks cannot allocate unbounded
  // buckets. Eviction drops the oldest insertion.
  constructor(now: () => number = Date.now, maxKeys = 50_000) {
    this.now = now;
    this.maxKeys = maxKeys;
  }

  private cap(map: Map<string, unknown>): void {
    while (map.size > this.maxKeys) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /** Whether allowOutgoing would say yes now, without recording anything. */
  canSendOutgoing(key: string): boolean {
    const ts = this.lastSent.get(key);
    return ts === undefined || this.now() - ts >= OUTGOING_GAP_MS;
  }

  /** Records the attempt when it is allowed. */
  allowOutgoing(key: string): boolean {
    const now = this.now();
    const ts = this.lastSent.get(key);
    if (ts !== undefined && now - ts < OUTGOING_GAP_MS) return false;
    this.lastSent.set(key, now);
    this.cap(this.lastSent);
    return true;
  }

  allowIncoming(key: string): boolean {
    const now = this.now();
    let bucket = this.incoming.get(key);
    if (!bucket) {
      bucket = { recent: [], backoffUntil: null };
      this.incoming.set(key, bucket);
      this.cap(this.incoming);
    }
    if (bucket.backoffUntil !== null) {
      if (now < bucket.backoffUntil) return false;
      bucket.backoffUntil = null;
      bucket.recent = [];
    }
    bucket.recent = bucket.recent.filter((t) => now - t <= INCOMING_WINDOW_MS);
    if (bucket.recent.length >= INCOMING_MAX_PER_WINDOW) {
      bucket.backoffUntil = now + INCOMING_BACKOFF_MS;
      return false;
    }
    bucket.recent.push(now);
    return true;
  }
}
