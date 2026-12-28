// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  setComposerOverlayHandlers,
  pickComposerFile,
  pickComposerCamera,
  setColorPickerOpen,
  setEmojiPanelOpen,
  setUploadMenuOpen,
  useComposerOverlay,
} from './useComposerOverlay.js';

// The registry is a module-level singleton with no-op defaults.
describe('useComposerOverlay — attach dispatchers', () => {
  it('routes file and camera picks to separate handlers', () => {
    const onPickFile = vi.fn<() => void>();
    const onPickCamera = vi.fn<() => void>();
    setComposerOverlayHandlers({ onPickFile, onPickCamera });

    pickComposerFile();
    expect(onPickFile).toHaveBeenCalledTimes(1);
    expect(onPickCamera).not.toHaveBeenCalled();

    // Separate handlers, not one with a flag: the browser reads `capture` when
    // the picker opens, so toggling it per tap would race the click.
    pickComposerCamera();
    expect(onPickCamera).toHaveBeenCalledTimes(1);
    expect(onPickFile).toHaveBeenCalledTimes(1);
  });

  it('drops a pick that arrives before a composer has registered', () => {
    expect(() => pickComposerFile()).not.toThrow();
    expect(() => pickComposerCamera()).not.toThrow();
  });
});

describe('the composer corner panels', () => {
  const overlay = useComposerOverlay();
  beforeEach(() => {
    setColorPickerOpen(false);
    setUploadMenuOpen(false);
    setEmojiPanelOpen(false);
  });

  it('opens the emoji panel on a search and forgets it on close (#1751)', () => {
    setEmojiPanelOpen(true, 'cat');
    expect(overlay.emojiPanelOpen).toBe(true);
    expect(overlay.emojiPanelQuery).toBe('cat');
    setEmojiPanelOpen(false);
    expect(overlay.emojiPanelQuery).toBe('');
  });

  it('counts each opening, so the same search asked for twice starts afresh', () => {
    setEmojiPanelOpen(true, 'cat');
    const first = overlay.emojiPanelOpens;
    setEmojiPanelOpen(false);
    setEmojiPanelOpen(true, 'cat');
    expect(overlay.emojiPanelOpens).toBe(first + 1);
  });

  it('never shows two at once: they share a corner', () => {
    setColorPickerOpen(true);
    setEmojiPanelOpen(true);
    expect(overlay.colorPickerOpen).toBe(false);
    setUploadMenuOpen(true);
    expect(overlay.emojiPanelOpen).toBe(false);
    setEmojiPanelOpen(true);
    expect(overlay.uploadMenuOpen).toBe(false);
    setColorPickerOpen(true);
    expect(overlay.emojiPanelOpen).toBe(false);
  });
});
