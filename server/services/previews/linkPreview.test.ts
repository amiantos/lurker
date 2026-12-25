// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The resolver's cell-side half, against a decoder stub. Origin-facing behaviour
// (scrape, charsets, dimensions) is tested in the lurker-previews repo.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb } from '../../test-utils/testApp.js';
import { startStubDecoder, type StubDecoder } from '../../test-utils/stubDecoder.js';
import { verifyPosterToken } from '../media/mediaProxyToken.js';
import type { PreviewRecord } from '../../db/linkPreviews.js';

const ctx = setupTestDb('link-preview-service');

let resolvePreview: typeof import('./linkPreview.js').resolvePreview;
let toDescriptor: typeof import('./linkPreview.js').toDescriptor;
let getCachedPreview: typeof import('../../db/linkPreviews.js').getCachedPreview;
let putPreview: typeof import('../../db/linkPreviews.js').putPreview;
let OK_TTL_MS: number;
let FAIL_TTL_MS: number;
let stub: StubDecoder;

beforeAll(async () => {
  // startStubDecoder sets LURKER_PREVIEWS_URL, which is the feature gate.
  stub = await startStubDecoder();
  ({ getCachedPreview, putPreview, OK_TTL_MS, FAIL_TTL_MS } =
    await import('../../db/linkPreviews.js'));
  ({ resolvePreview, toDescriptor } = await import('./linkPreview.js'));
});

afterAll(async () => {
  await stub.close();
  ctx.cleanup();
});

beforeEach(() => {
  stub.onResolve = () => ({ status: 'dead' });
  stub.resolveAsks.length = 0;
});

function record(over: Partial<PreviewRecord> = {}): PreviewRecord {
  return {
    url: 'https://example.com/a',
    status: 'ok',
    kind: 'page',
    title: 'A Title',
    description: 'A description',
    siteName: 'Example',
    author: null,
    imageUrl: null,
    imageWidth: null,
    imageHeight: null,
    embedUrl: null,
    mime: null,
    posterKey: null,
    expiresAt: new Date(Date.now() + OK_TTL_MS).toISOString(),
    ...over,
  };
}

const A_POSTER_KEY = 'c'.repeat(64);

