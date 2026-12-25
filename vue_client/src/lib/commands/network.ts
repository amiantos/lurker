// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Argument parser for /network (#356). The grammar follows irssi's /network
// options, except that irssi's separate network and server are one row here,
// so the address is a network flag and there is no /server.

import { tokenizeArgs } from './tokenize.js';
import { parseProxyUrl, isProxyProblem } from '../../../../shared/proxy.js';

export interface NetworkInput {
  host?: string;
  port?: number;
  tls?: boolean;
  nick?: string;
  username?: string;
  realname?: string;
  sasl_account?: string;
  sasl_password?: string;
  server_password?: string;
  /** CertFP: mint a client certificate before the first connect (add only). */
  generate_client_cert?: boolean;
  connect_commands?: string;
  default_channel?: string;
  autoconnect?: boolean;
  /** Pacing against the server's flood clock (#1193). */
  flood_protection?: boolean;
  proxy_enabled?: boolean;
  proxy_type?: string;
  proxy_host?: string;
  proxy_port?: number | null;
  proxy_username?: string;
  proxy_password?: string;
}

export type NetworkCommand =
  | { kind: 'list' }
  | { kind: 'add'; name: string; input: NetworkInput }
  | { kind: 'modify'; ref: string; input: NetworkInput }
  | { kind: 'remove'; ref: string }
  | { kind: 'connect'; ref: string }
  | { kind: 'disconnect'; ref: string }
  | { kind: 'move'; ref: string; position: number }
  // CertFP (#459). No PEM import: the composer's input has history, which is
  // no place for a private key.
  | { kind: 'cert'; ref: string; action: 'show' | 'generate' | 'remove' }
  | { kind: 'error'; message: string };

const VALUE_FLAGS = new Set([
  'host',
  'port',
  'nick',
  'user',
  'realname',
  'sasl_username',
  'sasl_password',
  'password',
  'autosendcmd',
  'channel',
  'proxy',
]);
const BOOL_FLAGS = new Set([
  'tls',
  'notls',
  'auto',
  'noauto',
  'cert',
  'noproxy',
  'flood',
  'noflood',
]);

function isKnownFlag(name: string): boolean {
  return VALUE_FLAGS.has(name) || BOOL_FLAGS.has(name);
}

interface Flags {
  values: Record<string, string>;
  bools: Set<string>;
  positional: string[];
  error?: string;
}

function parseFlags(tokens: string[]): Flags {
  const values: Record<string, string> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('-') && tok.length > 1) {
      const name = tok.slice(1).toLowerCase();
      if (VALUE_FLAGS.has(name)) {
        const val = tokens[i + 1];
        // A following known flag means the value is missing (`-nick -tls`). Any
        // other dash-leading value (a password, irssi's bare `-`) is accepted.
        const nextIsFlag =
          val !== undefined &&
          val.length > 1 &&
          val.startsWith('-') &&
          isKnownFlag(val.slice(1).toLowerCase());
        if (val === undefined || nextIsFlag) {
          return { values, bools, positional, error: `-${name} needs a value` };
        }
        values[name] = val;
        i++;
      } else if (BOOL_FLAGS.has(name)) {
        bools.add(name);
      } else {
        return { values, bools, positional, error: `unknown option: ${tok}` };
      }
    } else {
      positional.push(tok);
    }
  }
  return { values, bools, positional };
}

function buildInput(flags: Flags): NetworkInput | { error: string } {
  const { values, bools } = flags;
  const input: NetworkInput = {};

  if (values.host !== undefined) input.host = values.host;
  if (values.nick !== undefined) input.nick = values.nick;
  if (values.user !== undefined) input.username = values.user;
  if (values.realname !== undefined) input.realname = values.realname;
  if (values.sasl_username !== undefined) input.sasl_account = values.sasl_username;
  if (values.sasl_password !== undefined) input.sasl_password = values.sasl_password;
  if (values.password !== undefined) input.server_password = values.password;
  if (values.autosendcmd !== undefined) input.connect_commands = values.autosendcmd;
  if (values.channel !== undefined) input.default_channel = values.channel;

  if (values.port !== undefined) {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { error: `invalid port: ${values.port}` };
    }
    input.port = port;
  }

  if (bools.has('tls') && bools.has('notls')) return { error: 'cannot combine -tls and -notls' };
  if (bools.has('tls')) input.tls = true;
  if (bools.has('notls')) input.tls = false;

  if (bools.has('cert')) input.generate_client_cert = true;

  // A proxy URL carrying a password ends up in the composer's input history.
  if (values.proxy !== undefined && bools.has('noproxy')) {
    return { error: 'cannot combine -proxy and -noproxy' };
  }
  if (values.proxy !== undefined) {
    const parsed = parseProxyUrl(values.proxy);
    if (isProxyProblem(parsed)) return { error: parsed.error };
    input.proxy_enabled = true;
    input.proxy_type = parsed.type;
    input.proxy_host = parsed.host;
    input.proxy_port = parsed.port;
    input.proxy_username = parsed.username ?? '';
    input.proxy_password = parsed.password ?? '';
  }
  if (bools.has('noproxy')) {
    input.proxy_enabled = false;
    input.proxy_type = '';
    input.proxy_host = '';
    // A stale port would come back as the default the next time a proxy is
    // enabled here.
    input.proxy_port = null;
    input.proxy_username = '';
    input.proxy_password = '';
  }

  if (bools.has('auto') && bools.has('noauto')) {
    return { error: 'cannot combine -auto and -noauto' };
  }
  if (bools.has('auto')) input.autoconnect = true;
  if (bools.has('noauto')) input.autoconnect = false;

  if (bools.has('flood') && bools.has('noflood')) {
    return { error: 'cannot combine -flood and -noflood' };
  }
  if (bools.has('flood')) input.flood_protection = true;
  if (bools.has('noflood')) input.flood_protection = false;

  return input;
}

