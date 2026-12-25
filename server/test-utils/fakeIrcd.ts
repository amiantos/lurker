// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A small IRC server for tests: the engine holds a TCP socket and CI has no
// ircd. Not a faithful one: replies take the simplest form a real server sends,
// and anything unimplemented answers 421 so a stray test fails loudly.
// A WHOIS reports 317 (signon time) only to the user asking about themself, as
// ergo does.

import net from 'node:net';
import { REDACTION_CAP } from '../../shared/redaction.js';
import tls from 'node:tls';
import { EventEmitter, once } from 'node:events';
import { generate as generateSelfSigned } from 'selfsigned';
import { ircLineParser } from 'irc-framework';
import { CHANNEL_PREFIX_CHARS, isChannelTarget } from '../../shared/channels.js';
import { stripFormatting } from '../../shared/textMatch.js';

export interface FakeIrcdOptions {
  tls?: boolean;
  // Strips mIRC formatting from every relayed PRIVMSG/NOTICE, the sender's own
  // echo included, as UnrealIRCd's +S or InspIRCd's stripcolor does. A stripped
  // echo breaks a byte-exact echo match (#612).
  stripFormatting?: boolean;
  // Advertised in CAP LS, in place of DEFAULT_CAPS.
  caps?: string[];
  // Lets a client REDACT any line, as a channel op may on ergo; otherwise only
  // its own (#1013).
  redactAny?: boolean;
  // false → 422 instead of a MOTD.
  motd?: boolean;
  // Extra numbered 372 lines. Every tenth is short, so a consumer that caps the
  // MOTD by testing each line against its remaining headroom skips a long line
  // and keeps a later short one: truncation with holes.
  motdPadLines?: number;
  // Renames every client during registration (between 005 and the MOTD), as
  // nick enforcement or a SANICK would.
  burstNickTo?: string;
  // Raw lines injected in the same place, per client so a line can carry its
  // hostmask. They bypass the fake's bookkeeping: an injected JOIN does not make
  // the client a member (a PART answers 442, NAMES answers empty).
  burstLines?: (c: FakeClient) => string[];
  serverName?: string;
  // Default `fake.host`; a long one for the line-budget tests (#1043).
  clientHost?: string;
  network?: string;
  // Requests a certificate from every TLS client and records its hash without
  // verifying a chain, as an ircd doing CertFP does. Needs `tls`.
  requestClientCert?: boolean;
  // Advertises `sasl=<mechanisms>` and answers AUTHENTICATE. `true` means
  // PLAIN + EXTERNAL.
  sasl?: boolean | { mechanisms: string[] };
  // Caps advertised but NAKed when requested. A REQ is all-or-nothing, so a
  // batch containing one is NAKed whole.
  refuse?: string[];
  // Advertises WHOX and answers WHO with a 352 per channel member (a 354 for
  // `WHO <mask> %<fields>[,<token>]`) before the 315.
  whox?: boolean;
  // Follow a channel's 324 with its 329 (RPL_CREATIONTIME), as most ircds do.
  creationTime?: boolean;
  // Extra ISUPPORT tokens for the 005 (e.g. `CLIENTTAGDENY=*`).
  isupport?: string[];
  // draft/metadata-2 as ergo speaks it: live changes as 761/766 to subscribed
  // clients sharing a channel, a SUB answered with a 770 and a `774 * *ALL`
  // asking for a SYNC, lists and syncs as `metadata` batches.
  metadata?: boolean;
  // The metadata cap's value, in place of the default limits (soju sends
  // `before-connect,max-keys=0,max-value-bytes=1`).
  metadataCapValue?: string;
  // Keeps history and serves `draft/chathistory` (#1283): BETWEEN, AFTER, LATEST
  // and TARGETS, bounds exclusive, over-limit requests refused as soju does.
  // `end`: `draft/chathistory-end` on a last page (ergo sends it, soju doesn't).
  // `fail`: every request answers that FAIL code. `autoreplay`: a channel's last
  // N lines pushed at JOIN to a client without the cap, as ergo does.
  // `advertise: false`: the cap stays out of CAP LS. `events`: joins, parts,
  // quits, nick changes, kicks and topics are kept too, as ergo does.
  // `draft/event-playback` is offered whenever history is kept: a client without
  // it gets events and TAGMSGs as a PRIVMSG from HistServ, as ergo renders them.
  chathistory?:
    | boolean
    | {
        limit?: number;
        end?: boolean;
        fail?: string;
        autoreplay?: number;
        advertise?: boolean;
        events?: boolean;
      };
}

export interface HistoryLine {
  time: string;
  msgid: string;
  line: string;
  clientTags: string[];
  // A DM's two parties, so a TARGETS names the other one.
  peers?: [string, string];
  // For an event: the sentence ergo's HistServ renders for a client without
  // draft/event-playback.
  histserv?: string;
}

export interface FakeClient {
  socket: net.Socket;
  nick: string | null;
  user: string | null;
  registered: boolean;
  signon: number;
  // The message of an AWAY in force, which a WHOIS and a PRIVMSG answer with a 301.
  away: string | null;
  caps: Set<string>;
  capNegotiating: boolean;
  channels: Set<string>;
  // SHA-256 of the presented certificate, bare lowercase hex, the form services
  // register. Null when none was presented.
  certfp: string | null;
  // Set between AUTHENTICATE <mech> and the outcome.
  saslMech: string | null;
  account: string | null;
  metadataSubs: Set<string>;
  // Every line this client sent, in order.
  sent: string[];
  // Set by silence(): the server says nothing more to this client, as on a link
  // that died without a FIN. `sent` still records its lines.
  silenced?: boolean;
}

const METADATA_KEY_RE = /^[a-z0-9_./-]+$/;

export const DEFAULT_CAPS = [
  'server-time',
  'message-tags',
  'batch',
  'multi-prefix',
  'away-notify',
  'account-notify',
  'extended-join',
  'chghost',
  'cap-notify',
  'userhost-in-names',
  'echo-message',
];

// The end-of-list numeric per list mode letter. The lists are always empty.
const LIST_ENDS: Record<string, string | undefined> = { b: '368', e: '349', I: '347' };

// `*` → null (LATEST only), `timestamp=<iso>` → the time, anything else undefined.
function chathistoryBound(s: string | undefined): string | null | undefined {
  if (s === '*') return null;
  if (!s || !s.startsWith('timestamp=')) return undefined;
  return s.slice('timestamp='.length);
}

// `sasl=PLAIN,EXTERNAL` → `sasl`.
function capName(cap: string): string {
  return cap.split('=')[0];
}

function peerCertFingerprint(socket: net.Socket): string | null {
  if (!(socket instanceof tls.TLSSocket)) return null;
  const peer = socket.getPeerCertificate();
  if (!peer || !peer.fingerprint256) return null;
  return peer.fingerprint256.replace(/:/g, '').toLowerCase();
}

