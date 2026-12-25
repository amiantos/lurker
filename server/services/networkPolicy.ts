// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which hosts a user may connect to. A host must clear both the instance
// lockdown (#298) and the account's own restrictions.
// Unlike the uploader lockdown, the gate also sits on the connect path: an
// off-list network a user already owns stops connecting, but its row is kept.

import { allowUserDefinedNetworks } from '../db/instanceSettings.js';
import { listEnabledInstanceNetworks } from '../db/instanceNetworks.js';
import { findUserById, restrictionsOf } from '../db/users.js';
import { foldHost, type AccountRestrictions } from '../../shared/accountRestrictions.js';

// A user id (the row is read), or restrictions the caller already holds.
type Who = number | AccountRestrictions;

export const INSTANCE_REFUSAL = 'this server only allows the networks its admin has listed';
export const ACCOUNT_REFUSAL = 'this account is limited to the networks it has been allowed';
export const PROXY_REFUSAL = 'this account may not connect through a proxy of its own';

// Hosts match case-insensitively and without the port: the admin allows a
// server, not one of its ports.
// Without `who`, answers for the instance alone.
export function isNetworkHostAllowed(host: string, who?: Who): boolean {
  return hostAllowedChecker(who)(host);
}

// A user-supplied proxy is an outbound connection to an address the admin
// never approved, so a locked-down instance or a host-restricted account may
// not use one (#303). Checked on write and again on connect: an admin can
// flip the switch after the write.
export function mayUseProxy(who?: Who): boolean {
  if (!allowUserDefinedNetworks()) return false;
  return ownHosts(who) === null;
}

// Resolves the policy once for callers testing several hosts. A per-call
// snapshot, not a module cache: a lockdown must apply on the next request.
export function hostAllowedChecker(who?: Who): (host: string) => boolean {
  const instance = instanceChecker();
  const own = ownHosts(who);
  if (own === null) return instance;
  return (host: string) => instance(host) && own.has(foldHost(host || ''));
}

// Null when allowed. The instance's refusal comes first: a host no account
// may reach should not read as this account's limit.
export function networkRefusal(host: string, who: Who): string | null {
  if (!instanceChecker()(host)) return INSTANCE_REFUSAL;
  const own = ownHosts(who);
  if (own !== null && !own.has(foldHost(host || ''))) return ACCOUNT_REFUSAL;
  return null;
}

// Null when the row may connect. Also refuses a proxy the account may not use.
export function networkRowRefusal(
  row: { host: string; proxy_enabled?: number | boolean | null; user_id: number },
  who: Who = row.user_id,
): string | null {
  return (
    networkRefusal(row.host, who) ?? (row.proxy_enabled && !mayUseProxy(who) ? PROXY_REFUSAL : null)
  );
}

// A host on an account's list that the instance would refuse, or null.
export function hostOffInstanceList(hosts: readonly string[] | null): string | null {
  if (hosts === null) return null;
  const instance = instanceChecker();
  return hosts.find((h) => !instance(h)) ?? null;
}

// Null when the account has no host list.
function ownHosts(who?: Who): Set<string> | null {
  if (who == null) return null;
  const own = (typeof who === 'number' ? restrictionsOf(findUserById(who)) : who).networks;
  return own === null ? null : new Set(own);
}

function instanceChecker(): (host: string) => boolean {
  if (allowUserDefinedNetworks()) return () => true;
  const allowed = new Set(listEnabledInstanceNetworks().map((p) => p.host.toLowerCase()));
  return (host: string) => {
    const target = foldHost(host || '');
    if (!target) return false;
    return allowed.has(target);
  };
}
