// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `+draft/mentions` (ircv3-specifications#621, a prototype) end to end, against
// the fake ircd: what a list does to a highlight when it comes in, and what
// goes out on the wire when we send one.

// MUST be first: redirects DATABASE_PATH before anything opens the db.
import '../test-utils/isolateDb.js';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createUser } from '../db/users.js';
import { createNetwork } from '../db/networks.js';
import type { Network } from '../db/networks.js';
import { listMessages } from '../db/messages.js';
import type { MessageEvent } from '../db/messages.js';
import { setUserSetting } from '../db/settings.js';
import { forgetCachedSettings } from './settingsService.js';
import { IrcConnection } from './ircConnection.js';
import ircManager from './ircManager.js';
import { FakeIrcd } from '../test-utils/fakeIrcd.js';
import { until } from '../test-utils/until.js';

type Ev = Record<string, unknown>;

let ircd: FakeIrcd;
let denyIrcd: FakeIrcd;
let userId: number;
let seq = 0;

beforeAll(async () => {
  ircd = await FakeIrcd.start();
  denyIrcd = await FakeIrcd.start({ isupport: ['CLIENTTAGDENY=*'] });
  userId = createUser('mentions-int').id;
});

afterAll(async () => {
  await ircd.close();
  await denyIrcd.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  setUserSetting(userId, 'notifications.highlight.nick_always', false);
  forgetCachedSettings(userId);
});

interface Rig {
  conn: IrcConnection;
  events: Ev[];
  network: Network;
  ircd: FakeIrcd;
}

async function connect(nick: string, chan: string, server = ircd): Promise<Rig> {
  const network = createNetwork(userId, {
    name: `mention-${seq++}`,
    host: '127.0.0.1',
    port: server.port,
    tls: false,
    nick,
    autoconnect: false,
  })!;
  const events: Ev[] = [];
  const conn = new IrcConnection({ network, onEvent: (e) => events.push(e as Ev) });
  conn.connect();
  await until(() => events.some((e) => e.type === 'react-support'), 5000, 'end of burst');
  conn.client.join(chan);
  await until(
    () => events.some((e) => e.type === 'channel-joined' && e.target === chan),
    5000,
    `joined ${chan}`,
  );
  return { conn, events, network, ircd: server };
}

function rows(rig: Rig, target: string): MessageEvent[] {
  return listMessages(rig.network.id, target, { limit: 200 });
}

// A peer's line, stored — returns its row.
async function peerSays(
  rig: Rig,
  from: string,
  target: string,
  text: string,
  clientTags: string[] = [],
): Promise<MessageEvent & { mentions?: string[]; mentioned?: boolean }> {
  rig.ircd.say(from, target, text, clientTags);
  await until(() => rows(rig, target).some((m) => m.text === text), 5000, `stored "${text}"`);
  return rows(rig, target).find((m) => m.text === text)!;
}

const lit = (row: MessageEvent) => !!row.matched;

describe('receiving a mention list', () => {
  it('lets the list decide, whatever the text says', async () => {
    const rig = await connect('may', '#m1');
    try {
      // No list: the old way, the nick in the text.
      expect(lit(await peerSays(rig, 'bob', '#m1', 'may: are you there'))).toBe(true);
      expect(lit(await peerSays(rig, 'bob', '#m1', 'nothing to see'))).toBe(false);

      // Listed without being named in the text.
      const listed = await peerSays(rig, 'bob', '#m1', 'sounds good to me', [
        '+draft/mentions=May',
      ]);
      expect(lit(listed)).toBe(true);
      expect(listed.mentions).toEqual(['May']);
      expect(listed.mentioned).toBe(true);

      // Named in the text, and the sender says it is for nobody, or someone else.
      const none = await peerSays(rig, 'bob', '#m1', 'i may be late', ['+draft/mentions']);
      expect(lit(none)).toBe(false);
      expect(none.mentions).toEqual([]);
      const other = await peerSays(rig, 'bob', '#m1', 'carol: ask may', ['+draft/mentions=carol']);
      expect(lit(other)).toBe(false);
      expect(other.mentions).toEqual(['carol']);
    } finally {
      rig.conn.dispose();
    }
  });

  it('with "always highlight my nick", the nick in the text beats a list that leaves us out', async () => {
    const rig = await connect('june', '#m2');
    try {
      setUserSetting(userId, 'notifications.highlight.nick_always', true);
      forgetCachedSettings(userId);
      expect(lit(await peerSays(rig, 'bob', '#m2', 'ask june', ['+draft/mentions']))).toBe(true);
      expect(lit(await peerSays(rig, 'bob', '#m2', 'hello', ['+draft/mentions=june']))).toBe(true);
      // Not named and not listed is still nothing.
      expect(lit(await peerSays(rig, 'bob', '#m2', 'quiet', ['+draft/mentions']))).toBe(false);
    } finally {
      rig.conn.dispose();
    }
  });

  it('counts $everyone and $here from an op alone, and $ops only for an op', async () => {
    const rig = await connect('july', '#m3');
    try {
      const say = (from: string, text: string, list: string) =>
        peerSays(rig, from, '#m3', text, [`+draft/mentions=${list}`]);
      for (const nick of ['opal', 'pleb']) {
        rig.ircd.inject('july', `:${nick}!~${nick}@peer.fake JOIN #m3`);
      }
      rig.ircd.inject('july', ':irc.fake MODE #m3 +o opal');
      await peerSays(rig, 'opal', '#m3', 'settled');

      expect(lit(await say('pleb', 'free stuff', '$everyone'))).toBe(false);
      expect(lit(await say('opal', 'meeting now', '$everyone'))).toBe(true);
      expect(lit(await say('opal', 'anyone around', '$here'))).toBe(true);
      // We are no op: a call for the ops is not for us.
      expect(lit(await say('pleb', 'help, spam', '$ops'))).toBe(false);
      rig.ircd.inject('july', ':irc.fake MODE #m3 +o july');
      expect(lit(await say('pleb', 'help, more spam', '$ops'))).toBe(true);
      // An entry the draft reserves and we don't know is nothing.
      expect(lit(await say('opal', 'role call', '$role:devs'))).toBe(false);
    } finally {
      rig.conn.dispose();
    }
  });
});

