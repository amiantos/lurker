// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// DCC enablement gate (#270). Off by default; a user needs both the cell-wide
// LURKER_DCC_ENABLED switch and a per-part admin grant (#1080, #1086).

import net from 'net';

import {
  CAPABILITY_DCC_CHAT,
  CAPABILITY_DCC_RECEIVE,
  CAPABILITY_DCC_SEND,
  userHasCapability,
} from '../../db/userCapabilities.js';
import { parseTruthyEnv } from '../../utils/truthyEnv.js';
import { isNodeMode } from '../../utils/edition.js';
import { encodeDccAddress } from './dcc.js';

/** Unset, empty or unrecognised is off: DCC is an explicit opt-in. */
export function parseDccEnabled(raw: string | undefined): boolean {
  return parseTruthyEnv(raw);
}

/** Read live so an operator flip takes effect without a restart. Always off in
 *  node edition. The only place that rule lives, so /api/config and every
 *  enforcing path agree. */
export function dccMasterEnabled(): boolean {
  return !isNodeMode() && parseDccEnabled(process.env.LURKER_DCC_ENABLED);
}

export function dccChatEnabledForUser(userId: number): boolean {
  return dccMasterEnabled() && userHasCapability(userId, CAPABILITY_DCC_CHAT);
}

export function dccReceiveEnabledForUser(userId: number): boolean {
  return dccMasterEnabled() && userHasCapability(userId, CAPABILITY_DCC_RECEIVE);
}

export function dccSendEnabledForUser(userId: number): boolean {
  return dccMasterEnabled() && userHasCapability(userId, CAPABILITY_DCC_SEND);
}

/** Per-file cap in bytes, for receives and uploads to send. 0 means no cap. */
export function dccMaxFileBytes(): number {
  const mb = Number((process.env.LURKER_DCC_MAX_FILE_MB ?? '').trim());
  // Floor the bytes, not the MB: 0.5 floored first is 0, which reads as no cap.
  // A positive value is always a cap, however small, hence the minimum of 1.
  return Number.isFinite(mb) && mb > 0 ? Math.max(1, Math.floor(mb * 1024 * 1024)) : 0;
}

/** Off by default: the SSRF guard blocks private, loopback and reserved hosts.
 *  A self-hoster pulling from a bot on the LAN opts in. */
export function dccAllowPrivateHosts(): boolean {
  return parseDccEnabled(process.env.LURKER_DCC_ALLOW_PRIVATE_HOSTS);
}

/** The public address advertised in outgoing DCC offers. Must be an IP literal:
 *  the DCC wire format carries IPv4 as a uint32, so encodeDccAddress refuses a
 *  hostname. */
export function dccExternalHost(): string | null {
  const h = (process.env.LURKER_DCC_EXTERNAL_HOST ?? '').trim();
  return h || null;
}

/** Defaults to a wildcard address so a Docker port-publish reaches it. */
export function dccListenBindHost(): string {
  const h = (process.env.LURKER_DCC_LISTEN_BIND ?? '').trim();
  if (h) return h;
  // Follows the advertised address's family, so peers told to dial v6 find a
  // v6 listener. Not `::` for everyone: a host with IPv6 disabled (common in
  // containers) cannot bind it.
  return net.isIPv6(dccExternalHost() ?? '') ? '::' : '0.0.0.0';
}

/** Inclusive. Null when unset or invalid, which disables active listening.
 *  The range size caps how many offers can be outstanding at once. */
export function dccListenPortRange(): { min: number; max: number } | null {
  const min = Number((process.env.LURKER_DCC_LISTEN_PORT_MIN ?? '').trim());
  const max = Number((process.env.LURKER_DCC_LISTEN_PORT_MAX ?? '').trim());
  if (!Number.isInteger(min) || !Number.isInteger(max)) return null;
  if (min < 1 || max > 65535 || min > max) return null;
  return { min, max };
}

/** Checks that the address encodes, not just that it is set: a hostname in
 *  LURKER_DCC_EXTERNAL_HOST would pass a null check and fail at offer time. */
export function dccActiveListenAvailable(): boolean {
  const host = dccExternalHost();
  return host !== null && encodeDccAddress(host) !== null && dccListenPortRange() !== null;
}