export class FakeIrcd extends EventEmitter {
  readonly clients: FakeClient[] = [];
  readonly registrations: Array<{ nick: string; at: number }> = [];
  readonly topics = new Map<string, string>();
  // A channel's lines under its lowercase name, a DM's under dmKey, oldest first.
  readonly history = new Map<string, HistoryLine[]>();
  // Fingerprint → account. SASL EXTERNAL succeeds only for a client whose
  // certfp is in here.
  readonly certfpAccounts = new Map<string, string>();
  // account → password, for SASL PLAIN.
  readonly saslAccounts = new Map<string, string>();
  // Metadata per target (lowercase nick or channel): key → value.
  readonly metadata = new Map<string, Map<string, string>>();
  // ergo's own-nick SET throttle, scripted: the next N SETs on yourself are
  // refused `FAIL METADATA RATE_LIMITED <target> <key> <retry-after>`.
  metadataSetsToThrottle = 0;
  metadataRetryAfter = '1';
  // Return true to swallow a client command with no reply of any kind.
  hold: ((cmd: string, params: string[], c: FakeClient) => boolean) | null = null;
  private msgidCounter = 0;
  // Sender per minted msgid, what a REDACT is judged against (#1013). A deleted
  // line's entry goes, so a second REDACT answers UNKNOWN_MSGID as ergo does.
  private readonly msgidOwner = new Map<string, string>();
  private server!: net.Server;
  port = 0;
  private readonly caps: string[];
  private readonly serverName: string;
  private readonly network: string;

  private constructor(private readonly opts: FakeIrcdOptions) {
    super();
    this.caps = [...(opts.caps ?? DEFAULT_CAPS)];
    if (opts.sasl) {
      const mechanisms =
        typeof opts.sasl === 'object' ? opts.sasl.mechanisms : ['PLAIN', 'EXTERNAL'];
      // irc-framework reads the mechanism list off the cap's value and refuses
      // a mechanism that isn't there.
      this.caps.push(`sasl=${mechanisms.join(',')}`);
    }
    if (opts.metadata)
      this.caps.push(
        `draft/metadata-2=${opts.metadataCapValue ?? 'max-subs=10,max-keys=10,max-value-bytes=512'}`,
      );
    if (opts.chathistory) {
      if (typeof opts.chathistory !== 'object' || opts.chathistory.advertise !== false) {
        this.caps.push('draft/chathistory');
      }
      this.caps.push('draft/event-playback');
    }
    this.serverName = opts.serverName ?? 'fake.test';
    this.network = opts.network ?? 'FakeNet';
  }

  private chathistoryOpts(): {
    limit: number;
    end: boolean;
    fail?: string;
    autoreplay: number;
    events: boolean;
  } | null {
    const o = this.opts.chathistory;
    if (!o) return null;
    const given = typeof o === 'object' ? o : {};
    return {
      limit: given.limit ?? 100,
      end: !!given.end,
      fail: given.fail,
      autoreplay: given.autoreplay ?? 0,
      events: !!given.events,
    };
  }

  static async start(opts: FakeIrcdOptions = {}): Promise<FakeIrcd> {
    const ircd = new FakeIrcd(opts);
    if (opts.tls) {
      const pems = await generateSelfSigned([{ name: 'commonName', value: 'localhost' }], {
        keySize: 2048,
        algorithm: 'sha256',
        extensions: [
          {
            name: 'subjectAltName',
            altNames: [
              { type: 2, value: 'localhost' },
              { type: 7, ip: '127.0.0.1' },
            ],
          },
        ],
      });
      ircd.server = tls.createServer(
        {
          key: pems.private,
          cert: pems.cert,
          requestCert: !!opts.requestClientCert,
          // A CertFP client cert is self-signed; verifying it would reject it.
          rejectUnauthorized: false,
        },
        (s) => ircd.accept(s),
      );
    } else {
      ircd.server = net.createServer((s) => ircd.accept(s));
    }
    await new Promise<void>((resolve) => ircd.server.listen(0, '127.0.0.1', resolve));
    ircd.port = (ircd.server.address() as net.AddressInfo).port;
    return ircd;
  }

  async close(): Promise<void> {
    for (const c of this.clients) c.socket.destroy();
    this.server.close();
  }

  client(nick: string): FakeClient | undefined {
    const lower = nick.toLowerCase();
    return this.clients.find((c) => c.nick?.toLowerCase() === lower && !c.socket.destroyed);
  }

  async waitForRegistration(nick: string, timeoutMs = 5000): Promise<FakeClient> {
    const existing = this.client(nick);
    if (existing?.registered) return existing;
    return this.waitFor(() => {
      const c = this.client(nick);
      return c?.registered ? c : undefined;
    }, timeoutMs);
  }

  async waitForLine(
    pred: (line: string, client: FakeClient) => boolean,
    timeoutMs = 5000,
  ): Promise<string> {
    return this.waitFor(() => {
      for (const c of this.clients) {
        const hit = c.sent.find((l) => pred(l, c));
        if (hit) return hit;
      }
      return undefined;
    }, timeoutMs);
  }

