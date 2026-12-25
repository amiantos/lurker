// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The media viewer's model: a gallery, where a single file is a gallery of one (#547).

import { computed, ref } from 'vue';
import type { MediaKind } from '../utils/uploadHostMatch.js';

export interface GalleryItem {
  url: string;
  /**
   * The kind the server classified from Content-Type. Null leaves the viewer to guess from
   * the URL extension, which is wrong for a video URL with no extension.
   */
  kind?: MediaKind | null;
  filename?: string | null;
  /**
   * The address to copy or share, when it differs from `url`. A link preview's `url` is the
   * auth-gated media proxy path, which resolves for nobody else. Null falls back to `url`.
   */
  shareUrl?: string | null;
}

const isOpen = ref(false);
const items = ref<GalleryItem[]>([]);
const index = ref(0);

/**
 * A distinct URL for the viewer, so it gets its own decode. Safari 27 decodes an image over
 * 5 megapixels subsampled when it is drawn small inline, and a second `<img>` on the same URL
 * opens at that thumbnail size (#1163, WebKit bug 277495, fancyapps/ui#866).
 *
 * Only for a minted `src`, which never has a query or fragment. An origin URL's query may be
 * a signature.
 */
export function ownDecodeUrl(src: string): string {
  return `${src}?view=full`;
}

export function useMediaViewer() {
  const current = computed<GalleryItem | null>(() => items.value[index.value] ?? null);
  const url = computed<string | null>(() => current.value?.url ?? null);
  const shareUrl = computed<string | null>(
    () => current.value?.shareUrl ?? current.value?.url ?? null,
  );
  const count = computed(() => items.value.length);
  const hasPrev = computed(() => index.value > 0);
  const hasNext = computed(() => index.value < items.value.length - 1);

  function open(nextUrl: string, kind?: MediaKind | null): void {
    openGallery([{ url: nextUrl, kind }], 0);
  }

  function openGallery(next: GalleryItem[], startIndex = 0): void {
    if (!next.length) return;
    items.value = next;
    index.value = Math.min(Math.max(0, startIndex), next.length - 1);
    isOpen.value = true;
  }

  /**
   * Replaces the list under an open viewer (the uploads browser pages lazily). The position
   * is kept by URL, not index, so a list that grows anywhere leaves the current image shown.
   */
  function setItems(next: GalleryItem[]): void {
    const viewing = current.value?.url;
    items.value = next;
    const found = viewing ? next.findIndex((i) => i.url === viewing) : -1;
    index.value = found >= 0 ? found : Math.min(index.value, Math.max(0, next.length - 1));
  }

  function next(): void {
    if (hasNext.value) index.value += 1;
  }

  function prev(): void {
    if (hasPrev.value) index.value -= 1;
  }

  function close(): void {
    isOpen.value = false;
    items.value = [];
    index.value = 0;
  }

  return {
    isOpen,
    url,
    shareUrl,
    items,
    index,
    current,
    count,
    hasPrev,
    hasNext,
    open,
    openGallery,
    setItems,
    next,
    prev,
    close,
  };
}
