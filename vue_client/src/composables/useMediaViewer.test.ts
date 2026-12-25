// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach } from 'vitest';
import { ownDecodeUrl, useMediaViewer } from './useMediaViewer.js';

const item = (n: number) => ({ url: `https://x.test/${n}.webp`, filename: `${n}.png` });
const items = (...ns: number[]) => ns.map(item);

// Module-level singleton: each test starts from a closed viewer.
beforeEach(() => useMediaViewer().close());

describe('ownDecodeUrl — the viewer never shares the inline image’s decode', () => {
  // Safari 27 lays a second <img> on an already-drawn URL out at the small decode's size
  // (lurker#1163). A different URL is a different resource.
  it('gives a minted src a query of its own', () => {
    expect(ownDecodeUrl('/api/link-preview/media/tok.sig')).toBe(
      '/api/link-preview/media/tok.sig?view=full',
    );
    expect(ownDecodeUrl('https://cdn.example.test/previews/abc')).toBe(
      'https://cdn.example.test/previews/abc?view=full',
    );
  });
});

describe('useMediaViewer — a single file is a gallery of one', () => {
  it('opens one image with no navigation', () => {
    const m = useMediaViewer();
    m.open('https://x.test/solo.webp');

    expect(m.isOpen.value).toBe(true);
    expect(m.url.value).toBe('https://x.test/solo.webp');
    expect(m.count.value).toBe(1);
    expect(m.hasPrev.value).toBe(false);
    expect(m.hasNext.value).toBe(false);
  });

  it('next/prev are inert on a gallery of one', () => {
    const m = useMediaViewer();
    m.open('https://x.test/solo.webp');
    m.next();
    m.prev();
    expect(m.url.value).toBe('https://x.test/solo.webp');
  });
});

describe('useMediaViewer — gallery navigation', () => {
  it('opens at the image that was clicked, not at the start', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 2);
    expect(m.url.value).toBe('https://x.test/3.webp');
    expect(m.index.value).toBe(2);
    expect(m.hasNext.value).toBe(false);
    expect(m.hasPrev.value).toBe(true);
  });

  it('walks forward and back', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 0);
    m.next();
    expect(m.url.value).toBe('https://x.test/2.webp');
    m.next();
    expect(m.url.value).toBe('https://x.test/3.webp');
    m.prev();
    expect(m.url.value).toBe('https://x.test/2.webp');
  });

  it('stops at the ends instead of wrapping', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2), 0);
    m.prev();
    expect(m.index.value).toBe(0);
    m.next();
    m.next();
    expect(m.index.value).toBe(1);
  });

  it('clamps an out-of-range start index rather than showing nothing', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2), 99);
    expect(m.url.value).toBe('https://x.test/2.webp');
  });

  it('refuses to open an empty gallery', () => {
    const m = useMediaViewer();
    m.openGallery([], 0);
    expect(m.isOpen.value).toBe(false);
  });
});

describe('useMediaViewer — extending the gallery while it is open', () => {
  // The uploads browser pages lazily, extending the list under the open viewer.
  it('keeps the viewer on its image when a page is appended', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 2);

    m.setItems(items(1, 2, 3, 4, 5));

    expect(m.url.value).toBe('https://x.test/3.webp');
    expect(m.index.value).toBe(2);
    expect(m.hasNext.value).toBe(true);
  });

  // Position is kept by URL, not by index: a fresh upload lands at the front.
  it('keeps the viewer on its image when a row is prepended', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 0);
    expect(m.url.value).toBe('https://x.test/1.webp');

    m.setItems(items(0, 1, 2, 3));

    expect(m.url.value).toBe('https://x.test/1.webp');
    expect(m.index.value).toBe(1);
  });

  it('falls back to a valid index when the viewed image disappears', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 2);
    m.setItems(items(1, 2));
    expect(m.index.value).toBe(1);
    expect(m.url.value).toBe('https://x.test/2.webp');
  });
});

describe('useMediaViewer — close', () => {
  it('drops the gallery so the next open starts clean', () => {
    const m = useMediaViewer();
    m.openGallery(items(1, 2, 3), 1);
    m.close();

    expect(m.isOpen.value).toBe(false);
    expect(m.url.value).toBeNull();
    expect(m.count.value).toBe(0);
  });
});
