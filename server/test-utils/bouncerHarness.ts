// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Integration harness for the built-in bouncer: the real listener on an
// ephemeral port, a fake upstream IrcConnection injected into ircManager, and
// a real TCP socket driven as an attaching client would.

import net from 'net';
import { REDACTION_CAP } from '../../shared/redaction.js';
import { CHANNEL_RENAME_CAP } from '../../shared/channelRename.js';
import tls from 'tls';
import { EventEmitter, once } from 'node:events';
import ircManager from '../services/irc/ircManager.js';
import {
  startBouncer,
  stopBouncer,
  resetAuthThrottle,
  attachedSessionCount,
  parseClientLine,
} from '../services/bouncer/bouncer.js';
import { MonitorList } from '../services/irc/monitorList.js';
import type { MonitorSync } from '../services/irc/monitorList.js';
import { createUser, setPasswordHash } from '../db/users.js';
import { hashPassword } from '../services/auth/password.js';
import { createToken } from '../db/apiTokens.js';
import { createNetwork, deleteNetwork, listNetworksForUser } from '../db/networks.js';
import type { Network } from '../db/networks.js';
import type { User } from '../db/users.js';

export interface FakeChannel {
  name: string;
  topic: string | null;
  members: Map<string, FakeMember>;
  modes: Set<string>;
}

// The optional fields are unknown until a test sets them, as on a real connection.
export interface FakeMember {
  nick: string;
  modes: string[];
  account?: string | null;
  user?: string | null;
  host?: string | null;
}

// The bouncer offers its pass-through caps only while the bound network has
// them; replace `upstream.client.network.cap.enabled` to model a network without some.
export const UPSTREAM_CAPS = [
  'cap-notify',
  'batch',
  'multi-prefix',
  'message-tags',
  'away-notify',
  'invite-notify',
  'account-notify',
  'account-tag',
  'server-time',
  'userhost-in-names',
  'extended-join',
  'chghost',
  'echo-message',
  'extended-monitor',
  'draft/metadata-2',
  REDACTION_CAP,
  CHANNEL_RENAME_CAP,
];

// Covers only what bouncer.ts reads of IrcConnection.
export class FakeUpstream {
  state = 'connected';
  network: Network | null = null;
  currentNick = 'tester';
  registrationLines: string[] = [];
  channels = new Map<string, FakeChannel>();
  // Lines sent upstream via raw(), plus the PART lines part() writes.
  rawSent: string[] = [];
  // Gates client-only tag relay; false exercises the non-IRCv3 strip path.
  messageTags = true;
  // MONITOR state; the list is shared by attached clients. Lurker's own nicks aren't modelled.
  useMonitor = true;
  isupportComplete = true;
  monitorLimit = 100;
  readonly monitor = new MonitorList((line) => this.raw(line));
  // Null leaves the bouncer to stamp untimed lines itself.
  lineArrivedAt: Date | null = null;
  // Null sends the relayed line to every client; set it to model a reply.
  replyOwner: import('../services/irc/replyRouter.js').ReplyOwner | null = null;
  // Null relays a CTCP request like any other line; 'lurker' or 'nobody' keeps
  // it from clients.
  ctcpAnswerer: import('../services/irc/ctcp.js').CtcpAnswerer | null = null;
  readonly replies = {
    dropClient: (_client: import('../services/irc/replyRouter.js').ReplyClient): void => {},
  };
  // Channels whose NAMES haven't arrived, folded.
  readonly pendingNames = new Set<string>();
  membersPending = (name: string): boolean => this.pendingNames.has(name.toLowerCase());
  channelState = (name: string): FakeChannel | undefined => this.channels.get(name.toLowerCase());
  isChannelJoined = (name: string): boolean => this.channels.has(name.toLowerCase());
  // No JOIN ever awaits its echo here, so this reduces to membership.
  mayBeJoined = (name: string): boolean => this.isChannelJoined(name);
  // With no JOIN in flight, a close always sends its own PART.
  cancelPendingJoin = (): boolean => false;
  isLeaving = (): boolean => false;
  // True while an engine re-attach replays the session.
  restoring = false;
  // IRCv3 metadata (#607): null limits mean the cap is off.
  metadataLimits = (): null => null;
  readonly metadataKeys: string[] = [];
  addMetadataKeys = (keys: string[]): void => {
    this.metadataKeys.push(...keys);
  };
  userMetadataRecord = (_nick: string): Record<string, string> | null => null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any;

