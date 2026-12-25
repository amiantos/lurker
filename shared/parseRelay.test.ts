// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import {
  parseRelayMessage,
  parseRelayChain,
  compileRelayTemplate,
  DEFAULT_RELAY_TEMPLATES,
  type RelayMark,
} from './parseRelay.js';

describe('parseRelayMessage — default formats', () => {
  it('parses the bracketed-source form `[source] <nick> message`', () => {
    expect(parseRelayMessage('[Discord] <alice> hello there')).toEqual({
      source: 'Discord',
      nick: 'alice',
      text: 'hello there',
    });
  });

  it('parses the bare `<nick> message` form (no source tag)', () => {
    expect(parseRelayMessage('<bob> hey everyone')).toEqual({
      source: null,
      nick: 'bob',
      text: 'hey everyone',
    });
  });

  it('keeps angle brackets and brackets that appear inside the message body', () => {
    expect(parseRelayMessage('[Telegram] <carol> 2 < 3 and [maybe] > nope')).toEqual({
      source: 'Telegram',
      nick: 'carol',
      text: '2 < 3 and [maybe] > nope',
    });
  });

  it('preserves an empty relayed message', () => {
    expect(parseRelayMessage('[IRC] <dave> ')).toEqual({ source: 'IRC', nick: 'dave', text: '' });
  });

  it('does not match a plain message with no envelope', () => {
    expect(parseRelayMessage('just a normal line from the bot')).toBeNull();
  });

  it('does not match when only a closing bracket is present', () => {
    expect(parseRelayMessage('lunch < later')).toBeNull();
  });

  it('returns null for empty / nullish bodies', () => {
    expect(parseRelayMessage('')).toBeNull();
    expect(parseRelayMessage(null)).toBeNull();
    expect(parseRelayMessage(undefined)).toBeNull();
  });

  it('handles a source tag that contains spaces', () => {
    expect(parseRelayMessage('[Game Chat] <eve> gg')).toEqual({
      source: 'Game Chat',
      nick: 'eve',
      text: 'gg',
    });
  });
});

describe('parseRelayMessage — membership prefixes', () => {
  it('drops a leading +voice prefix from the nick', () => {
    expect(parseRelayMessage('<+bob> hi')).toEqual({ source: null, nick: 'bob', text: 'hi' });
  });

  it('drops stacked prefixes (e.g. @+) but keeps the rest of the nick', () => {
    expect(parseRelayMessage('[net] <@+carol> yo')).toEqual({
      source: 'net',
      nick: 'carol',
      text: 'yo',
    });
  });

  it('leaves a normal nick untouched', () => {
    expect(parseRelayMessage('<dave> hey')).toEqual({ source: null, nick: 'dave', text: 'hey' });
  });
});

describe('parseRelayMessage — custom templates', () => {
  it('honors a custom `nick: message` template', () => {
    expect(parseRelayMessage('frank: yo', '{nick}: {message}')).toEqual({
      source: null,
      nick: 'frank',
      text: 'yo',
    });
  });

  it('honors a custom template with a parenthesized source', () => {
    expect(parseRelayMessage('(Matrix) grace » hi', '({source}) {nick} » {message}')).toEqual({
      source: 'Matrix',
      nick: 'grace',
      text: 'hi',
    });
  });

  it('falls back to defaults when the custom pattern is blank', () => {
    expect(parseRelayMessage('[Slack] <heidi> ok', '   ')).toEqual({
      source: 'Slack',
      nick: 'heidi',
      text: 'ok',
    });
  });

  it('returns null when the custom template lacks required placeholders', () => {
    expect(parseRelayMessage('whatever', 'no placeholders here')).toBeNull();
    expect(parseRelayMessage('<x> y', '<{nick}> no-message-placeholder')).toBeNull();
  });
});

describe('parseRelayMessage — whitespace ahead of the envelope (#1694)', () => {
  const template = '[ {source} ] ({nick}): {message}';

  it('matches a custom template when the bot opens its line with a space', () => {
    expect(parseRelayMessage(' [ Web ] (alice): hello', template)).toEqual({
      source: 'Web',
      nick: 'alice',
      text: 'hello',
    });
  });

  it('matches the built-in formats behind leading whitespace', () => {
    expect(parseRelayMessage('  [Discord] <alice> hi')).toEqual({
      source: 'Discord',
      nick: 'alice',
      text: 'hi',
    });
    expect(parseRelayMessage('\t<alice> hi')?.nick).toBe('alice');
  });

  it("keeps the relayed message's own leading spaces", () => {
    const parsed = parseRelayMessage(' [ Web ] (alice):      <-- holding this space', template);
    expect(parsed?.text).toBe('     <-- holding this space');
  });

  it('leaves a {source} at the head of the template without the leading space', () => {
    expect(parseRelayMessage(' Web (alice): hi', '{source} ({nick}): {message}')).toEqual({
      source: 'Web',
      nick: 'alice',
      text: 'hi',
    });
  });

  it("recovers the message's formatting behind a coloured, space-led envelope", () => {
    const parsed = parseRelayMessage(' \x0304[ Web ]\x03 (alice): \x02bold\x02', template);
    expect(parsed).toEqual({ source: 'Web', nick: 'alice', text: '\x02bold\x02' });
  });

  it('keeps the leading spaces of a message the template opens with', () => {
    expect(parseRelayMessage('   indented art -- alice', '{message} -- {nick}')).toEqual({
      source: null,
      nick: 'alice',
      text: '   indented art',
    });
  });

  it('still leaves a space-led line with no envelope alone', () => {
    expect(parseRelayMessage('     <-- holding this space', template)).toBeNull();
    expect(parseRelayMessage('     <-- holding this space')).toBeNull();
  });
});

