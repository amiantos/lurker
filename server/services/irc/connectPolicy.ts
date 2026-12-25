// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import { envInt as reconnectEnvInt } from '../../utils/envInt.js';
import { APP_VERSION } from '../../utils/userAgent.js';
import net from 'net';

// LURKER_OUTGOING_ADDR: the local source address for outbound IRC sockets, so a
// multi-homed host picks its IP (and its identd). Unset = kernel default.
export function outgoingAddr(): string | undefined {
  const addr = (process.env.LURKER_OUTGOING_ADDR || '').trim();
  return addr || undefined;
}

export const DEFAULT_QUIT_MESSAGE = `Lurker ${APP_VERSION} https://lurker.chat`;

/**
 * Policy check asked before an auto-reconnect opens a socket: the paused-account
 * and network-lockdown gates (#616, #298). A callback, so the connection can ask
 * the question without being able to start networks.
 */
export type ReconnectGate = () => { ok: true } | { ok: false; reason: string };

// SASL rejections in a row, with no registration between, before auto-reconnect
// gives up (#617). A count, not a timer: optional SASL whose registration stalls
// and required SASL that holds the socket open look the same on the wire.
export const MAX_CONSECUTIVE_SASL_FAILURES = 3;

/** How a connection judges a silent server. Mutated by tests only.
 *  - timeoutS: seconds of silence before giving up (#1146), as irssi and WeeChat.
 *  - intervalS: irc-framework's keepalive PING. With timeoutS it also sizes the
 *    socket's idle timeout, which bounds the dial.
 *  - probeMs: how long the PING sent at the timeout has to get a line back
 *    before the connection QUITs (#1074). */
export const ircPingTiming = { timeoutS: 300, intervalS: 30, probeMs: 30_000 };

/** How long a QUIT may take to go out before the socket is closed anyway: a
 *  dead route with a full send buffer never finishes it. */
export const QUIT_GRACE_MS = 10_000;

// The IRC socket under a Client's net.js transport (a proxied one included,
// proxyTransport.ts). Null in engine mode: that transport's `socket` is the
// engine's id for the socket, a string.
export function netSocketOf(client: IrcClient): net.Socket | null {
  const socket = (client as unknown as { connection?: { transport?: { socket?: unknown } } })
    .connection?.transport?.socket;
  return socket instanceof net.Socket ? socket : null;
}

// irc-framework's built-in reconnect only retries a connection that was healthy
// for >5s and died cleanly, ~3 times. This policy retries any drop forever with
// exponential backoff, except a detected ban or a hard SASL failure.

const RECONNECT_BASE_MS = reconnectEnvInt('LURKER_RECONNECT_BASE_MS', 2000);
// Matches irc-framework's own max_wait.
const RECONNECT_MAX_MS = reconnectEnvInt('LURKER_RECONNECT_MAX_MS', 300_000);
// Random extra wait, so a fleet-wide recovery does not reconnect in one instant.
const RECONNECT_JITTER_MS = reconnectEnvInt('LURKER_RECONNECT_JITTER_MS', 3000);

// A base of 0 with jitter off would otherwise be a tight reconnect loop.
const RECONNECT_MIN_MS = 1000;

// attempt is 0-indexed, clamped so 2^n cannot overflow.
export function reconnectBackoffMs(attempt: number): number {
  const capped = Math.min(attempt, 20);
  const grown = RECONNECT_BASE_MS * Math.pow(2, capped);
  const jitter = RECONNECT_JITTER_MS > 0 ? Math.floor(Math.random() * RECONNECT_JITTER_MS) : 0;
  return Math.max(RECONNECT_MIN_MS, Math.min(grown, RECONNECT_MAX_MS) + jitter);
}

