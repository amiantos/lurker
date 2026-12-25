// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// closeBuffer owes the network a PART only while on the channel: a PART for one
// already left is answered 442, which reaches every attached bouncer client
// (#967). Runs against a real IrcConnection on the fake ircd.

// Must be first: redirects DATABASE_PATH before anything opens the db.
import '../../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createUser } from '../../db/users.js';
import { createNetwork } from '../../db/networks.js';
import type { Network } from '../../db/networks.js';
import {
  getState,
  isAutojoin,
  ensureOpen,
  close as closeRow,
  invalidateCasemappingCache,
  networkCasemapping,
} from '../../db/buffers.js';
import db from '../../db/index.js';
import http from 'http';
import { FakeIrcd } from '../../test-utils/fakeIrcd.js';
import { until } from '../../test-utils/until.js';

let ircManager: typeof import('../irc/ircManager.js').default;
let closeBuffer: typeof import('./wsHub.js').closeBuffer;
let ircd: FakeIrcd;
let userId: number;
let seq = 0;

beforeAll(async () => {
  ircManager = (await import('../irc/ircManager.js')).default;
  const hub = await import('./wsHub.js');
  ({ closeBuffer } = hub);
  // The hub's live filter reopens a closed buffer on channel-joined, so it has
  // to be attached for #971 to show.
  hub.attachWsHub(http.createServer(), 'close-buffer-test-secret');
  ircd = await FakeIrcd.start({});
  userId = createUser('close-buffer').id;
});

afterAll(async () => {
  await ircd.close();
});

function makeNetwork(nick: string): Network {
  return createNetwork(userId, {
    name: `close-${seq++}`,
    host: '127.0.0.1',
    port: ircd.port,
    tls: false,
    nick,
    autoconnect: false,
  })!;
}

async function connected(nick: string, channels: string[] = []) {
  const network = makeNetwork(nick);
  const conn = ircManager.startNetwork(userId, network.id)!;
  await until(() => conn.state === 'connected', 5000, 'connected');
  for (const chan of channels) {
    ircManager.joinChannel(userId, network.id, chan);
    await until(() => conn.isChannelJoined(chan), 5000, `joined ${chan}`);
  }
  return { network, conn };
}

/** Lines this network's connection put on the wire. */
function sentTo(nick: string): string[] {
  const client = ircd.clients.filter((c) => c.nick === nick).at(-1);
  if (!client) throw new Error(`no ${nick} on the fake ircd`);
  return client.sent;
}

/** Matches a tag block too: a tagged PART would otherwise count as no PART. */
function partsSent(nick: string): string[] {
  return sentTo(nick).filter((line) => /^\s*(?:@\S+\s+)?PART\s/i.test(line));
}

/**
 * Waits for a line written after the one under test. The socket is ordered, so
 * its arrival proves anything the close sent is already in the ircd's log.
 */
async function probe(conn: { raw(line: string): void }, nick: string, tag: string) {
  conn.raw(`PING :${tag}`);
  await until(() => sentTo(nick).some((line) => line.includes(tag)), 5000, `probe ${tag}`);
}

/**
 * A close with the channel's JOIN unanswered sends nothing; the PART goes out
 * at the echo (#971). Checks the wire is quiet, then releases the held JOIN.
 */
async function echoThenPart(conn: { raw(line: string): void }, nick: string, heldJoin: string) {
  const before = partsSent(nick).length;
  await probe(conn, nick, `${nick}-quiet`);
  expect(partsSent(nick)).toHaveLength(before);
  ircd.hold = null;
  ircd.feed(nick, heldJoin);
  await until(() => partsSent(nick).length > before, 5000, 'PART sent at the echo');
}

