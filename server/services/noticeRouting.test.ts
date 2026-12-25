// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// NOTICE routing (#439): a notice persists to its natural home — the sender's
// buffer for a nick notice, the channel for a channel notice, the server buffer
// for a server-sourced one — like a PRIVMSG, so the buffer surfaces on first
// notice and history lands in the right place. Open/closed is a client display
// concern; the one server-side exception is the closed-buffer mirror, which
// persists a second (search-excluded, `mirrored`-flagged) copy in the server
// buffer so a notice to a buffer you've closed isn't silently lost — including
// for a client that was offline when it arrived. These exercise that PLUMBING via
// inbound `message` event. The channel-context helper is unit-pinned in
// ircConnection.test.ts.

// MUST be first — redirect DATABASE_PATH before the static imports below open
// the real data/lurker.db.
import '../test-utils/isolateDb.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { IrcConnection } from './irc/ircConnection.js';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import {
  ensureOpen as ensureBufferOpen,
  close as closeBufferRow,
  reopen as reopenBufferRow,
} from '../db/buffers.js';

// A buffer you can close necessarily has a registry row — mirror that here.
function closeBuffer(userId: number, networkId: number, target: string): void {
  ensureBufferOpen(userId, networkId, target);
  closeBufferRow(userId, networkId, target);
}
const reopenBuffer = reopenBufferRow;
import { insertMessage } from '../db/messages.js';
import settingsService from './settingsService.js';

// Presence lives in its own class now; the stubs below go on it.
const presenceOf = (conn: IrcConnection) =>
  (conn as unknown as { presence: Pick<IrcConnection, 'markPeerEvent' | 'trackDmPeer'> }).presence;

beforeAll(() => {
  createUser('notice-alice'); // id 1
  createNetwork(1, { name: 'n', host: 'h', port: 6697, tls: true, nick: 'alice' }); // network id 1
});

afterEach(() => {
  // closed_buffers persists across tests in this file — reset what we close.
  reopenBuffer(1, 1, 'NickServ');
  vi.restoreAllMocks();
});

