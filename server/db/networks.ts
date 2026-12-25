// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { ensureServerBuffer, invalidateCasemappingCache } from './buffers.js';
import { encryptSecret, decryptSecret } from '../utils/secretCrypto.js';
import { ENCRYPTED_NETWORK_COLUMNS } from './exportSchema.js';
import { validateProxy, isProxyProblem } from '../../shared/proxy.js';
import type { ProxyConfig, ProxyProblem } from '../../shared/proxy.js';

// Decrypts the secret columns in place. Legacy plaintext passes through, as
// does everything when no key is configured.
function decryptRow<T extends Network | undefined>(row: T): T {
  if (!row) return row;
  const r = row as unknown as Record<string, string | null>;
  for (const col of ENCRYPTED_NETWORK_COLUMNS) r[col] = decryptSecret(r[col]);
  return row;
}

export interface Network {
  id: number;
  user_id: number;
  name: string;
  host: string;
  port: number;
  tls: number;
  trusted_certificates: number;
  nick: string;
  username: string | null;
  realname: string | null;
  server_password: string | null;
  autoconnect: number;
  /** The user disconnected this network by hand and has not asked to connect
   *  since (#1588). The bulk connect paths skip it whatever `autoconnect` says.
   *  Written only by setNetworkUserDisconnected. */
  user_disconnected?: number;
  sasl_account: string | null;
  sasl_password: string | null;
  connect_commands: string | null;
  /** CertFP (#459): the PEM certificate and private key presented on the TLS
   *  handshake. Not in NetworkFields: a PATCH body cannot set an unvalidated
   *  pair. Archive import writes both columns verbatim, so the dial path
   *  re-checks the pair. */
  client_cert: string | null;
  client_key: string | null;
  /** SOCKS5 / HTTP CONNECT proxy for the IRC socket (#303). Details with
   *  `proxy_enabled` off mean direct, as does the flag on with no type and no
   *  host. Read these six through `networkProxy()`. */
  proxy_enabled: number;
  proxy_type: string | null;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_username: string | null;
  proxy_password: string | null;
  position: number;
  /** ISUPPORT CASEMAPPING as last declared by the server (#707); null until
   *  one declares it. Not in NetworkFields: a PATCH body must not plant a fold
   *  rule the registry was not rewritten under. A raw string, not the
   *  Casemapping union: archive import can store a value this build does not
   *  know, and buffers.networkCasemapping normalizes it on read. */
  casemapping: string | null;
  /** User modes the user set with `MODE <own nick> …` (#1181), as `+gR-i`,
   *  replayed after every registration; null when never set. */
  user_modes: string | null;
  /** Whether outbound lines are paced against the server's flood clock
   *  (#1193). The connection reads it per line, so a change applies live. */
  flood_protection: number;
  /** Folded down to its header in the sidebar (#1432). */
  collapsed?: number;
  hide_muted?: number;
  created_at: string;
}

export interface NetworkFields {
  name?: string;
  host?: string;
  port?: number;
  tls?: boolean | number;
  trusted_certificates?: boolean | number;
  nick?: string;
  username?: string | null;
  realname?: string | null;
  server_password?: string | null;
  autoconnect?: boolean | number;
  sasl_account?: string | null;
  sasl_password?: string | null;
  connect_commands?: string | null;
  /** Proxy fields (#303). The routes check them with `validateProxy` and the
   *  dial path checks again: archive import writes the columns verbatim. */
  proxy_enabled?: boolean | number | null;
  proxy_type?: string | null;
  proxy_host?: string | null;
  proxy_port?: number | null;
  proxy_username?: string | null;
  proxy_password?: string | null;
  flood_protection?: boolean | number | null;
}

export function listNetworksForUser(userId: number): Network[] {
  return (
    db
      .prepare('SELECT * FROM networks WHERE user_id = ? ORDER BY position ASC, id ASC')
      .all(userId) as Network[]
  ).map((row) => decryptRow(row));
}

export function getNetwork(id: number | bigint, userId: number): Network | undefined {
  return decryptRow(
    db.prepare('SELECT * FROM networks WHERE id = ? AND user_id = ?').get(id, userId) as
      | Network
      | undefined,
  );
}