  constructor(nick = 'tester') {
    this.currentNick = nick;
    const client = new EventEmitter();
    // Several attached sessions listen on one upstream; avoids Node's listener warning.
    client.setMaxListeners(100);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).user = { username: nick, host: 'fake.host' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (client as any).network = {
      options: {
        PREFIX: [
          { mode: 'o', symbol: '@' },
          { mode: 'v', symbol: '+' },
        ],
      },
      cap: { enabled: [...UPSTREAM_CAPS] },
    };
    this.client = client;
  }

  // The real one applies flood protection (#1193); the fake keeps its row in step.
  networkEdited(network: Network): void {
    if (this.network) this.network.flood_protection = network.flood_protection;
  }

  raw(line: string): void {
    this.rawSent.push(line);
  }

  // Membership is not dropped here: on a real connection the PART echo leaves
  // the channel, so a test models that itself (channels.delete).
  part(channel: string, reason?: string): void {
    this.rawSent.push(reason ? `PART ${channel} :${reason}` : `PART ${channel}`);
  }

  dispose(): void {}
  announceOwnQuit(): void {}

  supportsMessageTags(): boolean {
    return this.messageTags;
  }

  supportsRedaction(): boolean {
    return (this.client.network?.cap?.enabled ?? []).includes(REDACTION_CAP);
  }

  // Skips IrcConnection.sendTyping's gates (a refused target, an offline peer).
  sendTyping(target: string, state: string): void {
    this.rawSent.push(`@+typing=${state} TAGMSG ${target}`);
  }

  syncMonitor(): MonitorSync | null {
    if (!this.useMonitor || this.state !== 'connected') return null;
    return this.monitor.sync([], this.monitorLimit);
  }

  // A MONITOR reply also updates the list, as IrcConnection's handlers do after
  // irc-framework emits the raw line.
  pushUpstream(line: string): void {
    this.client.emit('raw', { from_server: true, line });
    const msg = parseClientLine(line);
    if (!msg) return;
    const targets = msg.params[msg.command === '734' ? 2 : 1] ?? '';
    const nicks = targets.split(',').map((t) => t.split('!')[0]);
    if (msg.command === '730') this.monitor.noteStatus(nicks, true);
    else if (msg.command === '731') this.monitor.noteStatus(nicks, false);
    else if (msg.command === '734') this.monitor.noteRefused(nicks);
  }

  addChannel(name: string, opts: { topic?: string; members?: string[] } = {}): FakeChannel {
    const members = new Map<string, FakeMember>();
    for (const raw of opts.members ?? []) {
      const modes: string[] = [];
      let nick = raw;
      if (nick.startsWith('@')) {
        modes.push('o');
        nick = nick.slice(1);
      } else if (nick.startsWith('+')) {
        modes.push('v');
        nick = nick.slice(1);
      }
      members.set(nick.toLowerCase(), { nick, modes });
    }
    const ch: FakeChannel = {
      name,
      topic: opts.topic ?? null,
      members,
      modes: new Set(),
    };
    this.channels.set(name.toLowerCase(), ch);
    return ch;
  }
}

export interface HarnessAccount {
  user: User;
  network: Network;
  password: string;
  token: string;
  upstream: FakeUpstream;
}

let accountSeq = 0;

/** Injects a live FakeUpstream so getConnection() finds it connected, with no real socket. */
export function seedAccount(
  opts: {
    password?: string;
    nick?: string;
    networkName?: string;
    upstream?: FakeUpstream;
  } = {},
): HarnessAccount {
  accountSeq += 1;
  const username = `bnc_user_${accountSeq}`;
  const password = opts.password ?? 'hunter2hunter2';
  const nick = opts.nick ?? `nick${accountSeq}`;
  const networkName = opts.networkName ?? 'libera';

  const user = createUser(username);
  setPasswordHash(user.id, hashPassword(password));
  const token = createToken({ userId: user.id, name: 'bnc', scope: 'read-write' }).token;
  const network = createNetwork(user.id, {
    name: networkName,
    host: 'irc.example.test',
    port: 6697,
    tls: true,
    nick,
  } as Parameters<typeof createNetwork>[1])!;

  const upstream = opts.upstream ?? new FakeUpstream(nick);
  upstream.network = network;
  ircManager.connectionsForUser(user.id).set(network.id, upstream as never);

  return { user, network, password, token, upstream };
}

