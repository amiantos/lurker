// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A password the user gave NickServ by hand, read off their outgoing line and
// offered as the network's saved login once RPL_LOGGEDIN confirms it (#1412).
// NickServ only: QuakeNet's Q and Undernet's X have no SASL to save it for.

export interface ServicesLogin {
  /** Absent when the line named no account. The 900 has the last word. */
  account?: string;
  password: string;
  /** A REGISTER, which a network may confirm only after a VERIFY by email. */
  registering?: boolean;
}

// Some networks ask for `NickServ@services.host`.
const NICKSERV = /^nickserv(?:@\S+)?$/i;

export function servicesLoginFromMessage(target: string, text: string): ServicesLogin | null {
  if (!NICKSERV.test(target)) return null;
  const [verb, ...args] = text.trim().split(/\s+/);
  switch (verb?.toUpperCase()) {
    // `IDENTIFY [account] <password>` (Atheme, Anope, ergo); ID and LOGIN are aliases.
    case 'IDENTIFY':
    case 'ID':
    case 'LOGIN':
      if (args.length === 1) return { password: args[0] };
      if (args.length >= 2) return { account: args[0], password: args[1] };
      return null;
    // `REGISTER <password> [email]`
    case 'REGISTER':
      return args.length >= 1 ? { password: args[0], registering: true } : null;
    default:
      return null;
  }
}

/** Parses `PRIVMSG NickServ :…`, `NS` / `NICKSERV`, and the `IDENTIFY` some networks alias to it. */
export function servicesLoginFromRaw(line: string): ServicesLogin | null {
  const body = line.trim().replace(/^@\S+\s+/, '');
  const colon = body.search(/\s:/);
  const params = (colon < 0 ? body : body.slice(0, colon)).split(/\s+/).filter(Boolean);
  if (colon >= 0) params.push(body.slice(colon).replace(/^\s+:/, ''));
  const command = params.shift()?.toUpperCase();
  switch (command) {
    case 'NS':
    case 'NICKSERV':
      return servicesLoginFromMessage('NickServ', params.join(' '));
    case 'IDENTIFY':
      return servicesLoginFromMessage('NickServ', ['IDENTIFY', ...params].join(' '));
    case 'PRIVMSG':
      // Without the colon the message is its first word alone.
      return params.length >= 2 ? servicesLoginFromMessage(params[0], params[1]) : null;
    default:
      return null;
  }
}
