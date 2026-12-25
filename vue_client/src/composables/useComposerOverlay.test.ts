// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi } from 'vitest';
import {
  setComposerOverlayHandlers,
  pickComposerFile,
  pickComposerCamera,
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