describe('parseRelayMessage — a relayed /me spelled out in a message (#1684)', () => {
  it('reads `[source] * nick text` and `* nick text` as actions', () => {
    expect(parseRelayMessage('[rizon] * amiantos is testing something...')).toEqual({
      source: 'rizon',
      nick: 'amiantos',
      text: 'is testing something...',
      action: true,
    });
    expect(parseRelayMessage('* alice@oftc waves')).toEqual({
      source: null,
      nick: 'alice@oftc',
      text: 'waves',
      action: true,
    });
  });

  it('reads PyLink’s bold source and keeps the action’s own formatting', () => {
    expect(parseRelayMessage('\x02[net]\x02 * alice \x1dwaves\x1d')).toEqual({
      source: 'net',
      nick: 'alice',
      text: '\x1dwaves\x1d',
      action: true,
    });
  });

  it('tries them behind a custom speech template too', () => {
    expect(parseRelayMessage('* alice waves', '{nick}: {message}')).toMatchObject({
      nick: 'alice',
      action: true,
    });
    expect(parseRelayMessage('alice: * waves', '{nick}: {message}')).toEqual({
      source: null,
      nick: 'alice',
      text: '* waves',
    });
  });

  it('never overrules a custom template that fits', () => {
    expect(
      parseRelayMessage('* [Discord] alice: hello there', '* [{source}] {nick}: {message}'),
    ).toEqual({ source: 'Discord', nick: 'alice', text: 'hello there' });
    expect(
      parseRelayMessage('[mc] * Steve » hello world', '[{source}] * {nick} » {message}'),
    ).toEqual({ source: 'mc', nick: 'Steve', text: 'hello world' });
  });

  it('leaves speech that only mentions a star as speech', () => {
    expect(parseRelayMessage('[rizon] <alice> * bob waves')).toEqual({
      source: 'rizon',
      nick: 'alice',
      text: '* bob waves',
    });
    // Both forms fit; the shortest envelope (speech) wins.
    expect(parseRelayMessage('[rizon] <alice> [x] * bob waves')).toEqual({
      source: 'rizon',
      nick: 'alice',
      text: '[x] * bob waves',
    });
    expect(parseRelayMessage('* alone')).toBeNull();
    expect(parseRelayMessage('*bold* claim here')).toBeNull();
  });
});

describe('parseRelayMessage — reversed layout (nick before source)', () => {
  // A real ##videogames bot line, with a stray colour code ahead of the envelope.
  const raw = '\x0303<EyeSeeYou> [Discord] Present: 𝔅𝔢𝔩𝔦𝔞𝔩 ChatGAYTB 🌈🏳️‍🌈 syrius';

  it('extracts source/nick/message cleanly with a matching custom template', () => {
    expect(parseRelayMessage(raw, '<{nick}> [{source}] {message}')).toEqual({
      source: 'Discord',
      nick: 'EyeSeeYou',
      text: 'Present: 𝔅𝔢𝔩𝔦𝔞𝔩 ChatGAYTB 🌈🏳️‍🌈 syrius',
    });
  });

  it('with defaults, still attributes the nick but leaves [source] inline', () => {
    expect(parseRelayMessage(raw)).toEqual({
      source: null,
      nick: 'EyeSeeYou',
      text: '[Discord] Present: 𝔅𝔢𝔩𝔦𝔞𝔩 ChatGAYTB 🌈🏳️‍🌈 syrius',
    });
  });
});

