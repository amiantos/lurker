// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { createSchemedUrlRegex, createUrlRegex, isBareHost } from './urlPattern.js';

function urls(text: string): string[] {
  return text.match(createUrlRegex()) ?? [];
}

describe('createUrlRegex', () => {
  it('matches http(s) and ftp(s) URLs', () => {
    expect(urls('see https://example.com/path here')).toEqual(['https://example.com/path']);
    expect(urls('grab ftp://files.example.org/x and ftps://s.example.org')).toEqual([
      'ftp://files.example.org/x',
      'ftps://s.example.org',
    ]);
  });

  it('matches bare www. hosts and mailto: links', () => {
    expect(urls('visit www.example.com today')).toEqual(['www.example.com']);
    expect(urls('write mailto:hi@example.com now')).toEqual(['mailto:hi@example.com']);
  });

  it('matches bare email addresses with a real TLD', () => {
    expect(urls('mail bob@example.com please')).toEqual(['bob@example.com']);
  });

  it('does not match IRC-style host masks with no TLD', () => {
    expect(urls('kicked nick@server for spam')).toEqual([]);
  });

  it('stops a URL at whitespace and angle brackets', () => {
    expect(urls('a https://example.com b')).toEqual(['https://example.com']);
    expect(urls('<https://example.com>')).toEqual(['https://example.com']);
  });

  it('finds multiple URLs in one string', () => {
    expect(urls('https://a.example and https://b.example')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });

  it('is case-insensitive on the scheme', () => {
    expect(urls('HTTPS://Example.com')).toEqual(['HTTPS://Example.com']);
  });

  // Bare hosts (#1767).
  it('matches a bare host on a common ending', () => {
    expect(urls('go to github.com now')).toEqual(['github.com']);
    expect(urls('lurker.chat, heise.de. and (example.org)')).toEqual([
      'lurker.chat',
      'heise.de',
      'example.org',
    ]);
    expect(urls('bbc.co.uk Example.COM x.com')).toEqual(['bbc.co.uk', 'Example.COM', 'x.com']);
    expect(urls('see example.com#install or lurker.chat?ref=x')).toEqual([
      'example.com#install',
      'lurker.chat?ref=x',
    ]);
  });

  it('matches a bare host with a path on any listed ending', () => {
    expect(urls('see example.com/path?x=1 here')).toEqual(['example.com/path?x=1']);
    expect(urls('docs.rs/tokio youtu.be/abc example.com:8080/x')).toEqual([
      'docs.rs/tokio',
      'youtu.be/abc',
      'example.com:8080/x',
    ]);
    expect(urls('example.com/@alice')).toEqual(['example.com/@alice']);
  });

  it('leaves words with a dot in them alone', () => {
    for (const text of [
      'main.rs and node.js',
      'README.md build.sh file.txt archive.zip',
      'ok.so I went',
      'this.is fine, wait.it works',
      'console.log user.name window.location',
      'v2.10.0 1.2.3.4 e.g.this a.b',
      'foo.bar/baz localhost:3000',
      // More file names, and a chat word after a missed space.
      'configure.ac main.tf Foo.pm model.pt AppDelegate.mm rules.mk top.sv',
      'git config user.email this.store',
      'sorry.im late, ok.hm, nice.gg',
      // Two files and a slash.
      'check main.rs/lib.rs client.py/server.py README.md/CONTRIBUTING.md',
      // A server address is not a web address.
      'Connecting to irc.libera.chat:6697 (TLS)',
      'is it main.rs? or wait.it?',
    ]) {
      expect({ text, urls: urls(text) }).toEqual({ text, urls: [] });
    }
  });

  it('does not start a bare host inside a longer token', () => {
    for (const text of [
      'src/main.rs lib/example.com',
      '#lurker.chat',
      'irc://irc.libera.chat',
      'example.com.zzz',
      '~example.com',
      // Letters past ASCII are part of the word.
      'münchen.de straße.de foo.bär.de 日本example.com example.comé',
    ]) {
      expect({ text, urls: urls(text) }).toEqual({ text, urls: [] });
    }
    // An address is still an address, not a host.
    expect(urls('bob@example.com first.de@example.com')).toEqual([
      'bob@example.com',
      'first.de@example.com',
    ]);
  });

  it('has a version without bare hosts, for highlight and ignore matching', () => {
    const schemed = (text: string) => text.match(createSchemedUrlRegex()) ?? [];
    expect(
      schemed('lurker.chat discord.gg/abc https://a.example www.b.example c@d.example'),
    ).toEqual(['https://a.example', 'www.b.example', 'c@d.example']);
  });

  it('tells a bare host from every other match', () => {
    expect(isBareHost('example.com')).toBe(true);
    expect(isBareHost('example.com/@alice')).toBe(true);
    expect(isBareHost('example.com:8080/x')).toBe(true);
    expect(isBareHost('example.com?to=a@b.com')).toBe(true);
    expect(isBareHost('https://example.com')).toBe(false);
    expect(isBareHost('www.example.com')).toBe(false);
    expect(isBareHost('mailto:hi@example.com')).toBe(false);
    expect(isBareHost('bob@example.com')).toBe(false);
  });

  it('returns a fresh, non-shared regex each call', () => {
    const a = createUrlRegex();
    const b = createUrlRegex();
    expect(a).not.toBe(b);
    a.exec('https://example.com');
    expect(a.lastIndex).toBeGreaterThan(0);
    expect(b.lastIndex).toBe(0);
  });
});
