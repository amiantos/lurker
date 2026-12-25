// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupTestDb } from '../test-utils/testApp.js';
import type { PreviewRecord } from './linkPreviews.js';

const ctx = setupTestDb('db-link-previews');

let mod: typeof import('./linkPreviews.js');
let db: typeof import('./index.js').default;

beforeAll(async () => {
  mod = await import('./linkPreviews.js');
  db = (await import('./index.js')).default;
});

afterAll(() => ctx.cleanup());

function record(url: string, over: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    url,
    status: 'ok',
    kind: 'page',
    title: 'A Title',
    description: null,
    siteName: null,
    author: null,
    imageUrl: null,
    imageWidth: null,
    imageHeight: null,
    embedUrl: null,
    mime: null,
    posterKey: null,
    expiresAt: new Date(Date.now() + mod.OK_TTL_MS).toISOString(),
    ...over,
  };
}

describe('expiry', () => {
  it('ranks a same-day timestamp correctly, where the old form did not', () => {
    // `expires_at` is ISO-8601 (`…T10:59:00.000Z`), `datetime('now')` yields `… 11:00:00`, and
    // SQLite compares TEXT bytewise, 'T' after ' ': a lapsed row reads as live until midnight UTC.
    // Fixed literals, no clock: the test below only catches it when both share a UTC date.
    const lapsed = '2026-07-30T10:59:00.000Z';
    // Built from the module's own expression with a fixed instant in place of `'now'`; a
    // strftime spelled out here would stay green when the shipped line changes.
    const at = (instant: string): string => {
      const expr = mod.NOW_ISO.replace("'now'", `'${instant}'`);
      expect(expr).not.toBe(mod.NOW_ISO); // the substitution has to have happened
      return expr;
    };
    const row = db
      .prepare(
        `SELECT (? > ${at('2026-07-30 11:00:00')}) AS shipped,
                (? > datetime('2026-07-30 11:00:00')) AS old`,
      )
      .get(lapsed, lapsed) as { shipped: number; old: number };

    expect(row.shipped).toBe(0);
    expect(row.old).toBe(1); // the bug: a lapsed expiry reads as live
  });

  it('treats a lapsed row as absent even when it lapsed today', async () => {
    const url = 'https://e.test/lapsed';
    mod.putPreview(record(url, { expiresAt: new Date(Date.now() - 60_000).toISOString() }));
    expect(mod.getCachedPreview(url)).toBeNull();

    const live = 'https://e.test/live';
    mod.putPreview(record(live, { expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    expect(mod.getCachedPreview(live)?.title).toBe('A Title');
  });

  it('sweeps only what has lapsed', () => {
    const stale = 'https://e.test/sweep-me';
    mod.putPreview(record(stale, { expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const fresh = 'https://e.test/keep-me';
    mod.putPreview(record(fresh));

    expect(mod.sweepExpiredPreviews()).toBeGreaterThanOrEqual(1);
    expect(mod.getCachedPreview(stale)).toBeNull();
    expect(mod.getCachedPreview(fresh)?.title).toBe('A Title');
  });

  it('can use the expiry index rather than scanning the table', () => {
    // `datetime(expires_at) <= datetime('now')` is correct but not sargable: the index goes
    // unused and the synchronous boot and hourly sweep full-scans. Planned from the module's
    // exported SQL; a pasted copy stays green when the shipped statement regresses.
    const planOf = (sql: string): string =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((r) => r.detail)
        .join(' ');

    const sweep = planOf(mod.SWEEP_SQL);
    expect(sweep).toContain('idx_link_previews_expires');
    expect(sweep).not.toContain('SCAN link_previews');

    // The wrapped form scans, so the assertion above is not just the planner's default.
    const wrapped = planOf(
      `DELETE FROM link_previews WHERE datetime(expires_at) <= datetime('now')`,
    );
    expect(wrapped).toContain('SCAN link_previews');
  });
});

describe('the cache key', () => {
  const urlHash = (url: string): string => mod.urlHash(url);

  it('collapses every form of one URL that normalizeUrl collapses', () => {
    // A raw-string key with only a fragment strip leaves all but the fragment forms as
    // separate rows: repeat scrapes, and a cache bypass by varying the host's case.
    const canonical = urlHash('https://e.test/a');
    expect(urlHash('https://E.TEST/a')).toBe(canonical);
    expect(urlHash('https://e.test:443/a')).toBe(canonical);
    expect(urlHash('https://e.test/b/../a')).toBe(canonical);
    expect(urlHash('https://e.test/a#intro')).toBe(canonical);
    expect(urlHash('https://e.test/a#appendix')).toBe(canonical);
  });

  it('keeps genuinely different URLs apart', () => {
    const a = urlHash('https://e.test/a');
    expect(urlHash('https://e.test/A')).not.toBe(a); // paths are case-sensitive
    expect(urlHash('http://e.test/a')).not.toBe(a); // scheme is part of the identity
    expect(urlHash('https://e.test/a?q=1')).not.toBe(a);
  });

  it('collapses fragments for a URL the fetcher refuses, too', () => {
    // `normalizeUrl` refuses a private literal or a bad scheme; falling back to the raw string
    // would make `#a` and `#b` of one blocked address two rows with two negative TTLs.
    const blocked = urlHash('http://10.0.0.1/x');
    expect(urlHash('http://10.0.0.1/x#a')).toBe(blocked);
    expect(urlHash('http://10.0.0.1/x#b')).toBe(blocked);
    expect(urlHash('http://10.0.0.2/x')).not.toBe(blocked);
  });

  it('keys something that is not a URL at all without throwing', () => {
    const junk = urlHash('not a url');
    expect(junk).toMatch(/^[0-9a-f]{64}$/);
    expect(urlHash('not a url#anchor')).toBe(junk);
  });
});