describe('parseRelayMessage — mIRC formatting', () => {
  it('strips colour codes AND the +voice prefix off the nick (the ##videogames case)', () => {
    const raw = '[efnet] <\x0313+FAST\x03> ultros: bet';
    expect(parseRelayMessage(raw)).toEqual({
      source: 'efnet',
      nick: 'FAST',
      text: 'ultros: bet',
    });
  });

  it('strips colour codes wrapping the source tag too', () => {
    const raw = '\x0304[efnet]\x03 <\x0313FAST\x03> hey there';
    expect(parseRelayMessage(raw)).toEqual({ source: 'efnet', nick: 'FAST', text: 'hey there' });
  });

  it('strips bold/underline toggles around the envelope', () => {
    const raw = '[\x02Discord\x02] <\x1funderlined\x1f> hello';
    expect(parseRelayMessage(raw)).toEqual({
      source: 'Discord',
      nick: 'underlined',
      text: 'hello',
    });
  });

  it("preserves the message's OWN formatting in the displayed text", () => {
    const raw = '[efnet] <\x0313FAST\x03> \x02bold msg\x02';
    expect(parseRelayMessage(raw)).toEqual({
      source: 'efnet',
      nick: 'FAST',
      text: '\x02bold msg\x02',
    });
  });

  it('recovers the message when the template has text after it', () => {
    expect(parseRelayMessage('<alice> hello!', '<{nick}> {message}!')?.text).toBe('hello');
    expect(parseRelayMessage('<alice> "\x02hi\x02 there"', '<{nick}> "{message}"')?.text).toBe(
      '\x02hi\x02 there',
    );
  });

  it("keeps the formatting of a message that isn't last in the template", () => {
    expect(parseRelayMessage('\x02loud\x02 words -- alice', '{message} -- {nick}')?.text).toBe(
      '\x02loud\x02 words',
    );
  });

  it('preserves message colour codes after the envelope', () => {
    const raw = '<\x0307relaybot\x03> \x0304red\x03 and \x0309green\x03';
    expect(parseRelayMessage(raw)).toEqual({
      source: null,
      nick: 'relaybot',
      text: '\x0304red\x03 and \x0309green\x03',
    });
  });
});

