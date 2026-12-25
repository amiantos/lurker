// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// CTCP wire-format and display helpers. CTCP is the `\x01TYPE args\x01`
// sub-protocol carried in PRIVMSG (requests) and NOTICE (replies). The reply set
// and PING guard follow irssi; the templates follow WeeChat.

export const CTCP_SOURCE = 'https://github.com/amiantos/lurker';

export const CTCP_SUPPORTED = [
  'ACTION',
  'CLIENTINFO',
  'PING',
  'SOURCE',
  'TIME',
  'VERSION',
] as const;

/**
 * `enabled` off answers nothing, including PING. The rest are reply templates;
 * an empty string disables that type.
 */
export interface CtcpReplyConfig {
  enabled: boolean;
  version: string;
  time: string;
  source: string;
  clientinfo: string;
}

export const CTCP_DEFAULT_CONFIG: CtcpReplyConfig = {
  enabled: true,
  version: '${name} ${version}',
  time: '${time}',
  source: '${source}',
  clientinfo: '${clientinfo}',
};

/** Placeholders a reply template may use; the caller supplies the values. */
export const CTCP_TEMPLATE_VARS: Readonly<Record<string, string>> = Object.freeze({
  name: 'the client name ("Lurker")',
  version: 'Lurker version (e.g. 1.0.6)',
  source: 'Lurker project URL',
  clientinfo: 'space-separated list of CTCP types currently answered',
  time: 'current server time',
  nick: 'your current nick on this network',
});

/** Unknown keys are left literal so a typo is visible. */
export function expandCtcpTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\$\{(\w+)\}/g, (m, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : m,
  );
}

/** Sorted for a stable wire string. */
export function enabledCtcpTypes(config: CtcpReplyConfig): string[] {
  const types = ['ACTION', 'PING'];
  if (config.version.trim()) types.push('VERSION');
  if (config.time.trim()) types.push('TIME');
  if (config.source.trim()) types.push('SOURCE');
  if (config.clientinfo.trim()) types.push('CLIENTINFO');
  return types.toSorted();
}

// irssi parity (ctcp.c): an oversized PING payload is not echoed, so the
// auto-reply cannot be used as a flood amplifier.
const PING_MAX_PAYLOAD = 100;

// A round trip outside [0, 1h] is clock skew or a foreign payload; the raw reply
// is shown instead.
const PING_MAX_PLAUSIBLE_MS = 3_600_000;

// CR/LF/NUL would split the IRC line and an embedded 0x01 would split the reply
// into extra CTCP segments, so a template cannot smuggle a second command.
function stripCtcpControlChars(s: string): string {
  return [...s]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c !== 0x00 && c !== 0x01 && c !== 0x0a && c !== 0x0d;
    })
    .join('');
}

/** `message` is the CTCP body without its 0x01 framing. */
export function parseCtcp(message: string): { type: string; args: string } {
  const trimmed = message.trim();
  const sp = trimmed.indexOf(' ');
  if (sp === -1) return { type: trimmed.toUpperCase(), args: '' };
  return { type: trimmed.slice(0, sp).toUpperCase(), args: trimmed.slice(sp + 1) };
}

function ctcpTemplateFor(type: string, config: CtcpReplyConfig): string | undefined {
  switch (type) {
    case 'VERSION':
      return config.version;
    case 'TIME':
      return config.time;
    case 'SOURCE':
      return config.source;
    case 'CLIENTINFO':
      return config.clientinfo;
    default:
      return undefined;
  }
}

/**
 * The reply params after the type, or null when the request is not answered
 * (master off, unsupported type, or empty template).
 */
export function buildCtcpReply(
  type: string,
  args: string,
  config: CtcpReplyConfig,
  vars: Record<string, string>,
): string | null {
  if (!config.enabled) return null;
  const t = type.toUpperCase();
  if (t === 'PING') {
    // PING echoes the asker's token for round-trip timing, so it has no template.
    if (args.length > PING_MAX_PAYLOAD) return null;
    return args;
  }
  const template = ctcpTemplateFor(t, config);
  if (template === undefined) return null;
  if (!template.trim()) return null;
  const reply = stripCtcpControlChars(expandCtcpTemplate(template, vars)).trim();
  return reply || null;
}

export function formatCtcpTime(now: Date): string {
  return now.toUTCString();
}

/**
 * Latency from the echoed `PING <epoch-ms>` payload, or null when the payload
 * is not that timestamp. Only the first token is read, so a `sec usec` payload
 * falls back to the raw reply.
 */
