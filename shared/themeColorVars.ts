// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Maps each colour setting to the CSS custom property it controls. The client
// (useTheme) rewrites each on :root whenever the settings store changes, so
// the whole UI re-themes at once. Shared because a theme file's colours are
// checked against it: a var() in a file may name one of THESE properties and
// no other (shared/themeFile.ts).
export const COLOR_VARS: Record<string, string> = {
  'look.color.bg': '--bg',
  'look.color.bg_soft': '--bg-soft',
  'look.color.fg': '--fg',
  'look.color.fg_muted': '--fg-muted',
  'look.color.accent': '--accent',
  'look.color.link': '--link',
  'look.color.good': '--good',
  'look.color.warn': '--warn',
  'look.color.bad': '--bad',
  'look.color.border': '--border',
  'look.color.header.bg': '--header-bg',
  'look.color.header.fg': '--header-fg',
  'look.color.composer.bg': '--composer-bg',
  'look.color.composer.fg': '--composer-fg',
  'look.color.scrollbar': '--scrollbar',
  'look.color.embed_bg': '--embed-bg',
  'look.color.popup_bg': '--popup-bg',
  // Both empty by default; see the custom-selection class below.
  'look.color.selection_bg': '--selection-bg',
  'look.color.selection_fg': '--selection-fg',
  'look.color.message.alt_bg': '--alt-bg',
  'look.color.message.alt_fg': '--alt-fg',
  // Empty by default, and setProperty('') removes the variable, so the rule
  // that reads it falls back to the row's own colour.
  'look.color.message.self_fg': '--self-fg',
  // Empty by default too: the rule's fallback is the built-in tint.
  'look.color.message.highlight_bg': '--highlight-bg',
  'look.color.message.time': '--time-fg',
  'look.color.message.highlight_fg': '--highlight-fg',
  'look.color.message.unread_marker': '--unread-marker',
  'look.color.message.date_marker': '--date-marker',
  // Event lines: all empty by default, each rule falling back to the
  // built-in colours (MessageList, "event lines").
  'look.color.event.join': '--event-join',
  'look.color.event.part': '--event-part',
  'look.color.event.kick': '--event-kick',
  'look.color.event.nick': '--event-nick',
  'look.color.event.mode': '--event-mode',
  'look.color.event.topic': '--event-topic',
  'look.color.event.other': '--event-other',
  'look.color.event.action': '--event-action',
  'look.color.event.notice': '--event-notice',
  'look.color.event.error': '--event-error',
  'look.color.event.system': '--event-system',
  'look.color.buffer.unread': '--buffer-unread',
  'look.color.buffer.highlight': '--buffer-highlight',
  'look.color.buffer.header': '--buffer-header',
  'look.color.buffer.name': '--buffer-name',
  'look.color.buffer.muted': '--buffer-muted',
  'look.color.buffer.offline': '--buffer-offline',
  'look.color.buffer.bg': '--buffer-bg',
  'look.color.buffer.selected_bg': '--buffer-selected-bg',
  'look.color.buffer.accent': '--buffer-accent',
  'look.color.buffer.border': '--buffer-border',
  'look.color.buffer.connected': '--buffer-connected',
  'look.color.buffer.connecting': '--buffer-connecting',
  'look.color.buffer.disconnected': '--buffer-disconnected',
  'look.color.member.owner': '--member-owner',
  'look.color.member.admin': '--member-admin',
  'look.color.member.op': '--member-op',
  'look.color.member.halfop': '--member-halfop',
  'look.color.member.voice': '--member-voice',
  'look.color.member.bg': '--member-bg',
  'look.color.member.away': '--member-away',
};

/** The custom properties a theme's colours live in. */
export const COLOR_VAR_NAMES: ReadonlySet<string> = new Set(Object.values(COLOR_VARS));