// A disconnect that will not heal on retry: a K/G/Z/D-line or an explicit ban, in
// the trailing param of an ERROR / "Closing Link" line. Anything unmatched is
// transient and retried.
export function classifyServerBan(reason: string | undefined): string | null {
  if (!reason) return null;
  if (/\b[kgzd][-\s]?lined?\b/i.test(reason)) return reason;
  if (/\byou(?:'re| are)\s+banned\b/i.test(reason)) return reason;
  if (/\bbanned\s+from\s+(?:this\s+)?(?:server|network)\b/i.test(reason)) return reason;
  return null;
}

// Every SASL failure but a clean abort is terminal: wrong credentials, a locked
// account or a mechanism mismatch will not self-heal. irc-framework's reasons:
// fail | nick_locked | unsupported_mechanism | capability_missing | too_long | aborted.
export function isTerminalSaslFailure(reason: string | undefined): boolean {
  return reason != null && reason !== 'aborted';
}

// How long NickServ has to answer an IDENTIFY before its password stops
// counting as the one that logged in (#1412).
export const LOGIN_ANSWER_MS = 60_000;

/** The nick a raw line of the user's asks for: `NICK foo`, tags or colon aside. */
export function nickAskedIn(line: string): string | null {
  return /^\s*(?:@\S+\s+)?NICK\s+:?(\S+)\s*$/i.exec(line)?.[1] ?? null;
}

// The nick to try after the Nth ERR_NICKNAMEINUSE before registration
// (0-indexed): base plus a digit. Null once exhausted.
const NICK_FALLBACK_MAX = 9;
export function computeFallbackNick(
  base: string | undefined | null,
  attemptIndex: number,
): string | null {
  if (!base) return null;
  if (attemptIndex < 0 || attemptIndex >= NICK_FALLBACK_MAX) return null;
  return `${base}${attemptIndex + 1}`;
}

const TLS_CERTIFICATE_VERIFY_HINT_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const TLS_CERTIFICATE_VERIFY_HINT_PATTERNS = [
  /self-signed certificate/i,
  /certificate has expired/i,
  /certificate/i,
  /unable to verify/i,
  /hostname\/ip does not match certificate/i,
];

function isCertificateVerificationTlsError(code: string, message: string): boolean {
  if (TLS_CERTIFICATE_VERIFY_HINT_CODES.has(code)) return true;
  if (code.includes('CERT') || code.startsWith('ERR_TLS_')) return true;
  return TLS_CERTIFICATE_VERIFY_HINT_PATTERNS.some((pattern) => pattern.test(message));
}

export function formatSocketCloseErrorMessage(
  err: Record<string, unknown>,
  where: string,
  onlyTrustedCertificates: boolean,
): string {
  const code = typeof err.code === 'string' ? err.code : '';
  const message =
    typeof err.message === 'string' && err.message.length > 0 ? err.message : 'unknown error';
  // A proxy failure is not reported against the ircd's address (#303):
  // ProxyDialError already names the proxy.
  if (code.startsWith('PROXY_')) return `Connection failed: ${message}.`;
  if (onlyTrustedCertificates && isCertificateVerificationTlsError(code, message)) {
    return `Connection failed (${where}): The server certificate could not be verified. To connect anyway, uncheck "Only allow trusted certificates" in this network's settings and reconnect.`;
  }
  const codePrefix = code ? `${code}: ` : '';
  return `Connection failed (${where}): ${codePrefix}${message}`;
}

// What a refused /nick is told: 433 (taken) or 432 (not a nick this server
// allows, with its reason).
export function nickRefusalText(command: string, nick: string, reason: string): string {
  if (command === '433') return `Nick ${nick} is already in use.`;
  return reason ? `Nick ${nick} was refused: ${reason}` : `Nick ${nick} was refused.`;
}

// Whether a connect_commands script talks to services. Matched as a family: any
// *Serv pseudo-client plus the identification verbs, which catch QuakeNet's Q
// (AUTH) and Undernet's X (LOGIN). Over-inclusive: a false match only costs a wait.
export const SERVICES_IDENTIFY_HINT = /\b(?:\w*serv|identify|auth|login|sasl)\b/i;
