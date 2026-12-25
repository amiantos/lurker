// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Curated network catalogue for the add-network flow (#169). The data is
// hand-maintained in builtinNetworks.json.

import data from './builtinNetworks.json';

export interface BuiltinNetwork {
  name: string;
  host: string;
  port: number;
  tls: boolean;
  website: string;
  /** Approximate concurrent users (netsplit snapshot). null if unknown. */
  users: number | null;
  /** Approximate channel count (netsplit snapshot). null if unknown. */
  channels: number | null;
  /**
   * The network's main channel, only where the network itself documents one (#308).
   * A wrong name lands a new user in a channel that does not exist.
   */
  defaultChannel?: string;
  /** A client on a cloud/datacenter IP likely needs SASL to connect (e.g. Libera). */
  saslLikelyRequired: boolean;
  /**
   * The network Lurker's own people run (irc.lurker.chat). Sorts above every
   * other builtin; exactly one entry should carry it.
   */
  firstParty?: boolean;
  tags: string[];
}

/** A bundled builtin or an admin-defined network (#298), in one shape so the picker merges them. */
export interface NetworkPreset extends BuiltinNetwork {
  /** An instance preset's channels, pre-checked in the first-run flow. */
  recommendedChannels?: string[];
  /** An admin-defined preset: pinned above the builtins, with a badge. */
  isInstance?: boolean;
  /**
   * The instance_network row id, as a unique v-for key: neither host nor name
   * is unique on that table.
   */
  instanceId?: number;
}

// Marks a network with an active #lurker channel. Not a browse category: kept
// out of the filter facets and the card's tag list.
export const LURKER_TAG = 'lurker';

// First-party first, then #lurker networks, then by user count. Unknown
// counts sink within their group.
export const builtinNetworks: BuiltinNetwork[] = (data as BuiltinNetwork[]).toSorted((a, b) => {
  const firstPartyDelta = Number(b.firstParty === true) - Number(a.firstParty === true);
  if (firstPartyDelta !== 0) return firstPartyDelta;
  const lurkerDelta = Number(b.tags.includes(LURKER_TAG)) - Number(a.tags.includes(LURKER_TAG));
  if (lurkerDelta !== 0) return lurkerDelta;
  return (b.users ?? -1) - (a.users ?? -1);
});

export const LURKER_CHANNEL = '#lurker';

// A guess for a network with no known channel (#169). The add-network form
// prefills it for review; the first-run flow shows it only as a placeholder
// and never joins it.
export const FALLBACK_CHANNEL = '#chat';

// An instance preset's channels are the admin's list, without #lurker. On a
// builtin, #lurker, where tagged, leads the network's own channel (#308).
export function suggestedChannels(net: NetworkPreset): string[] {
  if (net.isInstance) return [...(net.recommendedChannels ?? [])];
  const out: string[] = [];
  if (net.tags.includes(LURKER_TAG)) out.push(LURKER_CHANNEL);
  const own = net.defaultChannel;
  if (own && !out.some((c) => c.toLowerCase() === own.toLowerCase())) out.push(own);
  return out;
}

// Derived from the JSON. LURKER_TAG is a badge, not a filter.
export const builtinNetworkTags: string[] = [...new Set(builtinNetworks.flatMap((n) => n.tags))]
  .filter((t) => t !== LURKER_TAG)
  .toSorted();
