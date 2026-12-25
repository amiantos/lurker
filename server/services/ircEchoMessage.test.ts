// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// echo-message adoption + server-time/msgid capture (#450). With the upstream
// cap ACKed, ircManager skips its optimistic self publish and the message
// handler adopts the server's reflection as the persisted self row (real msgid
// + server @time). Without the cap, reflections stay deduped and the
// optimistic publish remains the source of truth.

// MUST be first: isolate the DB before ircConnection pulls in db/index.js.
import '../test-utils/isolateDb.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import ircManager from './irc/ircManager.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import { listMessages } from '../db/messages.js';
import { ensureOpen } from '../db/buffers.js';
import { partitionMultiline, splitAction, splitSay } from './irc/messageSplit.js';
import settingsService from './settingsService.js';

// Presence lives in its own class now; the stubs below go on it.
const presenceOf = (conn: IrcConnection) =>
  (conn as unknown as { presence: Pick<IrcConnection, 'markPeerEvent' | 'trackDmPeer'> }).presence;

let userId: number;
let networkId: number;

beforeAll(() => {
  userId = createUser('echo-test').id;
  const net = createNetwork(userId, {
    name: 'echonet',
    host: 'irc.example.test',
    port: 6697,
    tls: true,
    nick: 'me',
  });
  networkId = net!.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function makeConn(onEvent: (event: unknown) => void = () => {}): IrcConnection {
  const conn = new IrcConnection({
    network: {
      client_cert: null,
      client_key: null,
      proxy_enabled: 0,
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_username: null,
      proxy_password: null,
      id: networkId,
      user_id: userId,
      name: 'echonet',
      host: 'irc.example.test',
      port: 6697,
      tls: 1,
      trusted_certificates: 1,
      nick: 'me',
      username: null,
      realname: null,
      server_password: null,
      autoconnect: 1,
      sasl_account: null,
      sasl_password: null,
      connect_commands: null,
      position: 0,
      casemapping: null,
      user_modes: null,
      flood_protection: 1,
      created_at: new Date().toISOString(),
    },
    onEvent,
  });
  conn.client.user.nick = 'me';
  // Presence writes would trip FKs for nicks with no seeded state — not under test.
  presenceOf(conn).markPeerEvent = vi.fn<typeof conn.markPeerEvent>();
  presenceOf(conn).trackDmPeer = vi.fn<typeof conn.trackDmPeer>();
  return conn;
}

// Flip the negotiated cap set the way a registered server would, and mark the
// socket live — echoActive() requires BOTH (a stale ACKed cap on a dead socket
// must fall back to the optimistic publish).
function enableEcho(conn: IrcConnection): void {
  (
    conn.client as unknown as {
      network: { cap: { enabled: string[]; available: Map<string, string> } };
      connection: { connected: boolean };
    }
  ).network = { cap: { enabled: ['echo-message'], available: new Map() } };
  (conn.client as unknown as { connection: { connected: boolean } }).connection = {
    connected: true,
  };
}

function setSocketConnected(conn: IrcConnection, connected: boolean): void {
  (conn.client as unknown as { connection: { connected: boolean } }).connection = { connected };
}

function makeReceiver(): { conn: IrcConnection; publish: ReturnType<typeof vi.fn> } {
  const conn = makeConn();
  const publish = vi.fn<(event: unknown) => void>();
  conn.publish = publish;
  return { conn, publish };
}

describe('IRCv3 message tags (chat.message_tags)', () => {
  beforeEach(() => settingsService.update(userId, { 'chat.message_tags': true }));
  afterEach(() => settingsService.reset(userId, 'chat.message_tags'));

  it('keeps none unless the setting is on', () => {
    settingsService.reset(userId, 'chat.message_tags');
    const { conn, publish } = makeReceiver();
    conn.client.emit('message', {
      nick: 'alice',
      type: 'privmsg',
      target: '#tags',
      message: 'hi',
      tags: { '+bridge.example/title': 'Two words', relaymsg: 'bridge' },
    });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('tags');
  });

  it('keeps vendor and relay tags on a live line and its history row', () => {
    const receive = vi.fn<(event: unknown) => void>();
    const conn = makeConn(receive);
    const tags = {
      'draft/relaymsg': 'bridge',
      '+bridge.example/title': 'Two words',
      'bridge.example/badge': '',
    };
    conn.client.emit('message', {
      nick: 'alice',
      type: 'privmsg',
      target: '#tags',
      message: 'hi',
      tags: { ...tags, msgid: 'tagged', label: 'request', batch: 'a', '+draft/reply': 'parent' },
    });
    const expected = {
      tags,
      msgid: 'tagged',
      replyTo: expect.objectContaining({ msgid: 'parent' }),
    };
    expect(receive).toHaveBeenCalledWith(expect.objectContaining(expected));
    const [row] = listMessages(networkId, '#tags');
    expect(row).toEqual(expect.objectContaining(expected));
  });

  // IRCv3 draft/relaymsg (#1700): who spoke and through which bot is kept
  // with the line whatever the tags setting says, since Lurker shows it.
  describe('a RELAYMSG line', () => {
    const relayed = (conn: IrcConnection, extra: Record<string, unknown> = {}) =>
      conn.client.emit('message', {
        nick: 'alice/web',
        type: 'privmsg',
        target: '#relayed',
        message: 'hello from the web',
        tags: { 'draft/relaymsg': 'bridge', msgid: `r${Math.random()}` },
        ...extra,
      });
    const relay = { bot: 'bridge', nick: 'alice', source: 'web' };
    // The network's `draft/relaymsg=<separators>`: what reserves them.
    const reserve = (conn: IrcConnection, separators: string | null = '/') => {
      const { available } = (
        conn.client as unknown as { network: { cap: { available: Map<string, string> } } }
      ).network.cap;
      if (separators == null) available.delete('draft/relaymsg');
      else available.set('draft/relaymsg', separators);
      return conn;
    };

    it('names the speaker and the bot, on the live line and its history row', () => {
      settingsService.reset(userId, 'chat.message_tags');
      const receive = vi.fn<(event: unknown) => void>();
      const conn = reserve(makeConn(receive));
      relayed(conn);
      relayed(conn, { type: 'action', message: 'waves' });
      // The nick stays as the network sent it.
      expect(receive).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'message', nick: 'alice/web', relay }),
      );
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ type: 'action', relay }));
      const rows = listMessages(networkId, '#relayed');
      expect(rows.map((r) => r.relay)).toEqual([relay, relay]);
      expect(rows[0]).not.toHaveProperty('tags');
    });

    it('asks the network for the capability, and quotes the speaker in a reply', () => {
      const receive = vi.fn<(event: unknown) => void>();
      const conn = reserve(makeConn(receive));
      expect(conn.client.request_extra_caps).toContain('draft/relaymsg');
      relayed(conn, { target: '#quoted', tags: { 'draft/relaymsg': 'bridge', msgid: 'rq1' } });
      conn.client.emit('message', {
        nick: 'bob',
        type: 'privmsg',
        target: '#quoted',
        message: 'alice/web: hi',
        tags: { msgid: 'rq2', '+reply': 'rq1' },
      });
      const parent = expect.objectContaining({ nick: 'alice/web', relay });
      expect(receive).toHaveBeenCalledWith(
        expect.objectContaining({ replyTo: expect.objectContaining({ parent }) }),
      );
      const [, reply] = listMessages(networkId, '#quoted');
      expect(reply.replyTo).toEqual(expect.objectContaining({ parent }));
      // A line that is no RELAYMSG line quotes with no `relay` at all.
      conn.client.emit('message', {
        nick: 'carol',
        type: 'privmsg',
        target: '#quoted',
        message: 'bob: and you',
        tags: { msgid: 'rq3', '+reply': 'rq2' },
      });
      const last = listMessages(networkId, '#quoted')[2];
      expect((last.replyTo as { parent: object }).parent).not.toHaveProperty('relay');
    });

    it('is not read into a line without the tag, a notice, or a nick with no separator', () => {
      const { conn, publish } = makeReceiver();
      reserve(conn);
      relayed(conn, { tags: {} });
      relayed(conn, { type: 'notice' });
      relayed(conn, { nick: 'alice' });
      for (const [event] of publish.mock.calls) expect(event).not.toHaveProperty('relay');
      expect(publish).toHaveBeenCalledTimes(3);
    });

    it('splits at the separators the network reserves', () => {
      const { conn, publish } = makeReceiver();
      reserve(conn, '|');
      relayed(conn, { nick: 'alice|web' });
      relayed(conn, { nick: 'alice/web' });
      expect(publish.mock.calls[0][0]).toHaveProperty('relay', relay);
      expect(publish.mock.calls[1][0]).not.toHaveProperty('relay');
    });

    // A default is not a statement: with no separators named, a `/` in a nick
    // is not known to be reserved, whatever the tag says.
    it('reads nothing where the network advertises no separators', () => {
      const { conn, publish } = makeReceiver();
      reserve(conn, null);
      relayed(conn);
      reserve(conn, '');
      relayed(conn);
      for (const [event] of publish.mock.calls) expect(event).not.toHaveProperty('relay');
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('reads the bot off a multiline batch’s opening line', () => {
      settingsService.reset(userId, 'chat.message_tags');
      const { conn, publish } = makeReceiver();
      reserve(conn);
      conn.client.emit('raw', {
        from_server: true,
        line: '@msgid=rm-ml;draft/relaymsg=bridge :alice/web!u@h BATCH +rm1 draft/multiline #relayed',
      });
      const fragment = (message: string) => ({
        nick: 'alice/web',
        target: '#relayed',
        type: 'privmsg',
        message,
        batch: { id: 'rm1', type: 'draft/multiline' },
      });
      conn.client.emit('message', fragment('part one'));
      conn.client.emit('message', fragment('part two'));
      conn.client.emit('batch end draft/multiline', { id: 'rm1' });
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0][0]).toMatchObject({ text: 'part one\npart two', relay });
      expect(publish.mock.calls[0][0]).not.toHaveProperty('tags');
    });
  });

  it('omits the map for a line with only standard tags', () => {
    const { conn, publish } = makeReceiver();
    conn.client.emit('message', {
      nick: 'alice',
      type: 'notice',
      target: '#tags',
      message: 'hi',
      tags: { msgid: 'plain', account: 'alice', '+reply': 'parent', 'draft/msgid': 'plain' },
    });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('tags');
  });

  it('preserves metadata on a self echo without changing the sender', () => {
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    const tags = { '+bridge.example/nick': 'someone' };
    conn.client.emit('message', {
      nick: 'me',
      type: 'action',
      target: '#tags',
      message: 'waves',
      tags,
    });
    expect(publish.mock.calls[0][0]).toMatchObject({ nick: 'me', self: true, tags });
  });
});

