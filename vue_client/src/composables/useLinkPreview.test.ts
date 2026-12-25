// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  primePreviews,
  useLinkPreview,
  usePreviewsSettled,
  previewRevision,
  resetLinkPreviewCache,
} from './useLinkPreview.js';
import * as apiModule from '../api.js';
import { ref, watch } from 'vue';

const BOTH = { inlineMedia: true, linkPreviews: true };

let posted: string[][];
/** Swappable mid-test so the server can fail and then recover. */
let respond: (urls: string[]) => unknown;

const okFor = (urls: string[]) => ({
  previews: urls.map((url) => ({
    url,
    status: 'ok',
    kind: 'page',
    title: 'T',
    expiresAt: '2099-01-01T00:00:00Z',
  })),
});

/** A transient refusal (pool saturation, resolve deadline): not cached server-side, and
 *  stamped with a seconds-long TTL instead of the one-hour failure TTL. */
const transientFor = (urls: string[]) => ({
  previews: urls.map((url) => ({
    url,
    status: 'unavailable',
    kind: 'page',
    expiresAt: new Date(Date.now() + 15_000).toISOString(),
  })),
});

beforeEach(() => {
  resetLinkPreviewCache();
  posted = [];
  respond = okFor;
  vi.spyOn(apiModule, 'api').mockImplementation(async (_url, opts) => {
    const options = opts ?? {};
    const urls = (options.body as { urls: string[] }).urls;
    posted.push(urls);
    const answer = respond(urls);
    // The stub honours `signal` as `fetch` does; one that ignored it would leave a hung request
    // pending forever.
    if (!options.signal) return answer as never;
    return (await new Promise<unknown>((resolve, reject) => {
      const signal = options.signal!;
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      Promise.resolve(answer).then(resolve, reject);
    })) as never;
  });
});

afterEach(() => vi.restoreAllMocks());

/** Let the coalescing timer fire and the request settle. */
const settle = () => new Promise((r) => setTimeout(r, 60));

describe('rendering has no side effects', () => {
  it('reading a preview NEVER triggers a request', async () => {
    const entry = useLinkPreview('https://e.test/page');
    await settle();
    expect(posted).toEqual([]);
    expect(entry.value).toBeNull();
  });

  it('priming is what resolves, and a later read sees the result', async () => {
    primePreviews(['look at https://e.test/page'], BOTH);
    const entry = useLinkPreview('https://e.test/page');
    await settle();
    expect(posted).toEqual([['https://e.test/page']]);
    expect(entry.value?.title).toBe('T');
  });
});

describe('rendering never blocks priming', () => {
  it('a URL that was RENDERED before priming is still primed', async () => {
    // Reading inserts a cache entry, so a skip condition of `cache.has(url)` would block a
    // rendered URL from ever being primed.
    const url = 'https://e.test/rendered-first';
    useLinkPreview(url);
    await settle();
    expect(posted).toEqual([]);

    primePreviews([`look at ${url}`], BOTH);
    await settle();
    expect(posted).toEqual([[url]]);
  });
});

describe('primePreviews', () => {
  it('coalesces a whole batch into one request', async () => {
    primePreviews(['https://e.test/a', 'https://e.test/b', 'https://e.test/c'], BOTH);
    await settle();
    expect(posted.length).toBe(1);
    expect(posted[0]).toHaveLength(3);
  });

  it('asks about a repeated link once across the whole batch', async () => {
    primePreviews(['see https://e.test/x', 'also https://e.test/x'], BOTH);
    await settle();
    expect(posted).toEqual([['https://e.test/x']]);
  });

  it('does not re-ask for something already known', async () => {
    primePreviews(['https://e.test/x'], BOTH);
    await settle();
    posted = [];
    primePreviews(['https://e.test/x'], BOTH);
    await settle();
    expect(posted).toEqual([]);
  });

  it('does nothing at all when both settings are off', async () => {
    primePreviews(['https://e.test/a https://e.test/b.png'], {
      inlineMedia: false,
      linkPreviews: false,
    });
    await settle();
    expect(posted).toEqual([]);
  });

  it('splits a batch past the server cap across requests', async () => {
    primePreviews(
      Array.from({ length: 25 }, (_, i) => `https://e.test/${i}`),
      BOTH,
    );
    await settle();
    expect(posted.length).toBe(2);
    expect(posted[0]).toHaveLength(20);
    expect(posted[1]).toHaveLength(5);
  });

  it('tolerates null and empty bodies', async () => {
    primePreviews([null, undefined, ''], BOTH);
    await settle();
    expect(posted).toEqual([]);
  });
});

