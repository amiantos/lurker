// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { REDACTION_CAP } from '../../../shared/redaction.js';
import { CHANNEL_RENAME_CAP } from '../../../shared/channelRename.js';

// Every line the bouncer writes to a client goes through that client's
// ClientLineFilter, so it gets only what its negotiated caps allow (#892, #926).
// The rules follow soju's downstreamConn.SendMessage and ZNC's CClient::PutClient.

export interface ClientLine {
  // `key` or `key=value` items in wire order, still escaped.
  tags: string[];
  source: string | null;
  command: string;
  params: string[];
  // Whether the last param arrived as a `:` trailing param, so a rewrite keeps it.
  trailing: boolean;
}

/** Null when the line has no command. */
export function parseLine(line: string): ClientLine | null {
  let rest = line;
  let tags: string[] = [];
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    if (sp === -1) return null;
    tags = rest.slice(1, sp).split(';').filter(Boolean);
    rest = rest.slice(sp + 1);
  }
  rest = rest.replace(/^ +/, '');
  let source: string | null = null;
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    if (sp === -1) return null;
    source = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  let head = rest;
  let trailing: string | null = null;
  const ti = rest.indexOf(' :');
  if (ti !== -1) {
    head = rest.slice(0, ti);
    trailing = rest.slice(ti + 2);
  }
  const params = head.split(' ').filter(Boolean);
  const command = params.shift()?.toUpperCase();
  if (!command) return null;
  if (trailing !== null) params.push(trailing);
  return { tags, source, command, params, trailing: trailing !== null };
}

/** Wire form, without CRLF. */
export function formatLine(msg: ClientLine): string {
  const parts: string[] = [];
  if (msg.tags.length > 0) parts.push(`@${msg.tags.join(';')}`);
  if (msg.source !== null) parts.push(`:${msg.source}`);
  parts.push(msg.command);
  msg.params.forEach((param, i) => {
    const last = i === msg.params.length - 1;
    const colon =
      last && (msg.trailing || param === '' || param.includes(' ') || param.startsWith(':'));
    parts.push(colon ? `:${param}` : param);
  });
  return parts.join(' ');
}

function tagKey(tag: string): string {
  const eq = tag.indexOf('=');
  return eq === -1 ? tag : tag.slice(0, eq);
}

function tagValue(tags: readonly string[], key: string): string | undefined {
  for (const tag of tags) {
    if (tagKey(tag) === key) return tag.slice(key.length + 1);
  }
  return undefined;
}

/** `line` keeping only the tags whose key `keep` accepts. Null when it has no command. */
export function restrictTags(line: string, keep: (key: string) => boolean): string | null {
  const msg = parseLine(line);
  if (!msg) return null;
  const kept = msg.tags.filter((tag) => keep(tagKey(tag)));
  // An emptied (or already empty) tag block goes entirely, never as a bare `@`.
  if (kept.length === msg.tags.length && (kept.length > 0 || !line.startsWith('@'))) return line;
  msg.tags = kept;
  return formatLine(msg);
}

// FILEHOST under any vendor prefix, set or negated: `soju.im/FILEHOST=…`, `-FILEHOST`.
const FILEHOST_TOKEN = /^-?(?:\S*\/)?FILEHOST(?:=|$)/i;

/**
 * A network's 005 line without its FILEHOST tokens, or null when it had nothing else.
 * A client uploads with its bouncer credentials, so an upstream's URL would get the
 * Lurker password. The last param is checked too: halloy reads it as a token.
 */
export function withoutUpstreamFilehost(line: string): string | null {
  const msg = parseLine(line);
  if (!msg || msg.command !== '005' || msg.params.length < 2) return line;
  const params = msg.params.slice(1);
  const kept = params.filter((param) => !FILEHOST_TOKEN.test(param));
  if (kept.length === params.length) return line;
  // Whether the line still ends in its human-readable text.
  const text = msg.trailing && !FILEHOST_TOKEN.test(params[params.length - 1]);
  if (kept.length === (text ? 1 : 0)) return null;
  msg.params = [msg.params[0], ...kept];
  msg.trailing = text;
  return formatLine(msg);
}

/**
 * A NAMES entry with only its highest prefix: `@+nick` → `@nick`.
 * `symbols` is the network's PREFIX symbols, highest first.
 */
