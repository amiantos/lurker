// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Shared state for the composer's popovers, which render in StatusBar but are
// driven by MessageInput.

import { reactive, readonly, type DeepReadonly } from 'vue';
import type { QuoteSource } from '../utils/replyText.js';
import type { EmojiMatch } from '../utils/emojiData.js';

export interface NickStripItem {
  nick: string;
  color: string | null;
}

export interface ComposerOverlayState {
  nickOpen: boolean;
  nickItems: NickStripItem[];
  nickActiveIndex: number;
  emojiOpen: boolean;
  emojiItems: EmojiMatch[];
  emojiActiveIndex: number;
  colorPickerOpen: boolean;
  uploadMenuOpen: boolean;
  emojiPanelOpen: boolean;
  // What the panel's search field starts with: `/emoji cat` opens it on `cat`.
  emojiPanelQuery: string;
  // Counts openings, to key the panel on: /emoji run while it is open starts
  // it afresh.
  emojiPanelOpens: number;
}

const state = reactive<ComposerOverlayState>({
  nickOpen: false,
  nickItems: [],
  nickActiveIndex: 0,
  emojiOpen: false,
  emojiItems: [],
  emojiActiveIndex: 0,
  colorPickerOpen: false,
  uploadMenuOpen: false,
  emojiPanelOpen: false,
  emojiPanelQuery: '',
  emojiPanelOpens: 0,
});

type NickSelectHandler = (nick: string) => void;
type EmojiSelectHandler = (item: EmojiMatch) => void;
type ColorApplyHandler = (fg: string | null, bg: string | null) => void;
export type FormatStyle = 'bold' | 'italic' | 'underline' | 'strike' | 'monospace' | 'reverse';
type StyleApplyHandler = (style: FormatStyle) => void;
type VoidHandler = () => void;
type EmojiInsertHandler = (emoji: string) => void;

// Registered by MessageInput on mount; a pick before that is dropped.
let onNickSelect: NickSelectHandler = () => {};
let onEmojiSelect: EmojiSelectHandler = () => {};
let onColorApply: ColorApplyHandler = () => {};
let onStyleApply: StyleApplyHandler = () => {};
let onColorReset: VoidHandler = () => {};
let onColorClose: VoidHandler = () => {};
let onEmojiInsert: EmojiInsertHandler = () => {};
let onEmojiDismiss: VoidHandler = () => {};
let onPickFile: VoidHandler = () => {};
// Separate from onPickFile: `capture` has to be baked into its own hidden
// <input>; toggling it on a shared one would race the tap.
let onPickCamera: VoidHandler = () => {};
// Prepends `nick: ` to the whole draft instead of splicing at a token span.
let onAddress: NickSelectHandler = () => {};
// Focuses the draft unchanged: Reply on the user's own line (#997) has nobody to address.
let onFocus: VoidHandler = () => {};
// Cancelling a reply (#993) also removes the `nick: ` it put in the draft.
let onCancelReply: VoidHandler = () => {};
type QuoteHandler = (source: QuoteSource) => void;
let onQuote: QuoteHandler = () => {};

export interface ComposerOverlayHandlers {
  onNickSelect?: NickSelectHandler;
  onEmojiSelect?: EmojiSelectHandler;
  onColorApply?: ColorApplyHandler;
  onStyleApply?: StyleApplyHandler;
  onColorReset?: VoidHandler;
  onColorClose?: VoidHandler;
  onEmojiInsert?: EmojiInsertHandler;
  onEmojiDismiss?: VoidHandler;
  onPickFile?: VoidHandler;
  onPickCamera?: VoidHandler;
  onAddress?: NickSelectHandler;
  onFocus?: VoidHandler;
  onCancelReply?: VoidHandler;
  onQuote?: QuoteHandler;
}

