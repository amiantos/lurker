// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The VAPID `sub` claim (RFC 8292): a mailto: or https: contact for this server.
// Chrome and Firefox take anything, but Apple's push service answers 403
// BadJwtToken to a contact it cannot reach: `localhost`, `.local`, a bare IP.

import net from 'node:net';

const FALLBACK = 'mailto:lurker@localhost';

export interface VapidSubject {
  subject: string;
  /** False when Apple will refuse it. */
  appleAccepts: boolean;
  /** A VAPID_SUBJECT that was set but not used, because it was unusable or
   *  Apple would refuse it and the server's own URL wouldn't. */
  ignored: string | null;
}

// Names that never resolve publicly: RFC 6761/2606 special-use names, mDNS,
// home.arpa, .onion, and the private suffixes routers and distros hand out.
const PRIVATE_SUFFIX =
  /\.(local|localhost|localdomain|test|invalid|example|onion|internal|intranet|corp|lan|home\.arpa)$/;

function isPublicDomain(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (!h.includes('.') || net.isIP(h.replace(/^\[|\]$/g, ''))) return false;
  return !PRIVATE_SUFFIX.test(h);
}

// One plain mailbox with an ASCII domain (an IDN must be punycode). Matched on
// the raw string, not URL.pathname, which keeps a space after `mailto:` and
// percent-encoding: Apple refuses both, and an encoded domain would dodge the
// suffix check.
const MAILTO = /^mailto:[^\s@<>()",;:\\[\]%]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.?)(?:\?.*)?$/;

// The contact's domain, or null for a subject that is not a URL, not https: or
// mailto: (web-push throws on those), or not one plain mailbox. web-push accepts
// anything this returns a domain for.
function contactDomain(subject: string): string | null {
  let url: URL;
  try {
    url = new URL(subject);
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return url.hostname || null;
  if (url.protocol === 'mailto:') return MAILTO.exec(subject)?.[1] ?? null;
  return null;
}

function appleAccepts(subject: string): boolean {
  const domain = contactDomain(subject);
  return domain !== null && isPublicDomain(domain);
}

// WEBAUTHN_ORIGIN may list several origins; the first Apple would accept wins.
function publicOrigin(env: NodeJS.ProcessEnv): string | null {
  for (const raw of (env.WEBAUTHN_ORIGIN || '').split(',')) {
    let origin: string;
    try {
      origin = new URL(raw.trim()).origin;
    } catch {
      continue;
    }
    // appleAccepts() takes only https: and mailto:, so an http origin is skipped.
    if (appleAccepts(origin)) return origin;
  }
  return null;
}

export function resolveVapidSubject(env: NodeJS.ProcessEnv = process.env): VapidSubject {
  const configured = env.VAPID_SUBJECT?.trim() || null;
  if (configured && appleAccepts(configured)) {
    return { subject: configured, appleAccepts: true, ignored: null };
  }
  // A subject Apple refuses, or one web-push would throw on, loses to the
  // server's own URL when there is one.
  const origin = publicOrigin(env);
  if (origin) return { subject: origin, appleAccepts: true, ignored: configured };
  // A subject web-push accepts stands, so Chrome and Firefox work.
  if (configured && contactDomain(configured) !== null) {
    return { subject: configured, appleAccepts: false, ignored: null };
  }
  return { subject: FALLBACK, appleAccepts: false, ignored: configured };
}