export function highestPrefixOnly(entry: string, symbols: string): string {
  let end = 0;
  while (end < entry.length && symbols.includes(entry[end])) end++;
  return end > 1 ? entry[0] + entry.slice(end) : entry;
}

/** The same for RPL_WHOREPLY's flags, where prefixes follow H/G and `*`: `H*@+` → `H*@`. */
export function whoFlagsHighestPrefixOnly(flags: string, symbols: string): string {
  let start = 0;
  while (start < flags.length && !symbols.includes(flags[start])) start++;
  let end = start;
  while (end < flags.length && symbols.includes(flags[end])) end++;
  return end - start > 1 ? flags.slice(0, start + 1) + flags.slice(end) : flags;
}

export interface ClientView {
  // Read on every line, so a later CAP REQ takes effect at once.
  readonly caps: ReadonlySet<string>;
  // Source of the lines the bouncer makes up itself.
  readonly serverName: string;
  // Lurker's nick on the network.
  nick(): string | null;
  // ISUPPORT PREFIX, highest rank first.
  prefixes(): ReadonlyArray<{ mode: string; symbol: string }>;
  // `account` is null when logged out, undefined when never learned.
  sharedChannels(
    nick: string,
  ): Array<{ channel: string; modes: readonly string[]; account?: string | null }>;
  monitors(nick: string): boolean;
}

// halloy asks only for the ratified name, HexDroid only for the draft.
export const EXTENDED_MONITOR_CAPS = ['extended-monitor', 'draft/extended-monitor'];

// Sent only to a client that shares a channel with the nick, or monitors it
// with extended-monitor.
const PRESENCE_COMMANDS = new Set(['AWAY', 'ACCOUNT', 'CHGHOST', 'SETNAME']);

const MULTILINE_BATCH = 'draft/multiline';
const MULTILINE_CONCAT = 'draft/multiline-concat';

// draft/metadata-2 (#607): numerics 760–775 and their batches go only to a client
// with the cap. Which keys and targets it gets is BouncerSession.wantsMetadataLine.
const METADATA_CAP = 'draft/metadata-2';
const METADATA_BATCH_TYPES = new Set(['metadata', 'metadata-subs']);
const METADATA_NUMERIC = /^7(6\d|7[0-5])$/;

// Commands a client gets only after negotiating the cap (soju's SendMessage).
// Caps Lurker doesn't request upstream are listed too, so requesting one later
// leaks nothing (#591).
const CAP_GATED_COMMANDS: Record<string, string> = {
  TAGMSG: 'message-tags',
  BATCH: 'batch',
  AWAY: 'away-notify',
  ACCOUNT: 'account-notify',
  CHGHOST: 'chghost',
  SETNAME: 'setname',
  REDACT: REDACTION_CAP,
  // The fallback is relayChannelRename's: it needs the channel's topic and members.
  RENAME: CHANNEL_RENAME_CAP,
  MARKREAD: 'draft/read-marker',
  METADATA: 'draft/metadata-2',
};

// The tags a client without message-tags may still get, each behind its own cap.
const TAG_CAPS: Record<string, string> = {
  time: 'server-time',
  batch: 'batch',
  account: 'account-tag',
};

interface OpenBatch {
  type: string;
  // The client was sent the `BATCH +` line and hasn't given up batch since.
  opened: boolean;
  // The `BATCH +` line's tags. The multiline fallback moves them onto the
  // lines: all on the first, all but msgid after that.
  tags: string[];
  first: boolean;
}

export class ClientLineFilter {
  private readonly view: ClientView;
  // Keyed by batch reference. The network's batches live until `BATCH -` or resetBatches().
  private readonly batches = new Map<string, OpenBatch>();

  constructor(view: ClientView) {
    this.view = view;
  }

