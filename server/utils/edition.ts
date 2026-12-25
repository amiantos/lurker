// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Deployment edition: 'standalone' (self-hosted, the default) or 'node' (a cell
// in the hosted service, managed by the control plane). Read once from
// LURKER_EDITION and fixed for the process lifetime.

export type Edition = 'standalone' | 'node';

const EDITIONS: readonly Edition[] = ['standalone', 'node'];

/**
 * Empty or unset means standalone. An unrecognized value warns and falls back to
 * standalone rather than refusing to boot.
 */
export function parseEdition(raw: string | undefined): Edition {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '') return 'standalone';
  if ((EDITIONS as readonly string[]).includes(value)) return value as Edition;
  console.warn(
    `[lurker] unknown LURKER_EDITION='${raw}', falling back to 'standalone' (valid: ${EDITIONS.join(', ')})`,
  );
  return 'standalone';
}

let cached: Edition | null = null;

export function getEdition(): Edition {
  if (cached === null) cached = parseEdition(process.env.LURKER_EDITION);
  return cached;
}

export function isNodeMode(): boolean {
  return getEdition() === 'node';
}

/**
 * A cell prefixes the OAuth codes and access tokens it mints with its fleet name
 * and a `~` so the orchestrator can route them (#891). The secret after the last
 * `~` is base64url, which never contains one. Empty in standalone.
 */
export function oauthRoutingPrefix(): string {
  if (!isNodeMode()) return '';
  const name = (process.env.LURKER_NODE_NAME ?? '').trim();
  return name ? `${name}~` : '';
}

// app_meta keys for node identity. Never written in standalone.
export const NODE_META = {
  /** Assigned by the control plane at first registration. */
  id: 'node.id',
  orchestratorUrl: 'node.orchestrator_url',
  secret: 'node.secret',
} as const;
