// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Sidebar buffers not tied to an IRC network. Their keys have no `::`, so the
// `${networkId}::${target}` parsers ignore them. `:system:` (#355) holds the
// server lifecycle log and command output that has no other buffer.

export const SYSTEM_KEY = ':system:';

export interface VirtualBufferConfig {
  key: string;
  label: string;
  // Quick switcher name column, beside `label`: `Lurker / [system]`.
  switcherLabel: string;
  hasNicklist: boolean;
  hasInput: boolean;
}

export const VIRTUAL_BUFFERS: Readonly<Record<string, VirtualBufferConfig>> = Object.freeze({
  [SYSTEM_KEY]: {
    key: SYSTEM_KEY,
    label: 'Lurker',
    switcherLabel: '[system]',
    hasNicklist: false,
    hasInput: true,
  },
});

export function isVirtualKey(key: string | null | undefined): boolean {
  return !!key && Object.prototype.hasOwnProperty.call(VIRTUAL_BUFFERS, key);
}

export function virtualConfig(key: string | null | undefined): VirtualBufferConfig | null {
  return key && isVirtualKey(key) ? VIRTUAL_BUFFERS[key] : null;
}
