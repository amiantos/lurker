// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Client as IrcClient } from 'irc-framework';
import { envInt as reconnectEnvInt } from '../../utils/envInt.js';
import { APP_VERSION } from '../../utils/userAgent.js';
import net from 'net';

// Optional source address for outbound IRC connections (LURKER_OUTGOING_ADDR),
// passed to irc-framework as `outgoing_addr` → the socket's localAddress. Lets a
// multi-homed host choose which local IP (and therefore which identd) a
// connection originates from. Unset = kernel default source. Mirrors the
// identdBindHost() helper in identd.ts.
export function outgoingAddr(): string | undefined {
  const addr = (process.env.LURKER_OUTGOING_ADDR || '').trim();
  return addr || undefined;
}

// Shown to peers as the QUIT reason on a clean disconnect. Most IRC clients
// surface this in JOIN/PART messages, so it doubles as a Lurker
// announcement — gives operators a quick read on what client + version is
// being used. Per-disconnect overrides (network removal, no-nick failure,
// etc.) pass their own reason and bypass this default.
export const DEFAULT_QUIT_MESSAGE = `Lurker ${APP_VERSION} https://lurker.chat`;

/**
 * The manager's policy check, asked before an auto-reconnect opens a socket (#616).
 *
 * Auto-reconnect used to call connect() directly, which walked straight past the
 * two gates every OTHER connect path clears in ircManager.startNetwork: the
 * paused-account check (the linchpin billing hooks into) and the instance network
 * lockdown (#298). It wasn't actively exploitable — suspendUser happens to
 * disconnect() first, which cancels the pending backoff — but that is a
 * coincidence of ordering, not a guarantee, and any future pause path that
 * forgot to disconnect a live connection would have let a transient drop
 * resurrect a connection policy forbids.
 *
 * A callback rather than a manager back-reference: the connection needs to ASK
 * the policy question, not gain the ability to start networks.
 */
export type ReconnectGate = () => { ok: true } | { ok: false; reason: string };

// How many SASL rejections in a row, with no successful registration in
// between, before auto-reconnect gives up (#617).
//
// A COUNT rather than a timer. The obvious discriminator — "did the socket die
// right after the rejection?" — can't actually separate the two cases it needs
// to: #617's scenario (optional SASL, registration stalls, socket times out
// minutes later) and a required-SASL server that holds the socket open and lets
// it time out are the same shape on the wire, so any wall-clock window
// misclassifies one of them. Worse, a window that decides "transient" reproduces
// its own timing on the next attempt, so it re-decides "transient" forever —
// an unbounded failed-login ladder, which is precisely what the give-up flag
// exists to prevent.
//
// A streak has no such failure mode. On an optional-SASL network the retry
// registers unauthenticated and 'registered' resets the count, so #617's
// transient drop recovers; on a network that genuinely refuses the credentials
// nothing ever registers and the count runs out. Worst case is a bounded 3
// attempts spread over the backoff ladder, which is not a hammer.
export const MAX_CONSECUTIVE_SASL_FAILURES = 3;

/** How a connection judges a silent server. Mutated by tests only, so one can
 *  stall the loop past the timeout without waiting minutes for it.
 *  - timeoutS: seconds of silence before giving up on the connection (#1146):
 *    irssi's and WeeChat's 5 minutes.
 *  - intervalS: irc-framework's own keepalive PING, its default. With timeoutS
 *    it also sizes the socket's idle timeout, which bounds the dial.
 *  - probeMs: how long the PING sent at the timeout has to get a line back
 *    before the connection QUITs (#1074, stallAwarePingTimeout.ts). */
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

// ---------------------------------------------------------------------------
// Auto-reconnect policy (see IrcConnection.scheduleReconnectIfWarranted)
// ---------------------------------------------------------------------------
// We own the reconnect policy rather than irc-framework's built-in, which only
// retries a connection that was healthy for >5s AND died cleanly, ~3 times —
// so an initial-connect failure, a registration timeout, or a sustained outage
// each got zero or near-zero retries and left the user silently offline until a
// manual reconnect (#236's connectScheduler comment flagged exactly this gap).
// The policy here: retry indefinitely with exponential backoff for ANY drop,
// EXCEPT a confidently-classified terminal reason (a detected ban or a hard SASL
// auth failure), where retrying can't help and hammering an actively-rejecting
// server is antisocial — those stop and require a manual reconnect.

// First-retry delay; each subsequent attempt doubles up to the cap.
const RECONNECT_BASE_MS = reconnectEnvInt('LURKER_RECONNECT_BASE_MS', 2000);
// Ceiling on the backoff interval — a long outage keeps retrying at this cadence
// forever rather than giving up (5 min mirrors irc-framework's own max_wait).
const RECONNECT_MAX_MS = reconnectEnvInt('LURKER_RECONNECT_MAX_MS', 300_000);
// Random extra wait added to each backoff so a fleet-wide outage recovery doesn't
// reconverge every connection on the same instant (the connectScheduler spaces
// same-host launches on top of this, but the jitter de-syncs the herd first).
const RECONNECT_JITTER_MS = reconnectEnvInt('LURKER_RECONNECT_JITTER_MS', 3000);