function makeConn(): IrcConnection {
  return new IrcConnection({
    network: {
      client_cert: null,
      client_key: null,
      proxy_enabled: 0,
      proxy_type: null,
      proxy_host: null,
      proxy_port: null,
      proxy_username: null,
      proxy_password: null,
      id: 1,
      user_id: 1,
      name: 'n',
      host: 'irc.example.test',
      port: 6697,
      tls: 1,
      trusted_certificates: 1,
      nick: 'alice',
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
    onEvent: () => {},
  });
}

// Spy the persist + ephemeral seams on a fresh connection. publish returns the
// enriched event (with the ignore verdict); the spy returns a stored, not-ignored
// event by default. An undefined return means nothing was stored, and the mirror
// then stores nothing either.
function harness() {
  const conn = makeConn();
  const publish = vi.fn<(event: Record<string, unknown>) => unknown>(() => ({}));
  const publishEphemeral = vi.fn<(event: Record<string, unknown>) => unknown>();
  conn.publish = publish as unknown as typeof conn.publish;
  conn.publishEphemeral = publishEphemeral as unknown as typeof conn.publishEphemeral;
  return { conn, publish, publishEphemeral };
}

// Seed a real persisted message so DB-backed routing (casing fold, presence
// gate) sees history. Returns nothing — callers query via the connection.
function seed(target: string, nick: string, text: string, type = 'message'): void {
  // In production a persisted event mints the registry row (wsHub's live
  // filter); tests bypass that path, so mirror it here.
  ensureBufferOpen(1, 1, target);
  insertMessage({
    networkId: 1,
    target,
    time: new Date().toISOString(),
    type,
    nick,
    text,
    self: false,
  });
}

// Mark a channel as currently joined (this.channels is keyed lowercase; .name
// holds the case we joined with).
function join(conn: IrcConnection, name: string): void {
  conn.upsertChannel(name);
}

function emitNotice(conn: IrcConnection, fields: Record<string, unknown>): void {
  conn.client.emit('message', {
    ident: 'svc',
    hostname: 'services.',
    type: 'notice',
    ...fields,
  });
}

// What `private` does, the only behaviour before chat.notice_buffer (#1174).
describe('NOTICE routing (#439)', () => {
  beforeEach(() => settingsService.update(1, { 'chat.notice_buffer': 'private' }));
  afterEach(() => settingsService.reset(1, 'chat.notice_buffer'));

  it('persists a nick notice to the sender buffer (no mirror when not closed)', () => {
    const { conn, publish, publishEphemeral } = harness();
    emitNotice(conn, { nick: 'ChanServ', target: 'alice', message: 'hi there' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'ChanServ', type: 'notice', nick: 'ChanServ' }),
    );
    expect(publishEphemeral).not.toHaveBeenCalled();
  });

  it('persists a channel notice to the channel buffer', () => {
    const { conn, publish } = harness();
    emitNotice(conn, { nick: 'bob', target: '#general', message: 'heads up' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: '#general', type: 'notice' }),
    );
  });

  it('persists a server-sourced notice (no nick) to the server buffer', () => {
    const { conn, publish } = harness();
    emitNotice(conn, {
      nick: undefined,
      target: 'alice',
      hostname: 'irc.example.test',
      message: '*** Looking up your hostname',
    });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: ':server:1', type: 'notice' }),
    );
  });

  it('redirects a nick notice to a joined channel via +draft/channel-context', () => {
    const { conn, publish } = harness();
    join(conn, '#Christian');
    emitNotice(conn, {
      nick: 'ChanServ',
      target: 'alice',
      message: 'welcome',
      tags: { '+draft/channel-context': '#christian' },
    });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: '#Christian', type: 'notice' }),
    );
  });

  it('redirects a nick notice to a joined channel via the ratified +channel-context (#1614)', () => {
    const { conn, publish } = harness();
    join(conn, '#Christian');
    emitNotice(conn, {
      nick: 'bot',
      target: 'alice',
      message: "I'm helping.",
      tags: { '+channel-context': '#christian' },
    });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: '#Christian', type: 'notice' }),
    );
  });

  it('marks a redirected notice as sent to us alone', () => {
    const { conn, publish } = harness();
    join(conn, '#Christian');
    emitNotice(conn, { nick: 'ChanServ', target: 'alice', message: '[#christian] welcome!' });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ private: true }));
    // A notice to the channel itself is not, nor a broadcast filed there.
    emitNotice(conn, { nick: 'bob', target: '#Christian', message: 'heads up' });
    emitNotice(conn, { nick: 'oper', target: '$$*', message: '[#christian] maintenance' });
    expect(publish.mock.calls[1][0]).not.toHaveProperty('private');
    expect(publish.mock.calls[2][0]).toMatchObject({ target: '#Christian' });
    expect(publish.mock.calls[2][0]).not.toHaveProperty('private');
  });

  describe('a private PRIVMSG that names its channel (#1614)', () => {
    const say = (conn: IrcConnection, fields: Record<string, unknown>) =>
      conn.client.emit('message', {
        nick: 'bot',
        ident: 'b',
        hostname: 'h',
        type: 'privmsg',
        target: 'alice',
        message: 'the answer',
        ...fields,
      });

    it('is shown in that channel, marked, by either tag name, and a /me too', () => {
      for (const tag of ['+channel-context', '+draft/channel-context']) {
        for (const type of ['privmsg', 'action']) {
          const { conn, publish } = harness();
          conn.currentNick = 'alice';
          join(conn, '#Christian');
          say(conn, { type, tags: { [tag]: '#christian' } });
          expect(publish).toHaveBeenCalledWith(
            expect.objectContaining({
              target: '#Christian',
              type: type === 'action' ? 'action' : 'message',
              nick: 'bot',
              private: true,
            }),
          );
        }
      }
    });

    it('stays a DM when we are not in the channel, and without the tag', () => {
      const { conn, publish } = harness();
      conn.currentNick = 'alice';
      join(conn, '#Christian');
      say(conn, { tags: { '+channel-context': '#elsewhere' } });
      // What they typed is not a tag.
      say(conn, { message: '[#christian] hello' });
      for (const [event] of publish.mock.calls) {
        expect(event).toMatchObject({ target: 'bot' });
        expect(event).not.toHaveProperty('private');
      }
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('leaves a message to a channel where it was sent, whatever its tag says', () => {
      const { conn, publish } = harness();
      conn.currentNick = 'alice';
      join(conn, '#Christian');
      join(conn, '#other');
      say(conn, { target: '#other', tags: { '+channel-context': '#christian' } });
      expect(publish.mock.calls[0][0]).toMatchObject({ target: '#other' });
      expect(publish.mock.calls[0][0]).not.toHaveProperty('private');
    });

    it('does not start tracking the sender as a DM peer', () => {
      const { conn } = harness();
      conn.currentNick = 'alice';
      join(conn, '#Christian');
      const track = vi.spyOn(presenceOf(conn), 'trackDmPeer');
      say(conn, { tags: { '+channel-context': '#christian' } });
      expect(track).not.toHaveBeenCalled();
      say(conn, {});
      expect(track).toHaveBeenCalledWith('bot');
    });
  });

  it('redirects a nick notice to a joined channel via a [#chan] body prefix', () => {
    const { conn, publish } = harness();
    join(conn, '#Christian');
    emitNotice(conn, { nick: 'ChanServ', target: 'alice', message: '[#christian] welcome!' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: '#Christian', type: 'notice' }),
    );
  });

  it('does not redirect when the referenced channel is not joined', () => {
    const { conn, publish } = harness();
    emitNotice(conn, { nick: 'ChanServ', target: 'alice', message: '[#elsewhere] welcome!' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: 'ChanServ', type: 'notice' }),
    );
  });

  it('mirrors a closed-buffer notice as a durable, flagged copy in the server buffer', () => {
    const { conn, publish } = harness();
    closeBuffer(1, 1, 'NickServ');
    emitNotice(conn, { nick: 'NickServ', target: 'alice', message: 'your cloak is set' });
    // Real copy persisted under the (closed) home buffer.
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ target: 'NickServ' }));
    // A second, durable copy persisted in the server buffer, flagged `mirrored`
    // so it's excluded from search (no duplicate hit). Persisted (publish), not
    // ephemeral, so a reconnecting/mobile client sees it too.
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        target: ':server:1',
        type: 'notice',
        nick: 'NickServ',
        text: 'your cloak is set',
        mirrored: true,
      }),
    );
  });

  // The mirror is the copy the reader sees, so it carries the kept tags too.
  it('keeps the tags on the mirror (chat.message_tags)', () => {
    settingsService.update(1, { 'chat.message_tags': true });
    const { conn, publish } = harness();
    closeBuffer(1, 1, 'NickServ');
    const tags = { '+bridge.example/title': 'Two words' };
    emitNotice(conn, { nick: 'NickServ', target: 'alice', message: 'hi', tags });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: ':server:1', mirrored: true, tags }),
    );
    settingsService.reset(1, 'chat.message_tags');
  });

  it('does not mirror an ignored sender into the server buffer', () => {
    const { conn, publish } = harness();
    closeBuffer(1, 1, 'IgnTroll');
    // publish reports the message was ignore-filtered (from_ignored), so the
    // mirror must not re-surface the raw text past the ignore list.
    publish.mockReturnValue({ fromIgnored: true });
    emitNotice(conn, { nick: 'IgnTroll', target: 'alice', message: 'rude thing' });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ target: 'IgnTroll' }));
    expect(publish).not.toHaveBeenCalledWith(expect.objectContaining({ target: ':server:1' }));
    reopenBuffer(1, 1, 'IgnTroll');
  });

  it('folds the sender nick to an existing buffer casing (no ChanServ/chanserv split)', () => {
    const { conn, publish } = harness();
    seed('caseserv', 'caseserv', 'earlier reply'); // history exists as lowercase
    emitNotice(conn, { nick: 'CaseServ', target: 'alice', message: 'later reply' });
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ target: 'caseserv' }));
  });

  it('routes a notice to an `&` channel into that channel (#724)', () => {
    const { conn, publish } = harness();
    // ⚠ Retargeted by #724. This used to expect the SERVER buffer, on the stated rationale that
    // "Lurker does not route `&` as a channel" — which was the bug. An `&` channel is a channel,
    // so its notice belongs in its own buffer.
    emitNotice(conn, { nick: 'LogBot', target: '&admin', message: 'audit log line' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: '&admin', type: 'notice' }),
    );
  });

  it('still falls back to the server buffer for a target it cannot place', () => {
    // ⚠⚠ The branch the case above USED to cover, restored rather than dropped. Retargeting that
    // test left `else target = ':server:'` in the notice handler with no coverage at all — the
    // other `:server:` assertions in this file exercise the no-nick and closed-mirror branches,
    // which are different code. This is the live case: an oper broadcast has a real sender, a
    // target that is neither our nick nor any channel, and so no DM home. Fabricating a DM with
    // the sender is the outcome the fallback exists to prevent.
    const { conn, publish } = harness();
    emitNotice(conn, { nick: 'oper', target: '$$*', message: 'global operator broadcast' });
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ target: ':server:1', type: 'notice' }),
    );
  });

  it('probePresence tracks a real conversation but not a notice-only service buffer', () => {
    const { conn } = harness();
    seed('SvcOnly', 'SvcOnly', 'a notice', 'notice'); // notice-only → not a peer
    seed('RealPal', 'RealPal', 'hello'); // real conversation → a peer
    const track = vi.spyOn(presenceOf(conn), 'trackDmPeer').mockReturnValue(true);
    conn.probePresence('SvcOnly');
    expect(track).not.toHaveBeenCalled();
    conn.probePresence('RealPal');
    expect(track).toHaveBeenCalledWith('RealPal');
  });
});