  /**
   * The lines to write for `line`: none, the line, or its fallback lines.
   * `relayedAt` marks a line the network sent, and is its time if it has none.
   */
  apply(line: string, relayedAt?: Date): string[] {
    const msg = parseLine(line);
    if (!msg) return [];
    const { caps } = this.view;
    let dirty = false;

    // A batch tag survives only if this client was sent that batch's start,
    // which also covers a client that attached part-way through.
    const ref = tagValue(msg.tags, 'batch');
    const batch = ref === undefined ? undefined : this.batches.get(ref);
    if (ref !== undefined && !this.sent(ref)) {
      msg.tags = msg.tags.filter((tag) => tagKey(tag) !== 'batch');
      dirty = true;
    }

    if (msg.command === 'BATCH') {
      const [refParam = '', type = ''] = msg.params;
      if (refParam.startsWith('+')) {
        const opened =
          caps.has('batch') &&
          type !== MULTILINE_BATCH &&
          !(METADATA_BATCH_TYPES.has(type) && !caps.has(METADATA_CAP));
        this.batches.set(refParam.slice(1), {
          type,
          opened,
          // A surviving batch tag names a batch this client was sent, so multiline
          // inside a chathistory replay carries it onto its unwrapped lines.
          tags: [...msg.tags],
          first: true,
        });
        if (!opened) return [];
      } else if (refParam.startsWith('-')) {
        const open = this.batches.get(refParam.slice(1));
        this.batches.delete(refParam.slice(1));
        if (!open?.opened) return [];
      }
    }

    const gate = CAP_GATED_COMMANDS[msg.command];
    if (gate && !caps.has(gate)) {
      return msg.command === 'CHGHOST' ? this.chghostFallback(msg, relayedAt) : [];
    }
    if (METADATA_NUMERIC.test(msg.command) && !caps.has(METADATA_CAP)) return [];
    if (PRESENCE_COMMANDS.has(msg.command) && !this.inAudience(msg)) return [];

    if (msg.command === 'INVITE' && !caps.has('invite-notify')) {
      const nick = this.view.nick();
      if (!nick || (msg.params[0] ?? '').toLowerCase() !== nick.toLowerCase()) return [];
    }

    if (msg.command === 'JOIN' && msg.params.length > 1 && !caps.has('extended-join')) {
      msg.params = msg.params.slice(0, 1);
      msg.trailing = false;
      dirty = true;
    }

    // RPL_NAMREPLY: `<client> <symbol> <channel> :<entries>`.
    if (msg.command === '353' && msg.params.length >= 3) {
      const multiPrefix = caps.has('multi-prefix');
      const userhosts = caps.has('userhost-in-names');
      if (!multiPrefix || !userhosts) {
        const symbols = this.prefixSymbols();
        const last = msg.params.length - 1;
        const entries = msg.params[last]
          .split(' ')
          .map((entry) => {
            const name = multiPrefix ? entry : highestPrefixOnly(entry, symbols);
            const bang = userhosts ? -1 : name.indexOf('!');
            return bang === -1 ? name : name.slice(0, bang);
          })
          .join(' ');
        if (entries !== msg.params[last]) {
          msg.params[last] = entries;
          dirty = true;
        }
      }
    }

    // RPL_WHOREPLY: `<client> <channel> <user> <host> <server> <nick> <flags> :…`.
    if (msg.command === '352' && msg.params.length >= 7 && !caps.has('multi-prefix')) {
      const flags = whoFlagsHighestPrefixOnly(msg.params[6], this.prefixSymbols());
      if (flags !== msg.params[6]) {
        msg.params[6] = flags;
        dirty = true;
      }
    }

    // The multiline spec's fallback: the batch's lines as plain messages, blank
    // ones dropped, carrying the batch's tags.
    if (
      batch?.type === MULTILINE_BATCH &&
      (msg.command === 'PRIVMSG' || msg.command === 'NOTICE')
    ) {
      if ((msg.params[1] ?? '') === '') return [];
      const carried = batch.tags.filter((tag) => {
        const key = tagKey(tag);
        if (key === 'msgid') return batch.first;
        // An enclosing batch, only while it's still this client's.
        if (key === 'batch') return this.sent(tag.slice(key.length + 1));
        return true;
      });
      batch.first = false;
      const present = new Set(msg.tags.map(tagKey));
      const added = carried.filter((tag) => !present.has(tagKey(tag)));
      if (added.length > 0) {
        msg.tags = [...added, ...msg.tags];
        dirty = true;
      }
    }
    // Multiline is never offered, so its concat marker never goes out.
    if (msg.tags.some((tag) => tagKey(tag) === MULTILINE_CONCAT)) {
      msg.tags = msg.tags.filter((tag) => tagKey(tag) !== MULTILINE_CONCAT);
      dirty = true;
    }

    // soju stamps what it relays, numerics excepted. Runs after the multiline
    // fallback, so an unwrapped line takes its batch's time first.
    if (
      relayedAt &&
      caps.has('server-time') &&
      !/^[0-9]{3}$/.test(msg.command) &&
      !msg.tags.some((tag) => tagKey(tag) === 'time')
    ) {
      msg.tags = [`time=${relayedAt.toISOString()}`, ...msg.tags];
      dirty = true;
    }

    if (!caps.has('message-tags')) {
      const kept = msg.tags.filter((tag) => {
        const cap = TAG_CAPS[tagKey(tag)];
        return cap !== undefined && caps.has(cap);
      });
      if (kept.length !== msg.tags.length || (kept.length === 0 && line.startsWith('@'))) {
        msg.tags = kept;
        dirty = true;
      }
    }

    return [dirty ? formatLine(msg) : line];
  }