describe('compileRelayTemplate', () => {
  it('compiles the built-in defaults', () => {
    for (const t of DEFAULT_RELAY_TEMPLATES) {
      expect(compileRelayTemplate(t)).not.toBeNull();
    }
  });

  it('records slot order for source/nick/message', () => {
    const compiled = compileRelayTemplate('[{source}] <{nick}> {message}');
    expect(compiled?.slots).toEqual(['source', 'nick', 'message']);
  });

  it('rejects a template missing {nick} or {message}', () => {
    expect(compileRelayTemplate('<{nick}> static')).toBeNull();
    expect(compileRelayTemplate('{message} only')).toBeNull();
  });

  it('rejects a template that repeats a placeholder', () => {
    expect(compileRelayTemplate('{source}{source} <{nick}> {message}')).toBeNull();
    expect(compileRelayTemplate('<{nick}> <{nick}> {message}')).toBeNull();
    expect(compileRelayTemplate('<{nick}> {message} {message}')).toBeNull();
  });

  it('answers at once for a line a repeated-placeholder template would grind on', () => {
    const template = `${'{source}'.repeat(8)}-{nick} {message}`;
    const started = Date.now();
    expect(parseRelayMessage('a'.repeat(400), template)).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('treats regex metacharacters in the template as literals', () => {
    const parsed = parseRelayMessage('a.*b ivan done', '{source}.*b {nick} {message}');
    expect(parsed).toEqual({ source: 'a', nick: 'ivan', text: 'done' });
    expect(parseRelayMessage('aXXb ivan done', '{source}.*b {nick} {message}')).toBeNull();
  });
});

// nick → custom template; '' means the built-in formats, absent means not a relay bot.
const marks = (m: Record<string, string>) => (nick: string) =>
  nick in m ? { pattern: m[nick] } : null;

describe('parseRelayChain — chained bridges (#801)', () => {
  // The reported line: the outer bot bridges IRC-nERDs, where the bot `|` bridges Matrix/OFTC.
  const nested =
    '\x02[IRC-nERDs]\x02 <~\x0306|\x03> \x0313<yrdsb3222[m]/OFTC> \x0fIs their a discord';

  it('stops at the intermediate bridge when only the outer bot is marked', () => {
    expect(parseRelayChain(nested, { pattern: '' }, marks({}))).toEqual({
      source: 'IRC-nERDs',
      nick: '|',
      text: '\x0313<yrdsb3222[m]/OFTC> \x0fIs their a discord',
    });
  });

  it('reaches the real speaker once the intermediate bridge is marked too', () => {
    expect(parseRelayChain(nested, { pattern: '' }, marks({ '|': '' }))).toEqual({
      source: 'IRC-nERDs',
      nick: 'yrdsb3222[m]/OFTC',
      text: '\x0fIs their a discord',
    });
  });

  it('leaves a quoted nick alone — quoting looks exactly like an envelope', () => {
    // A real line: raah on efnet quoting ultros, who carries no mark.
    const quote = '\x02[efnet]\x02 <+\x0303raah\x03> <\x0310ultros\x03> blasphemer! and a heretic!';
    expect(parseRelayChain(quote, { pattern: '' }, marks({ '|': '' }))?.nick).toBe('raah');
  });

  it('follows a three-deep chain and prefers the innermost [source] tag', () => {
    const deep = '<nR> [rizon] <Nsane> Looks like the sequel bombed';
    expect(parseRelayChain(deep, { pattern: '' }, marks({ nR: '' }))).toEqual({
      source: 'rizon',
      nick: 'Nsane',
      text: 'Looks like the sequel bombed',
    });
  });

  it('prefers the innermost [source] when every hop carries one', () => {
    // Pins the direction of the coalesce: the neighbouring tests tag one hop only
    // and pass either way.
    expect(
      parseRelayChain('[A] <bridge> [B] <alice> hi', { pattern: '' }, marks({ bridge: '' })),
    ).toEqual({
      source: 'B',
      nick: 'alice',
      text: 'hi',
    });
  });

  it('strips a membership prefix on an inner hop too', () => {
    const line = '<+DOMF> <+Nelluk> many ghosts living and dead abound';
    expect(parseRelayChain(line, { pattern: '' }, marks({ DOMF: '' }))).toEqual({
      source: null,
      nick: 'Nelluk',
      text: 'many ghosts living and dead abound',
    });
  });

  it("uses the inner bot's OWN custom template", () => {
    const line = '[net] <bridge> matrix » alice » hey';
    expect(
      parseRelayChain(line, { pattern: '' }, marks({ bridge: '{source} » {nick} » {message}' })),
    ).toEqual({
      source: 'matrix',
      nick: 'alice',
      text: 'hey',
    });
  });

  it('keeps a /me an action through a second bridge (#1684)', () => {
    const marks = new Map<string, RelayMark>([['mbridge', {}]]);
    expect(
      parseRelayChain('[rizon] * mbridge [discord] <alice> waves', {}, (n) => marks.get(n)),
    ).toEqual({ source: 'discord', nick: 'alice', text: 'waves', action: true });
  });

  it('ends the chain where a marked hop speaks in its own voice', () => {
    const line = '[net] <bridge> reconnected to matrix';
    expect(parseRelayChain(line, { pattern: '' }, marks({ bridge: '' }))).toEqual({
      source: 'net',
      nick: 'bridge',
      text: 'reconnected to matrix',
    });
  });

  it('terminates on a bot whose envelope names itself', () => {
    const line = '<loop> <loop> <loop> <loop> <loop> <loop> <loop> done';
    const parsed = parseRelayChain(line, { pattern: '' }, marks({ loop: '' }));
    // Depth-capped: it stops mid-chain.
    expect(parsed?.nick).toBe('loop');
    expect(parsed?.text).toBe('<loop> <loop> <loop> done');
  });

  it('returns null when the outer envelope does not parse at all', () => {
    expect(parseRelayChain('just a line the bot said', { pattern: '' }, marks({}))).toBeNull();
  });

  // A mark can name a fixed source, for a bot whose envelope has none (#1620).
  describe('a fixed source on the mark', () => {
    const none = () => null;

    it('labels a line whose template has no {source}', () => {
      expect(
        parseRelayChain('[alice]: hi', { pattern: '[{nick}]: {message}', source: 'WEB' }, none),
      ).toEqual({ source: 'WEB', nick: 'alice', text: 'hi' });
    });

    it('labels a bare <nick> line under the built-in formats', () => {
      expect(parseRelayChain('<alice> hi', { pattern: '', source: 'WEB' }, none)).toEqual({
        source: 'WEB',
        nick: 'alice',
        text: 'hi',
      });
    });

    it('yields to a source the envelope carried', () => {
      expect(
        parseRelayChain('[Discord] <alice> hi', { pattern: '', source: 'WEB' }, none)?.source,
      ).toBe('Discord');
    });

    it('reads an empty one as none', () => {
      expect(parseRelayChain('<alice> hi', { pattern: '', source: '' }, none)?.source).toBeNull();
    });

    it('lets an inner hop’s fixed source win over an outer one', () => {
      const inner = (nick: string) => (nick === 'bridge' ? { pattern: '', source: 'IN' } : null);
      expect(parseRelayChain('<bridge> <alice> hi', { pattern: '', source: 'OUT' }, inner)).toEqual(
        { source: 'IN', nick: 'alice', text: 'hi' },
      );
      // The inner bot speaking in its own voice: the chain stops on the outer hop.
      expect(
        parseRelayChain('<bridge> reconnected', { pattern: '', source: 'OUT' }, inner),
      ).toEqual({ source: 'OUT', nick: 'bridge', text: 'reconnected' });
    });
  });
});
