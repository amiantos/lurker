// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Recovery for a failed lazy-route chunk import (#571). The module registry
// memoizes a failed import() as rejected for the life of the document, so the
// only fix is a hard reload into the target route.

// The wording is unspecified and differs per browser:
//   Chrome   "Failed to fetch dynamically imported module: <url>"
//   Firefox  "error loading dynamically imported module"
//   Safari   "Importing a module script failed."
// The MIME phrasings cover a stale hashed asset answered with index.html by
// the SPA fallback. "Unable to preload CSS" is Vite's own error when a
// route's stylesheet dep 404s; Vite rethrows it, so router.onError sees it.
const CHUNK_ERROR_RE =
  /(dynamically imported module|importing a module script failed|module script failed|failed to load module|expected a javascript(?:-or-wasm)? module|unable to preload css)/i;

export function isChunkLoadError(err: unknown): boolean {
  if (!err) return false;
  const message = err instanceof Error ? err.message : String(err);
  return CHUNK_ERROR_RE.test(message);
}

const RELOAD_KEY = 'lurker:chunk-reload';

// Bounded by attempts, not by a time window: on a slow connection a
// fail-reload-fail cycle can outlast any window and reload forever.
export const MAX_RELOAD_ATTEMPTS = 2;

// Attempts age out so the count covers one episode, not the tab's lifetime.
// Must stay longer than the slowest plausible reload cycle.
export const ATTEMPT_RESET_MS = 10 * 60_000;

interface ReloadAttempt {
  path: string;
  attempts: number;
  at: number;
}

// sessionStorage survives a reload and is scoped to the tab, like the failure.
// Reading `window.sessionStorage` itself throws a SecurityError in Safari with
// cookies blocked and in some private contexts, so callers must take the
// handle from here.
export function safeSessionStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function readAttempt(storage: Storage): ReloadAttempt | null {
  try {
    const raw = storage.getItem(RELOAD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Record<keyof ReloadAttempt, unknown>>;
    if (typeof parsed?.path !== 'string' || typeof parsed?.at !== 'number') return null;
    // A stamp from an older build has no `attempts`.
    const attempts = typeof parsed.attempts === 'number' ? parsed.attempts : 1;
    return { path: parsed.path, attempts, at: parsed.at };
  } catch {
    return null;
  }
}

/**
 * Records the attempt when it returns true. A null `storage` allows the
 * reload: an unguarded reload beats never recovering.
 */
export function shouldReloadFor(path: string, now: number, storage: Storage | null): boolean {
  if (!storage) return true;
  const prev = readAttempt(storage);
  // The stamp holds only the latest path, so two routes failing in
  // alternation reset each other's count.
  const sameEpisode = !!prev && prev.path === path && now - prev.at < ATTEMPT_RESET_MS;
  const attempts = sameEpisode ? prev.attempts : 0;
  if (attempts >= MAX_RELOAD_ATTEMPTS) return false;
  try {
    const next: ReloadAttempt = { path, attempts: attempts + 1, at: now };
    storage.setItem(RELOAD_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: reload unguarded.
  }
  return true;
}
