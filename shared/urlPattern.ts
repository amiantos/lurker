// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What a URL is. The email branch requires a 2+ letter TLD so IRC host masks
// like `nick@server` do not match.

// Bare hosts, with no scheme and no `www.` (#1767). Chat is full of words with
// a dot in them (`main.rs`, `node.js`, `ok.so` with a missed space), so a bare
// host links only on an ending from these lists.

// Every country code (IANA root zone, 2026-12-28).
const COUNTRY_TLDS =
  'ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bv bw by bz ' +
  'ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm ' +
  'fo fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is ' +
  'it je jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm ' +
  'mn mo mp mq mr ms mt mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ' +
  'ps pt pw py qa re ro rs ru rw sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st su sv sx sy sz tc td tf tg ' +
  'th tj tk tl tm tn to tr tt tv tw tz ua ug uk us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw';

// The common generic endings. Not `zip` or `mov`: those are files far more often.
const GENERIC_TLDS =
  'com org net edu gov mil int io dev app chat xyz info biz name pro online site tech blog wiki ' +
  'social cloud page space live news art club world today network systems software codes email ' +
  'games video one top shop store';

// Endings that are also an English word or a file extension. `this.is`,
// `ok.so` and `main.rs` are not links on their own; with a path they are
// (`docs.rs/tokio`, `youtu.be/x`).
// The file extensions among them. `docs.rs/tokio` links; `main.rs/lib.rs`,
// two files and a slash, does not.
const FILE_TLDS = new Set('ac cc cf md mk ml mm pl pm ps pt py rs sh so sv tf'.split(' '));
const PATH_ONLY_TLDS = new Set([
  ...FILE_TLDS,
  ...(
    'am as at be by do gg hm id im in is it me my no to us ' +
    'info name pro one top world today page space live news art email store'
  ).split(' '),
]);

const all = [...COUNTRY_TLDS.split(' '), ...GENERIC_TLDS.split(' ')];
const files = all.filter((tld) => FILE_TLDS.has(tld));
const withPath = all.filter((tld) => !FILE_TLDS.has(tld));
const alone = all.filter((tld) => !PATH_ONLY_TLDS.has(tld));
// Longest first, so `com` is tried before `co`.
const alternation = (tlds: string[]): string =>
  [...tlds].sort((a, b) => b.length - a.length || a.localeCompare(b)).join('|');

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const PORT = '(?::\\d{1,5})?';
const REST = '[^\\s<>`]*';
// Letters past ASCII are part of a word too (`münchen.de` is not `nchen.de`).
const WIDE = '\\u0080-\\uFFFF';
const BARE_HOST =
  // Not inside a longer token: a path (`src/main.rs`), an address, a channel
  // name (`#lurker.chat`), another scheme (`irc://irc.example.net`).
  `(?<![\\w.@/:#~%+${WIDE}-])` +
  `(?:${LABEL}\\.)+` +
  '(?:' +
  `(?:${alternation(withPath)})${PORT}\\/${REST}` +
  '|' +
  // A file extension: not when the path starts with another file name.
  `(?:${alternation(files)})${PORT}\\/(?![^\\s/?#<>\`]*\\.\\w)${REST}` +
  '|' +
  // No port without a path: `irc.example.net:6697` is not a web address. Not
  // the start of a longer name either (`example.com.zzz`, `example.com@host`).
  `(?:${alternation(alone)})(?:[?#][^\\s<>\`]+|(?![\\w@${WIDE}-]|\\.\\w|:\\d))` +
  ')';

/**
 * What a bare-host match must not touch: the character before it, and the
 * two after it. See BARE_HOST.
 */
export const BARE_HOST_BEFORE = new RegExp(`[\\w.@/:#~%+${WIDE}-]`);
export const BARE_HOST_AFTER = new RegExp(`^(?:[\\w@${WIDE}-]|\\.\\w|:\\d)`);

const SCHEMED =
  '(?:(?:https?|ftps?):\\/\\/|mailto:|www\\.)[^\\s<>`]+' +
  '|\\b[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z]{2,}\\b';

export const URL_PATTERN_SOURCE = `${SCHEMED}|${BARE_HOST}`;

// The `g` flag makes a RegExp stateful via lastIndex, so each call gets a fresh one.
export function createUrlRegex(): RegExp {
  return new RegExp(URL_PATTERN_SOURCE, 'gi');
}

/**
 * Without bare hosts: what highlight and ignore matching strips before it
 * looks for words. A rule on `discord.gg` or a nick in `lurker.chat` still
 * matches, as it did before bare hosts linked.
 */
export function createSchemedUrlRegex(): RegExp {
  return new RegExp(SCHEMED, 'gi');
}

/**
 * Whether a match of the pattern is a bare host (`example.com/x`): no scheme,
 * no `www.`, not an email address. Those link as https.
 */
export function isBareHost(matched: string): boolean {
  return !/^(?:(?:https?|ftps?):\/\/|mailto:|www\.)/i.test(matched) && !/^[^/:?#]+@/.test(matched);
}