  private waitFor<T>(probe: () => T | undefined, timeoutMs: number): Promise<T> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const tick = () => {
        const v = probe();
        if (v !== undefined) return resolve(v);
        if (Date.now() > deadline) return reject(new Error('fakeIrcd: timed out waiting'));
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  ping(nick: string, token = 'fake'): void {
    const c = this.client(nick);
    if (c) this.raw(c, `PING :${token}`);
  }

  // From a synthetic peer, to every message-tags client on the target.
  // `clientTags` are already escaped and `+`-prefixed.
  tagmsg(from: string, target: string, clientTags: string[]): string {
    const msgid = `m${++this.msgidCounter}`;
    this.msgidOwner.set(msgid, from);
    const line = `:${from}!~${from}@peer.fake TAGMSG ${target}`;
    const time = new Date().toISOString();
    this.record(target, from, { time, msgid, line, clientTags });
    const recipients = isChannelTarget(target)
      ? this.members(target)
      : [this.client(target)].filter((c): c is FakeClient => !!c);
    for (const c of recipients) {
      if (c.caps.has('message-tags')) this.tagged(c, line, msgid, clientTags, time);
    }
    return msgid;
  }

  // A PRIVMSG from a synthetic peer. `clientTags` as on tagmsg().
  say(from: string, target: string, text: string, clientTags: string[] = []): string {
    const msgid = `m${++this.msgidCounter}`;
    this.msgidOwner.set(msgid, from);
    const body = this.opts.stripFormatting ? stripFormatting(text) : text;
    const line = `:${from}!~${from}@peer.fake PRIVMSG ${target} :${body}`;
    const time = new Date().toISOString();
    this.record(target, from, { time, msgid, line, clientTags });
    if (isChannelTarget(target)) {
      for (const c of this.members(target)) this.tagged(c, line, msgid, clientTags, time);
    } else {
      const c = this.client(target);
      if (c) this.tagged(c, line, msgid, clientTags, time);
    }
    return msgid;
  }

  private static dmKey(a: string, b: string): string {
    return 'dm:' + [a.toLowerCase(), b.toLowerCase()].toSorted().join('|');
  }

  // Kept whether or not anyone received it: a peer talking in a channel the
  // client has dropped out of is the gap.
  private record(target: string, from: string, entry: HistoryLine): void {
    if (!this.chathistoryOpts()) return;
    const key = isChannelTarget(target) ? target.toLowerCase() : FakeIrcd.dmKey(from, target);
    const lines = this.history.get(key) ?? [];
    if (!isChannelTarget(target)) entry.peers = [from, target];
    lines.push(entry);
    this.history.set(key, lines);
  }

  // ZNC's playback at attach (Chan.cpp): a `znc.in/playback` batch, each line
  // with its original `@time` and no msgid. A bare string is stamped now.
  zncPlayback(
    nick: string,
    target: string,
    lines: Array<Pick<HistoryLine, 'time' | 'line'> | string>,
  ): void {
    const c = this.client(nick);
    if (!c) return;
    const ref = `znc${++this.msgidCounter}`;
    this.raw(c, `:znc.in BATCH +${ref} znc.in/playback ${target}`);
    for (const l of lines) {
      const entry = typeof l === 'string' ? { time: new Date().toISOString(), line: l } : l;
      this.raw(c, `@batch=${ref};time=${entry.time} ${entry.line}`);
    }
    this.raw(c, `:znc.in BATCH -${ref}`);
  }

  // Written whether `c` asked or not (ergo's autoreplay at JOIN is unasked).
  // Without draft/event-playback, ergo answers events and TAGMSGs as a HistServ
  // PRIVMSG under a munged msgid, and leaves them out of its replay at JOIN.
  private historyBatch(
    c: FakeClient,
    target: string,
    lines: HistoryLine[],
    last: boolean,
    asked = true,
  ): void {
    const opts = this.chathistoryOpts()!;
    const ref = `h${++this.msgidCounter}`;
    const endTag = last && opts.end ? '@draft/chathistory-end ' : '';
    this.raw(c, `${endTag}:${this.serverName} BATCH +${ref} chathistory ${target}`);
    const playback = c.caps.has('draft/event-playback');
    for (const l of lines) {
      const sender = l.line.startsWith(':') ? l.line.slice(1).split('!')[0] : '*';
      const histserv = l.histserv ?? (/ TAGMSG /.test(l.line) ? `${sender} sent a TAGMSG` : null);
      if (histserv !== null && !playback) {
        if (!asked) continue;
        this.raw(
          c,
          `@batch=${ref};time=${l.time};msgid=_${l.msgid} :HistServ!HistServ@${this.serverName} PRIVMSG ${target} :${histserv}`,
        );
        continue;
      }
      const tags = [`batch=${ref}`, `time=${l.time}`, `msgid=${l.msgid}`, ...l.clientTags];
      this.raw(c, `@${tags.join(';')} ${l.line}`);
    }
    this.raw(c, `:${this.serverName} BATCH -${ref}`);
  }

  // Under opts.chathistory.events, keeps the event's line and its HistServ
  // sentence. The live line carries the same msgid and time.
  private event(
    channel: string,
    actor: string,
    line: string,
    histserv: string,
    stamp = { msgid: `m${++this.msgidCounter}`, time: new Date().toISOString() },
  ): { msgid: string; time: string } {
    if (this.chathistoryOpts()?.events) {
      this.record(channel, actor, { ...stamp, line, clientTags: [], histserv });
    }
    return stamp;
  }

  private chathistoryFail(c: FakeClient, code: string, sub: string, rest: string[]): void {
    const tail = rest.length ? ' ' + rest.join(' ') : '';
    this.raw(
      c,
      `:${this.serverName} FAIL CHATHISTORY ${code} ${sub || '*'}${tail} :Messages could not be retrieved`,
    );
  }

  // The subset the spec's reconnect recipe needs. Bounds are exclusive; a batch
  // is always oldest-first.
  private onChathistory(c: FakeClient, p: string[]): void {
    const opts = this.chathistoryOpts();
    if (!opts) return this.num(c, '421', 'CHATHISTORY', 'Unknown command');
    const sub = (p[0] ?? '').toUpperCase();
    if (opts.fail)
      return this.chathistoryFail(c, opts.fail, sub, sub === 'TARGETS' ? [] : [p[1] ?? '*']);
    const bound = chathistoryBound;
    const limitOf = (s: string | undefined): number | undefined => {
      const n = Number(s);
      return Number.isInteger(n) && n > 0 && n <= opts.limit ? n : undefined;
    };
    if (sub === 'TARGETS') {
      const from = bound(p[1]);
      const to = bound(p[2]);
      const limit = limitOf(p[3]);
      if (!from || !to || !limit) return this.chathistoryFail(c, 'INVALID_PARAMS', sub, []);
      const [lo, hi] = from < to ? [from, to] : [to, from];
      const found: Array<{ target: string; time: string }> = [];
      for (const [key, lines] of this.history) {
        const newest = lines[lines.length - 1];
        if (!newest || !(newest.time > lo && newest.time < hi)) continue;
        if (key.startsWith('dm:')) {
          const peers = newest.peers ?? ['', ''];
          const mine = (c.nick ?? '').toLowerCase();
          const other = peers.find((n) => n.toLowerCase() !== mine);
          if (!peers.some((n) => n.toLowerCase() === mine) || !other) continue;
          found.push({ target: other, time: newest.time });
        } else {
          if (!c.channels.has(key)) continue;
          found.push({ target: key, time: newest.time });
        }
      }
      found.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
      const page = found.slice(0, limit);
      const ref = `t${++this.msgidCounter}`;
      this.raw(c, `:${this.serverName} BATCH +${ref} draft/chathistory-targets`);
      for (const f of page) {
        this.raw(c, `@batch=${ref} :${this.serverName} CHATHISTORY TARGETS ${f.target} ${f.time}`);
      }
      this.raw(c, `:${this.serverName} BATCH -${ref}`);
      return;
    }
    const target = p[1] ?? '';
    if (!target) return this.chathistoryFail(c, 'INVALID_PARAMS', sub, []);
    const key = isChannelTarget(target)
      ? target.toLowerCase()
      : FakeIrcd.dmKey(c.nick ?? '', target);
    if (isChannelTarget(target) && !c.channels.has(key)) {
      return this.chathistoryFail(c, 'INVALID_TARGET', sub, [target]);
    }
    const all = this.history.get(key) ?? [];
    let page: HistoryLine[];
    let last: boolean;
    if (sub === 'BETWEEN') {
      const a = bound(p[2]);
      const b = bound(p[3]);
      const limit = limitOf(p[4]);
      if (!a || !b || !limit) return this.chathistoryFail(c, 'INVALID_PARAMS', sub, [target]);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const within = all.filter((l) => l.time > lo && l.time < hi);
      // Forward from the first bound or backward from it: the first N or the
      // last N, oldest-first either way.
      page = a < b ? within.slice(0, limit) : within.slice(-limit);
      last = within.length <= limit;
    } else if (sub === 'AFTER') {
      const a = bound(p[2]);
      const limit = limitOf(p[3]);
      if (!a || !limit) return this.chathistoryFail(c, 'INVALID_PARAMS', sub, [target]);
      const after = all.filter((l) => l.time > a);
      page = after.slice(0, limit);
      last = after.length <= limit;
    } else if (sub === 'LATEST') {
      const a = bound(p[2]);
      const limit = limitOf(p[3]);
      if (a === undefined || !limit)
        return this.chathistoryFail(c, 'INVALID_PARAMS', sub, [target]);
      const before = a === null ? all : all.filter((l) => l.time > a);
      page = before.slice(-limit);
      last = before.length <= limit;
    } else {
      return this.chathistoryFail(c, 'INVALID_PARAMS', sub, [target]);
    }
    this.historyBatch(c, target, page, last);
  }

  // A REDACT from a synthetic peer (#1013), to every client with the cap on the
  // target.
  redact(from: string, target: string, msgid: string, reason?: string): void {
    this.msgidOwner.delete(msgid);
    for (const lines of this.history.values()) {
      const i = lines.findIndex((l) => l.msgid === msgid);
      if (i !== -1) lines.splice(i, 1);
    }
    this.relayRedact(`${from}!~${from}@peer.fake`, target, msgid, reason, null);
  }

  private relayRedact(
    prefix: string,
    target: string,
    msgid: string,
    reason: string | undefined,
    sender: FakeClient | null,
  ): void {
    const line = `:${prefix} REDACT ${target} ${msgid}` + (reason ? ` :${reason}` : '');
    const recipients = isChannelTarget(target)
      ? this.members(target)
      : [this.client(target), sender].filter((c): c is FakeClient => !!c);
    const seen = new Set<FakeClient>();
    for (const c of recipients) {
      if (seen.has(c) || !c.caps.has(REDACTION_CAP)) continue;
      seen.add(c);
      this.tagged(c, line, `m${++this.msgidCounter}`);
    }
  }

  setTopic(from: string, channel: string, topic: string): void {
    this.topics.set(channel.toLowerCase(), topic);
    const line = `:${from}!~${from}@peer.fake TOPIC ${channel} :${topic}`;
    const stamp = this.event(channel, from, line, `${from} set the channel topic to: ${topic}`);
    for (const c of this.members(channel)) this.tagged(c, line, stamp.msgid, [], stamp.time);
  }

  forceNick(nick: string, newNick: string): void {
    const c = this.client(nick);
    if (c) this.changeNick(c, newNick);
  }

  kick(channel: string, nick: string, by = 'oper'): void {
    const victim = this.client(nick);
    if (!victim) return;
    const line = `:${by}!~${by}@peer.fake KICK ${channel} ${victim.nick} :out`;
    const stamp = this.event(channel, by, line, `${by} kicked ${victim.nick} (out)`);
    for (const c of this.members(channel)) this.tagged(c, line, stamp.msgid, [], stamp.time);
    victim.channels.delete(channel.toLowerCase());
  }

  sendRaw(nick: string, line: string): void {
    const c = this.client(nick);
    if (c) this.raw(c, line);
  }

  // Nothing more is sent, PONGs included, and the socket stays open: a dead route.
  silence(nick: string): void {
    const c = this.client(nick);
    if (c) c.silenced = true;
  }

  drop(nick: string, withError = true): void {
    const c = this.client(nick);
    if (!c) return;
    if (withError) this.raw(c, 'ERROR :Closing Link: dropped by test');
    c.socket.end();
  }

  private accept(socket: net.Socket): void {
    const client: FakeClient = {
      socket,
      nick: null,
      user: null,
      registered: false,
      signon: 0,
      away: null,
      caps: new Set(),
      metadataSubs: new Set(),
      capNegotiating: false,
      channels: new Set(),
      certfp: peerCertFingerprint(socket),
      saslMech: null,
      account: null,
      sent: [],
    };
    this.clients.push(client);
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (line) this.onLine(client, line);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const ch of client.channels) this.partAll(client, ch);
      client.channels.clear();
    });
  }

  private hostmask(c: FakeClient): string {
    return `${c.nick}!~${c.user ?? 'u'}@${this.opts.clientHost ?? 'fake.host'}`;
  }

  private members(channel: string): FakeClient[] {
    const lower = channel.toLowerCase();
    return this.clients.filter((c) => c.channels.has(lower) && !c.socket.destroyed);
  }

  // 'sent' fires only on a real write, so a wire log never shows a line dropped
  // to a destroyed socket.
  private raw(c: FakeClient, line: string): void {
    if (c.socket.destroyed || c.silenced) return;
    c.socket.write(line + '\r\n');
    this.emit('sent', line, c);
  }

  private num(c: FakeClient, code: string, ...params: string[]): void {
    const nick = c.nick ?? '*';
    const last = params.pop();
    const head = params.length ? ' ' + params.join(' ') : '';
    this.raw(
      c,
      `:${this.serverName} ${code} ${nick}${head}${last !== undefined ? ' :' + last : ''}`,
    );
  }

  // `clientTags` are the sender's `+` tags, still escaped, relayed only to a
  // client that negotiated message-tags, as a real server does.
  private tagged(
    c: FakeClient,
    line: string,
    msgid?: string,
    clientTags: string[] = [],
    time = new Date().toISOString(),
  ): void {
    const tags: string[] = [];
    if (c.caps.has('server-time')) tags.push(`time=${time}`);
    if (c.caps.has('message-tags') && msgid) tags.push(`msgid=${msgid}`);
    if (c.caps.has('message-tags')) tags.push(...clientTags);
    this.raw(c, tags.length ? `@${tags.join(';')} ${line}` : line);
  }

  private static clientTagsOf(line: string): string[] {
    if (!line.startsWith('@')) return [];
    const end = line.indexOf(' ');
    return line
      .slice(1, end < 0 ? undefined : end)
      .split(';')
      .filter((t) => t.startsWith('+'));
  }

  private onLine(c: FakeClient, line: string): void {
    c.sent.push(line);
    this.emit('line', line, c);
    const msg = ircLineParser(line);
    if (!msg) return;
    const cmd = String(msg.command || '').toUpperCase();
    const p = msg.params;
    if (this.hold?.(cmd, p, c)) return;
    switch (cmd) {
      case 'CAP':
        return this.onCap(c, p);
      case 'NICK': {
        if (!p[0]) return this.num(c, '431', 'No nickname given');
        if (c.registered) return this.changeNick(c, p[0]);
        c.nick = p[0];
        return this.maybeRegister(c);
      }
      case 'USER':
        c.user = p[0] ?? null;
        return this.maybeRegister(c);
      case 'PASS':
        return;
      case 'AUTHENTICATE':
        return this.onAuthenticate(c, p[0] ?? '');
      case 'PING':
        return this.raw(c, `:${this.serverName} PONG ${this.serverName} :${p[p.length - 1] ?? ''}`);
      case 'PONG':
        return;
      case 'QUIT': {
        const reason = p[0] ? `Quit: ${p[0]}` : 'Quit';
        this.quitFrom(c, reason);
        c.channels.clear();
        this.raw(c, 'ERROR :Closing Link (Quit)');
        c.socket.end();
        return;
      }
    }
    if (!c.registered) return this.num(c, '451', 'You have not registered');
    switch (cmd) {
      case 'JOIN': {
        for (const chan of (p[0] ?? '').split(',').filter(Boolean)) {
          const lower = chan.toLowerCase();
          if (c.channels.has(lower)) continue;
          c.channels.add(lower);
          const joinLine = c.caps.has('extended-join')
            ? `:${this.hostmask(c)} JOIN ${chan} * :${c.user ?? ''}`
            : `:${this.hostmask(c)} JOIN ${chan}`;
          const stamp = this.event(
            chan,
            c.nick ?? '',
            `:${this.hostmask(c)} JOIN ${chan}`,
            `${c.nick} joined the channel`,
          );
          for (const m of this.members(chan)) this.tagged(m, joinLine, stamp.msgid, [], stamp.time);
          const topic = this.topics.get(lower);
          if (topic) this.num(c, '332', chan, topic);
          this.names(c, chan);
          // ergo's autoreplay-on-join: the last N lines, after the NAMES, to
          // a client without the cap (channel.go, HasHistoryCaps).
          const replay = this.chathistoryOpts()?.autoreplay ?? 0;
          if (replay > 0 && !c.caps.has('draft/chathistory')) {
            this.historyBatch(c, chan, (this.history.get(lower) ?? []).slice(-replay), true, false);
          }
        }
        return;
      }
      case 'PART': {
        const chan = p[0] ?? '';
        if (!c.channels.has(chan.toLowerCase()))
          return this.num(c, '442', chan, "You're not on that channel");
        const partLine = `:${this.hostmask(c)} PART ${chan}${p[1] ? ' :' + p[1] : ''}`;
        const stamp = this.event(
          chan,
          c.nick ?? '',
          partLine,
          `${c.nick} left the channel (${p[1] ?? ''})`,
        );
        for (const m of this.members(chan)) this.tagged(m, partLine, stamp.msgid, [], stamp.time);
        c.channels.delete(chan.toLowerCase());
        return;
      }
      case 'NAMES':
        return this.names(c, p[0] ?? '');
      case 'PRIVMSG':
      case 'NOTICE': {
        const target = p[0] ?? '';
        const raw = p[1] ?? '';
        const text = this.opts.stripFormatting ? stripFormatting(raw) : raw;
        const msgid = `m${++this.msgidCounter}`;
        this.msgidOwner.set(msgid, c.nick ?? '');
        const out = `:${this.hostmask(c)} ${cmd} ${target} :${text}`;
        // As a real ircd does, client-only tags are taken only from a
        // message-tags sender.
        const clientTags = c.caps.has('message-tags') ? FakeIrcd.clientTagsOf(line) : [];
        const time = new Date().toISOString();
        this.record(target, c.nick ?? '', { time, msgid, line: out, clientTags });
        if (isChannelTarget(target)) {
          for (const m of this.members(target)) {
            if (m !== c || c.caps.has('echo-message')) this.tagged(m, out, msgid, clientTags, time);
          }
        } else {
          const m = this.client(target);
          if (!m) return this.num(c, '401', target, 'No such nick/channel');
          this.tagged(m, out, msgid, clientTags, time);
          if (c.caps.has('echo-message')) this.tagged(c, out, msgid, clientTags, time);
          if (cmd === 'PRIVMSG' && m.away !== null) this.num(c, '301', m.nick!, m.away);
        }
        return;
      }
      // Only a client that negotiated message-tags may send or receive a TAGMSG.
      case 'TAGMSG': {
        if (!c.caps.has('message-tags')) return this.num(c, '421', 'TAGMSG', 'Unknown command');
        const target = p[0] ?? '';
        const msgid = `m${++this.msgidCounter}`;
        this.msgidOwner.set(msgid, c.nick ?? '');
        const clientTags = FakeIrcd.clientTagsOf(line);
        const out = `:${this.hostmask(c)} TAGMSG ${target}`;
        const time = new Date().toISOString();
        this.record(target, c.nick ?? '', { time, msgid, line: out, clientTags });
        const deliver = (m: FakeClient) => {
          if (m.caps.has('message-tags')) this.tagged(m, out, msgid, clientTags, time);
        };
        if (isChannelTarget(target)) {
          for (const m of this.members(target)) {
            if (m !== c || c.caps.has('echo-message')) deliver(m);
          }
        } else {
          const m = this.client(target);
          if (!m) return this.num(c, '401', target, 'No such nick/channel');
          deliver(m);
          if (c.caps.has('echo-message')) deliver(c);
        }
        return;
      }
      case 'TOPIC': {
        const chan = p[0] ?? '';
        if (p.length < 2) {
          const t = this.topics.get(chan.toLowerCase());
          return t ? this.num(c, '332', chan, t) : this.num(c, '331', chan, 'No topic is set');
        }
        this.topics.set(chan.toLowerCase(), p[1]);
        const topicLine = `:${this.hostmask(c)} TOPIC ${chan} :${p[1]}`;
        const stamp = this.event(
          chan,
          c.nick ?? '',
          topicLine,
          `${c.nick} set the channel topic to: ${p[1]}`,
        );
        for (const m of this.members(chan)) this.tagged(m, topicLine, stamp.msgid, [], stamp.time);
        return;
      }
      case 'WHOIS': {
        const target = this.client(p[p.length - 1] ?? '');
        if (!target) return this.num(c, '401', p[0] ?? '', 'No such nick/channel');
        this.num(c, '311', target.nick!, `~${target.user}`, 'fake.host', '*', target.user ?? '');
        if (target.away !== null) this.num(c, '301', target.nick!, target.away);
        if (target === c) {
          this.num(c, '317', target.nick!, '0', String(target.signon), 'seconds idle, signon time');
        }
        this.num(c, '318', target.nick!, 'End of /WHOIS list');
        return;
      }
      case 'MODE': {
        if (isChannelTarget(p[0]) && p.length === 1) {
          this.num(c, '324', p[0], '+nt');
          if (this.opts.creationTime) this.num(c, '329', p[0], '1700000000');
          return;
        }
        // A list query: `MODE #chan b`, or `+b` with no mask.
        const listEnd =
          isChannelTarget(p[0]) && p.length === 2 ? LIST_ENDS[p[1].replace(/^\+/, '')] : undefined;
        if (listEnd) return this.num(c, listEnd, p[0], 'End of list');
        return;
      }
      case 'WHO':
        return this.who(c, p[0] ?? '*', p[1]);
      case 'LIST': {
        this.num(c, '321', 'Channel', 'Users  Name');
        for (const chan of this.channelNames()) {
          this.num(c, '322', chan, String(this.members(chan).length), this.topics.get(chan) ?? '');
        }
        return this.num(c, '323', 'End of /LIST');
      }
      case 'AWAY':
        c.away = p[0] || null;
        return p[0]
          ? this.num(c, '306', 'You have been marked as being away')
          : this.num(c, '305', 'You are no longer marked as being away');
      case 'MONITOR':
        return;
      case 'METADATA':
        return this.onMetadata(c, p);
      case 'KICK': {
        const chan = p[0] ?? '';
        const victim = this.client(p[1] ?? '');
        if (!victim || !victim.channels.has(chan.toLowerCase())) return;
        const kickLine = `:${this.hostmask(c)} KICK ${chan} ${victim.nick} :${p[2] ?? 'kicked'}`;
        const stamp = this.event(
          chan,
          c.nick ?? '',
          kickLine,
          `${c.nick} kicked ${victim.nick} (${p[2] ?? 'kicked'})`,
        );
        for (const m of this.members(chan)) this.tagged(m, kickLine, stamp.msgid, [], stamp.time);
        victim.channels.delete(chan.toLowerCase());
        return;
      }
      case 'MOTD':
        return this.sendMotd(c);
      // draft/message-redaction with ergo's rules (#1013): own lines only unless
      // `redactAny`, and an unminted or already deleted msgid does not exist.
      // The REDACT also goes back to the sender: that echo is what a client acts on.
      case 'REDACT': {
        if (!c.caps.has(REDACTION_CAP)) return this.num(c, '421', 'REDACT', 'Unknown command');
        const target = p[0] ?? '';
        const msgid = p[1] ?? '';
        const owner = this.msgidOwner.get(msgid);
        if (owner === undefined) {
          return this.raw(
            c,
            `:${this.serverName} FAIL REDACT UNKNOWN_MSGID ${target} ${msgid} :This message does not exist or is too old`,
          );
        }
        if (owner.toLowerCase() !== (c.nick ?? '').toLowerCase() && !this.opts.redactAny) {
          return this.raw(
            c,
            `:${this.serverName} FAIL REDACT REDACT_FORBIDDEN ${target} ${msgid} :You are not authorized to delete this message`,
          );
        }
        this.msgidOwner.delete(msgid);
        this.relayRedact(this.hostmask(c), target, msgid, p[2], c);
        return;
      }
      // A draft/multiline batch is accepted and not relayed as one: its PRIVMSGs
      // relay one by one above, as a member without the cap would see them.
      case 'BATCH':
        if (!c.caps.has('draft/multiline')) return this.num(c, '421', cmd, 'Unknown command');
        return;
      case 'CHATHISTORY':
        return this.onChathistory(c, p);
      default:
        return this.num(c, '421', cmd, 'Unknown command');
    }
  }

  private onCap(c: FakeClient, p: string[]): void {
    const sub = (p[0] ?? '').toUpperCase();
    if (sub === 'LS') {
      c.capNegotiating = true;
      // Two lines when asked for 302, to exercise multi-line LS handling.
      if (p[1] === '302' && this.caps.length > 2) {
        const half = Math.ceil(this.caps.length / 2);
        this.raw(c, `:${this.serverName} CAP * LS * :${this.caps.slice(0, half).join(' ')}`);
        this.raw(c, `:${this.serverName} CAP * LS :${this.caps.slice(half).join(' ')}`);
      } else {
        this.raw(c, `:${this.serverName} CAP * LS :${this.caps.join(' ')}`);
      }
    } else if (sub === 'REQ') {
      const wanted = (p[1] ?? '').split(' ').filter(Boolean);
      // An advertised cap may carry a value (`sasl=PLAIN`); a client REQs the bare name.
      const offered = new Set(this.caps.map(capName));
      const refused = new Set(this.opts.refuse ?? []);
      const ok = wanted.every((w) => {
        const name = capName(w.replace(/^-/, ''));
        return offered.has(name) && !refused.has(name);
      });
      if (ok) {
        for (const w of wanted) {
          if (w.startsWith('-')) c.caps.delete(w.slice(1));
          else c.caps.add(w);
        }
        this.raw(c, `:${this.serverName} CAP ${c.nick ?? '*'} ACK :${wanted.join(' ')}`);
      } else {
        this.raw(c, `:${this.serverName} CAP ${c.nick ?? '*'} NAK :${wanted.join(' ')}`);
      }
    } else if (sub === 'END') {
      c.capNegotiating = false;
      this.maybeRegister(c);
    }
  }

  // EXTERNAL carries no credential: the answer turns on the certificate
  // presented at the TLS handshake.
  private onAuthenticate(c: FakeClient, arg: string): void {
    const mechanisms = this.saslMechanisms();
    if (!mechanisms.length) return this.num(c, '904', 'SASL authentication failed');
    if (!c.saslMech) {
      const mech = arg.toUpperCase();
      if (!mechanisms.includes(mech)) {
        return this.num(c, '904', 'SASL authentication failed');
      }
      c.saslMech = mech;
      // The client answers '+' with its payload, or a bare '+' for EXTERNAL, which has none.
      return this.raw(c, 'AUTHENTICATE +');
    }
    const mech = c.saslMech;
    c.saslMech = null;
    if (mech === 'EXTERNAL') {
      const account = c.certfp ? this.certfpAccounts.get(c.certfp) : undefined;
      if (!account) {
        // Covers an unregistered certificate and a client that presented none.
        return this.num(c, '904', 'SASL authentication failed');
      }
      return this.saslSucceeded(c, account);
    }
    // PLAIN: authzid\0authcid\0password
    const [, authcid, password] = Buffer.from(arg === '+' ? '' : arg, 'base64')
      .toString('utf8')
      .split('\u0000');
    if (!authcid || this.saslAccounts.get(authcid) !== password) {
      return this.num(c, '904', 'SASL authentication failed');
    }
    return this.saslSucceeded(c, authcid);
  }

  private saslSucceeded(c: FakeClient, account: string): void {
    c.account = account;
    this.num(
      c,
      '900',
      `${c.nick ?? '*'}!${c.user ?? 'u'}@127.0.0.1`,
      account,
      `You are now logged in as ${account}`,
    );
    this.num(c, '903', 'SASL authentication successful');
  }

  private saslMechanisms(): string[] {
    const advertised = this.caps.find((cap) => capName(cap) === 'sasl');
    if (!advertised) return [];
    return (advertised.split('=')[1] ?? '').split(',').filter(Boolean);
  }

  private maybeRegister(c: FakeClient): void {
    if (c.registered || !c.nick || !c.user || c.capNegotiating) return;
    c.registered = true;
    c.signon = Math.floor(Date.now() / 1000);
    this.registrations.push({ nick: c.nick, at: Date.now() });
    const n = c.nick;
    this.num(c, '001', `Welcome to the ${this.network} IRC Network ${n}`);
    this.num(c, '002', `Your host is ${this.serverName}, running version fake-1.0`);
    this.num(c, '003', 'This server was created just now');
    this.num(c, '004', this.serverName, 'fake-1.0', 'iow', 'ntk', 'k');
    this.num(
      c,
      '005',
      'CASEMAPPING=ascii',
      `CHANTYPES=${CHANNEL_PREFIX_CHARS}`,
      `NETWORK=${this.network}`,
      'NICKLEN=32',
      'PREFIX=(ov)@+',
      'MONITOR=100',
      ...(this.opts.whox ? ['WHOX'] : []),
      ...(this.chathistoryOpts()
        ? [`CHATHISTORY=${this.chathistoryOpts()!.limit}`, 'MSGREFTYPES=timestamp']
        : []),
      ...(this.opts.isupport ?? []),
      'are supported by this server',
    );
    if (this.opts.burstNickTo) {
      const to = this.opts.burstNickTo;
      this.raw(c, `:${this.hostmask(c)} NICK :${to}`);
      c.nick = to;
    }
    for (const line of this.opts.burstLines?.(c) ?? []) this.raw(c, line);
    this.num(c, '251', 'There are 1 users on 1 servers');
    this.sendMotd(c);
    this.emit('registered', c);
  }

  private sendMotd(c: FakeClient): void {
    if (this.opts.motd === false) {
      this.num(c, '422', 'MOTD File is missing');
      return;
    }
    this.num(c, '375', `- ${this.serverName} Message of the day -`);
    this.num(c, '372', '- welcome to the fake');
    for (let i = 0; i < (this.opts.motdPadLines ?? 0); i++) {
      this.num(
        c,
        '372',
        `- ${String(i).padStart(4, '0')} ${'pad '.repeat(i % 10 === 9 ? 8 : 255)}`,
      );
    }
    this.num(c, '376', 'End of /MOTD command.');
  }

  // A `%<fields>[,<token>]` second argument asks for WHOX: a 354 with the
  // fields in the spec's fixed order. Without the `whox` option, just the 315.
  private who(c: FakeClient, mask: string, options: string | undefined): void {
    if (this.opts.whox) {
      const onChannel = isChannelTarget(mask);
      const found = onChannel ? this.members(mask) : [this.client(mask)];
      const whox = options?.startsWith('%') ? options.slice(1).split(',') : null;
      for (const m of found) {
        if (!m) continue;
        const user = `~${m.user ?? 'u'}`;
        const realname = m.user ?? '';
        if (!whox) {
          this.num(
            c,
            '352',
            onChannel ? mask : '*',
            user,
            'fake.host',
            this.serverName,
            m.nick!,
            m.away !== null ? 'G' : 'H',
            `0 ${realname}`,
          );
          continue;
        }
        const [fields = '', token = ''] = whox;
        const value: Record<string, string> = {
          t: token,
          c: onChannel ? mask : '*',
          u: user,
          i: '255.255.255.255',
          h: 'fake.host',
          s: this.serverName,
          n: m.nick!,
          f: m.away !== null ? 'G' : 'H',
          d: '0',
          l: '0',
          a: m.account ?? '0',
          o: 'n/a',
          r: realname,
        };
        const params = [...'tcuihsnfdlaor'].filter((f) => fields.includes(f)).map((f) => value[f]);
        this.num(c, '354', ...params);
      }
    }
    this.num(c, '315', mask, 'End of WHO list');
  }

  private channelNames(): string[] {
    const names = new Set<string>();
    for (const c of this.clients) {
      if (c.socket.destroyed) continue;
      for (const chan of c.channels) names.add(chan);
    }
    return [...names];
  }

  private names(c: FakeClient, chan: string): void {
    const nicks = this.members(chan).map((m) => m.nick!);
    this.num(c, '353', '=', chan, nicks.join(' '));
    this.num(c, '366', chan, 'End of /NAMES list.');
  }

  private changeNick(c: FakeClient, newNick: string): void {
    if (this.client(newNick)) return this.num(c, '433', newNick, 'Nickname is already in use');
    const line = `:${this.hostmask(c)} NICK :${newNick}`;
    const stamp = { msgid: `m${++this.msgidCounter}`, time: new Date().toISOString() };
    const seen = new Set<FakeClient>([c]);
    for (const ch of c.channels) {
      this.event(ch, c.nick ?? '', line, `${c.nick} changed nick to ${newNick}`, stamp);
      for (const m of this.members(ch)) seen.add(m);
    }
    for (const m of seen) this.tagged(m, line, stamp.msgid, [], stamp.time);
    const meta = this.metadata.get(c.nick!.toLowerCase());
    if (meta) {
      this.metadata.delete(c.nick!.toLowerCase());
      this.metadata.set(newNick.toLowerCase(), meta);
    }
    c.nick = newNick;
  }

  // A server-side set (null unsets), as from another client's SET or services.
  setMetadata(target: string, key: string, value: string | null): void {
    const store = this.metadata.get(target.toLowerCase()) ?? new Map<string, string>();
    if (value === null) store.delete(key);
    else store.set(key, value);
    this.metadata.set(target.toLowerCase(), store);
    for (const m of this.metadataAudience(target)) this.notifyMetadata(m, target, key, value);
  }

  // A raw server line to one client (a CAP NEW, a FAIL).
  inject(nick: string, line: string): void {
    const c = this.client(nick);
    if (c) this.raw(c, line);
  }

  // A line as if the client had sent it, such as one a `hold` swallowed.
  feed(nick: string, line: string): void {
    const c = this.client(nick);
    if (c) this.onLine(c, line);
  }

  private metadataAudience(target: string): FakeClient[] {
    if (isChannelTarget(target)) return this.members(target);
    const subject = this.client(target);
    if (!subject) return [];
    const out = new Set<FakeClient>([subject]);
    for (const ch of subject.channels) for (const m of this.members(ch)) out.add(m);
    return [...out];
  }

  private notifyMetadata(c: FakeClient, target: string, key: string, value: string | null): void {
    if (!c.caps.has('draft/metadata-2') || !c.metadataSubs.has(key)) return;
    if (value === null) this.raw(c, `:${this.serverName} 766 * ${target} ${key} :Key deleted`);
    else this.raw(c, `:${this.serverName} 761 * ${target} ${key} * :${value}`);
  }

  private metadataBatch(c: FakeClient, label: string, targets: string[]): void {
    const ref = `mb${++this.msgidCounter}`;
    this.raw(c, `:${this.serverName} BATCH +${ref} metadata ${label}`);
    for (const target of targets) {
      const store = this.metadata.get(target.toLowerCase());
      if (!store) continue;
      for (const [key, value] of store) {
        if (!c.metadataSubs.has(key)) continue;
        this.raw(c, `@batch=${ref} :${this.serverName} 761 ${c.nick} ${target} ${key} * :${value}`);
      }
    }
    this.raw(c, `:${this.serverName} BATCH -${ref}`);
  }

  private onMetadata(c: FakeClient, p: string[]): void {
    if (!c.caps.has('draft/metadata-2')) return this.num(c, '421', 'METADATA', 'Unknown command');
    const rawTarget = p[0] ?? '';
    const sub = (p[1] ?? '').toUpperCase();
    const target = rawTarget === '*' ? c.nick! : rawTarget;
    const fail = (code: string, ...rest: string[]) =>
      this.raw(c, `:${this.serverName} FAIL METADATA ${code} ${rest.join(' ')}`);
    // ergo: a nick nobody holds is no target, so a SYNC on a signed-off peer
    // fails rather than answering empty.
    if (
      rawTarget !== '*ALL' &&
      !isChannelTarget(target) &&
      !this.client(target) &&
      sub !== 'SUB' &&
      sub !== 'UNSUB' &&
      sub !== 'SUBS'
    ) {
      return fail('INVALID_TARGET', target, ':Invalid metadata target');
    }
    switch (sub) {
      case 'SUB': {
        const keys = p.slice(2);
        let added = 0;
        for (const key of keys) {
          if (!METADATA_KEY_RE.test(key)) return fail('INVALID_KEY', key, ':Invalid key name');
          if (!c.metadataSubs.has(key)) added++;
          c.metadataSubs.add(key);
        }
        if (keys.length) this.num(c, '770', ...keys);
        // ergo: values come by a SYNC the client asks for, and only when the
        // SUB added a key.
        if (added > 0) this.raw(c, `:${this.serverName} 774 * *ALL 0 :Try again later`);
        return;
      }
      case 'UNSUB': {
        const keys = p.slice(2);
        for (const key of keys) c.metadataSubs.delete(key);
        if (keys.length) this.num(c, '771', ...keys);
        return;
      }
      case 'SUBS': {
        const ref = `mb${++this.msgidCounter}`;
        this.raw(c, `:${this.serverName} BATCH +${ref} metadata-subs`);
        const subs = [...c.metadataSubs];
        if (subs.length)
          this.raw(c, `@batch=${ref} :${this.serverName} 772 ${c.nick} ${subs.join(' ')}`);
        this.raw(c, `:${this.serverName} BATCH -${ref}`);
        return;
      }
      case 'SET': {
        const key = p[2] ?? '';
        if (!METADATA_KEY_RE.test(key)) return fail('INVALID_KEY', key, ':Invalid key name');
        if (!isChannelTarget(target) && target.toLowerCase() !== c.nick!.toLowerCase()) {
          return fail('KEY_NO_PERMISSION', target, key, ':You do not have permission');
        }
        if (!isChannelTarget(target) && this.metadataSetsToThrottle > 0) {
          this.metadataSetsToThrottle--;
          return fail('RATE_LIMITED', rawTarget, key, this.metadataRetryAfter, ':Please wait');
        }
        const value = p.length >= 4 ? (p[3] ?? '') : null;
        if (value === null)
          this.raw(c, `:${this.serverName} 766 ${c.nick} ${target} ${key} :Key deleted`);
        else this.raw(c, `:${this.serverName} 761 ${c.nick} ${target} ${key} * :${value}`);
        const store = this.metadata.get(target.toLowerCase()) ?? new Map<string, string>();
        if (value === null) store.delete(key);
        else store.set(key, value);
        this.metadata.set(target.toLowerCase(), store);
        for (const m of this.metadataAudience(target)) {
          if (m !== c) this.notifyMetadata(m, target, key, value);
        }
        return;
      }
      case 'GET': {
        const ref = `mb${++this.msgidCounter}`;
        this.raw(c, `:${this.serverName} BATCH +${ref} metadata ${target}`);
        const store = this.metadata.get(target.toLowerCase());
        for (const key of p.slice(2)) {
          const value = store?.get(key);
          if (value === undefined) {
            this.raw(
              c,
              `@batch=${ref} :${this.serverName} 766 ${c.nick} ${target} ${key} :key not set`,
            );
          } else {
            this.raw(
              c,
              `@batch=${ref} :${this.serverName} 761 ${c.nick} ${target} ${key} * :${value}`,
            );
          }
        }
        this.raw(c, `:${this.serverName} BATCH -${ref}`);
        return;
      }
      case 'LIST': {
        const ref = `mb${++this.msgidCounter}`;
        this.raw(c, `:${this.serverName} BATCH +${ref} metadata ${target}`);
        for (const [key, value] of this.metadata.get(target.toLowerCase()) ?? []) {
          this.raw(
            c,
            `@batch=${ref} :${this.serverName} 761 ${c.nick} ${target} ${key} * :${value}`,
          );
        }
        this.raw(c, `:${this.serverName} BATCH -${ref}`);
        return;
      }
      case 'SYNC': {
        if (rawTarget === '*ALL') {
          const targets = new Set<string>([c.nick!]);
          for (const ch of c.channels) {
            targets.add(ch);
            for (const m of this.members(ch)) targets.add(m.nick!);
          }
          return this.metadataBatch(c, '*ALL', [...targets]);
        }
        if (isChannelTarget(target)) {
          return this.metadataBatch(c, target, [
            target,
            ...this.members(target).map((m) => m.nick!),
          ]);
        }
        return this.metadataBatch(c, target, [target]);
      }
      default:
        return fail('SUBCOMMAND_INVALID', sub, ':Invalid subcommand');
    }
  }

  private partAll(c: FakeClient, lower: string): void {
    this.quitFrom(c, 'Connection closed', [lower]);
  }

  private quitFrom(c: FakeClient, reason: string, channels = [...c.channels]): void {
    const line = `:${this.hostmask(c)} QUIT :${reason}`;
    const stamp = { msgid: `m${++this.msgidCounter}`, time: new Date().toISOString() };
    const told = new Set<FakeClient>([c]);
    for (const ch of channels) {
      this.event(ch, c.nick ?? '', line, `${c.nick} quit (${reason})`, stamp);
      for (const m of this.members(ch)) {
        if (told.has(m)) continue;
        told.add(m);
        this.tagged(m, line, stamp.msgid, [], stamp.time);
      }
    }
  }
}

// A raw client socket that registers and observes, without irc-framework.
export async function rawClient(
  port: number,
  nick: string,
): Promise<{
  socket: net.Socket;
  lines: string[];
  send: (l: string) => void;
  waitFor: (re: RegExp, ms?: number) => Promise<string>;
}> {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.setEncoding('utf8');
  const lines: string[] = [];
  let buf = '';
  socket.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      lines.push(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
    }
  });
  const send = (l: string) => socket.write(l + '\r\n');
  const waitFor = (re: RegExp, ms = 5000): Promise<string> =>
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ms;
      const tick = () => {
        const hit = lines.find((l) => re.test(l));
        if (hit) return resolve(hit);
        if (Date.now() > deadline) return reject(new Error(`rawClient: no line matching ${re}`));
        setTimeout(tick, 10);
      };
      tick();
    });
  send(`NICK ${nick}`);
  send(`USER ${nick} 0 * :${nick}`);
  await waitFor(/ 001 /);
  return { socket, lines, send, waitFor };
}