  /** A new upstream connection can reuse the old one's batch references. */
  resetBatches(): void {
    this.batches.clear();
  }

  /**
   * For CAP REQ :-batch. Open batches end for the client: no more batch tags,
   * no `BATCH -`, and asking for batch again doesn't bring them back.
   */
  forgetSentBatches(): void {
    for (const open of this.batches.values()) open.opened = false;
  }

  private sent(ref: string): boolean {
    return this.view.caps.has('batch') && this.batches.get(ref)?.opened === true;
  }

  // The network's one MONITOR list holds Lurker's nicks and every client's, so a presence
  // line can be about someone this client never asked for (soju relays those
  // to everyone). HexDroid prints them in its server buffer, irssi in its status window.
  private inAudience(msg: ClientLine): boolean {
    const source = msg.source ?? '';
    const bang = source.indexOf('!');
    const nick = bang === -1 ? source : source.slice(0, bang);
    if (!nick) return true;
    const self = this.view.nick();
    if (self && nick.toLowerCase() === self.toLowerCase()) return true;
    const extended = EXTENDED_MONITOR_CAPS.some((cap) => this.view.caps.has(cap));
    if (extended && this.view.monitors(nick)) return true;
    // Last, as it walks every channel.
    return this.view.sharedChannels(nick).length > 0;
  }

  private prefixSymbols(): string {
    return this.view
      .prefixes()
      .map((p) => p.symbol)
      .join('');
  }

  // ZNC's fallback and the chghost spec's SHOULD: a QUIT, then a JOIN in each
  // shared channel and a MODE restoring the prefix modes. soju drops the line,
  // leaving the client a stale hostmask.
  private chghostFallback(msg: ClientLine, relayedAt?: Date): string[] {
    const source = msg.source ?? '';
    const bang = source.indexOf('!');
    const nick = bang === -1 ? source : source.slice(0, bang);
    const [user, host] = msg.params;
    const self = this.view.nick();
    // Lurker's own change needs no fallback: the network's 396 is relayed.
    if (!nick || !user || !host || (self && nick.toLowerCase() === self.toLowerCase())) return [];
    const shared = this.view.sharedChannels(nick);
    if (shared.length === 0) return [];
    // The msgid names the CHGHOST, not the fallback lines, so only time carries.
    const time = msg.tags.filter((tag) => tagKey(tag) === 'time');
    const tagBlock = time.length > 0 ? `@${time.join(';')} ` : '';
    const lines = [`${tagBlock}:${source} QUIT :Changing hostname`];
    const prefixes = this.view.prefixes();
    for (const { channel, modes, account } of shared) {
      // Extended-join form, which apply() trims for a client without it.
      // Members carry no realname, so that stays empty.
      const accountParam = typeof account === 'string' ? account : '*';
      lines.push(`${tagBlock}:${nick}!${user}@${host} JOIN ${channel} ${accountParam} :`);
      const restored = prefixes.filter((p) => modes.includes(p.mode)).map((p) => p.mode);
      if (restored.length > 0) {
        const nicks = restored.map(() => nick).join(' ');
        lines.push(
          `${tagBlock}:${this.view.serverName} MODE ${channel} +${restored.join('')} ${nicks}`,
        );
      }
    }
    return lines.flatMap((l) => this.apply(l, relayedAt));
  }
}
