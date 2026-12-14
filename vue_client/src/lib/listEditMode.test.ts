// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from 'vitest';
import { isTouchPress } from './listEditMode.js';

const press = (type: string, pointerType?: string) => ({ type, pointerType }) as unknown as Event;

describe('isTouchPress', () => {
  it('knows a finger by its pointer type, where the browser has pointer events', () => {
    expect(isTouchPress(press('pointerdown', 'touch'))).toBe(true);
    expect(isTouchPress(press('pointerdown', 'mouse'))).toBe(false);
    expect(isTouchPress(press('pointerdown', 'pen'))).toBe(false);
  });

  it('and by the event itself where Sortable falls back to touch events (Safari)', () => {
    expect(isTouchPress(press('touchstart'))).toBe(true);
    expect(isTouchPress(press('mousedown'))).toBe(false);
  });
});
