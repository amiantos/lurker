// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, vi } from 'vitest';

beforeEach(() => vi.resetModules());

// `vue` is imported after the module reset so the refs come from the same
// reactivity instance the composable's `computed` tracks.
async function load(total = 0, unreadDisplay = 'full') {
  const { ref } = await import('vue');
  const totalRef = ref(total);
  const dmRef = ref(0);
  const displayRef = ref(unreadDisplay);
  vi.doMock('../stores/buffers.js', () => ({
    useBuffersStore: () => ({
      get totalHighlights() {
        return totalRef.value;
      },
      get channelHighlights() {
        return totalRef.value - dmRef.value;
      },
    }),
  }));
  vi.doMock('../stores/settings.js', () => ({
    useSettingsStore: () => ({
      effective: (key: string) =>
        key === 'look.buffer_list.unread_display' ? displayRef.value : undefined,
    }),
  }));
  const mod = await import('./useHighlightChip.js');
  return { ...mod, totalRef, displayRef, dmRef };
}

describe('useHighlightChip', () => {
  it('reports the store total verbatim, so the chip and the app-icon badge agree', async () => {
    const { useHighlightChip, totalRef } = await load(3);
    const chip = useHighlightChip();
    expect(chip.count.value).toBe(3);
    expect(chip.label.value).toBe('3');

    totalRef.value = 12;
    expect(chip.count.value).toBe(12);
    expect(chip.label.value).toBe('12');
  });

  it('hides at zero — nothing waiting means no chip', async () => {
    const { useHighlightChip, totalRef } = await load(0);
    const chip = useHighlightChip();
    expect(chip.show.value).toBe(false);

    totalRef.value = 1;
    expect(chip.show.value).toBe(true);
  });

  it('titles the Activity button with the count, and plainly without one (#1529)', async () => {
    const { useHighlightChip, totalRef, displayRef, dmRef } = await load(0);
    const chip = useHighlightChip();
    expect(chip.activityTitle.value).toBe('Activity');
    // Unread DMs alone: the chip counts them, the bell's feed has no row.
    totalRef.value = 2;
    dmRef.value = 2;
    expect(chip.show.value).toBe(true);
    expect(chip.waiting.value).toBe(false);
    expect(chip.activityTitle.value).toBe('Activity');
    dmRef.value = 0;
    totalRef.value = 1;
    expect(chip.activityTitle.value).toBe('Activity — 1 highlight');
    totalRef.value = 3;
    expect(chip.activityTitle.value).toBe('Activity — 3 highlights');
    // `off` hides the chip but not the bell's count.
    displayRef.value = 'off';
    expect(chip.show.value).toBe(false);
    expect(chip.waiting.value).toBe(true);
    expect(chip.activityTitle.value).toBe('Activity — 3 highlights');
  });

  it('shows in every unread_display mode except off', async () => {
    const { useHighlightChip, displayRef } = await load(4);
    const chip = useHighlightChip();
    for (const mode of ['full', 'highlights', 'badge']) {
      displayRef.value = mode;
      expect(chip.show.value).toBe(true);
    }
    // "off" leaves row color/weight as the only cue.
    displayRef.value = 'off';
    expect(chip.show.value).toBe(false);
  });

  it('stays hidden at zero even when unread_display would allow it', async () => {
    const { useHighlightChip, displayRef } = await load(0);
    const chip = useHighlightChip();
    displayRef.value = 'highlights';
    expect(chip.show.value).toBe(false);
  });

  it('shortens a four-figure total so the chip cannot stretch its host control', async () => {
    const { useHighlightChip } = await load(1500);
    const chip = useHighlightChip();
    expect(chip.label.value).toBe('1.5k');
    expect(chip.show.value).toBe(true);
  });
});