describe('closeBuffer parts only a channel we are on', () => {
  it('parts the channel we are still in', async () => {
    const { network, conn } = await connected('closejoined', ['#here']);

    closeBuffer(userId, network.id, '#here');
    await until(() => partsSent('closejoined').length > 0, 5000, 'PART sent');

    expect(partsSent('closejoined')).toEqual(['PART #here']);
    expect(getState(userId, network.id, '#here')).toBe('closed');
    expect(isAutojoin(userId, network.id, '#here')).toBe(false);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('sends nothing for a channel we already left, and still lowers autojoin', async () => {
    const { network, conn } = await connected('closeparted', ['#gone']);
    // The state another client's PART leaves: off the channel, buffer still
    // open.
    ircManager.partChannel(userId, network.id, '#gone');
    await until(() => !conn.isChannelJoined('#gone'), 5000, 'parted #gone');
    expect(getState(userId, network.id, '#gone')).toBe('open');
    const before = partsSent('closeparted').length;

    closeBuffer(userId, network.id, '#gone');
    await probe(conn, 'closeparted', 'closeprobe');

    expect(partsSent('closeparted')).toHaveLength(before);
    expect(getState(userId, network.id, '#gone')).toBe('closed');
    expect(isAutojoin(userId, network.id, '#gone')).toBe(false);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('leaves the PART to the replay mid-restore, and the replay sends it', async () => {
    // An engine re-attach replays one JOIN per channel and PARTs any whose row
    // is closed or autojoin=0. A close in that window only writes the row; a
    // PART here too would put two on the wire and draw a 442.
    const { network, conn } = await connected('closerestore');
    ensureOpen(userId, network.id, '#replaying', { kind: 'channel', autojoin: true });
    conn.restoring = true;
    expect(conn.isChannelJoined('#replaying')).toBe(false);

    closeBuffer(userId, network.id, '#replaying');
    await probe(conn, 'closerestore', 'restoreprobe');
    expect(partsSent('closerestore')).toEqual([]);
    expect(getState(userId, network.id, '#replaying')).toBe('closed');

    // The replayed JOIN triggers the PART.
    conn.client.emit('join', { channel: '#replaying', nick: conn.currentNick });
    await until(() => partsSent('closerestore').length > 0, 5000, 'replay parted it');

    expect(partsSent('closerestore')).toEqual(['PART #replaying']);
    conn.restoring = false;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('clears the pending mark on a replayed join that the replay then parts', async () => {
    // The restoring join handler's late-PART path drops the channel again. A
    // mark left there is never cleared (a re-attach does not dial), so later
    // closes would PART a channel already left (#967).
    const { network, conn } = await connected('closereplaymark');
    ircManager.joinChannel(userId, network.id, '#marked');
    expect(conn.mayBeJoined('#marked')).toBe(true); // JOIN on the wire
    // Closed at the db, not through closeBuffer, which would PART it here: the
    // test is about the replay's PART.
    ensureOpen(userId, network.id, '#marked', { kind: 'channel' });
    closeRow(userId, network.id, '#marked');

    // The JOIN's echo and then the PART's are both coming; between them the map
    // says joined (#1474), so wait for the first real 'part'.
    let partEchoed = false;
    conn.client.once('part', () => (partEchoed = true));
    conn.restoring = true;
    conn.client.emit('join', { channel: '#marked', nick: conn.currentNick });
    conn.restoring = false;
    await until(() => partsSent('closereplaymark').length > 0, 5000, 'replay parted it');
    await until(() => partEchoed, 5000, 'the PART echoed');

    expect(conn.isChannelJoined('#marked')).toBe(false);
    expect(conn.mayBeJoined('#marked')).toBe(false);
    closeBuffer(userId, network.id, '#marked');
    await probe(conn, 'closereplaymark', 'markprobe');

    expect(partsSent('closereplaymark')).toEqual(['PART #marked']);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts a channel whose JOIN has not echoed yet', async () => {
    // Membership is echo-written, so between a JOIN and its echo the map says
    // not joined. A gate reading the map alone would send nothing and let the
    // echo reopen the buffer (reopensClosedBuffer).
    const { network, conn } = await connected('closepending');
    ircd.hold = (cmd) => cmd === 'JOIN'; // the echo is held
    ircManager.joinChannel(userId, network.id, '#inflight');
    await until(() => sentTo('closepending').some((l) => l.startsWith('JOIN ')), 5000, 'JOIN sent');
    expect(conn.isChannelJoined('#inflight')).toBe(false);

    closeBuffer(userId, network.id, '#inflight');
    await echoThenPart(conn, 'closepending', 'JOIN #inflight');

    expect(partsSent('closepending')).toEqual(['PART #inflight']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts one channel out of a batched rejoin that has not echoed', async () => {
    // The reconnect rejoin packs channels into `JOIN #a,#b,#c` lines, and an
    // echo names one. Marking the whole list would leave an entry no echo clears
    // and no lookup matches.
    const { network, conn } = await connected('closebatch');
    ircd.hold = (cmd) => cmd === 'JOIN'; // no echoes
    conn.join('#bat1,#bat2');
    await until(() => sentTo('closebatch').some((l) => l.startsWith('JOIN ')), 5000, 'JOIN sent');
    expect(conn.isChannelJoined('#bat2')).toBe(false);

    closeBuffer(userId, network.id, '#bat2');
    await echoThenPart(conn, 'closebatch', 'JOIN #bat1,#bat2');

    expect(partsSent('closebatch')).toEqual(['PART #bat2']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('sends nothing after a redundant join of a channel we are in', async () => {
    // joinChannel sends the JOIN even for a channel already joined, and the
    // server answers a duplicate JOIN with nothing. A mark left by it would
    // never clear and would outlive the part.
    const { network, conn } = await connected('closeredundant', ['#again']);
    ircManager.joinChannel(userId, network.id, '#again');
    ircManager.partChannel(userId, network.id, '#again');
    await until(() => !conn.isChannelJoined('#again'), 5000, 'parted #again');
    expect(conn.mayBeJoined('#again')).toBe(false);
    const before = partsSent('closeredundant').length;

    closeBuffer(userId, network.id, '#again');
    await probe(conn, 'closeredundant', 'redundantprobe');

    expect(partsSent('closeredundant')).toHaveLength(before);
  });

  it('sends nothing after a redundant join and then a kick', async () => {
    // Nothing on the KICK path clears a mark, so one set by the redundant JOIN
    // would survive it.
    const { network, conn } = await connected('closekickmark', ['#kickmark']);
    ircManager.joinChannel(userId, network.id, '#kickmark');
    conn.client.emit('kick', {
      channel: '#kickmark',
      nick: 'opp',
      kicked: conn.currentNick,
      message: 'out',
    });
    await until(() => !conn.isChannelJoined('#kickmark'), 5000, 'kicked out');
    expect(conn.mayBeJoined('#kickmark')).toBe(false);
    const before = partsSent('closekickmark').length;

    closeBuffer(userId, network.id, '#kickmark');
    await probe(conn, 'closekickmark', 'kickmarkprobe');

    expect(partsSent('closekickmark')).toHaveLength(before);
  });

  it('sends nothing after parting a join the server never answered', async () => {
    // Only part() can clear the mark of an unanswered JOIN. The PART is held
    // too: a 442 answer would clear the mark through the rejection path and
    // pass the test without part() doing it.
    const { network, conn } = await connected('closeunanswered');
    ircd.hold = (cmd) => cmd === 'JOIN' || cmd === 'PART';
    ircManager.joinChannel(userId, network.id, '#unanswered');
    await until(
      () => sentTo('closeunanswered').some((l) => l.startsWith('JOIN ')),
      5000,
      'JOIN sent',
    );
    expect(conn.mayBeJoined('#unanswered')).toBe(true);

    ircManager.partChannel(userId, network.id, '#unanswered');
    await until(() => partsSent('closeunanswered').length > 0, 5000, 'PART sent');
    expect(conn.mayBeJoined('#unanswered')).toBe(false);

    closeBuffer(userId, network.id, '#unanswered');
    await probe(conn, 'closeunanswered', 'unansweredprobe');

    expect(partsSent('closeunanswered')).toEqual(['PART #unanswered']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('leaves the PART to the replay for a channel still in the map', async () => {
    // On `attached` the map is pruned against the engine's set, not cleared, so
    // after a link blip the channel reads joined for the whole restore. Parting
    // here as well as in the replay is two on the wire.
    const { network, conn } = await connected('closeblip', ['#blip']);
    conn.restoring = true;
    expect(conn.isChannelJoined('#blip')).toBe(true);
    const before = partsSent('closeblip').length;

    closeBuffer(userId, network.id, '#blip');
    await probe(conn, 'closeblip', 'blipprobe');
    expect(partsSent('closeblip')).toHaveLength(before);

    // The replayed JOIN triggers the one PART.
    conn.client.emit('join', { channel: '#blip', nick: conn.currentNick });
    await until(() => partsSent('closeblip').length > before, 5000, 'replay parted it');

    expect(partsSent('closeblip')).toHaveLength(before + 1);
    conn.restoring = false;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('stops parting once the server refuses the join', async () => {
    // A rejection ends the pending mark; left pending, every later close would
    // draw a 442.
    const { network, conn } = await connected('closerefused');
    // Held so the refusal below is the only answer.
    ircd.hold = (cmd) => cmd === 'JOIN';
    ircManager.joinChannel(userId, network.id, '#refused');
    conn.client.emit('irc error', {
      error: 'channel_is_full',
      channel: '#refused',
      reason: 'Cannot join channel (+l)',
    });
    ensureOpen(userId, network.id, '#refused', { kind: 'channel' });
    const before = partsSent('closerefused').length;

    closeBuffer(userId, network.id, '#refused');
    await probe(conn, 'closerefused', 'refusedprobe');

    expect(partsSent('closerefused')).toHaveLength(before);
    expect(getState(userId, network.id, '#refused')).toBe('closed');
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('keeps the mark when an error about the channel answers something else', async () => {
    // event.channel is also set on errors unrelated to a JOIN, such as a 404
    // refusing a message. Clearing on those drops the mark for a JOIN in
    // flight, so the close sends no PART and the echo reopens the buffer.
    const { network, conn } = await connected('closesendfail');
    ircd.hold = (cmd) => cmd === 'JOIN';
    ircManager.joinChannel(userId, network.id, '#sendfail');
    await until(
      () => sentTo('closesendfail').some((l) => l.startsWith('JOIN ')),
      5000,
      'JOIN sent',
    );

    conn.client.emit('irc error', {
      error: 'cannot_send_to_channel',
      channel: '#sendfail',
      reason: 'Cannot send to channel',
    });
    expect(conn.mayBeJoined('#sendfail')).toBe(true);

    closeBuffer(userId, network.id, '#sendfail');
    await echoThenPart(conn, 'closesendfail', 'JOIN #sendfail');

    expect(partsSent('closesendfail')).toEqual(['PART #sendfail']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('stops parting after a rejection irc-framework does not model', async () => {
    // irc-framework has no entry for 403, 476 and 477, so they arrive as
    // unknown commands, not 'irc error'.
    const { network, conn } = await connected('closeunmodelled');
    ircManager.joinChannel(userId, network.id, '#regged');
    expect(conn.mayBeJoined('#regged')).toBe(true);

    // ERR_NEEDREGGEDNICK, as sent before services identify the nick.
    conn.client.emit('unknown command', {
      command: '477',
      params: [conn.currentNick, '#regged', 'Cannot join channel (+r)'],
    });
    expect(conn.mayBeJoined('#regged')).toBe(false);

    ensureOpen(userId, network.id, '#regged', { kind: 'channel' });
    const before = partsSent('closeunmodelled').length;
    closeBuffer(userId, network.id, '#regged');
    await probe(conn, 'closeunmodelled', 'reggedprobe');

    expect(partsSent('closeunmodelled')).toHaveLength(before);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('sends nothing when a PART is already on the wire, before its echo', async () => {
    // Membership is echo-written, so between a PART and its echo the map still
    // says joined: an attached client parts and the web app closes inside that
    // round trip.
    const { network, conn } = await connected('closeinflight', ['#inflightpart']);
    ircd.hold = (cmd) => cmd === 'PART'; // no echo, no 442
    ircManager.partChannel(userId, network.id, '#inflightpart');
    await until(() => partsSent('closeinflight').length > 0, 5000, 'PART sent');
    // The map has not caught up.
    expect(conn.isChannelJoined('#inflightpart')).toBe(true);
    expect(conn.mayBeJoined('#inflightpart')).toBe(false);

    closeBuffer(userId, network.id, '#inflightpart');
    await probe(conn, 'closeinflight', 'inflightprobe');

    expect(partsSent('closeinflight')).toEqual(['PART #inflightpart']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('closing twice puts one PART on the wire', async () => {
    // Two devices closing the same buffer.
    const { network, conn } = await connected('closetwice', ['#twiceclosed']);
    ircd.hold = (cmd) => cmd === 'PART';

    closeBuffer(userId, network.id, '#twiceclosed');
    await until(() => partsSent('closetwice').length > 0, 5000, 'first PART');
    closeBuffer(userId, network.id, '#twiceclosed');
    await probe(conn, 'closetwice', 'twiceprobe');

    expect(partsSent('closetwice')).toEqual(['PART #twiceclosed']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts again after the echo lands and the channel is re-joined', async () => {
    // The mark must not outlive the PART it belongs to.
    const { network, conn } = await connected('closerejoin', ['#rejoined']);
    ircManager.partChannel(userId, network.id, '#rejoined');
    await until(() => !conn.isChannelJoined('#rejoined'), 5000, 'parted');
    ircManager.joinChannel(userId, network.id, '#rejoined');
    await until(() => conn.isChannelJoined('#rejoined'), 5000, 'rejoined');
    const before = partsSent('closerejoin').length;

    closeBuffer(userId, network.id, '#rejoined');
    await until(() => partsSent('closerejoin').length > before, 5000, 'PART sent');

    expect(partsSent('closerejoin')).toHaveLength(before + 1);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts a channel a JOIN echo we did not ask for put us back in', async () => {
    // Membership returned without join(): another bouncer client or an engine
    // replay. Only deleteChannel clearing the mark covers this.
    const { network, conn } = await connected('closeforeignjoin', ['#foreign']);
    ircManager.partChannel(userId, network.id, '#foreign');
    await until(() => !conn.isChannelJoined('#foreign'), 5000, 'part echoed');
    const before = partsSent('closeforeignjoin').length;

    conn.client.emit('join', { channel: '#foreign', nick: conn.currentNick });
    await until(() => conn.isChannelJoined('#foreign'), 5000, 'member again');

    closeBuffer(userId, network.id, '#foreign');
    await until(() => partsSent('closeforeignjoin').length > before, 5000, 'PART sent');

    expect(partsSent('closeforeignjoin')).toHaveLength(before + 1);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts after a rejoin that overtakes an unanswered PART', async () => {
    // The PART is never answered, so deleteChannel never runs and only the JOIN
    // can supersede the mark.
    const { network, conn } = await connected('closeovertake', ['#overtake']);
    ircd.hold = (cmd) => cmd === 'PART' || cmd === 'JOIN';
    ircManager.partChannel(userId, network.id, '#overtake');
    await until(() => partsSent('closeovertake').length > 0, 5000, 'PART sent');
    expect(conn.mayBeJoined('#overtake')).toBe(false);

    ircManager.joinChannel(userId, network.id, '#overtake');
    expect(conn.mayBeJoined('#overtake')).toBe(true);
    await until(
      () => sentTo('closeovertake').filter((l) => l.startsWith('JOIN ')).length > 1,
      5000,
      'JOIN sent',
    );

    closeBuffer(userId, network.id, '#overtake');
    // The server answers in order: the PART, then the JOIN, whose echo triggers
    // the close's PART.
    ircd.hold = null;
    ircd.feed('closeovertake', 'PART #overtake');
    ircd.hold = (cmd) => cmd === 'PART';
    // Counted from here: the fed line is in the ircd's log too.
    const fed = partsSent('closeovertake').length;
    await echoThenPart(conn, 'closeovertake', 'JOIN #overtake');

    expect(partsSent('closeovertake')).toHaveLength(fed + 1);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('sends nothing after a PART echoed under a fold variant of the name', async () => {
    // On rfc1459 `[` and `{` fold together, so an ircd may echo the PART of
    // `#foo[bar]` as `#foo{bar}`. An exact-key delete misses it and the map
    // keeps the channel joined.
    const network = makeNetwork('foldpart');
    const conn = ircManager.startNetwork(userId, network.id)!;
    await until(() => conn.state === 'connected', 5000, 'connected');
    // Set after registration: the connection captures ISUPPORT CASEMAPPING (the
    // fake ircd declares `ascii`), which would overwrite this. The 005 can
    // arrive after 'connected' (#1474), so wait for the capture.
    await until(() => networkCasemapping(network.id) === 'ascii', 5000, 'CASEMAPPING captured');
    db.prepare('UPDATE networks SET casemapping = ? WHERE id = ?').run('rfc1459', network.id);
    invalidateCasemappingCache(network.id);
    ircManager.joinChannel(userId, network.id, '#foo[bar]');
    await until(() => conn.isChannelJoined('#foo[bar]'), 5000, 'joined');
    const before = partsSent('foldpart').length;

    // Another client parted it; the server relays the other spelling.
    conn.client.emit('part', { channel: '#foo{bar}', nick: conn.currentNick });
    expect(conn.isChannelJoined('#foo[bar]')).toBe(false);
    expect(conn.mayBeJoined('#foo[bar]')).toBe(false);

    closeBuffer(userId, network.id, '#foo[bar]');
    await probe(conn, 'foldpart', 'foldprobe');

    expect(partsSent('foldpart')).toHaveLength(before);
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts a cycle whose old PART echo lands before the new JOIN echo', async () => {
    // While the PART is unanswered the map says joined, so the JOIN looks
    // redundant. Untracked, nothing is outstanding once the PART echo lands:
    // the close sends no PART and the JOIN echo reopens the buffer.
    const { network, conn } = await connected('closecycle', ['#cyc']);
    ircd.hold = (cmd) => cmd === 'PART' || cmd === 'JOIN'; // the test drives the echoes
    ircManager.partChannel(userId, network.id, '#cyc');
    await until(() => partsSent('closecycle').length > 0, 5000, 'PART sent');
    ircManager.joinChannel(userId, network.id, '#cyc');
    // The map still says member, which is what hides the JOIN.
    expect(conn.isChannelJoined('#cyc')).toBe(true);
    await until(
      () => sentTo('closecycle').filter((l) => l.startsWith('JOIN ')).length > 1,
      5000,
      'JOIN sent',
    );

    // The echo of the first PART.
    conn.client.emit('part', { channel: '#cyc', nick: conn.currentNick });
    expect(conn.isChannelJoined('#cyc')).toBe(false);
    expect(conn.mayBeJoined('#cyc')).toBe(true); // the JOIN is still unanswered

    closeBuffer(userId, network.id, '#cyc');
    // The fake ircd swallowed the held PART, so to it the client never left:
    // feed it, and the held JOIN is then one it answers.
    ircd.hold = null;
    ircd.feed('closecycle', 'PART #cyc');
    ircd.hold = (cmd) => cmd === 'PART';
    // Counted from here: the fed line is in the ircd's log too.
    const before = partsSent('closecycle').length;
    await echoThenPart(conn, 'closecycle', 'JOIN #cyc');

    expect(partsSent('closecycle')).toHaveLength(before + 1);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('sends nothing after a raw PART the user typed themselves', async () => {
    // `/quote PART #x` and `/raw PART #x` bypass part(); an unrecorded PART
    // makes the close send a duplicate, which the server answers with a 442.
    const { network, conn } = await connected('closerawpart', ['#rawpart']);
    ircd.hold = (cmd) => cmd === 'PART';
    conn.raw('PART #rawpart :bye');
    await until(() => partsSent('closerawpart').length > 0, 5000, 'raw PART sent');
    expect(conn.isChannelJoined('#rawpart')).toBe(true); // echo still owed
    expect(conn.mayBeJoined('#rawpart')).toBe(false);

    closeBuffer(userId, network.id, '#rawpart');
    await probe(conn, 'closerawpart', 'rawpartprobe');

    expect(partsSent('closerawpart')).toEqual(['PART #rawpart :bye']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('reads the PART behind a client-written prefix too (#1116)', async () => {
    // A server strips a client-written `:prefix` and acts on the verb.
    const { network, conn } = await connected('closeprefixpart', ['#prefixpart']);
    ircd.hold = (cmd) => cmd === 'PART';
    conn.raw(':closeprefixpart!u@h PART #prefixpart :bye');
    expect(conn.mayBeJoined('#prefixpart')).toBe(false);

    closeBuffer(userId, network.id, '#prefixpart');
    await probe(conn, 'closeprefixpart', 'prefixpartprobe');

    expect(sentTo('closeprefixpart').filter((line) => /PART #prefixpart/.test(line))).toEqual([
      ':closeprefixpart!u@h PART #prefixpart :bye',
    ]);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('treats JOIN 0 as a part of every channel', async () => {
    // JOIN 0 leaves every channel at once (RFC 2812 3.2.1), so none owes a PART.
    const { network, conn } = await connected('closejoinzero', ['#zeroa', '#zerob']);
    ircd.hold = (cmd) => cmd === 'JOIN';
    conn.raw('JOIN 0');
    expect(conn.mayBeJoined('#zeroa')).toBe(false);
    expect(conn.mayBeJoined('#zerob')).toBe(false);
    const before = partsSent('closejoinzero').length;

    closeBuffer(userId, network.id, '#zeroa');
    await probe(conn, 'closejoinzero', 'zeroprobe');

    expect(partsSent('closejoinzero')).toHaveLength(before);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('parts a channel a raw JOIN is still waiting on', async () => {
    const { network, conn } = await connected('closerawjoin');
    ircd.hold = (cmd) => cmd === 'JOIN';
    conn.raw('JOIN #rawjoin');
    expect(conn.mayBeJoined('#rawjoin')).toBe(true);

    closeBuffer(userId, network.id, '#rawjoin');
    await echoThenPart(conn, 'closerawjoin', 'JOIN #rawjoin');

    expect(partsSent('closerawjoin')).toEqual(['PART #rawjoin']);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('reads a raw PART that carries an IRCv3 tag block', async () => {
    const { network, conn } = await connected('closetagged', ['#tagged']);
    ircd.hold = (cmd) => cmd === 'PART';
    conn.raw('@label=abc PART #tagged');
    await until(() => partsSent('closetagged').length > 0, 5000, 'raw PART sent');
    expect(conn.mayBeJoined('#tagged')).toBe(false);

    closeBuffer(userId, network.id, '#tagged');
    await probe(conn, 'closetagged', 'taggedprobe');

    expect(partsSent('closetagged')).toHaveLength(1);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('JOIN 0 abandons a JOIN that has not echoed yet', async () => {
    // A pending channel is not in the joined map, so a leave-all loop over the
    // map misses it. The abandonment has to survive the JOIN echo.
    const { network, conn } = await connected('closezeropending');
    ircd.hold = (cmd) => cmd === 'JOIN';
    ircManager.joinChannel(userId, network.id, '#pendingzero');
    expect(conn.mayBeJoined('#pendingzero')).toBe(true);

    conn.raw('JOIN 0');
    expect(conn.mayBeJoined('#pendingzero')).toBe(false);

    // The server saw the JOIN before the leave-all, so its echo still lands.
    conn.client.emit('join', { channel: '#pendingzero', nick: conn.currentNick });
    expect(conn.isChannelJoined('#pendingzero')).toBe(true);
    expect(conn.mayBeJoined('#pendingzero')).toBe(false);

    closeBuffer(userId, network.id, '#pendingzero');
    await probe(conn, 'closezeropending', 'zeropendingprobe');

    expect(partsSent('closezeropending')).toEqual([]);
    ircd.hold = null;
    conn.dispose();
    ircManager.connectionsForUser(userId).delete(network.id);
  });

  it('lowers autojoin on a network with no connection at all', async () => {
    const network = makeNetwork('closeoffline');
    ensureOpen(userId, network.id, '#offline', { kind: 'channel', autojoin: true });

    closeBuffer(userId, network.id, '#offline');

    expect(getState(userId, network.id, '#offline')).toBe('closed');
    expect(isAutojoin(userId, network.id, '#offline')).toBe(false);
  });
});

describe('a close that beats its own JOIN echo stays closed (#971)', () => {
  /** A channel with a row and history, not joined, with a JOIN sent and held. */
  async function joinInFlight(nick: string, chan: string) {
    const { network, conn } = await connected(nick, [chan]);
    ircManager.partChannel(userId, network.id, chan);
    await until(() => !conn.isChannelJoined(chan), 5000, `parted ${chan}`);
    ircd.hold = (cmd) => cmd === 'JOIN';
    ircManager.joinChannel(userId, network.id, chan);
    await until(
      () => sentTo(nick).filter((l) => l.startsWith('JOIN ')).length > 1,
      5000,
      'JOIN sent',
    );
    const events: string[] = [];
    const onEvent = (e: { type?: string; target?: string; networkId?: number }) => {
      if (e.networkId === network.id) events.push(`${e.type} ${e.target}`);
    };
    ircManager.on('event', onEvent);
    const done = () => {
      ircManager.off('event', onEvent);
      ircd.hold = null;
      conn.dispose();
      ircManager.connectionsForUser(userId).delete(network.id);
    };
    return { network, conn, events, done };
  }

  it('leaves the buffer closed and the channel parted', async () => {
    const { network, conn, events, done } = await joinInFlight('dismiss', '#dismiss');
    const before = partsSent('dismiss').length;

    closeBuffer(userId, network.id, '#dismiss');
    await echoThenPart(conn, 'dismiss', 'JOIN #dismiss');
    await until(() => events.includes('channel-parted #dismiss'), 5000, 'PART echoed');

    expect(partsSent('dismiss')).toHaveLength(before + 1);
    expect(events).not.toContain('channel-joined #dismiss');
    expect(getState(userId, network.id, '#dismiss')).toBe('closed');
    expect(isAutojoin(userId, network.id, '#dismiss')).toBe(false);
    expect(conn.isChannelJoined('#dismiss')).toBe(false);
    done();
  });

  it('carries the close reason on the PART', async () => {
    const { network, conn, done } = await joinInFlight('dismissreason', '#why');

    closeBuffer(userId, network.id, '#why', { reason: 'bye now' });
    await echoThenPart(conn, 'dismissreason', 'JOIN #why');

    expect(partsSent('dismissreason').at(-1)).toBe('PART #why :bye now');
    done();
  });

  it('a join asked for again after the close wins', async () => {
    // The server answers the first JOIN and ignores the second, so only one
    // echo arrives.
    const { network, conn, events, done } = await joinInFlight('dismissrejoin', '#again');
    const before = partsSent('dismissrejoin').length;

    closeBuffer(userId, network.id, '#again');
    ircManager.joinChannel(userId, network.id, '#again');
    ircd.hold = null;
    ircd.feed('dismissrejoin', 'JOIN #again');
    await until(() => events.includes('channel-joined #again'), 5000, 'joined');
    await probe(conn, 'dismissrejoin', 'rejoinprobe');

    expect(partsSent('dismissrejoin')).toHaveLength(before);
    expect(getState(userId, network.id, '#again')).toBe('open');
    expect(isAutojoin(userId, network.id, '#again')).toBe(true);
    done();
  });

  it('a refused JOIN takes the cancellation with it', async () => {
    // A later forced join (SAJOIN, services) is not the echo of the cancelled
    // JOIN, so it draws no PART.
    const { network, conn, events, done } = await joinInFlight('dismissrefused', '#refused');
    const before = partsSent('dismissrefused').length;

    closeBuffer(userId, network.id, '#refused');
    conn.client.emit('irc error', {
      error: 'invite_only_channel',
      channel: '#refused',
      reason: 'Cannot join channel (+i)',
    });
    ircd.hold = null;
    ircd.feed('dismissrefused', 'JOIN #refused');
    await until(() => events.includes('channel-joined #refused'), 5000, 'joined');
    await probe(conn, 'dismissrefused', 'refusedprobe');

    expect(partsSent('dismissrefused')).toHaveLength(before);
    done();
  });

  it('a buffer opened again before the echo keeps its join', async () => {
    // A reopen cancels the close. The echo may be minutes late behind a
    // bouncer whose network is down, so no time limit does.
    const { network, conn, events, done } = await joinInFlight('dismissreopen', '#reopen');
    const before = partsSent('dismissreopen').length;

    closeBuffer(userId, network.id, '#reopen');
    ensureOpen(userId, network.id, '#reopen', { kind: 'channel' });
    ircd.hold = null;
    ircd.feed('dismissreopen', 'JOIN #reopen');
    await until(() => events.includes('channel-joined #reopen'), 5000, 'joined');
    await probe(conn, 'dismissreopen', 'reopenprobe');

    expect(partsSent('dismissreopen')).toHaveLength(before);
    expect(conn.isChannelJoined('#reopen')).toBe(true);
    done();
  });

  it('a line the channel delivers before the PART lands reopens nothing', async () => {
    // The user is a member from the JOIN echo until the server reads the PART,
    // and a persisted message otherwise reopens a closed buffer.
    const { network, conn, events, done } = await joinInFlight('dismissline', '#busy');
    const whos = () => sentTo('dismissline').filter((l) => l.startsWith('WHO #busy')).length;
    const whosBefore = whos();

    closeBuffer(userId, network.id, '#busy');
    await probe(conn, 'dismissline', 'dismissline-quiet');
    ircd.hold = (cmd) => cmd === 'PART'; // the server still counts the user a member
    ircd.feed('dismissline', 'JOIN #busy');
    await until(() => partsSent('dismissline').at(-1) === 'PART #busy', 5000, 'PART sent');
    ircd.inject('dismissline', ':bob!b@host PRIVMSG #busy :still talking');
    await until(() => events.includes('message #busy'), 5000, 'line delivered');
    await probe(conn, 'dismissline', 'busyprobe');

    expect(getState(userId, network.id, '#busy')).toBe('closed');
    // No nicklist sync for a channel being left.
    expect(whos()).toBe(whosBefore);
    done();
  });

  it('a PART sent after the close stands in for the one the echo would send', async () => {
    // An attached client parting, or a typed /part, between the close and the echo.
    const { network, events, done } = await joinInFlight('dismisspart', '#twice');
    const before = partsSent('dismisspart').length;

    closeBuffer(userId, network.id, '#twice');
    ircd.hold = (cmd) => cmd === 'JOIN' || cmd === 'PART';
    ircManager.partChannel(userId, network.id, '#twice');
    await until(() => partsSent('dismisspart').length > before, 5000, 'PART sent');
    ircd.hold = null;
    ircd.feed('dismisspart', 'JOIN #twice');
    ircd.feed('dismisspart', 'PART #twice');
    await until(() => events.includes('channel-parted #twice'), 5000, 'PART echoed');

    // +2: the PART sent, and the same line fed to the ircd as its echo.
    expect(partsSent('dismisspart')).toHaveLength(before + 2);
    expect(events).not.toContain('channel-joined #twice');
    expect(getState(userId, network.id, '#twice')).toBe('closed');
    expect(isAutojoin(userId, network.id, '#twice')).toBe(false);
    done();
  });
});
