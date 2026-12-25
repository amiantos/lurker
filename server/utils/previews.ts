// Copyright (c) 2026 Brad Root

// SPDX-License-Identifier: MPL-2.0

/**
 * `LURKER_PREVIEWS_URL` is the only gate: a configured `lurker-previews` decoder is the opt-in.
 * Off by default, since previews make the instance dial user-supplied URLs. Kept out of the
 * resolver so `app.ts` and `routes/config.ts` do not import its sqlite and http agents.
 */
export function previewsEnabled(): boolean {
  return !!process.env.LURKER_PREVIEWS_URL?.trim();
}

// Variables that configured previews before the decoder split (2.1.2); nothing reads them.
const RETIRED_PREVIEW_ENV: Array<{ name: string; advice: string }> = [
  {
    name: 'LURKER_LINK_PREVIEWS',
    advice:
      'previews are enabled by pointing LURKER_PREVIEWS_URL at a lurker-previews decoder container',
  },
  {
    name: 'LURKER_PREVIEW_USER_AGENT',
    advice: 'this moved to the decoder — set it on the lurker-previews container instead',
  },
];

/**
 * Without this the 2.1.2 upgrade stops previews silently for anyone who set
 * `LURKER_LINK_PREVIEWS=on`.
 */
export function warnRetiredPreviewEnv(warn: (message: string) => void = console.warn): void {
  const stale = RETIRED_PREVIEW_ENV.filter(({ name }) => !!process.env[name]?.trim());
  if (stale.length === 0) return;

  if (previewsEnabled()) {
    warn(
      `[lurker] ignoring retired preview setting(s): ${stale.map((e) => e.name).join(', ')} — ` +
        'these are no longer read and can be removed from your environment',
    );
    return;
  }
  for (const { name, advice } of stale) {
    warn(
      `[lurker] ${name} is set but is no longer read, and link previews are OFF — ${advice}. ` +
        'See "Link previews & inline media" in docs/SELF_HOSTING.md',
    );
  }
}
