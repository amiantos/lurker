// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Registry of the connections that own live DCC chats (#270). A chat is a
// peer-to-peer socket that outlives its IRC connection, as in irssi
// (dcc.c:300-312). ircManager.stopNetwork unmaps a connection without DCC
// teardown, so its chats are reached through here.
//
// Several hosts per network: a reconnect after a user Disconnect builds a new
// IrcConnection while the old one still owns the chat socket. Lookups go by
// peer, and teardown must reach every host.
//
// A host is registered only while it owns a live chat.

/** Narrow because importing IrcConnection here would close an
 *  ircManager ↔ ircConnection cycle. */
export interface DccChatHost {
  hasDccChat(nick: string): boolean;
  /** Display nicks. */
  liveDccChatPeers(): string[];
  /** The peers over TLS (#1157). */
  liveSecureDccChatPeers(): string[];
  dccChatSend(nick: string, text: string, opts?: { action?: boolean }): boolean;
  closeDccChat(nick: string): boolean;
  closeAllDccChats(reason: string): void;
}

const hosts = new Map<string, Set<DccChatHost>>();

export function dccChatKey(userId: number, networkId: number): string {
  return `${userId}:${networkId}`;
}

export function registerDccChatHost(key: string, host: DccChatHost): void {
  let set = hosts.get(key);
  if (!set) hosts.set(key, (set = new Set()));
  set.add(host);
}

export function unregisterDccChatHost(key: string, host: DccChatHost): void {
  const set = hosts.get(key);
  if (!set) return;
  set.delete(host);
  if (set.size === 0) hosts.delete(key);
}

export function dccChatHostFor(key: string, peer: string): DccChatHost | null {
  for (const host of hosts.get(key) ?? []) if (host.hasDccChat(peer)) return host;
  return null;
}

export function dccChatHostsFor(key: string): DccChatHost[] {
  return [...(hosts.get(key) ?? [])];
}

export function dccChatHostsForUser(userId: number): DccChatHost[] {
  const prefix = `${userId}:`;
  const out: DccChatHost[] = [];
  for (const [key, set] of hosts) if (key.startsWith(prefix)) out.push(...set);
  return out;
}

/** Tests only. */
export function resetDccChatHosts(): void {
  hosts.clear();
}
