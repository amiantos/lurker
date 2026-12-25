// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A network's attributes as soju.im/bouncer-networks reports them.

import { escapeTagValue } from './lineTags.js';

// soju only emits connected/disconnected, but the spec defines `connecting`
// and requires clients to accept it.
export function bouncerNetworkState(connState: string | undefined): string {
  if (connState === 'connected') return 'connected';
  if (connState === 'connecting' || connState === 'reconnecting') return 'connecting';
  return 'disconnected';
}

// In wire order. `error` is present only while the last connection attempt
// failed. soju's `username` and `realname` are not sent.
export function networkAttrs(
  network: { name: string; host: string; port: number; tls: number | boolean; nick: string },
  opts: { state: string; nickname?: string; error?: string | null },
): Map<string, string> {
  const attrs = new Map<string, string>([
    ['name', network.name],
    ['state', opts.state],
    ['host', network.host],
    ['port', String(network.port)],
    ['tls', network.tls ? '1' : '0'],
    ['nickname', opts.nickname || network.nick],
  ]);
  if (opts.error) attrs.set('error', opts.error);
  return attrs;
}

export function buildNetworkAttrs(
  network: { name: string; host: string; port: number; tls: number | boolean; nick: string },
  opts: { state: string; nickname?: string; error?: string | null },
): string {
  return formatNetworkAttrs(networkAttrs(network, opts));
}

export function formatNetworkAttrs(attrs: Iterable<[string, string]>): string {
  return Array.from(attrs, ([k, v]) => `${k}=${escapeTagValue(v)}`).join(';');
}

// Everything for a network the client hasn't been told about, otherwise only
// what changed; null if nothing did. A removed attribute goes out as `key=`:
// HexDroid reads that as a clear and skips a bare `key`.
export function networkAttrsUpdate(
  sent: Map<string, string> | undefined,
  now: Map<string, string>,
): string | null {
  if (!sent) return formatNetworkAttrs(now);
  const changed: Array<[string, string]> = [];
  for (const [k, v] of now) if (sent.get(k) !== v) changed.push([k, v]);
  for (const k of sent.keys()) if (!now.has(k)) changed.push([k, '']);
  return changed.length > 0 ? formatNetworkAttrs(changed) : null;
}
