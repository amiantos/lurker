// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Derives iframe player URLs for video links from a fixed provider table.
// The embed URL is never taken from a provider's oEmbed `html` field (XSS), so
// only the origins below can be framed. youtube-nocookie.com sets no tracking
// cookies until playback starts.

export interface VideoEmbed {
  embedUrl: string;
  provider: string;
}

function youtubeId(url: URL): string | null {
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host === 'youtu.be') {
    const id = url.pathname.slice(1).split('/')[0];
    return id || null;
  }
  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const m = /^\/(?:embed|v|shorts|live)\/([^/?#]+)/.exec(url.pathname);
    if (m) return m[1];
  }
  return null;
}

/**
 * Anchored: unanchored, digits in any path segment (`/blog/post/10-tips`) match as a video id.
 * `h` is an unlisted video's access token, given as `vimeo.com/ID/HASH` or `?h=HASH`; the
 * player refuses the embed without it.
 */
function vimeoId(url: URL): { id: string; hash?: string } | null {
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host !== 'vimeo.com' && host !== 'player.vimeo.com') return null;
  const m = /^\/(?:video\/)?(\d+)(?:\/([0-9a-z]+))?\/?$/i.exec(url.pathname);
  if (!m) return null;
  const hash = m[2] || url.searchParams.get('h') || undefined;
  return { id: m[1], hash: hash && /^[0-9a-z]{1,32}$/i.test(hash) ? hash : undefined };
}

/**
 * Bounds a start time, in seconds, so `String()` never emits exponent notation into the URL.
 * `parseInt` would read YouTube's own `1h2m3s` share syntax as 1.
 */
const MAX_START_SECONDS = 24 * 60 * 60;

function startSeconds(raw: string | null): number | null {
  if (!raw) return null;
  let total: number;
  const hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(raw);
  if (hms && (hms[1] || hms[2] || hms[3])) {
    total = Number(hms[1] || 0) * 3600 + Number(hms[2] || 0) * 60 + Number(hms[3] || 0);
  } else if (/^\d+$/.test(raw)) {
    total = Number(raw);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_START_SECONDS) return null;
  return total;
}

// Ids are interpolated into a URL, so their shape is checked first.
const SAFE_ID = /^[\w-]{1,64}$/;

/**
 * The player URL for a video page, or null for an unknown provider; the link then gets an
 * ordinary preview card.
 */
export function videoEmbedFor(url: URL): VideoEmbed | null {
  const yt = youtubeId(url);
  if (yt && SAFE_ID.test(yt)) {
    const params = new URLSearchParams({
      // The frame is only created on a play click.
      autoplay: '1',
      // No suggestions from unrelated channels when the video ends.
      rel: '0',
    });
    // A `#t=` fragment never arrives: `normalizeUrl` strips fragments upstream.
    const seconds = startSeconds(url.searchParams.get('t') || url.searchParams.get('start'));
    if (seconds !== null) params.set('start', String(seconds));
    return {
      embedUrl: `https://www.youtube-nocookie.com/embed/${yt}?${params}`,
      provider: 'YouTube',
    };
  }

  const vim = vimeoId(url);
  if (vim && SAFE_ID.test(vim.id)) {
    const params = new URLSearchParams({ autoplay: '1', dnt: '1' });
    if (vim.hash) params.set('h', vim.hash);
    return {
      embedUrl: `https://player.vimeo.com/video/${vim.id}?${params}`,
      provider: 'Vimeo',
    };
  }

  return null;
}

/**
 * A known provider's oEmbed endpoint, asked before any scraping. YouTube's page puts
 * `og:title` after an inline config blob larger than the scrape cap; its oEmbed reply is
 * under 1 KB.
 */
export function oembedEndpointFor(url: URL): string | null {
  const yt = youtubeId(url);
  if (yt && SAFE_ID.test(yt)) {
    // The endpoint wants the canonical watch URL.
    const canonical = `https://www.youtube.com/watch?v=${yt}`;
    return `https://www.youtube.com/oembed?url=${encodeURIComponent(canonical)}&format=json`;
  }
  const vim = vimeoId(url);
  if (vim && SAFE_ID.test(vim.id)) {
    // Without the hash an unlisted video answers 404.
    const canonical = vim.hash
      ? `https://vimeo.com/${vim.id}/${vim.hash}`
      : `https://vimeo.com/${vim.id}`;
    return `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(canonical)}`;
  }
  return null;
}

/**
 * Origins a client may load in a preview iframe; a provider added above needs its origin here.
 * No CSP frame-src enforces this, so clients check `embedUrl` with `isEmbeddableOrigin`.
 */
export const EMBED_ORIGINS = ['https://www.youtube-nocookie.com', 'https://player.vimeo.com'];

/** Compares origins: a prefix test would accept `https://player.vimeo.com.evil.test`. */
export function isEmbeddableOrigin(embedUrl: string): boolean {
  try {
    return EMBED_ORIGINS.includes(new URL(embedUrl).origin);
  } catch {
    return false;
  }
}