// chat.notice_buffer (#1174): where a notice to our nick is stored. The cases
// above are `private`, all Lurker did before it; the default is `auto`.
describe('NOTICE placement (chat.notice_buffer)', () => {
  afterEach(() => settingsService.reset(1, 'chat.notice_buffer'));

  // Every persisted copy of the notice, as [target, mirrored].
  function copies(publish: ReturnType<typeof harness>['publish']): Array<[unknown, boolean]> {
    return publish.mock.calls.map(([e]) => [e.target, e.mirrored === true]);
  }

  it('auto: a sender with no buffer goes to the server buffer, once', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'auto' });
    const { conn, publish } = harness();
    emitNotice(conn, { nick: 'AutoNew', target: 'alice', message: 'hi there' });
    expect(copies(publish)).toEqual([[':server:1', false]]);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'notice', nick: 'AutoNew', text: 'hi there' }),
    );
  });

  it('auto: a sender whose buffer is open goes there, in its casing', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'auto' });
    const { conn, publish } = harness();
    ensureBufferOpen(1, 1, 'autopal');
    emitNotice(conn, { nick: 'AutoPal', target: 'alice', message: 'hi there' });
    expect(copies(publish)).toEqual([['autopal', false]]);
  });

  it('auto: a closed buffer is not open, and the server buffer copy is the only one', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'auto' });
    const { conn, publish } = harness();
    closeBuffer(1, 1, 'AutoShut');
    emitNotice(conn, { nick: 'AutoShut', target: 'alice', message: 'hi there' });
    // Not the mirror: there is no home copy for it to be a second copy of.
    expect(copies(publish)).toEqual([[':server:1', false]]);
  });

  it('server: an open buffer is passed over', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'server' });
    const { conn, publish } = harness();
    ensureBufferOpen(1, 1, 'SrvPal');
    emitNotice(conn, { nick: 'SrvPal', target: 'alice', message: 'hi there' });
    expect(copies(publish)).toEqual([[':server:1', false]]);
  });

  it('a channel hint still wins', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'server' });
    const { conn, publish } = harness();
    join(conn, '#Christian');
    emitNotice(conn, { nick: 'ChanServ', target: 'alice', message: '[#christian] welcome!' });
    expect(copies(publish)).toEqual([['#Christian', false]]);
  });

  it('leaves channel notices and private messages where they were', () => {
    settingsService.update(1, { 'chat.notice_buffer': 'server' });
    const { conn, publish } = harness();
    emitNotice(conn, { nick: 'bob', target: '#general', message: 'heads up' });
    conn.client.emit('message', {
      nick: 'bob',
      ident: 'b',
      hostname: 'h',
      type: 'privmsg',
      target: 'alice',
      message: 'hello',
    });
    expect(copies(publish)).toEqual([
      ['#general', false],
      ['bob', false],
    ]);
  });

  // A refusal of a notice kept in the server buffer is there already, as the
  // network's own line (the raw handler's). A line of ours in the nick's buffer
  // would make the buffer the setting said not to; a second in the server
  // buffer would badge it.
  it('adds no line of its own for a refused notice kept in the server buffer', () => {
    const { conn, publish } = harness();
    conn.noteUserSend('ghost', true, ':server:1');
    conn.client.emit('irc error', { error: 'no_such_nick', nick: 'ghost' });
    conn.handleSendRejection('ghost', 'Cannot send', {});
    expect(publish).not.toHaveBeenCalled();
  });

  it('forgets where a notice was kept once the refusal window has passed', () => {
    const { conn, publish } = harness();
    insertMessage({
      networkId: 1,
      target: 'oldpal',
      time: new Date().toISOString(),
      type: 'message',
      nick: 'oldpal',
      text: 'hi',
      self: false,
    });
    conn.noteUserSend('oldpal', true, ':server:1');
    conn.lastUserSendAt.get('oldpal')!.at -= 10 * 60 * 1000;
    conn.client.emit('irc error', { error: 'no_such_nick', nick: 'oldpal' });
    expect(publish.mock.calls.map(([e]) => [e.type, e.target])).toEqual([['error', 'oldpal']]);
  });

  it('says any other refused send in the buffer it was sent to', () => {
    const { conn, publish } = harness();
    conn.noteUserSend('ghost2');
    conn.client.emit('irc error', { error: 'no_such_nick', nick: 'ghost2' });
    conn.handleSendRejection('ghost2', 'Cannot send', {});
    expect(publish.mock.calls.map(([e]) => e.target)).toEqual(['ghost2', 'ghost2']);
    expect(publish.mock.calls[1][0].text).not.toMatch(/^ghost2: /);
  });
});
