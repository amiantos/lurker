// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/**
 * What a URL points at, judged by extension alone: chat links get no HEAD
 * request or mime. Gates the in-app media viewer (#563).
 */
export type MediaKind = 'image' | 'video' | 'audio' | 'text';

// Wider than what the uploader accepts: the viewer renders other people's links.
// `.3gp`/`.3g2` are video though often audio-only: <video> still plays audio-only
// content, while <audio> would drop a real clip's picture.
const EXTENSIONS: Record<MediaKind, readonly string[]> = {
  image: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp'],
  video: ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.ogv', '.3gp', '.3g2'],
  audio: ['.mp3', '.m4a', '.ogg', '.oga', '.opus', '.wav', '.flac'],
  // `.md` and `.json` are absent though the uploader mints both (#788): on
  // arbitrary links they are mostly page URLs, and listing them would swallow the
  // click and, where link previews run without inline media, drop the link's
  // preview card. Re-add only keyed on upload hosts.
  text: ['.txt'],
};

export function mediaKindForUrl(rawUrl: string): MediaKind | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const path = parsed.pathname.toLowerCase();
  for (const [kind, exts] of Object.entries(EXTENSIONS)) {
    // `${ext}/` too: some hosts hang a transform path off the file (…/photo.jpg/large).
    if (exts.some((ext) => path.endsWith(ext) || path.includes(`${ext}/`))) {
      return kind as MediaKind;
    }
  }
  return null;
}

export function isImageUrl(rawUrl: string): boolean {
  return mediaKindForUrl(rawUrl) === 'image';
}
