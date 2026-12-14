// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One stored line as one line of a text log, as IRC logs write them (#608,
// #1335). Shared by the copy out of the message list (the client's
// lib/copyLog) and the server's log export, so the two write the same line.
//
//   [12:04:05] <alice> what she said
//   [12:04:08] <dave:@#chan> to the ops alone (#1408)
//   [12:04:09] * bob waves
//   [12:05:00] --> carol joined

import { stripFormatting } from './textMatch.js';
import { redactionLabel, type Redaction } from './redaction.js';
import { describeMode } from './modeNarration.js';
import type { ModeChange } from './modes.js';
import { quoteMarks } from './replies.js';
import { hidesText, parseIrcFormatting } from './ircFormatting.js';

export interface LogMessage {
  type: string;
  nick?: string | null;
  text?: string | null;
  time?: string;
  newNick?: string;
  kicked?: string;
  invited?: string;
  modes?: ModeChange[];
  redaction?: Redaction;
  relaySource?: string | null;
  // The bot a relayed line came through: who sent it, as a deletion names them.
  relayBot?: string;
  // Sent to a rank of the channel alone (`@#chan`): the symbol, and the channel.
  statusmsg?: string;
  // Sent to the user alone and shown in a channel (+channel-context, #1614).
  private?: boolean;
  target?: string;
  // The text before the list took the reply address off it (`alice: yes` drawn
  // as `yes` under a quote of alice). A log has no quote, so it writes this.
  addressedText?: string;
}

// What the writer decides per line and a log line repeats rather than decides
// again: the time format, the event marks (`-->`, `--`, the system line's
// network), and the settings-gated suffixes.
export interface LogLineContext<M extends LogMessage> {
  time(iso: string | undefined): string;
  prefix(m: M): string;
  // The speaker's `@` or `+`, when the writer shows one on their nick.
  nickPrefix(m: M): string;
  hostSuffix(m: M): string;
  accountSuffix(m: M): string;
  newMask(m: M): string;
  // chat.mode_words: false writes a mode change as its letters. Absent is on.
  modeWords?: boolean;
}

// The mark an event line opens with, where the message list puts a nick. Empty
// for a chat line (quoteMarks writes those) and for a type with no mark.
export function eventMark(type: string): string {
  switch (type) {
    case 'join':
      return '-->';
    case 'part':
    case 'quit':
    case 'kick':
      return '<--';
    case 'nick':
    case 'mode':
    case 'topic':
    case 'motd':
    case 'invite':
    case 'chghost':
      return '--';
    case 'e2e':
      // An encryption status line. The type is named for RPE2E, removed in
      // 2.9.0; what says these now is FiSH (#1607).
      return 'FiSH';
    case 'ctcp':
      // CTCP request/reply/echo status lines get their own tag (#263).
      return 'CTCP';
    case 'dcc':
      // What happened to a DCC transfer or the XDCC queue, kept in the peer's
      // DM (#1085).
      return 'DCC';
    case 'error':
      return '!!';
    default:
      return '';
  }
}

export function stamped(time: string, rest: string): string {
  return time ? `[${time}] ${rest}` : rest;
}

function reason(text: string | null | undefined): string {
  return text ? ` (${stripFormatting(text)})` : '';
}

// A line's text as a log keeps it: formatting codes dropped, a spoiler written
// back as the `||…||` it was typed as, and the whitespace left alone — pasted
// code keeps its indentation, where a quote (replyText) folds it away.
function plainText(text: string): string {
  return parseIrcFormatting(text)
    .map((run) => (hidesText(run.fg, run.bg) ? `||${run.text}||` : run.text))
    .join('');
}

// A chat line the way IRC writes it (quoteMarks): `<nick> text`, `* nick text`,
// `-nick- text`. The mode prefix goes on a message alone, where the list puts
// it in every layout: `<@nick> text`.
function chatLine<M extends LogMessage>(m: M, ctx: LogLineContext<M>): string {
  const [open, close] = quoteMarks(m.type);
  const text = m.redaction
    ? redactionLabel(m.redaction, m.relayBot ?? m.nick)
    : plainText(m.addressedText ?? m.text ?? '');
  const source = m.relaySource ? `[${m.relaySource}] ` : '';
  const rank = m.type === 'message' ? ctx.nickPrefix(m) : '';
  // To a rank of the channel alone, as irssi writes it: `<nick:@#chan>`.
  const to = m.statusmsg ? `:${m.statusmsg}${m.target ?? ''}` : '';
  const aside = m.private ? '(only visible to you) ' : '';
  // A relayed /me (#1684) names its source ahead of the speaker, where the
  // list draws it: `* [Discord] alice waves`.
  if (m.type === 'action' && source) {
    return `${open}${source}${m.nick ?? ''}${to}${close} ${aside}${text}`.trimEnd();
  }
  return `${open}${rank}${m.nick ?? ''}${to}${close} ${aside}${source}${text}`.trimEnd();
}

// An event line's words, as the list prints them after the mark.
function eventBody<M extends LogMessage>(m: M, ctx: LogLineContext<M>): string {
  const nick = m.nick ?? '';
  switch (m.type) {
    case 'join':
      return `${nick}${ctx.accountSuffix(m)}${ctx.hostSuffix(m)} joined`;
    case 'part':
      return `${nick}${ctx.hostSuffix(m)} left${reason(m.text)}`;
    case 'quit':
      return `${nick}${ctx.hostSuffix(m)} quit${reason(m.text)}`;
    case 'chghost':
      return `${nick}${ctx.hostSuffix(m)} changed host to ${ctx.newMask(m)}`;
    case 'kick':
      return `${m.kicked ?? ''} kicked by ${nick}${reason(m.text)}`;
    case 'invite':
      return `${nick} invited ${m.invited ?? ''}`;
    case 'nick':
      return `${nick} is now ${m.newNick ?? ''}${ctx.hostSuffix(m)}`;
    case 'mode':
      return (
        nick +
        describeMode(m.modes, m.text, ctx.modeWords !== false)
          .map((seg) => (seg.t === 'nick' ? seg.nick : seg.text))
          .join('')
      );
    case 'topic':
      return `topic set by ${nick}${m.text ? `: ${stripFormatting(m.text)}` : ''}`;
    default:
      return stripFormatting(m.text ?? '');
  }
}

// One stored line as one log line.
export function messageLogLine<M extends LogMessage>(m: M, ctx: LogLineContext<M>): string {
  const time = ctx.time(m.time);
  if (m.type === 'message' || m.type === 'notice' || m.type === 'action') {
    return stamped(time, chatLine(m, ctx));
  }
  const mark = ctx.prefix(m);
  const body = eventBody(m, ctx);
  return stamped(time, mark ? `${mark} ${body}` : body);
}
