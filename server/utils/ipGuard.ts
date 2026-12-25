// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// SSRF guard for addresses a remote IRC user chose: DCC SEND offers and link previews.
// IPv6 is an allowlist (2000::/3 only): a denylist cannot cover every IPv4-embedding
// notation, and node skips DNS for a literal, so nothing else guards that path.

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true; // malformed: fail closed
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10/8 private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
  if (a === 192 && b === 168) return true; // 192.168/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a >= 224) return true; // 224/4 multicast + 240/4 reserved + 255.255.255.255 broadcast
  return false;
}

/**
 * The eight 16-bit groups of an IPv6 literal, or null if it is not one.
 * DCC passes a trailing dotted quad (`::ffff:1.2.3.4`); in a preview URL the URL parser has
 * already made it hex.
 */
function parseIpv6(input: string): number[] | null {
  let text = input;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const pair = (a: number, b: number): string => (((a << 8) | b) >>> 0).toString(16);
    text = `${dotted[1]}${pair(octets[0], octets[1])}:${pair(octets[2], octets[3])}`;
  }

  /** An empty group is rejected, not dropped: stray colons (`:::1`, `1:2:`) must not parse. */
  const groupsOf = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const halves = text.split('::');
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const groups = groupsOf(text);
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = groupsOf(halves[0]);
  const right = groupsOf(halves[1]);
  if (left === null || right === null) return null;

  // `::` elides at least one group. Accepting eight spelled-out groups would judge a
  // different address from the one dialled.
  if (left.length + right.length >= 8) return null;

  const elided = Array.from<number>({ length: 8 - left.length - right.length }).fill(0);
  return [...left, ...elided, ...right];
}

function embeddedIpv4(groups: number[]): string | null {
  const isZero = (n: number) => groups[n] === 0;
  const last32 = () => {
    const g6 = groups[6];
    const g7 = groups[7];
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  };

  // ::ffff:a.b.c.d, IPv4-mapped.
  if ([0, 1, 2, 3, 4].every(isZero) && groups[5] === 0xffff) return last32();
  // ::a.b.c.d, deprecated IPv4-compatible, still routable by some stacks.
  if ([0, 1, 2, 3, 4, 5].every(isZero)) return last32();
  // 64:ff9b::/96, NAT64.
  if (groups[0] === 0x64 && groups[1] === 0xff9b && [2, 3, 4, 5].every(isZero)) return last32();
  return null;
}

/**
 * Takes an IP literal, never a hostname: a name must be resolved first and judged by the
 * answer (`pinnedLookup` in linkFetch.ts pins it against DNS rebinding). Fails closed.
 */
export function isBlockedIpLiteral(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === '') return true;
  // `new URL().hostname` keeps IPv6 literals bracketed.
  const bare = h.replace(/^\[|\]$/g, '');
  if (bare === '') return true;

  if (!bare.includes(':')) return isBlockedIpv4(bare);

  const groups = parseIpv6(bare);
  if (groups === null) return true;

  const embedded = embeddedIpv4(groups);
  if (embedded !== null) return isBlockedIpv4(embedded);

  // 6to4 and Teredo sit inside 2000::/3 and embed an IPv4 target (`2002:7f00:0001::` is
  // 6to4 for 127.0.0.1). Both are deprecated, so they are refused instead of decoded.
  if (groups[0] === 0x2002) return true; // 2002::/16, 6to4
  if (groups[0] === 0x2001 && groups[1] === 0x0000) return true; // 2001:0::/32, Teredo

  // 2000::/3 is global unicast. Loopback, unspecified, unique-local, link-local,
  // multicast and unassigned blocks all fall outside it.
  return (groups[0] & 0xe000) !== 0x2000;
}
