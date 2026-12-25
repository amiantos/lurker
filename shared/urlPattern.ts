// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Shared so the client's auto-linking and the server's highlight matching agree on
// what a URL is. The email branch requires a 2+ letter TLD so IRC host masks like
// `nick@server` do not match.
export const URL_PATTERN_SOURCE =
  '(?:(?:https?|ftps?):\\/\\/|mailto:|www\\.)[^\\s<>`]+' +
  '|\\b[A-Za-z0-9][A-Za-z0-9._%+-]*@[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z]{2,}\\b';

// The `g` flag makes a RegExp stateful via lastIndex, so each call gets a fresh one.
export function createUrlRegex(): RegExp {
  return new RegExp(URL_PATTERN_SOURCE, 'gi');
}