export function setComposerOverlayHandlers(h: ComposerOverlayHandlers): void {
  if (h.onNickSelect) onNickSelect = h.onNickSelect;
  if (h.onEmojiSelect) onEmojiSelect = h.onEmojiSelect;
  if (h.onColorApply) onColorApply = h.onColorApply;
  if (h.onStyleApply) onStyleApply = h.onStyleApply;
  if (h.onColorReset) onColorReset = h.onColorReset;
  if (h.onColorClose) onColorClose = h.onColorClose;
  if (h.onEmojiInsert) onEmojiInsert = h.onEmojiInsert;
  if (h.onEmojiDismiss) onEmojiDismiss = h.onEmojiDismiss;
  if (h.onPickFile) onPickFile = h.onPickFile;
  if (h.onPickCamera) onPickCamera = h.onPickCamera;
  if (h.onAddress) onAddress = h.onAddress;
  if (h.onFocus) onFocus = h.onFocus;
  if (h.onCancelReply) onCancelReply = h.onCancelReply;
  if (h.onQuote) onQuote = h.onQuote;
}

export function setNickStrip(open: boolean, items: NickStripItem[] = []): void {
  state.nickOpen = open;
  state.nickItems = items;
  state.nickActiveIndex = 0;
}

export function setEmojiStrip(open: boolean, items: EmojiMatch[] = []): void {
  state.emojiOpen = open;
  state.emojiItems = items;
  state.emojiActiveIndex = 0;
}

// The emoji panel shares the corner the next two anchor to, so opening any one
// of the three closes it, or it closes them.
export function setColorPickerOpen(open: boolean): void {
  if (open) setEmojiPanelOpen(false);
  state.colorPickerOpen = open;
}

export function setUploadMenuOpen(open: boolean): void {
  if (open) setEmojiPanelOpen(false);
  state.uploadMenuOpen = open;
}

export function setEmojiPanelOpen(open: boolean, query = ''): void {
  if (open) {
    state.colorPickerOpen = false;
    state.uploadMenuOpen = false;
    state.emojiPanelOpens++;
  }
  state.emojiPanelOpen = open;
  state.emojiPanelQuery = open ? query : '';
}

export function moveEmojiActive(delta: number): void {
  const n = state.emojiItems.length;
  if (n === 0) return;
  state.emojiActiveIndex = (state.emojiActiveIndex + delta + n) % n;
}

export function setEmojiActive(index: number): void {
  if (index >= 0 && index < state.emojiItems.length) state.emojiActiveIndex = index;
}

export function confirmEmojiActive(): void {
  const item = state.emojiItems[state.emojiActiveIndex];
  if (item !== undefined) onEmojiSelect(item);
}

export function hasEmojiCandidates(): boolean {
  return state.emojiItems.length > 0;
}

export function moveNickActive(delta: number): void {
  const n = state.nickItems.length;
  if (n === 0) return;
  state.nickActiveIndex = (state.nickActiveIndex + delta + n) % n;
}

export function setNickActive(index: number): void {
  if (index >= 0 && index < state.nickItems.length) state.nickActiveIndex = index;
}

export function confirmNickActive(): void {
  const item = state.nickItems[state.nickActiveIndex];
  if (item !== undefined) onNickSelect(item.nick);
}

export function hasNickCandidates(): boolean {
  return state.nickItems.length > 0;
}

export function selectNick(nick: string): void {
  onNickSelect(nick);
}
export function addressNick(nick: string): void {
  onAddress(nick);
}
export function focusComposer(): void {
  onFocus();
}
export function cancelComposerReply(): void {
  onCancelReply();
}
export function quoteInComposer(source: QuoteSource): void {
  onQuote(source);
}
export function selectEmoji(item: EmojiMatch): void {
  onEmojiSelect(item);
}
export function applyColor(fg: string | null, bg: string | null): void {
  onColorApply(fg, bg);
}
export function applyStyle(style: FormatStyle): void {
  onStyleApply(style);
}
export function resetColor(): void {
  onColorReset();
}
export function closeColorPicker(): void {
  onColorClose();
}
export function insertEmoji(emoji: string): void {
  onEmojiInsert(emoji);
}
// Closes the emoji panel and hands the focus back to the draft.
export function dismissEmojiPanel(): void {
  onEmojiDismiss();
}
export function pickComposerFile(): void {
  onPickFile();
}
export function pickComposerCamera(): void {
  onPickCamera();
}

export function useComposerOverlay(): DeepReadonly<ComposerOverlayState> {
  return readonly(state);
}
