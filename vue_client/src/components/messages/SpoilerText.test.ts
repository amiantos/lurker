// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// An fg==bg run is not reliably a spoiler (ASCII art fills solid blocks the same
// way), so the box keeps the sender's colour. The revealed text never takes it:
// black or white is unreadable against a faint tint of itself.

import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import SpoilerText from './SpoilerText.vue';
import type { RenderSegment } from '../../utils/nickColor.js';

function mountSpoiler(seg: RenderSegment) {
  const wrapper = mount(SpoilerText, { props: { seg } });
  const root = wrapper.find('.spoiler');
  const body = wrapper.find('.spoiler-body');
  return { wrapper, root, body };
}

describe('SpoilerText box colour', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('paints the 01,01 box black rather than substituting the neutral gray', () => {
    const { root } = mountSpoiler({ text: 'secret', spoiler: true, fg: 1 });
    expect(root.attributes('style') || '').toMatch(/background:\s*#000000/);
  });

  // White stays white even though the box is 1.1:1 on the light canvas.
  it('paints the 00,00 box white', () => {
    const { root } = mountSpoiler({ text: 'secret', spoiler: true, fg: 0 });
    expect(root.attributes('style') || '').toMatch(/background:\s*#ffffff/);
  });

  // trigger() resolves on nextTick: without the await the style assertion runs
  // against the unrevealed markup and passes vacuously. It checks for no inline
  // colour at all, since pinning one value goes dead when the palette changes.
  it.each([
    ['black', 1],
    ['white', 0],
    ['red', 4],
  ])('leaves revealed text its normal colour (%s spoiler)', async (_name, fg) => {
    const { root, body } = mountSpoiler({ text: 'secret', spoiler: true, fg });
    await root.trigger('click');
    expect(root.classes()).toContain('revealed');
    expect(body.attributes('style') || '').not.toMatch(/(^|[^-])color:/);
  });

  it('still honours a deliberately chosen colour', () => {
    const { root } = mountSpoiler({ text: 'hidden', spoiler: true, fg: 4 });
    expect(root.attributes('style') || '').toMatch(/background/);
  });

  it('falls back to the neutral box when the segment carries no colour', () => {
    const { root } = mountSpoiler({ text: 'old', spoiler: true });
    expect(root.attributes('style') || '').not.toMatch(/background/);
  });

  it('hides the body from screen readers until revealed', async () => {
    const { root, body } = mountSpoiler({ text: 'secret', spoiler: true, fg: 1 });
    expect(body.attributes('aria-hidden')).toBe('true');
    await root.trigger('click');
    expect(body.attributes('aria-hidden')).toBeUndefined();
  });
});