describe('echoActive()', () => {
  it('is false on a bare connection and true once the cap is ACKed', () => {
    const conn = makeConn();
    expect(conn.echoActive()).toBe(false);
    enableEcho(conn);
    expect(conn.echoActive()).toBe(true);
  });

  it('goes false when the socket drops, even though the ACKed cap survives', () => {
    // irc-framework clears cap.enabled only on the NEXT 'connecting', and its
    // write() silently discards lines on a dead socket — without this gate, a
    // send in the disconnect/backoff window would skip the optimistic publish
    // AND never get an echo: silently lost while send() returns true.
    const conn = makeConn();
    enableEcho(conn);
    setSocketConnected(conn, false);
    expect(conn.echoActive()).toBe(false);
  });
});

describe('self-echo adoption in the message handler', () => {
  it('still drops a reflected self message when the cap is NOT ACKed', () => {
    const { conn, publish } = makeReceiver();
    conn.client.emit('message', { nick: 'me', target: '#chan', type: 'privmsg', message: 'hi' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('adopts a channel echo as the self row, carrying msgid + server time', () => {
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    conn.client.emit('message', {
      // Case-variant nick: the self check must fold.
      nick: 'ME',
      ident: 'u',
      hostname: 'h',
      target: '#chan',
      type: 'privmsg',
      message: 'hello there',
      time: 1750000000000,
      tags: { msgid: 'm1' },
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'message',
      target: '#chan',
      nick: 'ME',
      text: 'hello there',
      kind: 'privmsg',
      self: true,
      time: 1750000000000,
      msgid: 'm1',
    });
  });

  it('routes a DM echo by RECIPIENT, never by our own nick', () => {
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    conn.client.emit('message', { nick: 'me', target: 'Bob', type: 'privmsg', message: 'yo' });
    expect(publish.mock.calls[0][0]).toMatchObject({ target: 'Bob', self: true });
  });

  it('folds a DM echo to the existing buffer row casing (#289)', () => {
    ensureOpen(userId, networkId, 'bob');
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    conn.client.emit('message', { nick: 'me', target: 'BOB', type: 'privmsg', message: 'yo' });
    expect(publish.mock.calls[0][0]).toMatchObject({ target: 'bob' });
  });

  it('adopts NOTICE and ACTION echoes with their own type — and never mirrors', () => {
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    conn.client.emit('message', { nick: 'me', target: '#chan', type: 'notice', message: 'n' });
    conn.client.emit('message', { nick: 'me', target: '#chan', type: 'action', message: 'waves' });
    // Exactly one publish per echo: the closed-buffer :server: mirror path is
    // skipped for adopted self notices, same as the optimistic path it replaces.
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0][0]).toMatchObject({ type: 'notice', kind: 'notice', self: true });
    expect(publish.mock.calls[1][0]).toMatchObject({ type: 'action', kind: 'action', self: true });
  });

  it('adopts a self-DM exactly once — the delivery copy and echo copy share a msgid', () => {
    // /msg <own nick>: ergo and solanum both send the delivery line AND the
    // echo line, same msgid, both prefixed with our nick.
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    const selfDm = { nick: 'me', target: 'me', type: 'privmsg', message: 'note to self' };
    conn.client.emit('message', { ...selfDm, tags: { msgid: 'twin-1' } });
    conn.client.emit('message', { ...selfDm, tags: { msgid: 'twin-1' } });
    expect(publish).toHaveBeenCalledTimes(1);
    // A genuinely new message (fresh msgid) still adopts.
    conn.client.emit('message', { ...selfDm, message: 'second note', tags: { msgid: 'twin-2' } });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('adopts a multiline echo as ONE row with the first fragment tags/time', () => {
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    const fragment = (message: string, extra: Record<string, unknown> = {}) => ({
      nick: 'me',
      target: '#chan',
      type: 'privmsg',
      message,
      batch: { id: 'b1', type: 'draft/multiline' },
      ...extra,
    });
    conn.client.emit(
      'message',
      fragment('line one', { time: 1750000000000, tags: { msgid: 'mm' } }),
    );
    conn.client.emit('message', fragment('line two'));
    expect(publish).not.toHaveBeenCalled();
    conn.client.emit('batch end draft/multiline', { id: 'b1' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      text: 'line one\nline two',
      self: true,
      time: 1750000000000,
      msgid: 'mm',
    });
  });

  it('grafts msgid/@time from the BATCH start line onto a multiline message', () => {
    // Per the draft/multiline spec the logical message's tags ride the
    // `BATCH +ref` line — which irc-framework reduces to {id,type,params},
    // discarding the tags. The raw-line stash must recover them; inner
    // fragments carry only the batch ref.
    const { conn, publish } = makeReceiver();
    conn.client.emit('raw', {
      from_server: true,
      line: '@msgid=batch-mm;time=2025-01-01T00:00:00.000Z :alice!u@h BATCH +bt1 draft/multiline #chan',
    });
    const fragment = (message: string) => ({
      nick: 'alice',
      target: '#chan',
      type: 'privmsg',
      message,
      batch: { id: 'bt1', type: 'draft/multiline' },
    });
    conn.client.emit('message', fragment('part one'));
    conn.client.emit('message', fragment('part two'));
    conn.client.emit('batch end draft/multiline', { id: 'bt1' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      text: 'part one\npart two',
      msgid: 'batch-mm',
      // The raw tag value is an ISO string; normalizeEventTime canonicalizes
      // strings, so the graft passes it through untouched.
      time: '2025-01-01T00:00:00.000Z',
    });
  });

  it('a case-variant self TAGMSG echo never surfaces a typing indicator', () => {
    const conn = makeConn();
    enableEcho(conn);
    const publishEphemeral = vi.fn<(event: unknown) => void>();
    conn.publishEphemeral = publishEphemeral;
    conn.client.emit('tagmsg', { nick: 'ME', target: '#chan', tags: { '+typing': 'active' } });
    expect(publishEphemeral).not.toHaveBeenCalled();
  });
});

// chat.notice_buffer (#1174) places our own notice to a nick as it places one
// from them. In the server buffer the row names who it was for, and carries
// the line as sent (`sentTo`) for the bouncer's echo.
describe('our own notice to a nick follows chat.notice_buffer', () => {
  afterEach(() => settingsService.reset(userId, 'chat.notice_buffer'));

  const echo = (conn: IrcConnection, target: string) =>
    conn.client.emit('message', {
      nick: 'me',
      target,
      type: 'notice',
      message: 'psst',
      tags: { msgid: 'n1' },
    });

  it('private: the echo is their buffer row, as sent', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'private' });
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    echo(conn, 'OwnPriv');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({ target: 'OwnPriv', text: 'psst' });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('sentTo');
  });

  it('auto: with no buffer open the echo is a server buffer row naming them', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'auto' });
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    echo(conn, 'OwnNew');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({
      type: 'notice',
      target: `:server:${networkId}`,
      text: '→ OwnNew: psst',
      self: true,
      msgid: 'n1',
      sentTo: { target: 'OwnNew', text: 'psst' },
      // Our own line is not news in the server buffer.
      notable: false,
    });
  });

  it('only a notice to one nick is moved', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'server' });
    const conn = makeConn();
    expect(conn.ownNoticeElsewhere('bob', 'x')).toMatchObject({ text: '→ bob: x' });
    for (const target of ['#room', '@#room', 'bob,#room', '$$*']) {
      expect(conn.ownNoticeElsewhere(target, 'x')).toBeNull();
    }
  });

  it('history bringing back a private line that names a channel finds it where it was filed (#1614)', () => {
    // Filed under its sender while we were out of the channel, and replayed
    // once we are in it: one row, not one in each.
    const conn = makeConn();
    conn.currentNick = 'me';
    const answer = (fields: object) =>
      conn.client.emit('message', {
        nick: 'CtxBot',
        ident: 'b',
        hostname: 'h',
        type: 'privmsg',
        target: 'me',
        message: 'the answer',
        time: 1750000000000,
        tags: { msgid: 'ctx-1', '+channel-context': '#ctxroom' },
        ...fields,
      });
    answer({});
    expect(listMessages(networkId, 'CtxBot').map((m) => m.text)).toEqual(['the answer']);
    conn.upsertChannel('#ctxroom');
    answer({ batch: { type: 'chathistory', id: 'h1' } });
    expect(listMessages(networkId, '#ctxroom')).toEqual([]);
    expect(listMessages(networkId, 'CtxBot')).toHaveLength(1);
    // A different line is not mistaken for it, and is marked as it is stored.
    answer({
      batch: { type: 'chathistory', id: 'h1' },
      tags: { msgid: 'ctx-2', '+channel-context': '#ctxroom' },
    });
    const [filed] = listMessages(networkId, '#ctxroom');
    expect(filed).toMatchObject({ text: 'the answer', private: true });
    expect(filed).not.toHaveProperty('replayAlso');
    // Nor a copy the network replays without a msgid.
    conn.client.emit('message', {
      nick: 'CtxBot',
      ident: 'b',
      hostname: 'h',
      type: 'privmsg',
      target: 'me',
      message: 'untagged answer',
      time: 1750000005000,
      tags: { '+channel-context': '#ctxother' },
    });
    conn.upsertChannel('#ctxother');
    conn.client.emit('message', {
      nick: 'CtxBot',
      ident: 'b',
      hostname: 'h',
      type: 'privmsg',
      target: 'me',
      message: 'untagged answer',
      time: 1750000005000,
      tags: { '+channel-context': '#ctxother' },
      batch: { type: 'chathistory', id: 'h2' },
    });
    expect(listMessages(networkId, '#ctxother')).toEqual([]);
  });

  it('history bringing a notice back finds it in the buffer the setting had put it in', () => {
    // Stored in the server buffer, then asked for again once the setting (or
    // the buffer) says their buffer: one row, not one in each.
    settingsService.update(userId, { 'chat.notice_buffer': 'server' });
    const conn = makeConn();
    const notice = (fields: object) =>
      conn.client.emit('message', {
        nick: 'RepBob',
        ident: 'b',
        hostname: 'h',
        target: 'me',
        type: 'notice',
        message: 'kept once',
        time: 1750000000000,
        tags: { msgid: 'rep-1' },
        ...fields,
      });
    notice({});
    const own = () =>
      conn.publish({
        type: 'notice',
        target: 'RepAnn',
        nick: 'me',
        text: 'sent once',
        self: true,
        time: 1750000000000,
        msgid: 'rep-2',
        replay: true,
        replayAsked: true,
      });
    conn.publish({
      type: 'notice',
      ...conn.ownNoticeElsewhere('RepAnn', 'sent once')!,
      nick: 'me',
      self: true,
      time: 1750000000000,
      msgid: 'rep-2',
    });
    settingsService.update(userId, { 'chat.notice_buffer': 'private' });
    conn.publish({
      type: 'notice',
      target: 'RepBob',
      nick: 'RepBob',
      text: 'kept once',
      time: 1750000000000,
      msgid: 'rep-1',
      replay: true,
      replayAsked: true,
    });
    own();
    expect(listMessages(networkId, 'RepBob')).toEqual([]);
    expect(listMessages(networkId, 'RepAnn')).toEqual([]);
    const kept = listMessages(networkId, `:server:${networkId}`).map((m) => m.text);
    expect(kept.filter((t) => t === 'kept once')).toHaveLength(1);
    expect(kept.filter((t) => t === '→ RepAnn: sent once')).toHaveLength(1);
  });

  it('auto: with their buffer open the echo goes there, as sent', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'auto' });
    ensureOpen(userId, networkId, 'ownpal');
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    echo(conn, 'OwnPal');
    expect(publish.mock.calls[0][0]).toMatchObject({ target: 'ownpal', text: 'psst' });
    expect(publish.mock.calls[0][0]).not.toHaveProperty('sentTo');
  });

  it('a notice to a channel is the channel row whatever the setting', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'server' });
    const { conn, publish } = makeReceiver();
    enableEcho(conn);
    echo(conn, '&local');
    expect(publish.mock.calls[0][0]).toMatchObject({ target: '&local', text: 'psst' });
  });

  it('the server buffer row keeps the line as sent', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'auto' });
    const conn = makeConn();
    enableEcho(conn);
    conn.client.emit('message', {
      nick: 'me',
      target: 'KeptBob',
      type: 'notice',
      message: 'psst',
      tags: { msgid: 'kept-1' },
    });
    expect(
      listMessages(networkId, `:server:${networkId}`).filter((m) => m.msgid === 'kept-1'),
    ).toMatchObject([
      { text: '→ KeptBob: psst', self: true, sentTo: { target: 'KeptBob', text: 'psst' } },
    ]);
    expect(listMessages(networkId, 'keptbob')).toEqual([]);
  });

  it('history bringing back a kept notice stores it once, however the nick is spelled', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'auto' });
    const conn = makeConn();
    const time = 1750000100000;
    const own = { type: 'notice', nick: 'me', self: true, time };
    conn.publish({ ...own, ...conn.ownNoticeElsewhere('RepCy', 'tagged')!, msgid: 'kept-rep' });
    // As history hands it back: the server buffer's by the setting, with the
    // nick as the network spells it, then their buffer's once the setting says so.
    const replay = { ...own, msgid: 'kept-rep', replay: true, replayAsked: true };
    conn.publish({ ...replay, ...conn.ownNoticeElsewhere('repcy', 'tagged')! });
    settingsService.update(userId, { 'chat.notice_buffer': 'private' });
    conn.publish({ ...replay, target: 'repcy', text: 'tagged' });
    expect(listMessages(networkId, 'repcy')).toEqual([]);
    const inServer = listMessages(networkId, `:server:${networkId}`).map((m) => m.text);
    expect(inServer.filter((t) => /repcy: tagged/i.test(t ?? ''))).toEqual(['→ RepCy: tagged']);
  });

  it('the same on a network that tags no msgid', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'auto' });
    const conn = makeConn();
    const own = { type: 'notice', nick: 'me', self: true, time: 1750000200000 };
    conn.publish({ ...own, ...conn.ownNoticeElsewhere('RepDee', 'untagged')! });
    const replay = { ...own, replay: true, replayAsked: true };
    conn.publish({ ...replay, ...conn.ownNoticeElsewhere('repdee', 'untagged')! });
    settingsService.update(userId, { 'chat.notice_buffer': 'private' });
    conn.publish({ ...replay, target: 'repdee', text: 'untagged' });
    expect(listMessages(networkId, 'repdee')).toEqual([]);
    const inServer = listMessages(networkId, `:server:${networkId}`).map((m) => m.text);
    expect(inServer.filter((t) => /repdee: untagged/i.test(t ?? ''))).toEqual([
      '→ RepDee: untagged',
    ]);
  });

  // Without echo-message the row is ircManager's own.
  function sender(): { conn: IrcConnection; publish: ReturnType<typeof vi.fn> } {
    const { conn, publish } = makeReceiver();
    conn.state = 'connected';
    conn.notice = vi.fn<typeof conn.notice>((_target, _text, hooks) => hooks?.row?.());
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
    return { conn, publish };
  }

  it('private: the row sent without an echo is their buffer row', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'private' });
    const { publish } = sender();
    expect(ircManager.notice(userId, networkId, 'SentPriv', 'psst')).toBe(true);
    expect(publish.mock.calls.map(([e]) => e)).toMatchObject([
      { type: 'notice', target: 'SentPriv', text: 'psst', self: true },
    ]);
  });

  it('server: the row sent without an echo is a server buffer row naming them', () => {
    settingsService.update(userId, { 'chat.notice_buffer': 'server' });
    ensureOpen(userId, networkId, 'SentSrv');
    const { conn, publish } = sender();
    expect(ircManager.notice(userId, networkId, 'SentSrv', 'psst')).toBe(true);
    expect(conn.notice).toHaveBeenCalledWith(
      'SentSrv',
      'psst',
      expect.anything(),
      expect.objectContaining({ target: `:server:${networkId}` }),
    );
    expect(publish.mock.calls.map(([e]) => e)).toMatchObject([
      {
        type: 'notice',
        target: `:server:${networkId}`,
        text: '→ SentSrv: psst',
        self: true,
        sentTo: { target: 'SentSrv', text: 'psst' },
      },
    ]);
  });
});