// Floor for the computed backoff. reconnectEnvInt accepts 0 (a legit "disable
// jitter" value), so a misconfigured base of 0 with jitter off would otherwise
// yield a 0ms delay — a tight reconnect loop that hammers the server and spins
// the event loop. 1s is also the smallest interval the "Reconnecting in Ns"
// notice can honestly display (it rounds to whole seconds, min 1).
const RECONNECT_MIN_MS = 1000;

// Exponential backoff for the Nth reconnect attempt (0-indexed): base·2^n,
// capped, plus jitter, then floored. attempt is clamped so 2^n can't overflow on
// a very long outage — past the cap the doubling is moot anyway.
export function reconnectBackoffMs(attempt: number): number {
  const capped = Math.min(attempt, 20);
  const grown = RECONNECT_BASE_MS * Math.pow(2, capped);
  const jitter = RECONNECT_JITTER_MS > 0 ? Math.floor(Math.random() * RECONNECT_JITTER_MS) : 0;
  return Math.max(RECONNECT_MIN_MS, Math.min(grown, RECONNECT_MAX_MS) + jitter);
}

// Conservative, high-confidence match for a server disconnect that won't heal on
// retry: an oper/server ban (K/G/Z/D-line) or an explicit "you are banned". Kept
// narrow on purpose — anything NOT matched here (timeouts, refused, TLS blips,
// netsplits, generic drops) is treated as transient and retried forever. The
// text is the trailing param of a server ERROR / "Closing Link" line. Channel-
// scoped bans (474 ERR_BANNEDFROMCHAN) never reach this — they carry a channel
// and are routed inline, not treated as a connection-terminal event.
export function classifyServerBan(reason: string | undefined): string | null {
  if (!reason) return null;
  if (/\b[kgzd][-\s]?lined?\b/i.test(reason)) return reason;
  if (/\byou(?:'re| are)\s+banned\b/i.test(reason)) return reason;
  if (/\bbanned\s+from\s+(?:this\s+)?(?:server|network)\b/i.test(reason)) return reason;
  return null;
}

// SASL failure reasons that mean the credentials themselves are wrong or the
// account is locked — a retry with the same stored password is pointless. Other
// SASL reasons (unsupported_mechanism, capability_missing) are server/config
// mismatches that also won't self-heal, so they're terminal too; only a clean
// abort is left to the normal transient path. irc-framework's reasons:
// fail | nick_locked | unsupported_mechanism | capability_missing | too_long | aborted.
export function isTerminalSaslFailure(reason: string | undefined): boolean {
  return reason != null && reason !== 'aborted';
}

// How long NickServ has to answer an IDENTIFY before its password stops
// counting as the one that logged us in (#1412).
export const LOGIN_ANSWER_MS = 60_000;

/** The nick a raw line of the user's asks for: `NICK foo`, tags or colon aside. */
export function nickAskedIn(line: string): string | null {
  return /^\s*(?:@\S+\s+)?NICK\s+:?(\S+)\s*$/i.exec(line)?.[1] ?? null;
}

// Pure helper for the pre-registration nick-fallback ladder. The configured
// nick is attempt -1 (already tried by `connect()` itself); on each subsequent
// ERR_NICKNAMEINUSE we ask for index 0..N-1 here. Digits-only, no underscore
// dance — modern ircds allow long nicks so the legacy 9-char cap is moot, and
// `bob1` reads more clearly than `bob___`. Returns null once exhausted so the
// caller can give up and notify the user.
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
  // ⚠ A proxy failure must not be reported as an ircd failure (#303). Without
  // this the user reads "Connection failed (irc.libera.chat:6697): connection
  // refused" when what refused was Tor on their own machine, and they go and
  // debug the wrong host. ProxyDialError already names the proxy and what it
  // said, so it is passed through whole rather than wrapped in an address that
  // was never dialled.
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

// Does a connect_commands script look like it talks to services? Matched as a
// FAMILY, not a list of bot names — an enumeration keeps missing entries
// (SaslServ, HostServ, and Undernet's `X ... LOGIN`, which uses none of the
// usual verbs). Any `*Serv` pseudo-client counts, plus the identification
// verbs, which is what catches the two networks whose services aren't named
// that way: QuakeNet's `PRIVMSG Q@CServe... :AUTH` and Undernet's X.
//
// Deliberately over-inclusive: `PRIVMSG ChanServ :OP #foo` isn't
// identification, but a script talking to services at all is a script that
// probably identified first, and waiting costs nothing but a retry. Ordinary
// uses — `JOIN #foo`, `PING connectcmd`, `MODE me +x` — carry none of this and
// correctly read as "nothing to wait for".
export const SERVICES_IDENTIFY_HINT = /\b(?:\w*serv|identify|auth|login|sasl)\b/i;