// Names with spaces must be quoted, so a ref is exactly one token.
function singleRef(positional: string[], verb: string): string | { error: string } {
  if (!positional.length) return { error: `/network ${verb} needs a network name` };
  if (positional.length > 1) {
    return { error: `/network ${verb}: one network name (quote it if it contains spaces)` };
  }
  return positional[0];
}

export function parseNetworkCommand(argLine: string): NetworkCommand {
  const tokens = tokenizeArgs(argLine);
  if (!tokens.length) return { kind: 'list' };

  const sub = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  switch (sub) {
    case 'list':
    case 'ls':
      return { kind: 'list' };

    case 'add': {
      const flags = parseFlags(rest);
      if (flags.error) return { kind: 'error', message: flags.error };
      const name = singleRef(flags.positional, 'add');
      if (typeof name !== 'string') return { kind: 'error', message: name.error };
      const built = buildInput(flags);
      if ('error' in built) return { kind: 'error', message: built.error };
      if (!built.host) return { kind: 'error', message: '/network add needs -host <address>' };
      if (!built.nick) return { kind: 'error', message: '/network add needs -nick <nick>' };
      if (built.tls === undefined) built.tls = true;
      if (built.port === undefined) built.port = built.tls ? 6697 : 6667;
      return { kind: 'add', name, input: built };
    }

    case 'modify':
    case 'edit': {
      const flags = parseFlags(rest);
      if (flags.error) return { kind: 'error', message: flags.error };
      const ref = singleRef(flags.positional, 'modify');
      if (typeof ref !== 'string') return { kind: 'error', message: ref.error };
      const built = buildInput(flags);
      if ('error' in built) return { kind: 'error', message: built.error };
      // The server wires up a default channel only at create time; its update
      // path ignores the field.
      if (built.default_channel !== undefined) {
        return { kind: 'error', message: '-channel can only be set when adding a network' };
      }
      if (built.generate_client_cert !== undefined) {
        return {
          kind: 'error',
          message: `-cert can only be set when adding a network — use /network cert ${ref} new`,
        };
      }
      if (!Object.keys(built).length) {
        return { kind: 'error', message: `/network modify ${ref}: no changes given` };
      }
      return { kind: 'modify', ref, input: built };
    }

    case 'remove':
    case 'rm':
    case 'del':
    case 'delete': {
      const ref = singleRef(rest, 'remove');
      if (typeof ref !== 'string') return { kind: 'error', message: ref.error };
      return { kind: 'remove', ref };
    }

    case 'connect': {
      const ref = singleRef(rest, 'connect');
      if (typeof ref !== 'string') return { kind: 'error', message: ref.error };
      return { kind: 'connect', ref };
    }

    case 'disconnect': {
      const ref = singleRef(rest, 'disconnect');
      if (typeof ref !== 'string') return { kind: 'error', message: ref.error };
      return { kind: 'disconnect', ref };
    }

    case 'cert': {
      if (!rest.length) return { kind: 'error', message: '/network cert <network> [new|remove]' };
      const action = (rest[1] ?? 'show').toLowerCase();
      if (rest.length > 2) {
        return { kind: 'error', message: '/network cert <network> [new|remove]' };
      }
      if (action === 'show') return { kind: 'cert', ref: rest[0], action: 'show' };
      // "new", not "generate": it replaces the existing certificate, which
      // then has to be re-registered at NickServ.
      if (action === 'new') return { kind: 'cert', ref: rest[0], action: 'generate' };
      if (action === 'remove' || action === 'rm') {
        return { kind: 'cert', ref: rest[0], action: 'remove' };
      }
      return { kind: 'error', message: `/network cert: unknown action "${rest[1]}"` };
    }

    case 'move': {
      if (rest.length < 2) {
        return { kind: 'error', message: '/network move <name> <position>' };
      }
      if (rest.length > 2) {
        return {
          kind: 'error',
          message: '/network move: one name and one position (quote a name with spaces)',
        };
      }
      const position = Number(rest[1]);
      if (!Number.isInteger(position) || position < 1) {
        return { kind: 'error', message: `invalid position: ${rest[1]} (1-based)` };
      }
      return { kind: 'move', ref: rest[0], position };
    }

    default:
      return {
        kind: 'error',
        message: `unknown /network subcommand: ${sub} — try list, add, modify, remove, connect, disconnect, move`,
      };
  }
}