describe('re-asking after expiresAt', () => {
  // `dropIfExpired` runs only on message ingest, and a stored message is never ingested again,
  // so the re-ask needs its own timer. Fake timers: the shortest wait is the server's 15s TTL.
  beforeEach(() => {
    vi.useFakeTimers();
    // Pins the ±25% backoff jitter to its midpoint so deadlines are exact.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => vi.useRealTimers());

  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('re-asks a transient unavailable once its expiresAt has passed, and recovers', async () => {
    respond = transientFor;
    primePreviews(['https://e.test/t'], BOTH);
    await tick(60);
    expect(posted).toEqual([['https://e.test/t']]);

    const entry = useLinkPreview('https://e.test/t');
    expect(entry.value?.status).toBe('unavailable');

    // Before the 15s expiresAt.
    await tick(10_000);
    expect(posted).toHaveLength(1);

    respond = okFor;
    await tick(10_000);
    expect(posted).toHaveLength(2);
    expect(entry.value?.status).toBe('ok');
    expect(entry.value?.title).toBe('T');
  });

  it('never re-asks a resolved preview, even one with a short TTL', async () => {
    // The short TTL makes this exercise the exclusion of `ok` answers from the re-ask; with the
    // 7-day TTL it would pass regardless.
    respond = (urls) => ({
      previews: urls.map((url) => ({
        url,
        status: 'ok',
        kind: 'page',
        title: 'T',
        expiresAt: new Date(Date.now() + 15_000).toISOString(),
      })),
    });
    primePreviews(['https://e.test/ok'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);
    await tick(10 * 60_000);
    expect(posted).toHaveLength(1);
  });

  it('keeps a re-ask armed when the re-ask itself fails in transport', async () => {
    // `runReask` disarms a URL as it queues it and expects the answer to re-arm it; a transport
    // failure is not an answer.
    respond = transientFor;
    primePreviews(['https://e.test/blip'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);

    respond = () => {
      throw new Error('offline');
    };
    await tick(20_000);
    expect(posted).toHaveLength(2);

    respond = okFor;
    await tick(5 * 60_000);
    expect(posted).toHaveLength(3);
    expect(useLinkPreview('https://e.test/blip').value?.status).toBe('ok');
  });

  it('backs off rather than re-asking every 15s at the server-suggested rate', async () => {
    // The floor doubles per consecutive failure.
    respond = transientFor;
    primePreviews(['https://e.test/sat'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);

    await tick(16_000); // 1st re-ask, ~15s
    expect(posted).toHaveLength(2);
    await tick(16_000); // a flat rate would re-ask here; the floor is 30s
    expect(posted).toHaveLength(2);
    await tick(16_000);
    expect(posted).toHaveLength(3);
  });

  it('treats a one-hour verdict as an answer, not as something to come back for', async () => {
    // The server gives a real failure a 1h TTL and a transient refusal ~15s; only the latter is
    // re-asked.
    respond = (urls) => ({
      previews: urls.map((url) => ({
        url,
        status: 'unavailable',
        kind: 'page',
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      })),
    });
    primePreviews(['https://e.test/dead'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);
    await tick(3 * 60 * 60_000);
    expect(posted).toHaveLength(1);
  });

  it('jitters the re-ask so simultaneous losers do not return as one wave', async () => {
    // A fixed floor under `max(untilExpiry, floor)` would re-synchronise clients that the
    // server's jittered TTL had spread out.
    let n = 0;
    vi.spyOn(Math, 'random').mockImplementation(() => (n++ === 0 ? 0 : 1)); // 0.75x, then 1.25x
    respond = transientFor;
    primePreviews(['https://e.test/a https://e.test/b'], BOTH);
    await tick(60);
    expect(posted).toEqual([['https://e.test/a', 'https://e.test/b']]);

    // Re-asks land at 11.25s and 18.75s.
    await tick(12_000);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toEqual(['https://e.test/a']);
    await tick(8_000);
    expect(posted).toHaveLength(3);
    expect(posted[2]).toEqual(['https://e.test/b']);
  });

  it('recovers a row whose batch failed, without orphaning the ref it is watching', async () => {
    // Components capture the Ref object, not the URL; a fresh entry minted on the next ask would
    // take the answer while the mounted row stays blank.
    const held = useLinkPreview('https://e.test/held');
    respond = () => {
      throw new Error('offline');
    };
    primePreviews(['https://e.test/held'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);
    expect(held.value).toBeNull();

    respond = okFor;
    await tick(20_000);
    expect(posted).toHaveLength(2);
    expect(held.value?.status).toBe('ok');
    expect(useLinkPreview('https://e.test/held')).toBe(held);
  });

  it('re-asks a URL the server silently omitted from an otherwise-fine response', async () => {
    // Unless `flush` reconciles the answer against what it sent, an omitted URL has no error,
    // verdict or retry entry and stays in `asked`, so no recovery path re-asks it.
    respond = () => ({ previews: [] });
    primePreviews(['https://e.test/ghost'], BOTH);
    await tick(60);
    expect(posted).toHaveLength(1);

    respond = okFor;
    await tick(20_000);
    expect(posted).toHaveLength(2);
    expect(useLinkPreview('https://e.test/ghost').value?.status).toBe('ok');
  });
});

describe('cache eviction keeps ref identity (#694)', () => {
  const BOUND = 2000; // MAX_CACHE_ENTRIES

  /** Two steps: `evictIfNeeded` runs inside `primePreviews`, before that batch's answers arrive,
   *  so the prime that overflows the ceiling is never the one that reclaims. */
  async function floodPastCeiling(
    count: number,
    trigger = 'https://e.test/trigger',
  ): Promise<void> {
    const flood = Array.from({ length: count }, (_, i) => `https://e.test/flood-${i}`);
    primePreviews(
      flood.map((u) => `x ${u}`),
      BOTH,
    );
    await settle();
    primePreviews([trigger], BOTH);
    await settle();
  }

  it('refills the ref a mounted row is holding, rather than minting a fresh one', async () => {
    // The ref is captured once and every assertion goes through it: a fresh `useLinkPreview()`
    // read gets the new object and passes against the bug.
    const victim = 'https://e.test/victim';
    primePreviews([`see ${victim}`], BOTH);
    const held = useLinkPreview(victim);
    await settle();
    expect(held.value?.title).toBe('T');

    await floodPastCeiling(BOUND + 100);

    expect(useLinkPreview(victim)).toBe(held);
    // Eviction reclaims the value.
    expect(held.value).toBeNull();

    primePreviews([`see ${victim} again`], BOTH);
    await settle();
    expect(held.value?.title).toBe('T');
  });

  it('binds the ceiling as soon as the answers land, not on the next prime', async () => {
    // `heldValues` only grows in `flush`, so eviction has to run there too. No second prime here.
    const held: Array<ReturnType<typeof useLinkPreview>> = [];
    const urls = Array.from({ length: BOUND + 300 }, (_, i) => `https://e.test/single-${i}`);
    primePreviews(
      urls.map((u) => `x ${u}`),
      BOTH,
    );
    for (const u of urls) held.push(useLinkPreview(u));
    await settle();

    expect(held.filter((r) => r.value != null).length).toBeLessThanOrEqual(BOUND);
  });

  it('still bounds the number of resolved values', async () => {
    const held: Array<ReturnType<typeof useLinkPreview>> = [];
    const urls = Array.from({ length: BOUND + 200 }, (_, i) => `https://e.test/bounded-${i}`);
    primePreviews(
      urls.map((u) => `x ${u}`),
      BOTH,
    );
    for (const u of urls) held.push(useLinkPreview(u));
    await settle();

    primePreviews(['https://e.test/bounded-trigger'], BOTH);
    await settle();

    const stillHeld = held.filter((r) => r.value != null).length;
    expect(stillHeld).toBeLessThanOrEqual(BOUND);
    // Oldest-first.
    expect(held[0].value).toBeNull();
    expect(held.at(-1)!.value).not.toBeNull();
  });

  it('re-pins the anchor when eviction blanks a card', async () => {
    // Nulling a value changes a row's height. An arriving answer bumps `previewRevision` too, so
    // the trigger is a URL already in `asked`: nothing is queued and only eviction can move the
    // counter.
    const settled = 'https://e.test/already-answered';
    primePreviews([settled], BOTH);
    await settle();

    const quiet = previewRevision.value;
    primePreviews([settled], BOTH);
    await settle();
    expect(previewRevision.value).toBe(quiet);

    await floodPastCeiling(BOUND + 100, settled);
    expect(previewRevision.value).toBeGreaterThan(quiet);
  });
});

describe('is an answer still coming?', () => {
  // The `MessageAttachments` suite mocks `usePreviewsSettled`, so the real rule is exercised
  // only here.

  const urls = (...list: string[]) => ref(list);

  it('says NOT SETTLED while a primed URL is still in flight', async () => {
    let release: (() => void) | undefined;
    respond = (list) =>
      new Promise((resolve) => {
        release = () => resolve(okFor(list));
      });

    const settledRef = usePreviewsSettled(urls('https://e.test/slow'));
    primePreviews(['https://e.test/slow'], BOTH);
    await settle();
    expect(settledRef.value).toBe(false);

    release?.();
    await settle();
    expect(settledRef.value).toBe(true);
  });

  it('says SETTLED for a URL nobody ever primed', () => {
    // `useLinkPreview` returns a permanently-null ref for an unprimed URL, so a gate of "every
    // entry has a value" would never open.
    expect(usePreviewsSettled(urls('https://e.test/never-primed')).value).toBe(true);
  });

  it('says SETTLED when a transport failure puts a URL back in play, with no value to show', async () => {
    // `forgetForRetry` leaves a null value and a `retry` entry; counting that as pending would
    // hide the whole attachment block. The ref is null before and after, so only the
    // `pendingRevision` read makes the watched computed re-evaluate.
    respond = () => {
      throw new Error('502');
    };
    const settledRef = usePreviewsSettled(urls('https://e.test/broken'));

    // Subscribe after priming so the first value seen is `false`; subscribing before records
    // `true` and the final assertion passes vacuously.
    primePreviews(['https://e.test/broken'], BOTH);
    const seen: boolean[] = [];
    watch(settledRef, (v) => seen.push(v), { immediate: true });
    expect(seen).toEqual([false]);

    await settle();

    expect(useLinkPreview('https://e.test/broken').value).toBeNull();
    expect(seen.at(-1)).toBe(true);
  });

  it('says SETTLED for a failure awaiting a re-ask, rather than holding the message', async () => {
    // A transient refusal is an answer; its queued re-ask does not count as pending.
    respond = transientFor;
    const settledRef = usePreviewsSettled(urls('https://e.test/transient'));
    primePreviews(['https://e.test/transient'], BOTH);
    await settle();
    expect(useLinkPreview('https://e.test/transient').value?.status).toBe('unavailable');
    expect(settledRef.value).toBe(true);
  });
});

describe('the re-pin signal', () => {
  // MessageList watches `previewRevision` to re-anchor a scrolled-up reader. Every path that
  // takes a URL out of the pending set can open a reveal gate and grow a row.

  it('bumps for a batch that answers with no `ok` at all', async () => {
    // An `unavailable` can be the answer that completes a message's gate, so the bump cannot
    // depend on an `ok`.
    respond = transientFor;
    const before = previewRevision.value;
    primePreviews(['https://e.test/dead'], BOTH);
    await settle();
    expect(previewRevision.value).toBeGreaterThan(before);
  });

  it('bumps when the request fails and the gate falls open', async () => {
    respond = () => {
      throw new Error('502');
    };
    const before = previewRevision.value;
    primePreviews(['https://e.test/boom'], BOTH);
    await settle();
    expect(previewRevision.value).toBeGreaterThan(before);
  });

  it('does NOT bump when eviction only drops URLs that had already settled', async () => {
    // A saturated cache evicts one entry per new entry, so bumping on every eviction would re-pin
    // on every message. Entries created by reading never enter `asked`, so they are settled from
    // birth.
    for (let n = 0; n <= 2000; n++) useLinkPreview(`https://e.test/fill/${n}`);
    respond = okFor;
    const before = previewRevision.value;

    primePreviews(['https://e.test/evictor'], BOTH);

    expect(previewRevision.value).toBe(before);
  });

  it('does NOT bump merely for queueing work', async () => {
    // Priming only adds to the pending set, so it can close a gate but never open one.
    respond = okFor;
    primePreviews(['https://e.test/one'], BOTH);
    await settle();
    const before = previewRevision.value;
    primePreviews(['https://e.test/two'], BOTH);
    expect(previewRevision.value).toBe(before);
  });
});

describe('a re-ask that is in flight', () => {
  // `runReask` sets `retry` and queues a URL whose value is still null; `previewPending` has to
  // test `retry` before `queue`/`asked`, or the re-ask re-hides a visible block. Other tests
  // carry a value or run after `forgetForRetry` emptied `asked`, so only this one catches it.
  beforeEach(() => {
    vi.useFakeTimers();
    // Pins the jitter to its midpoint so the re-ask lands at exactly the 15s floor and the
    // assertion falls in the 24ms window before the flush drains `queue`.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => vi.useRealTimers());

  it('stays SETTLED while its re-ask is queued and in flight', async () => {
    respond = () => {
      throw new Error('502');
    };
    const settledRef = usePreviewsSettled(ref(['https://e.test/reasked']));
    primePreviews(['https://e.test/reasked'], BOTH);
    await vi.advanceTimersByTimeAsync(60);
    expect(settledRef.value).toBe(true);

    // Stop the clock after `runReask` re-queues and before the 24ms coalescing timer drains
    // `queue`: the only window with the URL in `retry` and `queue` with a null value.
    respond = () => new Promise(() => {});
    await vi.advanceTimersByTimeAsync(15_000);

    expect(settledRef.value).toBe(true);
  });
});

describe('a resolve that never answers', () => {
  // Without a timeout a hung POST never settles, and `flush` awaits its slices sequentially, so
  // it would strand every later slice too.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('gives up on a hung request and reports the URL settled', async () => {
    respond = () => new Promise(() => {});
    const settledRef = usePreviewsSettled(ref(['https://e.test/hung']));
    primePreviews(['https://e.test/hung'], BOTH);
    const seen: boolean[] = [];
    watch(settledRef, (v) => seen.push(v), { immediate: true });

    await tick(60);
    expect(seen.at(-1)).toBe(false);

    // Past RESOLVE_TIMEOUT_MS. The URL returns through `forgetForRetry`, which is what makes it
    // settled.
    await tick(46_000);

    expect(seen.at(-1)).toBe(true);
  });
});