describe('toDescriptor', () => {
  it('proxies a page thumbnail and never leaks the origin URL', () => {
    const d = toDescriptor(record({ imageUrl: 'https://cdn.example.com/t.png', imageWidth: 800 }));
    expect(d.thumb).toMatch(/^\/api\/link-preview\/media\//);
    expect(d.src).toBeUndefined();
    expect(d.thumbWidth).toBe(800);
    expect(JSON.stringify(d)).not.toContain('cdn.example.com');
  });

  it('puts a direct IMAGE in src, because the bytes ARE the content', () => {
    const d = toDescriptor(record({ kind: 'image', imageUrl: 'https://cdn.example.com/a.png' }));
    expect(d.src).toMatch(/^\/api\/link-preview\/media\//);
    expect(d.thumb).toBeUndefined();
  });

  // Both fields: demoting video to `thumb` would still relay the clip.
  it('gives video and audio NO byte url at all, in either slot', () => {
    for (const kind of ['video', 'audio'] as const) {
      const d = toDescriptor(record({ kind, imageUrl: 'https://cdn.example.com/a.mp4' }));
      expect(d.src).toBeUndefined();
      expect(d.thumb).toBeUndefined();
      expect(d.url).toBe('https://example.com/a');
      expect(d.kind).toBe(kind);
    }
  });

  // mintProxyToken is an HMAC of the URL, so a leaked proxy path is a token that still resolves.
  it('leaks no proxy path anywhere in a video descriptor', () => {
    const d = toDescriptor(record({ kind: 'video', imageUrl: 'https://cdn.example.com/a.mp4' }));
    expect(JSON.stringify(d)).not.toContain('/api/link-preview/media/');
  });

  it('mints a POSTER thumb for a video that has one stored', () => {
    // A stored poster is served from its own route; it has no origin URL to proxy.
    const d = toDescriptor(
      record({
        kind: 'video',
        imageUrl: 'https://cdn.example.com/a.mp4',
        posterKey: A_POSTER_KEY,
        imageWidth: 640,
        imageHeight: 360,
      }),
    );
    // A signed token, not the bare key: the key is an unsalted hash a client can compute.
    expect(d.thumb).toMatch(/^\/api\/link-preview\/poster\/.+\..+$/);
    const token = d.thumb!.slice('/api/link-preview/poster/'.length);
    expect(verifyPosterToken(token)).toBe(A_POSTER_KEY);
    expect(JSON.stringify(d)).not.toContain(A_POSTER_KEY);
    // For these rows the stored dimensions describe the poster.
    expect(d.thumbWidth).toBe(640);
    expect(d.thumbHeight).toBe(360);
    expect(d.src).toBeUndefined();
    expect(JSON.stringify(d)).not.toContain('/api/link-preview/media/');
    expect(JSON.stringify(d)).not.toContain('cdn.example.com');
  });

  it('refuses to mint a poster path from a key that is not a key', () => {
    // The row is untrusted data: vetted on the way out, failing closed to a posterless card.
    for (const bad of ['../../../etc/passwd', 'C'.repeat(64), 'abc', `${A_POSTER_KEY}x`]) {
      const d = toDescriptor(record({ kind: 'video', posterKey: bad }));
      expect(d.thumb).toBeUndefined();
    }
  });

  it('withholds thumb dimensions when there is no thumb to describe', () => {
    // Dimensions without a thumb make a client reserve a box for nothing.
    const d = toDescriptor(record({ imageUrl: null, imageWidth: 1200, imageHeight: 630 }));
    expect(d.thumb).toBeUndefined();
    expect(d.thumbWidth).toBeUndefined();
    expect(d.thumbHeight).toBeUndefined();
  });

  it('carries nothing but the verdict when a preview is unavailable', () => {
    const d = toDescriptor(record({ status: 'unavailable', imageUrl: 'https://cdn.test/x.png' }));
    expect(d.status).toBe('unavailable');
    expect(d.title).toBeUndefined();
    expect(d.thumb).toBeUndefined();
    expect(d.src).toBeUndefined();
  });

  it('ships an embedUrl only for an origin we are willing to frame', () => {
    // Checked against the allowlist, not a prefix: `startsWith` would pass
    // `player.vimeo.com.evil.test`, and the client puts this field in an <iframe>.
    const ok = toDescriptor(
      record({ kind: 'video-embed', embedUrl: 'https://www.youtube-nocookie.com/embed/abc' }),
    );
    expect(ok.embedUrl).toBe('https://www.youtube-nocookie.com/embed/abc');

    for (const bad of [
      'https://player.vimeo.com.evil.test/video/1',
      'https://www.youtube.com/embed/abc',
      'javascript:alert(1)',
      'not a url',
    ]) {
      const d = toDescriptor(record({ kind: 'video-embed', embedUrl: bad }));
      expect(d.embedUrl).toBeUndefined();
      // The kind downgrades too: a video embed with no URL is a play button wired to nothing.
      expect(`${bad} → ${d.kind}`).toBe(`${bad} → page`);
    }
  });
});

describe('resolvePreview: verdicts become records with lifetimes', () => {
  it('turns an `ok` into a record with the seven-day TTL and the fields as sent', async () => {
    stub.onResolve = () => ({
      status: 'ok',
      meta: {
        kind: 'page',
        title: 'A Headline',
        description: 'About a thing.',
        siteName: 'News',
        imageUrl: 'https://news.example/card.png',
        imageWidth: 1200,
        imageHeight: 630,
      },
    });
    const url = 'https://news.example/article';
    const rec = await resolvePreview(url);
    expect(rec.status).toBe('ok');
    expect(rec.title).toBe('A Headline');
    expect(rec.imageWidth).toBe(1200);
    expect(rec.url).toBe(url);
    const ttl = new Date(rec.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(FAIL_TTL_MS);
    expect(ttl).toBeLessThanOrEqual(OK_TTL_MS);
    expect(getCachedPreview(url)?.title).toBe('A Headline');
  });

  it('gives a contentless embed the FAILURE ttl, not the seven-day one', async () => {
    // A record with only an embedUrl means the provider call for title and image failed;
    // the seven-day TTL would bank that failure for a week.
    stub.onResolve = () => ({
      status: 'ok',
      meta: { kind: 'video-embed', embedUrl: 'https://www.youtube-nocookie.com/embed/abc' },
    });
    const thin = await resolvePreview('https://www.youtube.example/watch?v=abc');
    expect(thin.status).toBe('ok');
    const thinTtl = new Date(thin.expiresAt).getTime() - Date.now();
    expect(thinTtl).toBeLessThanOrEqual(FAIL_TTL_MS);

    stub.onResolve = () => ({
      status: 'ok',
      meta: {
        kind: 'video-embed',
        title: 'A Real Video',
        embedUrl: 'https://www.youtube-nocookie.com/embed/abc',
      },
    });
    const full = await resolvePreview('https://www.youtube.example/watch?v=full');
    const fullTtl = new Date(full.expiresAt).getTime() - Date.now();
    expect(fullTtl).toBeGreaterThan(FAIL_TTL_MS);
    expect(fullTtl).toBeLessThanOrEqual(OK_TTL_MS);
  });

  it('caches `none` and `dead` as the stable verdicts they are', async () => {
    stub.onResolve = () => ({ status: 'none' });
    const none = await resolvePreview('https://blank.example/');
    expect(none.status).toBe('unavailable');
    expect(getCachedPreview('https://blank.example/')?.status).toBe('unavailable');

    stub.onResolve = () => ({ status: 'dead' });
    const dead = await resolvePreview('https://dead.example/');
    expect(dead.status).toBe('unavailable');
    expect(getCachedPreview('https://dead.example/')?.status).toBe('unavailable');
  });

  it('caches a refusal, so old scrollback stops re-asking', async () => {
    stub.onResolve = () => ({ status: 'refused', reason: 'resolves only to internal addresses' });
    const url = 'http://10.6.6.6/blocked';
    expect((await resolvePreview(url)).status).toBe('unavailable');
    const cached = getCachedPreview(url);
    expect(cached?.status).toBe('unavailable');
    // Echoed as asked, which is how the client looks it up.
    expect(cached?.url).toBe(url);
  });

  it('never caches a backoff, and honours the origin’s own Retry-After', async () => {
    // A backoff cached as a verdict leaves the preview permanently blank.
    stub.onResolve = () => ({ status: 'backoff', retryAfterS: 120 });
    const url = 'https://busy.example/';
    const rec = await resolvePreview(url);
    expect(rec.status).toBe('unavailable');
    expect(getCachedPreview(url)).toBeNull();
    const ttl = new Date(rec.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120 * 1000);
  });

  it('treats a decoder answering garbage as a moment, not a verdict', async () => {
    stub.onResolve = () => ({ status: 'garbage' });
    const url = 'https://skew.example/';
    const rec = await resolvePreview(url);
    expect(rec.status).toBe('unavailable');
    expect(getCachedPreview(url)).toBeNull();
    // Short, so the client re-asks once the deploy settles.
    const ttl = new Date(rec.expiresAt).getTime() - Date.now();
    expect(ttl).toBeLessThan(60_000);
  });

  it('treats an unreachable decoder the same way', async () => {
    const saved = process.env.LURKER_PREVIEWS_URL;
    process.env.LURKER_PREVIEWS_URL = 'http://127.0.0.1:1';
    try {
      const url = 'https://fine.example/but-decoder-down';
      const rec = await resolvePreview(url);
      expect(rec.status).toBe('unavailable');
      expect(getCachedPreview(url)).toBeNull();
    } finally {
      process.env.LURKER_PREVIEWS_URL = saved;
    }
  });

  it('goes dark with no decoder, including for what it already cached', async () => {
    // The flag is checked before the cache read: off means not serving cached cards either.
    const url = 'http://10.5.5.5/while-off';
    putPreview(record({ url, title: 'Cached While Enabled' }));
    expect(getCachedPreview(url)?.title).toBe('Cached While Enabled');

    const saved = process.env.LURKER_PREVIEWS_URL;
    delete process.env.LURKER_PREVIEWS_URL;
    try {
      const off = await resolvePreview(url);
      expect(off.status).toBe('unavailable');
      expect(off.title).toBeNull();
      // A short expiry, or the client holds the transient answer.
      const ttl = new Date(off.expiresAt).getTime() - Date.now();
      expect(ttl).toBeLessThan(60_000);
      expect(ttl).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete process.env.LURKER_PREVIEWS_URL;
      else process.env.LURKER_PREVIEWS_URL = saved;
    }
    // The row survives, so turning the feature back on costs no refetch.
    expect(getCachedPreview(url)?.title).toBe('Cached While Enabled');
  });

  it('refuses an absurdly long URL before it can be hashed, stored or asked about', async () => {
    const url = `https://long.example/?q=${'a'.repeat(4000)}`;
    expect((await resolvePreview(url)).status).toBe('unavailable');
    expect(getCachedPreview(url)).toBeNull();
    expect(stub.resolveAsks).toEqual([]);
  });
});

describe('one ask per document', () => {
  it('coalesces concurrent anchors of one page into a single decoder ask', async () => {
    // In-flight dedupe must key on the fragment-stripped URL like the cache, or anchors of
    // one document cost a fetch each. Only the upstream request count shows it.
    stub.onResolve = () => ({ status: 'ok', meta: { kind: 'page', title: 'Anchored' } });
    const base = 'https://anchored.example/doc';
    const asked = [base, `${base}#a`, `${base}#b`, `${base}#c`];
    const records = await Promise.all(asked.map((u) => resolvePreview(u)));

    expect(stub.resolveAsks.length).toBe(1);
    for (const r of records) expect(r.title).toBe('Anchored');
    // Each caller is answered with the exact string it sent; it looks the preview up by that.
    expect(records.map((r) => r.url)).toEqual(asked);
  });

  it('treats host case and a default port as the same document', async () => {
    // Case and default-port variants keyed separately would be a one-character cache bypass.
    stub.onResolve = () => ({ status: 'ok', meta: { kind: 'page', title: 'Canonical' } });
    await resolvePreview('https://case.example/canon');
    expect(stub.resolveAsks.length).toBe(1);

    const variant = await resolvePreview('https://CASE.EXAMPLE/canon');
    expect(variant.title).toBe('Canonical');
    expect(variant.url).toBe('https://CASE.EXAMPLE/canon');
    expect(stub.resolveAsks.length).toBe(1);
  });

  it('serves a later anchor from the cache, echoing the URL as asked', async () => {
    stub.onResolve = () => ({ status: 'ok', meta: { kind: 'page', title: 'Cached' } });
    const base = 'https://cached.example/doc';
    const first = await resolvePreview(`${base}#one`);
    expect(first.url).toBe(`${base}#one`);
    expect(stub.resolveAsks.length).toBe(1);

    const second = await resolvePreview(`${base}#two`);
    expect(second.title).toBe('Cached');
    expect(second.url).toBe(`${base}#two`);
    expect(stub.resolveAsks.length).toBe(1);
  });

  it('does not leave a resolved URL pinned in the in-flight map', async () => {
    // A give-up path returning outside the try/finally leaves the resolved promise in the
    // in-flight map, replayed forever without consulting the DB cache.
    stub.onResolve = () => ({ status: 'dead' });
    const url = 'https://twice.example/';
    await resolvePreview(url);
    const again = await resolvePreview(url);
    expect(again.status).toBe('unavailable');
    expect(again.expiresAt).toBe(getCachedPreview(url)?.expiresAt);
  });

  it('answers a burst for one URL with one ask and one row', async () => {
    stub.onResolve = () => ({ status: 'ok', meta: { kind: 'page', title: 'Hot' } });
    const url = 'https://hot.example/';
    const all = await Promise.all(Array.from({ length: 12 }, () => resolvePreview(url)));
    for (const r of all) expect(r.url).toBe(url);
    expect(stub.resolveAsks.length).toBe(1);
    expect(getCachedPreview(url)?.title).toBe('Hot');
  });
});