export function dropNetworks(user: User): void {
  for (const network of listNetworksForUser(user.id)) {
    ircManager.connectionsForUser(user.id).delete(network.id);
    deleteNetwork(network.id, user.id);
  }
}

export function attachedFor(acct: HarnessAccount): number {
  return attachedSessionCount(acct.user.id, acct.network.id);
}

/** Like IrcConnection.setState, the connection's state moves before the event goes out. */
export function emitNetworkState(
  userId: number,
  networkId: number,
  state: string,
  extra: Record<string, unknown> = {},
): void {
  const conn = ircManager.getConnection(userId, networkId);
  if (conn) conn.state = state;
  ircManager.emit('event', { userId, networkId, type: 'state', state, ...extra });
}

export function seedNetwork(
  user: User,
  opts: { networkName: string; nick?: string; upstream?: FakeUpstream },
): { network: Network; upstream: FakeUpstream } {
  const nick = opts.nick ?? 'nick';
  const network = createNetwork(user.id, {
    name: opts.networkName,
    host: 'irc.example.test',
    port: 6697,
    tls: true,
    nick,
  } as Parameters<typeof createNetwork>[1])!;
  const upstream = opts.upstream ?? new FakeUpstream(nick);
  upstream.network = network;
  ircManager.connectionsForUser(user.id).set(network.id, upstream as never);
  return { network, upstream };
}

export class BouncerClient {
  readonly socket: net.Socket;
  readonly lines: string[] = [];
  private buf = '';
  private waiters: Array<{ pred: (line: string) => boolean; resolve: (line: string) => void }> = [];

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.onData(chunk));
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf('\n')) !== -1) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      this.lines.push(line);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        if (this.waiters[i].pred(line)) {
          this.waiters[i].resolve(line);
          this.waiters.splice(i, 1);
        }
      }
    }
  }

  send(line: string): void {
    this.socket.write(line + '\r\n');
  }

  /** Matches lines already received too. */
  waitFor(pred: (line: string) => boolean, timeoutMs = 2000): Promise<string> {
    const existing = this.lines.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`timeout waiting for line; got:\n${this.lines.join('\n')}`));
      }, timeoutMs);
      timer.unref?.();
      this.waiters.push({
        pred,
        resolve: (line) => {
          clearTimeout(timer);
          resolve(line);
        },
      });
    });
  }

  waitForCommand(command: string, timeoutMs = 2000): Promise<string> {
    const cmd = command.toUpperCase();
    return this.waitFor((line) => commandOf(line) === cmd, timeoutMs);
  }

  close(): void {
    this.socket.destroy();
  }
}

export function commandOf(line: string): string {
  return parseClientLine(line)?.command ?? '';
}

export interface Harness {
  port: number;
  connect(): Promise<BouncerClient>;
  stop(): void;
}

/**
 * TLS is the production default and the protocol tests speak plain IRC, so
 * this forces plaintext (LURKER_BOUNCER_TLS=off) unless `tls: true`; then the
 * listener is self-signed TLS and connect() skips cert validation.
 */
export async function startHarness({
  tls: useTls = false,
}: { tls?: boolean } = {}): Promise<Harness> {
  if (useTls) delete process.env.LURKER_BOUNCER_TLS;
  else process.env.LURKER_BOUNCER_TLS = 'off';
  const srv = await startBouncer(0, '127.0.0.1');
  if (!srv) throw new Error('bouncer already started');
  // If the server already bound, 'listening' has fired and once() would hang.
  if (!srv.listening) await once(srv, 'listening');
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('no bouncer address');
  const port = addr.port;
  const clients: BouncerClient[] = [];
  return {
    port,
    async connect(): Promise<BouncerClient> {
      const socket = useTls
        ? tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false })
        : net.connect({ port, host: '127.0.0.1' });
      await once(socket, useTls ? 'secureConnect' : 'connect');
      const client = new BouncerClient(socket);
      clients.push(client);
      return client;
    },
    stop(): void {
      for (const c of clients) c.close();
      resetAuthThrottle();
      stopBouncer();
      // Later tests share this worker's env.
      delete process.env.LURKER_BOUNCER_TLS;
    },
  };
}