describe('sending a mention list', () => {
  const wire = (server: FakeIrcd, nick: string, text: string) =>
    server.client(nick)!.sent.find((l) => l.includes(text))!;

  it('tags the line with the list, an empty one included, and none when not told', async () => {
    const rig = await connect('sender', '#m4');
    try {
      vi.spyOn(ircManager, 'getConnection').mockReturnValue(rig.conn);
      const send = async (text: string, mentions?: string[]) => {
        ircManager.send(userId, rig.network.id, '#m4', text, { mentions });
        await until(() => rows(rig, '#m4').some((m) => m.text === text), 5000, `echo "${text}"`);
        return wire(ircd, 'sender', text);
      };
      expect(await send('alice: hi and carol too', ['alice', 'carol', 'alice'])).toMatch(
        /^@\S*\+draft\/mentions=alice,carol[; ]/,
      );
      expect(await send('talking about bob', [])).toMatch(/^@\S*\+draft\/mentions=?[; ]/);
      expect(await send('from a client that says nothing')).not.toContain('draft/mentions');
      expect(await send('wake up', ['$everyone', '$bogus'])).toContain('+draft/mentions=$everyone');

      ircManager.action(userId, rig.network.id, '#m4', 'waves at alice', { mentions: ['alice'] });
      await until(() => rows(rig, '#m4').some((m) => m.text === 'waves at alice'), 5000, 'action');
      expect(wire(ircd, 'sender', 'ACTION waves at alice')).toContain('+draft/mentions=alice');

      ircManager.notice(userId, rig.network.id, '#m4', 'a notice', { mentions: [] });
      await until(() => rows(rig, '#m4').some((m) => m.text === 'a notice'), 5000, 'notice');
      expect(wire(ircd, 'sender', 'NOTICE #m4 :a notice')).toContain('+draft/mentions');

      // Our own row says who it pinged.
      const own = rows(rig, '#m4').find((m) => m.text === 'alice: hi and carol too') as
        | (MessageEvent & { mentions?: string[] })
        | undefined;
      expect(own?.mentions).toEqual(['alice', 'carol']);
    } finally {
      rig.conn.dispose();
    }
  });

  it('keeps a reply a reply when its author is not pinged, both ways', async () => {
    const rig = await connect('replier', '#m6');
    try {
      vi.spyOn(ircManager, 'getConnection').mockReturnValue(rig.conn);
      // Sending: answer alice's line and ping nobody.
      const parent = await peerSays(rig, 'alice', '#m6', 'anyone tried the build?');
      ircManager.send(userId, rig.network.id, '#m6', 'works here', {
        replyTo: parent.id,
        mentions: [],
      });
      await until(() => rows(rig, '#m6').some((m) => m.text === 'works here'), 5000, 'echo');
      const line = wire(ircd, 'replier', 'works here');
      expect(line).toContain(`reply=${parent.msgid}`);
      expect(line).toMatch(/\+draft\/mentions=?[; ]/);
      const own = rows(rig, '#m6').find((m) => m.text === 'works here')!;
      expect(own.replyTo).toEqual(expect.objectContaining({ msgid: parent.msgid }));

      // Receiving: bob answers our line and leaves us out of the list.
      const quiet = await peerSays(rig, 'bob', '#m6', 'noted', [
        `+draft/reply=${own.msgid}`,
        '+draft/mentions',
      ]);
      expect(quiet.replyTo).toEqual(expect.objectContaining({ msgid: own.msgid }));
      expect(lit(quiet)).toBe(false);
      // Unless we asked to hear everything, as before there were lists.
      setUserSetting(userId, 'notifications.highlight.nick_always', true);
      forgetCachedSettings(userId);
      const heard = await peerSays(rig, 'bob', '#m6', 'noted quietly', [
        `+draft/reply=${own.msgid}`,
        '+draft/mentions',
      ]);
      expect(lit(heard)).toBe(true);
      setUserSetting(userId, 'notifications.highlight.nick_always', false);
      forgetCachedSettings(userId);
      // With no list, a reply to us still pings.
      const loud = await peerSays(rig, 'bob', '#m6', 'noted again', [`+draft/reply=${own.msgid}`]);
      expect(lit(loud)).toBe(true);
    } finally {
      rig.conn.dispose();
    }
  });

  it('sends no tag where the network denies client tags', async () => {
    const rig = await connect('denied', '#m5', denyIrcd);
    try {
      vi.spyOn(ircManager, 'getConnection').mockReturnValue(rig.conn);
      ircManager.send(userId, rig.network.id, '#m5', 'alice: hi', { mentions: ['alice'] });
      await until(() => rows(rig, '#m5').some((m) => m.text === 'alice: hi'), 5000, 'echo');
      expect(wire(denyIrcd, 'denied', 'alice: hi')).not.toContain('draft/mentions');
    } finally {
      rig.conn.dispose();
    }
  });
});
