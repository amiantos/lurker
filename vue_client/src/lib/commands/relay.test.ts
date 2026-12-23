// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseRelayCommand } from './relay.js';

describe('parseRelayCommand', () => {
  it('treats no args as list', () => {
    expect(parseRelayCommand('')).toEqual({ kind: 'list' });
    expect(parseRelayCommand('   ')).toEqual({ kind: 'list' });
  });

  it('parses explicit list (and ls alias)', () => {
    expect(parseRelayCommand('list')).toEqual({ kind: 'list' });
    expect(parseRelayCommand('ls')).toEqual({ kind: 'list' });
  });

  it('parses add with no custom pattern', () => {
    expect(parseRelayCommand('add relaybot')).toEqual({
      kind: 'add',
      nick: 'relaybot',
      pattern: '',
      source: '',
    });
  });

  it('parses add with a custom template, preserving internal spaces', () => {
    expect(parseRelayCommand('add bridge <{nick}> {message}')).toEqual({
      kind: 'add',
      nick: 'bridge',
      pattern: '<{nick}> {message}',
      source: '',
    });
  });

  it('strips one pair of surrounding quotes from the pattern', () => {
    expect(parseRelayCommand('add bridge "[{source}] <{nick}> {message}"')).toEqual({
      kind: 'add',
      nick: 'bridge',
      pattern: '[{source}] <{nick}> {message}',
      source: '',
    });
  });

  // #1620: a fixed source label, for a bot whose format names no platform.
  describe('-source', () => {
    const webbot = { kind: 'add', nick: 'webbot', source: 'WEB' };

    it('reads a label after the nick, with or without a pattern', () => {
      expect(parseRelayCommand('add webbot -source WEB')).toEqual({ ...webbot, pattern: '' });
      expect(parseRelayCommand('add webbot -source WEB [{nick}]: {message}')).toEqual({
        ...webbot,
        pattern: '[{nick}]: {message}',
      });
    });

    it('reads it ahead of the nick, and spelled --source', () => {
      expect(parseRelayCommand('add -source WEB webbot <{nick}> {message}')).toEqual({
        ...webbot,
        pattern: '<{nick}> {message}',
      });
      expect(parseRelayCommand('add webbot --source WEB')).toEqual({ ...webbot, pattern: '' });
    });

    it('keeps the label as typed, and takes a quoted one with spaces', () => {
      expect(parseRelayCommand('add webbot -source web')).toMatchObject({ source: 'web' });
      expect(parseRelayCommand('add webbot -source "Web Chat" <{nick}> {message}')).toEqual({
        kind: 'add',
        nick: 'webbot',
        source: 'Web Chat',
        pattern: '<{nick}> {message}',
      });
    });

    it('still unquotes a quoted pattern after it', () => {
      expect(parseRelayCommand('add webbot -source WEB "[{nick}]: {message}"')).toEqual({
        ...webbot,
        pattern: '[{nick}]: {message}',
      });
    });

    it('leaves the word alone inside a pattern', () => {
      expect(parseRelayCommand('add webbot <{nick}> -source {message}')).toEqual({
        kind: 'add',
        nick: 'webbot',
        source: '',
        pattern: '<{nick}> -source {message}',
      });
    });

    it('errors with no label', () => {
      expect(parseRelayCommand('add webbot -source')).toMatchObject({ kind: 'error' });
      expect(parseRelayCommand('add -source')).toMatchObject({ kind: 'error' });
      expect(parseRelayCommand('add -source WEB')).toMatchObject({ kind: 'error' });
    });

    // A forgotten label must not swallow the pattern's first word.
    it('errors when the label is a piece of the pattern', () => {
      for (const line of [
        'add webbot -source <{nick}> {message}',
        'add -source {nick}: {message}',
        'add webbot -source "Web Chat <{nick}> {message}',
      ]) {
        expect(parseRelayCommand(line)).toMatchObject({ kind: 'error' });
      }
    });

    it('errors on a label longer than the server stores', () => {
      expect(parseRelayCommand(`add webbot -source ${'x'.repeat(64)}`)).toMatchObject({
        kind: 'add',
      });
      expect(parseRelayCommand(`add webbot -source ${'x'.repeat(65)}`)).toMatchObject({
        kind: 'error',
      });
      // Counted as the server cuts it: an emoji is two.
      expect(parseRelayCommand(`add webbot -source ${'😀'.repeat(32)}`)).toMatchObject({
        kind: 'add',
      });
      expect(parseRelayCommand(`add webbot -source ${'😀'.repeat(33)}`)).toMatchObject({
        kind: 'error',
      });
    });

    // A template that really does open with the word is quoted.
    it('takes a quoted pattern that opens with -source as the pattern', () => {
      expect(parseRelayCommand('add webbot "-source <{nick}> {message}"')).toEqual({
        kind: 'add',
        nick: 'webbot',
        source: '',
        pattern: '-source <{nick}> {message}',
      });
    });

    it('errors when the nick is missing or the option misspelt', () => {
      for (const line of [
        'add -source WEB <{nick}> {message}',
        'add --source=WEB bot',
        'add <{nick}> {message}',
      ]) {
        expect(parseRelayCommand(line)).toMatchObject({ kind: 'error' });
      }
    });

    // A chained hop is named by the bot's text, which can open with a dash.
    it('still takes a name that opens with a dash', () => {
      expect(parseRelayCommand('add -Bridge- <{nick}> {message}')).toEqual({
        kind: 'add',
        nick: '-Bridge-',
        pattern: '<{nick}> {message}',
        source: '',
      });
    });
  });

  it('accepts mark/set as aliases for add', () => {
    expect(parseRelayCommand('mark b')).toEqual({
      kind: 'add',
      nick: 'b',
      pattern: '',
      source: '',
    });
    expect(parseRelayCommand('set b')).toEqual({ kind: 'add', nick: 'b', pattern: '', source: '' });
  });

  it('opts a bot into continuations with a byte threshold, or turns them off', () => {
    const cmd = { kind: 'continue', nick: 'bridge' };
    expect(parseRelayCommand('continue bridge')).toEqual({ ...cmd, bytes: 320 });
    expect(parseRelayCommand('continue bridge 240')).toEqual({ ...cmd, bytes: 240 });
    expect(parseRelayCommand('continue bridge off')).toEqual({ ...cmd, bytes: 0 });
    for (const bad of ['', 'bridge -1', 'bridge 1.5', 'bridge 200 extra']) {
      expect(parseRelayCommand(`continue ${bad}`).kind).toBe('error');
    }
  });

  it('parses remove and its aliases', () => {
    for (const verb of ['remove', 'rm', 'del', 'delete', 'unmark']) {
      expect(parseRelayCommand(`${verb} relaybot`)).toEqual({ kind: 'remove', nick: 'relaybot' });
    }
  });

  it('errors on add/remove without a nick', () => {
    expect(parseRelayCommand('add')).toMatchObject({ kind: 'error' });
    expect(parseRelayCommand('remove')).toMatchObject({ kind: 'error' });
  });

  it('errors on a pattern the matcher would refuse', () => {
    expect(parseRelayCommand('add bot hello there')).toMatchObject({ kind: 'error' });
    expect(parseRelayCommand('add bot <{nick}> says')).toMatchObject({ kind: 'error' });
    expect(parseRelayCommand('add bot {source}{source} <{nick}> {message}')).toMatchObject({
      kind: 'error',
    });
    expect(parseRelayCommand('add bot [ {source} ] ({nick}): {message}')).toMatchObject({
      kind: 'add',
      pattern: '[ {source} ] ({nick}): {message}',
    });
    expect(parseRelayCommand('add bot')).toMatchObject({ kind: 'add', pattern: '' });
  });

  it('errors on an unknown subcommand', () => {
    const out = parseRelayCommand('frobnicate bot');
    expect(out.kind).toBe('error');
  });
});
