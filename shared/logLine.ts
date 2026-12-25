// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One stored line as one line of a text log (#608, #1335). Shared by the
// client's lib/copyLog and the server's log export so both write the same line.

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
  // The bot a relayed line came through.
  relayBot?: string;
  // The rank symbol of a STATUSMSG (`@#chan`, #1408).
  statusmsg?: string;
  // Sent to the user alone and shown in a channel (+channel-context, #1614).
  private?: boolean;
  target?: string;
  // The text with its reply address (`alice: yes`), which the list strips.
  addressedText?: string;
}

export interface LogLineContext<M extends LogMessage> {
  time(iso: string | undefined): string;
  prefix(m: M): string;
  // The speaker's `@` or `+`, or empty.
  nickPrefix(m: M): string;
  hostSuffix(m: M): string;
  accountSuffix(m: M): string;
  newMask(m: M): string;
  // chat.mode_words. Absent is on.
  modeWords?: boolean;
}

// Empty for a chat line (quoteMarks writes those) and for a type with no mark.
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
      // The type is named for RPE2E; these are FiSH status lines (#1607).
      return 'FiSH';
    case 'ctcp':
      return 'CTCP';
    case 'dcc':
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

// Formatting codes dropped, a spoiler written back as `||…||`, whitespace kept
// so pasted code keeps its indentation.
function plainText(text: string): string {
  return parseIrcFormatting(text)
    .map((run) => (hidesText(run.fg, run.bg) ? `||${run.text}||` : run.text))
    .join('');
}

// `<nick> text`, `* nick text`, `-nick- text`. Only a message carries the mode
// prefix: `<@nick> text`.
function chatLine<M extends LogMessage>(m: M, ctx: LogLineContext<M>): string {
  const [open, close] = quoteMarks(m.type);
  const text = m.redaction
    ? redactionLabel(m.redaction, m.relayBot ?? m.nick)
    : plainText(m.addressedText ?? m.text ?? '');
  const source = m.relaySource ? `[${m.relaySource}] ` : '';
  const rank = m.type === 'message' ? ctx.nickPrefix(m) : '';
  // STATUSMSG as irssi writes it: `<nick:@#chan>`.
  const to = m.statusmsg ? `:${m.statusmsg}${m.target ?? ''}` : '';
  const aside = m.private ? '(only visible to you) ' : '';
  return `${open}${rank}${m.nick ?? ''}${to}${close} ${aside}${source}${text}`.trimEnd();
}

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

export function messageLogLine<M extends LogMessage>(m: M, ctx: LogLineContext<M>): string {
  const time = ctx.time(m.time);
  if (m.type === 'message' || m.type === 'notice' || m.type === 'action') {
    return stamped(time, chatLine(m, ctx));
  }
  const mark = ctx.prefix(m);
  const body = eventBody(m, ctx);
  return stamped(time, mark ? `${mark} ${body}` : body);
}