const ownsNetworkStmt = db.prepare('SELECT 1 FROM networks WHERE id = ? AND user_id = ? LIMIT 1');
export function ownsNetwork(userId: number, networkId: number): boolean {
  if (!userId || !networkId) return false;
  return !!ownsNetworkStmt.get(networkId, userId);
}

export function createNetwork(userId: number, fields: NetworkFields): Network | undefined {
  const {
    name,
    host,
    port,
    tls,
    trusted_certificates,
    nick,
    username,
    realname,
    server_password,
    autoconnect,
    sasl_account,
    sasl_password,
    connect_commands,
    proxy_enabled,
    proxy_type,
    proxy_host,
    proxy_port,
    proxy_username,
    proxy_password,
    flood_protection,
  } = fields;
  const { next } = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM networks WHERE user_id = ?')
    .get(userId) as { next: number };
  const result = db
    .prepare(
      `
    INSERT INTO networks (user_id, name, host, port, tls, trusted_certificates, nick, username, realname, server_password, autoconnect, sasl_account, sasl_password, connect_commands, proxy_enabled, proxy_type, proxy_host, proxy_port, proxy_username, proxy_password, position, flood_protection)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    )
    .run(
      userId,
      name,
      host,
      port ?? 6697,
      // On when absent or null: the port defaults to 6697, and off would dial
      // the TLS port in plaintext, credentials included.
      tls === undefined || tls === null ? 1 : tls ? 1 : 0,
      trusted_certificates === undefined ? 1 : trusted_certificates ? 1 : 0,
      nick,
      username || null,
      realname || null,
      encryptSecret(server_password || null),
      autoconnect === undefined || autoconnect === null ? 1 : autoconnect ? 1 : 0,
      encryptSecret(sasl_account || null),
      encryptSecret(sasl_password || null),
      encryptSecret(connect_commands || null),
      proxy_enabled ? 1 : 0,
      proxy_type || null,
      proxy_host || null,
      proxy_port ?? null,
      proxy_username || null,
      encryptSecret(proxy_password || null),
      next,
      flood_protection === undefined || flood_protection === null ? 1 : flood_protection ? 1 : 0,
    );
  // Created with the network so console history and the read pointer have a
  // buffer id from the first event.
  ensureServerBuffer(Number(result.lastInsertRowid));
  return getNetwork(result.lastInsertRowid, userId);
}

export function setNetworkUserDisconnected(id: number, userId: number, on: boolean): void {
  db.prepare('UPDATE networks SET user_disconnected = ? WHERE id = ? AND user_id = ?').run(
    on ? 1 : 0,
    id,
    userId,
  );
}

export function updateNetwork(
  id: number,
  userId: number,
  fields: NetworkFields,
): Network | undefined {
  const allowed: (keyof NetworkFields)[] = [
    'name',
    'host',
    'port',
    'tls',
    'trusted_certificates',
    'nick',
    'username',
    'realname',
    'server_password',
    'autoconnect',
    'sasl_account',
    'sasl_password',
    'connect_commands',
    'proxy_enabled',
    'proxy_type',
    'proxy_host',
    'proxy_port',
    'proxy_username',
    'proxy_password',
    'flood_protection',
  ];
  const setClauses: string[] = [];
  const params: unknown[] = [];
  for (const key of allowed) {
    if (key in fields) {
      let value: unknown = fields[key];
      if (
        key === 'tls' ||
        key === 'autoconnect' ||
        key === 'trusted_certificates' ||
        key === 'proxy_enabled' ||
        key === 'flood_protection'
      ) {
        // Null means unchanged on an update. Coercing it would switch the flag
        // off, which for `tls` drops the encryption.
        if (value === null || value === undefined) continue;
        value = value ? 1 : 0;
      } else if (ENCRYPTED_NETWORK_COLUMNS.includes(key)) {
        value = encryptSecret(value as string | null);
      }
      setClauses.push(`${key} = ?`);
      params.push(value);
    }
  }
  if (!setClauses.length) return getNetwork(id, userId);
  params.push(id, userId);
  db.prepare(`UPDATE networks SET ${setClauses.join(', ')} WHERE id = ? AND user_id = ?`).run(
    ...params,
  );
  return getNetwork(id, userId);
}

/** Sets a CertFP pair, or clears it with null. The caller validates the PEMs
 *  first (utils/clientCert.validateClientCertPair). Both columns are written
 *  together so a cert never outlives its key. */
export function setNetworkClientCert(
  id: number,
  userId: number,
  pair: { cert: string; key: string } | null,
): Network | undefined {
  db.prepare(
    'UPDATE networks SET client_cert = ?, client_key = ? WHERE id = ? AND user_id = ?',
  ).run(encryptSecret(pair ? pair.cert : null), encryptSecret(pair ? pair.key : null), id, userId);
  return getNetwork(id, userId);
}

/** False when the network is not the user's. */
export function setNetworkCollapsed(id: number, userId: number, collapsed: boolean): boolean {
  return (
    db
      .prepare('UPDATE networks SET collapsed = ? WHERE id = ? AND user_id = ?')
      .run(collapsed ? 1 : 0, id, userId).changes > 0
  );
}

/** Hides muted channels in the sidebar (#1034). False when the network is not the user's. */
export function setNetworkHideMuted(id: number, userId: number, hideMuted: boolean): boolean {
  return (
    db
      .prepare('UPDATE networks SET hide_muted = ? WHERE id = ? AND user_id = ?')
      .run(hideMuted ? 1 : 0, id, userId).changes > 0
  );
}

export function setNetworkUserModes(id: number, userId: number, modes: string | null): void {
  db.prepare('UPDATE networks SET user_modes = ? WHERE id = ? AND user_id = ?').run(
    modes,
    id,
    userId,
  );
}

export function deleteNetwork(id: number, userId: number): void {
  db.prepare('DELETE FROM networks WHERE id = ? AND user_id = ?').run(id, userId);
  // SQLite can reuse this rowid; a cached CASEMAPPING would then fold the new
  // network's targets with the old rule.
  invalidateCasemappingCache(id);
}

// `ids` must be exactly the user's current network ids. Returns null on a
// mismatch so the caller can echo the stored order back.
export function reorderNetworks(userId: number, ids: unknown[]): number[] | null {
  if (!userId || !Array.isArray(ids)) return null;
  const current = (
    db.prepare('SELECT id FROM networks WHERE user_id = ?').all(userId) as Array<{ id: number }>
  ).map((r) => r.id);
  const currentSet = new Set(current);
  if (ids.length !== currentSet.size) return null;
  const numericIds: number[] = [];
  for (const raw of ids) {
    const id = Number(raw);
    if (!Number.isInteger(id) || !currentSet.has(id)) return null;
    numericIds.push(id);
  }
  const setPos = db.prepare('UPDATE networks SET position = ? WHERE id = ? AND user_id = ?');
  const tx = db.transaction(() => {
    let i = 0;
    for (const id of numericIds) {
      setPos.run(i, id, userId);
      i += 1;
    }
  });
  tx();
  return [...numericIds];
}

/** The network's proxy (#303): null when off or not configured (direct), a
 *  ProxyConfig when usable, a ProxyProblem when enabled but unusable. A caller
 *  must refuse the dial on a ProxyProblem: falling back to direct would expose
 *  the user's real address. */
export function networkProxy(network: {
  proxy_enabled: number;
  proxy_type: string | null;
  proxy_host: string | null;
  proxy_port: number | null;
  proxy_username: string | null;
  proxy_password: string | null;
}): ProxyConfig | ProxyProblem | null {
  if (!network.proxy_enabled) return null;
  // Enabled with nothing filled in is a half-finished form: direct, not a problem.
  if (!network.proxy_type && !network.proxy_host) return null;
  return validateProxy({
    type: network.proxy_type,
    host: network.proxy_host,
    port: network.proxy_port,
    username: network.proxy_username,
    password: network.proxy_password,
  });
}

/** For callers that have already handled a ProxyProblem, or have no dial to refuse. */
export function usableNetworkProxy(
  network: Parameters<typeof networkProxy>[0],
): ProxyConfig | null {
  const proxy = networkProxy(network);
  return proxy && !isProxyProblem(proxy) ? proxy : null;
}