describe('server-time + msgid persistence (real publish)', () => {
  it('persists an adopted echo with the ISO of the @time tag and its msgid', () => {
    const conn = makeConn();
    enableEcho(conn);
    conn.client.emit('message', {
      nick: 'me',
      target: '#persist1',
      type: 'privmsg',
      message: 'stamped',
      time: 1750000000000,
      tags: { msgid: 'echo-1' },
    });
    const rows = listMessages(networkId, '#persist1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      self: true,
      text: 'stamped',
      msgid: 'echo-1',
      time: new Date(1750000000000).toISOString(),
    });
  });

  it('persists a peer message with tag time as ISO and honors the draft/msgid alias', () => {
    const conn = makeConn();
    conn.client.emit('message', {
      nick: 'alice',
      ident: 'a',
      hostname: 'h',
      target: '#persist2',
      type: 'privmsg',
      message: 'tagged',
      time: 1750000000000,
      tags: { 'draft/msgid': 'draft-1' },
    });
    const rows = listMessages(networkId, '#persist2');
    expect(rows[0]).toMatchObject({
      self: false,
      msgid: 'draft-1',
      time: new Date(1750000000000).toISOString(),
    });
  });

  it('falls back to receive time when the tag is absent, and omits msgid entirely', () => {
    const conn = makeConn();
    const before = Date.now();
    conn.client.emit('message', {
      nick: 'alice',
      target: '#persist3',
      type: 'privmsg',
      message: 'untagged',
    });
    const row = listMessages(networkId, '#persist3')[0];
    const stored = Date.parse(row.time);
    expect(stored).toBeGreaterThanOrEqual(before - 1000);
    expect(stored).toBeLessThanOrEqual(Date.now() + 1000);
    expect(row).not.toHaveProperty('msgid');
  });

  it('clamps a far-future tag time to receive time (buffer MAX(time) pinning guard)', () => {
    const conn = makeConn();
    const before = Date.now();
    conn.client.emit('message', {
      nick: 'alice',
      target: '#persist4',
      type: 'privmsg',
      message: 'from the future',
      time: Date.now() + 10 * 60_000,
    });
    const stored = Date.parse(listMessages(networkId, '#persist4')[0].time);
    expect(stored).toBeGreaterThanOrEqual(before - 1000);
    expect(stored).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('keeps a PAST tag time verbatim — bouncer replay must not be rewritten', () => {
    const conn = makeConn();
    const past = Date.now() - 3 * 24 * 60 * 60_000;
    conn.client.emit('message', {
      nick: 'alice',
      target: '#persist5',
      type: 'privmsg',
      message: 'replayed',
      time: past,
    });
    expect(listMessages(networkId, '#persist5')[0].time).toBe(new Date(past).toISOString());
  });

  it('threads @time through a metadata handler too (join)', () => {
    const conn = makeConn();
    conn.client.emit('join', {
      nick: 'alice',
      ident: 'a',
      hostname: 'h',
      channel: '#persist6',
      time: 1750000000000,
    });
    const rows = listMessages(networkId, '#persist6');
    expect(rows[0]).toMatchObject({ type: 'join', time: new Date(1750000000000).toISOString() });
  });
});

describe('ircManager optimistic-publish gating', () => {
  function fakeConn(overrides: Record<string, unknown> = {}) {
    // Each sends at once, as an idle queue does: the sender's row is published
    // as the line goes (SendHooks.row, #1326).
    type Hooks = { row?: () => void };
    const say = vi.fn<(target: string, text: string, tags?: unknown, hooks?: Hooks) => void>(
      (_target, _text, _tags, hooks) => hooks?.row?.(),
    );
    const sayEncrypted = vi.fn<
      (target: string, text: string, hooks?: unknown, row?: () => void) => void
    >((_target, _text, _hooks, row) => row?.());
    const action = vi.fn<(target: string, text: string, tags?: unknown, hooks?: Hooks) => void>(
      (_target, _text, _tags, hooks) => hooks?.row?.(),
    );
    const notice = vi.fn<(target: string, text: string, hooks?: Hooks, moved?: unknown) => void>(
      (_target, _text, hooks) => hooks?.row?.(),
    );
    const publish = vi.fn<(event: unknown) => void>();
    const conn = {
      say,
      sayEncrypted,
      action,
      notice,
      publish,
      client: { user: { nick: 'me' } },
      // The writable gate (#809) reads this — these cases are about echo
      // adoption, so they all start from a live socket.
      state: 'connected',
      outboundBatches: () => null,
      ownNoticeElsewhere: () => null,
      statusTarget: () => null,
      echoActive: () => true,
      // The send path splits through the connection's line budget (#1043).
      sayChunks: (_command: string, _target: string, text: string) => splitSay(text),
      actionChunks: (_target: string, text: string) => splitAction(text),
      ...overrides,
    } as unknown as IrcConnection;
    return { conn, say, sayEncrypted, action, notice, publish };
  }

  // sendMultiline as an idle queue runs it: each batch's row as it goes.
  function multiline(echoes: string[]) {
    return vi.fn<
      (
        target: string,
        text: string,
        tags?: unknown,
        hooks?: unknown,
        batches?: unknown,
        row?: (echo: string, index: number) => void,
      ) => string[]
    >((_target, _text, _tags, _hooks, _batches, row) => {
      echoes.forEach((echo, i) => row?.(echo, i));
      return echoes;
    });
  }

  // A connection on a network with draft/multiline: the gate's answer for ergo's
  // default limits (the real one is pinned in ircConnection.test.ts).
  function batching(_target: string, text: string) {
    const batches = partitionMultiline(text, { maxBytes: 4096, maxLines: 24 });
    return batches.length === 1 && batches[0].length <= 1 ? null : batches;
  }

  it('send/action/notice write the wire but skip the optimistic publish when echo is active', () => {
    const { conn, say, action, notice, publish } = fakeConn();
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
    ircManager.send(userId, networkId, '#gate', 'hi');
    ircManager.action(userId, networkId, '#gate', 'waves');
    ircManager.notice(userId, networkId, '#gate', 'psst');
    // The third argument is a reply's tags — none here; the last, the
    // sender's line hooks (#1149).
    expect(say).toHaveBeenCalledWith('#gate', 'hi', null, undefined);
    expect(action).toHaveBeenCalledWith('#gate', 'waves', null, undefined);
    expect(notice).toHaveBeenCalledWith('#gate', 'psst', undefined, null);
    expect(publish).not.toHaveBeenCalled();
  });

  it('a notice waiting in the queue keeps the placement it was given', () => {
    // Decided once: were the row to ask again as the line goes, a buffer
    // opened meanwhile would part it from its pending line and from where a
    // refusal is said (#1174).
    const moved = {
      target: ':server:1',
      text: '→ bob: psst',
      sentTo: { target: 'bob', text: 'psst' },
      notable: false,
    };
    const ownNoticeElsewhere = vi
      .fn<() => typeof moved | null>()
      .mockReturnValueOnce(moved)
      .mockReturnValue(null);
    const { conn, notice, publish } = fakeConn({
      echoActive: () => false,
      ownNoticeElsewhere,
    });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
    ircManager.notice(userId, networkId, 'bob', 'psst');
    expect(notice.mock.calls[0][3]).toBe(moved);
    expect(publish.mock.calls[0][0]).toMatchObject({ ...moved, type: 'notice', self: true });
  });

  it('keeps the optimistic publish when the cap is absent', () => {
    const { conn, publish } = fakeConn({ echoActive: () => false });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
    ircManager.send(userId, networkId, '#gate', 'hi');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({ type: 'message', text: 'hi', self: true });
  });

  it('multiline sends still hit the wire, publish only without the cap', () => {
    const sendMultiline = multiline(['a\nb']);
    const withEcho = fakeConn({ outboundBatches: batching, sendMultiline });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(withEcho.conn);
    ircManager.send(userId, networkId, '#gate', 'a\nb');
    // The gate's batches ride along as the fifth argument.
    expect(sendMultiline.mock.calls[0].slice(0, 4)).toEqual([
      '#gate',
      'a\nb',
      undefined,
      undefined,
    ]);
    expect(withEcho.publish).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const noEcho = fakeConn({
      outboundBatches: batching,
      sendMultiline,
      echoActive: () => false,
    });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(noEcho.conn);
    ircManager.send(userId, networkId, '#gate', 'a\nb');
    expect(noEcho.publish).toHaveBeenCalledTimes(1);
    expect(noEcho.publish.mock.calls[0][0]).toMatchObject({ text: 'a\nb', self: true });
  });

  // A long line with no newline is still more than one PRIVMSG, so on a network
  // with the cap it rides one batch (concat continuations) and echoes as the
  // one message the room sees — not N wire chunks.
  it('a long single line rides sendMultiline where the network has the cap', () => {
    const text = 'lorem ipsum dolor sit amet '.repeat(40).trim();
    expect(splitSay(text).length).toBeGreaterThan(1);
    const sendMultiline = multiline([text]);
    const { conn, say, publish } = fakeConn({
      outboundBatches: batching,
      sendMultiline,
      echoActive: () => false,
    });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
    ircManager.send(userId, networkId, '#gate', text);
    expect(sendMultiline.mock.calls[0].slice(0, 4)).toEqual(['#gate', text, undefined, undefined]);
    expect(say).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0][0]).toMatchObject({ text, self: true });
    vi.restoreAllMocks();

    // A line that fits stays a bare PRIVMSG.
    const shortMultiline = vi.fn<(target: string, text: string) => string[]>(() => []);
    const short = fakeConn({ outboundBatches: batching, sendMultiline: shortMultiline });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(short.conn);
    ircManager.send(userId, networkId, '#gate', 'hi');
    expect(shortMultiline).not.toHaveBeenCalled();
    expect(short.say).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();

    // Without the cap the long line still splits the legacy way.
    const legacy = fakeConn({ echoActive: () => false });
    vi.spyOn(ircManager, 'getConnection').mockReturnValue(legacy.conn);
    ircManager.send(userId, networkId, '#gate', text);
    expect(legacy.say).toHaveBeenCalledTimes(splitSay(text).length);
    expect(legacy.publish).toHaveBeenCalledTimes(splitSay(text).length);
  });

  // #809: a network in reconnect backoff keeps its IrcConnection, but every line
  // written to it is dropped by irc-framework. send/action/notice must refuse
  // rather than persist a self row and fan it out to every device as sent.
  it('refuses send/action/notice while the connection is not writable', () => {
    for (const state of ['reconnecting', 'connecting', 'disconnected']) {
      const { conn, say, action, notice, publish } = fakeConn({ state, echoActive: () => false });
      vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
      expect(ircManager.send(userId, networkId, '#gate', 'hi')).toBe(false);
      expect(ircManager.action(userId, networkId, '#gate', 'waves')).toBe(false);
      expect(ircManager.notice(userId, networkId, '#gate', 'psst')).toBe(false);
      expect(say).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  // ⚠⚠ Who a self row is attributed TO, during a netsplit nick collision
  // (#972). The server SAVEs us to our UID, and irc-framework refuses to store
  // a digit-leading nick (client.js:266) — so its `user.nick` keeps our OLD
  // nick, which is now free, and if a stranger takes that nick and renames,
  // the framework writes THEIR new nick into our copy. `currentNick` is the
  // only record that is still us.
  //
  // Every case above asserts type/text/self and never `nick`, so the
  // attribution could have regressed on any of these paths with the suite
  // still green. Each mode has its own publish site, hence one case per mode.
  describe('self rows are attributed to currentNick, not the framework copy', () => {
    const COLLIDED = {
      currentNick: '042AAEL37',
      client: { user: { nick: 'mallory' } }, // hijacked by a stranger's rename
      echoActive: () => false, // no echo cap, so the optimistic publish is the row
    };

    const cases: Array<{
      mode: string;
      overrides?: Record<string, unknown>;
      run: () => void;
      type: string;
    }> = [
      {
        mode: 'plain say',
        run: () => ircManager.send(userId, networkId, '#gate', 'hi'),
        type: 'message',
      },
      {
        mode: 'multiline',
        overrides: {
          outboundBatches: batching,
          sendMultiline: multiline(['a\nb']),
        },
        run: () => ircManager.send(userId, networkId, '#gate', 'a\nb'),
        type: 'message',
      },
      {
        mode: 'action',
        run: () => ircManager.action(userId, networkId, '#gate', 'waves'),
        type: 'action',
      },
      {
        mode: 'notice',
        run: () => ircManager.notice(userId, networkId, '#gate', 'psst'),
        type: 'notice',
      },
    ];

    it.each(cases)('$mode', (c) => {
      const { conn, publish } = fakeConn({ ...COLLIDED, ...c.overrides });
      vi.spyOn(ircManager, 'getConnection').mockReturnValue(conn);
      try {
        c.run();
        expect(publish).toHaveBeenCalled();
        for (const [event] of publish.mock.calls) {
          expect(event).toMatchObject({ type: c.type, self: true, nick: '042AAEL37' });
        }
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
