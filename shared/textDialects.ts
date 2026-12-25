// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * Signature-less UTF-8 types that keep their own extension instead of `.txt` (#788).
 * The served extension can only be one from this table, whatever the caller claims,
 * so every entry must be inert when served from an uploads domain.
 */
export interface TextDialect {
  mime: string;
  ext: string;
}

export const PLAIN_TEXT: TextDialect = { mime: 'text/plain', ext: 'txt' };
const MARKDOWN: TextDialect = { mime: 'text/markdown', ext: 'md' };
const JSON_TEXT: TextDialect = { mime: 'application/json', ext: 'json' };

export const TEXT_DIALECT_BY_MIME = new Map<string, TextDialect>([
  ['text/plain', PLAIN_TEXT],
  ['text/markdown', MARKDOWN],
  ['application/json', JSON_TEXT],
]);

/** Windows registers no mime for `.md`, so the browser's mime alone is not enough. */
const TEXT_DIALECT_BY_EXT = new Map<string, TextDialect>([
  ['txt', PLAIN_TEXT],
  ['md', MARKDOWN],
  ['markdown', MARKDOWN],
  ['json', JSON_TEXT],
]);

export function dialectFromFilename(filename: string): TextDialect | undefined {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return undefined;
  return TEXT_DIALECT_BY_EXT.get(filename.slice(dot + 1).toLowerCase());
}

/** A client-side hint only: the server re-derives the type from the bytes. */
export function hasTextDialectExtension(filename: string): boolean {
  return dialectFromFilename(filename) !== undefined;
}
