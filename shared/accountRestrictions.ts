// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Per-account restrictions, set by the instance admin or pushed by the control
// plane. The server enforces; the client hides what the server would refuse.

export interface AccountRestrictions {
  /** Lowercased hosts, or null for any. A host must also clear the instance lockdown (#298). */
  networks: string[] | null;
  uploads: boolean;
}

export const UNRESTRICTED: Readonly<AccountRestrictions> = Object.freeze({
  networks: null,
  uploads: true,
});

export const UPLOADS_RESTRICTED = 'uploads are not enabled for this account';

// Longest DNS name. Hosts are compared, never resolved; this only bounds the stored row.
const MAX_HOST_LENGTH = 253;

export function isUnrestricted(r: AccountRestrictions): boolean {
  return r.networks === null && r.uploads === true;
}

/** Matches the connect path's comparison. */
export function foldHost(host: string): string {
  return host.trim().toLowerCase();
}

const SHAPE = 'body must be { networks: string[] | null, uploads: boolean }';

/**
 * Null when the host is usable. Hosts are compared with a network row's `host`,
 * never resolved, so a port, scheme or path could never match.
 */
export function hostProblem(raw: string): string | null {
  const host = foldHost(raw);
  if (!host) return 'a host is empty';
  if (host.length > MAX_HOST_LENGTH) return `${host.slice(0, 40)}…: too long for a hostname`;
  if (/[\s,]/.test(host)) return `${host}: not a hostname`;
  if (/\//.test(host)) return `${host}: hostnames only, no scheme or path`;
  if (host.includes(':')) return `${host}: hostnames only, no port`;
  return null;
}

export function hostListProblem(hosts: readonly string[]): string | null {
  for (const h of hosts) {
    const problem = hostProblem(h);
    if (problem) return problem;
  }
  return null;
}

/**
 * Both fields are required: an omitted field must never read as a grant.
 * Unknown keys are ignored, since the cell and the control plane release separately.
 * An empty host list means no networks at all.
 */
export function readAccountRestrictions(
  input: unknown,
): { restrictions: AccountRestrictions; error?: undefined } | { error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: SHAPE };
  const obj = input as Record<string, unknown>;
  if (!('networks' in obj) || !('uploads' in obj)) return { error: SHAPE };
  let networks: string[] | null = null;
  if (obj.networks !== null) {
    if (!Array.isArray(obj.networks)) return { error: SHAPE };
    const seen = new Set<string>();
    for (const item of obj.networks) {
      if (typeof item !== 'string') return { error: SHAPE };
      const problem = hostProblem(item);
      if (problem) return { error: problem };
      seen.add(foldHost(item));
    }
    // Sorted so sameRestrictions' string compare ignores the caller's order.
    networks = [...seen].toSorted();
  }
  if (typeof obj.uploads !== 'boolean') return { error: SHAPE };
  return { restrictions: { networks, uploads: obj.uploads } };
}

export function parseAccountRestrictions(input: unknown): AccountRestrictions | null {
  const read = readAccountRestrictions(input);
  return read.error === undefined ? read.restrictions : null;
}

export function serializeAccountRestrictions(r: AccountRestrictions): string | null {
  return isUnrestricted(r) ? null : JSON.stringify({ networks: r.networks, uploads: r.uploads });
}

/** A stored value that fails to parse fails closed (nothing allowed), never open. */
export function restrictionsFromStored(raw: string | null | undefined): AccountRestrictions {
  if (raw == null) return UNRESTRICTED;
  try {
    const parsed = parseAccountRestrictions(JSON.parse(raw));
    if (parsed) return parsed;
  } catch {
    /* fall through to the closed shape */
  }
  return { networks: [], uploads: false };
}

export function sameRestrictions(a: AccountRestrictions, b: AccountRestrictions): boolean {
  return serializeAccountRestrictions(a) === serializeAccountRestrictions(b);
}
