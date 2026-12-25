// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Leaf module shared by the resolver, the byte routes and the byte cache, which
// would otherwise import each other in a cycle.

import type { PreviewKind } from '../../db/linkPreviews.js';

/**
 * SVG is refused because it can execute script. This is the only definition of that rule
 * in this repo. The lurker-previews decoder keeps its own copy in resolve.ts; a kind
 * either side does not recognise is refused.
 */
export function kindForContentType(contentType: string): PreviewKind | null {
  if (contentType === 'image/svg+xml') return null;
  if (contentType.startsWith('image/')) return 'image';
  if (contentType.startsWith('video/')) return 'video';
  if (contentType.startsWith('audio/')) return 'audio';
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') return 'page';
  return null;
}

/** The decoder enforces the same ceiling; this guards against a version-skewed decoder. */
export const MAX_IMAGE_PROXY_BYTES = 8 * 1024 * 1024;

/**
 * Images only. This is the enforcement point: it must refuse a replayed token from a
 * client holding an older descriptor for video or audio.
 */
export function proxyableContentType(contentType: string): boolean {
  return kindForContentType(contentType) === 'image';
}
