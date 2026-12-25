// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The viewer's mode switch and load lifecycle (#563). Mounts the real component and
// fires real DOM events: the bug covered is which event the load handler is bound to.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import MediaViewerModal from './MediaViewerModal.vue';

// Text mode fetches; the stub keeps it off the network.
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function open(url: string) {
  return mount(MediaViewerModal, { props: { url } });
}

describe('MediaViewerModal — mode', () => {
  it('renders an <img> for an image', () => {
    const w = open('https://x.test/a.webp');
    expect(w.find('img.image').exists()).toBe(true);
    expect(w.find('video').exists()).toBe(false);
  });

  it('renders a <video> for a video', () => {
    const w = open('https://x.test/clip.mp4');
    expect(w.find('video.video').exists()).toBe(true);
    expect(w.find('img.image').exists()).toBe(false);
  });

  it('renders an <audio> for audio', () => {
    const w = open('https://x.test/song.mp3');
    expect(w.find('audio.audio').exists()).toBe(true);
  });

  it('renders a <pre> for text', () => {
    const w = open('https://x.test/notes.txt');
    expect(w.find('pre.text').exists()).toBe(true);
  });

  // Without playsinline iOS Safari moves the video into its native fullscreen player,
  // out of the viewer.
  it('keeps video inline on iOS', () => {
    const w = open('https://x.test/clip.mp4');
    const video = w.find('video').element as HTMLVideoElement;
    expect(video.hasAttribute('playsinline')).toBe(true);
  });

  // With the gallery arrows, autoplay would start a new track on every keypress.
  it.each(['clip.mp4', 'song.mp3'])('does not autoplay %s', (file) => {
    const w = open(`https://x.test/${file}`);
    const el = w.find('video, audio').element as HTMLMediaElement;
    expect(el.autoplay).toBe(false);
  });

  it('offers zoom for images only', () => {
    expect(open('https://x.test/a.webp').find('[aria-label="zoom in"]').exists()).toBe(true);
    expect(open('https://x.test/clip.mp4').find('[aria-label="zoom in"]').exists()).toBe(false);
    expect(open('https://x.test/song.mp3').find('[aria-label="zoom in"]').exists()).toBe(false);
  });
});

describe('MediaViewerModal — load lifecycle', () => {
  it('shows a spinner until the media reports in', () => {
    const w = open('https://x.test/clip.mp4');
    expect(w.find('.loading').exists()).toBe(true);
  });

  it.each([
    ['video', 'https://x.test/clip.mp4'],
    ['audio', 'https://x.test/song.mp3'],
  ])('clears the spinner when %s metadata arrives', async (tag, url) => {
    const w = open(url);
    expect(w.find('.loading').exists()).toBe(true);

    // Under preload="metadata" without autoplay no frame is buffered, so `loadeddata`
    // never fires; `loadedmetadata` does.
    await w.find(tag).trigger('loadedmetadata');

    expect(w.find('.loading').exists()).toBe(false);
    expect(w.find('.failed-card').exists()).toBe(false);
  });

  it('clears the spinner when an image loads', async () => {
    const w = open('https://x.test/a.webp');
    await w.find('img').trigger('load');
    expect(w.find('.loading').exists()).toBe(false);
  });

  it.each([
    ['video', 'https://x.test/clip.mp4'],
    ['audio', 'https://x.test/song.mp3'],
    ['img', 'https://x.test/a.webp'],
  ])('falls back to the open-in-browser card when %s fails', async (tag, url) => {
    const w = open(url);
    await w.find(tag).trigger('error');
    expect(w.find('.failed-card').exists()).toBe(true);
  });
});

// Text is the only mode subject to CORS: rendering a cross-origin <img> or <video>
// needs no permission from the host, reading a file does.
describe('MediaViewerModal — text', () => {
  const ok = (body: string) =>
    ({ ok: true, status: 200, text: async () => body }) as unknown as Response;

  it('shows the file when the host allows the read', async () => {
    fetchMock.mockResolvedValue(ok('the long message someone pasted'));
    const w = open('https://x.test/notes.txt');
    await flushPromises();

    expect(w.find('pre.text').text()).toBe('the long message someone pasted');
    expect(w.find('.loading').exists()).toBe(false);
  });

  it('falls back to open-in-browser when the host refuses (CORS)', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const w = open('https://x.test/notes.txt');
    await flushPromises();

    expect(w.find('.failed-card').exists()).toBe(true);
    expect(w.text()).toContain('the host may not allow it');
  });

  it('falls back on a non-2xx too', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 } as unknown as Response);
    const w = open('https://x.test/notes.txt');
    await flushPromises();
    expect(w.find('.failed-card').exists()).toBe(true);
  });

  // A <pre> holding a very large file locks the tab.
  it('truncates a file too big to render', async () => {
    fetchMock.mockResolvedValue(ok('x'.repeat(500_000)));
    const w = open('https://x.test/huge.txt');
    await flushPromises();

    const shown = w.find('pre.text').text();
    expect(shown.length).toBeLessThan(500_000);
    expect(shown).toContain('truncated');
  });

  it.each(['a.webp', 'clip.mp4', 'song.mp3'])('does not fetch %s', (file) => {
    open(`https://x.test/${file}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