export function pingReplyLatencyMs(payload: string, nowMs: number): number | null {
  const first = payload.trim().split(/\s+/)[0];
  const t = Number(first);
  if (!Number.isFinite(t) || first === '') return null;
  const ms = nowMs - t;
  if (ms < 0 || ms > PING_MAX_PLAUSIBLE_MS) return null;
  return ms;
}

export function formatLatency(ms: number): string {
  return `${(ms / 1000).toFixed(3)}s`;
}

export function formatCtcpReplyLine(
  nick: string,
  type: string,
  args: string,
  nowMs: number,
): string {
  const t = type.toUpperCase();
  if (t === 'PING') {
    const ms = pingReplyLatencyMs(args, nowMs);
    if (ms != null) return `CTCP PING reply from ${nick}: ${formatLatency(ms)}`;
  }
  const tail = args ? `: ${args}` : '';
  return `CTCP ${t} reply from ${nick}${tail}`;
}

/** `reply` is the answer sent, or null when declined. WeeChat shows the sent
 *  reply on its own line; here it is folded into the probe line. */
export function formatCtcpRequestLine(nick: string, type: string, reply: string | null): string {
  const base = requestLineBase(nick, type);
  return reply === null ? `${base} (no reply)` : `${base} (replied: ${reply})`;
}

/** Line for a request left to the IRC clients attached through the bouncer,
 *  which answer in Lurker's place (#932). */
export function formatCtcpForwardedLine(nick: string, type: string): string {
  return `${requestLineBase(nick, type)} (forwarded to your IRC client)`;
}

function requestLineBase(nick: string, type: string): string {
  return `${nick} requested CTCP ${type.toUpperCase()}`;
}

// With IRC clients attached through the bouncer, one side answers a request, as
// in ZNC (IRCSock.cpp) and irssi's proxy; soju answers nothing (#932).

// Built from its code so no control character sits in the source.
const CTCP_DELIM = String.fromCharCode(0x01);

/**
 * - `lurker`: Lurker answers from the user's settings or stays silent, and no
 *   attached client is sent the request;
 * - `clients`: the attached clients are sent it, and Lurker doesn't answer;
 * - `nobody`: the asker is over its limit, so neither happens.
 */
export type CtcpAnswerer = 'lurker' | 'clients' | 'nobody';

const CTCP_TEMPLATE_SETTINGS: Readonly<Record<string, string>> = Object.freeze({
  VERSION: 'ctcp.version',
  TIME: 'ctcp.time',
  SOURCE: 'ctcp.source',
  CLIENTINFO: 'ctcp.clientinfo',
});

export const CTCP_ANSWER_SETTINGS: readonly string[] = [
  'ctcp.replies',
  ...Object.values(CTCP_TEMPLATE_SETTINGS),
];

export function isAnswerableCtcp(type: string): boolean {
  const t = type.toUpperCase();
  return t === 'PING' || Object.prototype.hasOwnProperty.call(CTCP_TEMPLATE_SETTINGS, t);
}

/**
 * True when the user turned replies off or changed that type's reply: the
 * request then stays Lurker's even with a client attached, as a reply set in ZNC
 * does. `changed` is settingsService.changedSettings.
 */
export function ctcpAnsweredBySettings(type: string, changed: ReadonlySet<string>): boolean {
  if (changed.has('ctcp.replies')) return true;
  const key = CTCP_TEMPLATE_SETTINGS[type.toUpperCase()];
  return key !== undefined && changed.has(key);
}

/**
 * Null for plain text. Framed as irc-framework frames a request (U+0001 first
 * and last), so this agrees with its 'ctcp request' event.
 */
export function ctcpInText(text: string): { type: string; args: string } | null {
  if (!text.startsWith(CTCP_DELIM) || !text.endsWith(CTCP_DELIM)) return null;
  return parseCtcp(text.slice(1, -1));
}

/**
 * Adds ` via <via>` to a client's VERSION reply, as ZNC does. A reply missing its
 * closing U+0001 gets one, as in ZNC.
 */
export function ctcpVersionVia(text: string, via: string): string {
  if (!text.startsWith(CTCP_DELIM)) return text;
  const closed = text.length > 1 && text.endsWith(CTCP_DELIM);
  const body = closed ? text.slice(1, -1) : text.slice(1);
  if (parseCtcp(body).type !== 'VERSION') return text;
  return `${CTCP_DELIM}${body} via ${via}${CTCP_DELIM}`;
}
