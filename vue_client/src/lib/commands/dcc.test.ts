// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseDccCommand } from './dcc.js';

describe('parseDccCommand', () => {
  it('treats no args as list', () => {
    expect(parseDccCommand('')).toEqual({ kind: 'list' });
    expect(parseDccCommand('   ')).toEqual({ kind: 'list' });
  });

  it('parses explicit list (and ls alias)', () => {
    expect(parseDccCommand('list')).toEqual({ kind: 'list' });
    expect(parseDccCommand('ls')).toEqual({ kind: 'list' });
  });

  it('parses retry by id (#1085)', () => {
    expect(parseDccCommand('retry 7')).toEqual({ kind: 'retry', id: 7 });
    expect(parseDccCommand('retry')).toEqual({ kind: 'error', message: 'usage: /dcc retry <id>' });
  });

  it('parses files (#1133)', () => {
    expect(parseDccCommand('files')).toEqual({ kind: 'files' });
    expect(parseDccCommand('FILES')).toEqual({ kind: 'files' });
  });

  it('parses clear, for every finished transfer or one by id (#1133)', () => {
    expect(parseDccCommand('clear')).toEqual({ kind: 'clear', id: null });
    expect(parseDccCommand('CLEAR 7')).toEqual({ kind: 'clear', id: 7 });
    expect(parseDccCommand('clear x')).toEqual({
      kind: 'error',
      message: 'usage: /dcc clear [<id>]',
    });
  });

  // irssi's form, with the file optional (#1086).
  it('parses send: options first, then the nick, then the rest of the line as the file', () => {
    expect(parseDccCommand('send bob')).toEqual({
      kind: 'send',
      nick: 'bob',
      passive: false,
      secure: false,
      file: null,
    });
    expect(parseDccCommand('send -passive bob my holiday.mkv')).toEqual({
      kind: 'send',
      nick: 'bob',
      passive: true,
      secure: false,
      file: 'my holiday.mkv',
    });
    expect(parseDccCommand('SEND bob 12')).toMatchObject({ nick: 'bob', file: '12' });
  });

  // KVIrc's `/dcc send -s`, spelled out like -passive (#1157).
  it('parses -secure on send, alone or with -passive', () => {
    expect(parseDccCommand('send -secure bob 12')).toMatchObject({
      kind: 'send',
      nick: 'bob',
      passive: false,
      secure: true,
      file: '12',
    });
    expect(parseDccCommand('send -passive -Secure bob')).toMatchObject({
      passive: true,
      secure: true,
      file: null,
    });
  });

  it('refuses a send with no nick, an unknown option, or a channel', () => {
    expect(parseDccCommand('send')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('send -turbo bob x')).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('unknown option "-turbo"'),
    });
    for (const target of ['#room', '&local', '+modeless', '!12345safe', '=bob']) {
      expect(parseDccCommand(`send ${target} file.txt`)).toMatchObject({ kind: 'error' });
    }
  });

  it('parses accept/reject/cancel with an id', () => {
    expect(parseDccCommand('accept 7')).toEqual({ kind: 'accept', id: 7 });
    expect(parseDccCommand('reject 12')).toEqual({ kind: 'reject', id: 12 });
    expect(parseDccCommand('cancel 3')).toEqual({ kind: 'cancel', id: 3 });
    expect(parseDccCommand('download 4')).toEqual({ kind: 'download', id: 4 });
    expect(parseDccCommand('delete 5')).toEqual({ kind: 'delete', id: 5 });
  });

  it('accepts subcommand aliases', () => {
    expect(parseDccCommand('ok 1')).toEqual({ kind: 'accept', id: 1 });
    expect(parseDccCommand('yes 1')).toEqual({ kind: 'accept', id: 1 });
    expect(parseDccCommand('get 1')).toEqual({ kind: 'accept', id: 1 });
    expect(parseDccCommand('deny 1')).toEqual({ kind: 'reject', id: 1 });
    expect(parseDccCommand('no 1')).toEqual({ kind: 'reject', id: 1 });
    expect(parseDccCommand('abort 1')).toEqual({ kind: 'cancel', id: 1 });
    expect(parseDccCommand('stop 1')).toEqual({ kind: 'cancel', id: 1 });
    expect(parseDccCommand('save 1')).toEqual({ kind: 'download', id: 1 });
    expect(parseDccCommand('rm 1')).toEqual({ kind: 'delete', id: 1 });
  });

  it('is case-insensitive on the verb', () => {
    expect(parseDccCommand('ACCEPT 5')).toEqual({ kind: 'accept', id: 5 });
  });

  it('ignores trailing tokens after the id', () => {
    expect(parseDccCommand('accept 9 please')).toEqual({ kind: 'accept', id: 9 });
  });

  it('errors when an action is missing its id', () => {
    expect(parseDccCommand('accept')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('cancel')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('download')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('delete')).toMatchObject({ kind: 'error' });
  });

  it('errors on a non-numeric or non-positive id', () => {
    expect(parseDccCommand('accept abc')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('reject 0')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('cancel -2')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('accept 1.5')).toMatchObject({ kind: 'error' });
  });

  it('errors on an unknown subcommand', () => {
    expect(parseDccCommand('frobnicate 1').kind).toBe('error');
  });

  it('parses /dcc chat <nick>', () => {
    expect(parseDccCommand('chat alice')).toEqual({
      kind: 'chat',
      nick: 'alice',
      passive: false,
      secure: false,
    });
    expect(parseDccCommand('CHAT Bob')).toEqual({
      kind: 'chat',
      nick: 'Bob',
      passive: false,
      secure: false,
    });
    expect(parseDccCommand('chat')).toMatchObject({ kind: 'error' });
  });

  // Opt-in only: WeeChat and HexDroid mishandle a passive offer into a silent dial to port 0.
  it('parses the -passive flag, in either position', () => {
    expect(parseDccCommand('chat -passive alice')).toEqual({
      kind: 'chat',
      nick: 'alice',
      passive: true,
      secure: false,
    });
    expect(parseDccCommand('chat alice -passive')).toEqual({
      kind: 'chat',
      nick: 'alice',
      passive: true,
      secure: false,
    });
  });

  // KVIrc's `/dcc chat -s` (#1157).
  it('parses the -secure flag, alone or with -passive', () => {
    expect(parseDccCommand('chat -secure alice')).toEqual({
      kind: 'chat',
      nick: 'alice',
      passive: false,
      secure: true,
    });
    expect(parseDccCommand('chat -passive -secure alice')).toMatchObject({
      passive: true,
      secure: true,
    });
  });

  it('rejects an unknown option rather than reading it as a nick', () => {
    const r = parseDccCommand('chat -active alice');
    expect(r).toMatchObject({ kind: 'error' });
    expect((r as { message: string }).message).toMatch(/-active/);
  });

  it('no longer accepts the non-irssi /dcc close <nick> shorthand', () => {
    expect(parseDccCommand('close bob')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('close')).toMatchObject({ kind: 'error' });
  });

  it('catches /dcc chat close <nick> rather than offering a chat to "close"', () => {
    const r = parseDccCommand('chat close alice');
    expect(r).toMatchObject({ kind: 'error' });
    expect((r as { message: string }).message).toMatch(/\/dcc close chat <nick>/);
  });

  it('still offers a chat to a peer who is genuinely nicked "close"', () => {
    expect(parseDccCommand('chat close')).toEqual({
      kind: 'chat',
      nick: 'close',
      passive: false,
      secure: false,
    });
  });

  // irssi's DCC CLOSE <type> <nick>: the word after `close` is the type, not the nick.
  it("parses irssi's /dcc close <type> <nick>", () => {
    expect(parseDccCommand('close chat ami|shellter')).toEqual({
      kind: 'chatClose',
      nick: 'ami|shellter',
    });
    expect(parseDccCommand('close CHAT bob')).toEqual({ kind: 'chatClose', nick: 'bob' });
  });

  it('asks for a nick rather than closing a peer literally named "chat"', () => {
    expect(parseDccCommand('close chat')).toMatchObject({ kind: 'error' });
    // Someone genuinely nicked "chat" is still reachable, as in irssi.
    expect(parseDccCommand('close chat chat')).toEqual({ kind: 'chatClose', nick: 'chat' });
  });

  it("points irssi's file-transfer types at the id-based commands", () => {
    expect(parseDccCommand('close get bob')).toMatchObject({ kind: 'error' });
    const r = parseDccCommand('close send bob');
    expect(r).toMatchObject({ kind: 'error' });
    expect((r as { message: string }).message).toMatch(/\/dcc cancel <id>/);
  });

  it('rejects trailing junk instead of guessing', () => {
    expect(parseDccCommand('close chat bob extra')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('chat bob extra')).toMatchObject({ kind: 'error' });
  });

  // `=bob` is the buffer; the peer is `bob`.
  it('refuses a =-prefixed nick', () => {
    expect(parseDccCommand('chat =bob')).toMatchObject({ kind: 'error' });
    expect(parseDccCommand('close =bob')).toMatchObject({ kind: 'error' });
  });

  // `/dcc chat #room` would broadcast the offer to the whole channel (#973).
  it.each(['#room', '&local', '+nomodes', '!safe'])('refuses a channel: %s', (target) => {
    expect(parseDccCommand(`chat ${target}`)).toMatchObject({ kind: 'error' });
  });
});
