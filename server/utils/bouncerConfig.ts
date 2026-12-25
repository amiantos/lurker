// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Kept out of services/bouncer/bouncer.ts so /api/config can ask whether a
// bouncer runs without loading the bouncer, ircManager and the database.

export function isBouncerEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env.LURKER_BOUNCER_ENABLED || '').trim());
}

export function bouncerPort(): number {
  const p = Number(process.env.LURKER_BOUNCER_PORT);
  return Number.isInteger(p) && p > 0 ? p : 6667;
}

// Unset binds every interface; without TLS that exposes the login credential
// to the network.
export function bouncerBindHost(): string | undefined {
  const host = (process.env.LURKER_BOUNCER_BIND || '').trim();
  return host || undefined;
}

/** The address to advertise when it isn't what the bouncer binds, e.g.
 *  `ircs://irc.example.com:6697` (`irc` without TLS). Null when unset or unusable. */
export function bouncerPublicAddress(): { host: string; port: number; tls: boolean } | null {
  const raw = (process.env.LURKER_BOUNCER_PUBLIC_URL || '').trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    warnPublicUrl(raw);
    return null;
  }
  const tls = url.protocol === 'ircs:';
  if ((!tls && url.protocol !== 'irc:') || !url.hostname || url.pathname.replace(/\/+$/, '')) {
    warnPublicUrl(raw);
    return null;
  }
  const port = url.port ? Number(url.port) : bouncerPort();
  if (!Number.isInteger(port) || port <= 0) {
    warnPublicUrl(raw);
    return null;
  }
  // url.hostname keeps an IPv6 literal's brackets; an IRC client's server field
  // wants the address itself.
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port, tls };
}

let warnedPublicUrl = false;
function warnPublicUrl(raw: string): void {
  if (warnedPublicUrl) return;
  warnedPublicUrl = true;
  console.warn(
    `[lurker] LURKER_BOUNCER_PUBLIC_URL is not a usable IRC address (${raw}); ` +
      'expected ircs://host[:port] or irc://host[:port]. Settings will show this ' +
      "instance's own hostname and port instead.",
  );
}

// Held here rather than in the service so Settings can read it without loading
// the bouncer runtime.
let tlsState: { selfSigned: boolean; fingerprint: string } | null = null;

/** Null when the listener isn't doing TLS. */
export function setBouncerTlsState(state: { selfSigned: boolean; fingerprint: string } | null) {
  tlsState = state;
}

/** Null when the bouncer isn't listening, or isn't the one doing TLS. */
export function bouncerTlsInfo(): { selfSigned: boolean; fingerprint: string } | null {
  return tlsState;
}

/** False when LURKER_BOUNCER_TLS is off. An operator may terminate TLS in
 *  front instead, which is what LURKER_BOUNCER_PUBLIC_URL is for. */
export function bouncerTerminatesTls(): boolean {
  return !bouncerTlsDisabled();
}

// Plaintext IRC sends the login credential in the clear, so only an explicit
// LURKER_BOUNCER_TLS=off (0/false/no/off) disables TLS.
export function bouncerTlsDisabled(): boolean {
  return /^(0|false|no|off)$/i.test((process.env.LURKER_BOUNCER_TLS || '').trim());
}
