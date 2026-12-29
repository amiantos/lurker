// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Most suites mount MessageBody even to assert arrangement: MessageAttachments is presentational,
// so mounting it directly would test a hand-built list instead of the one the app produces.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { computed, nextTick, ref, type Ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import MessageAttachment from './MessageAttachment.vue';
import MessageBody from './MessageBody.vue';
import type { LinkPreview } from '../../composables/useLinkPreview.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useConfigStore } from '../../stores/config.js';
import { useMediaViewer } from '../../composables/useMediaViewer.js';
import { MAX_CARDS_PER_MESSAGE } from '../../utils/previewUrls.js';
import { splitTextByTokens } from '../../utils/nickColor.js';

// A real `ref` is required: the templates rely on Vue's auto-unwrapping, keyed on `isRef`.
// One cached ref per URL, as in the real composable: an answer delivered after mount has to
// reach the ref the component is already watching.
const resolved = new Map<string, LinkPreview>();
const refs = new Map<string, Ref<LinkPreview | null>>();
function entryRef(url: string): Ref<LinkPreview | null> {
  let entry = refs.get(url);
  if (!entry) {
    entry = ref<LinkPreview | null>(resolved.get(url) ?? null);
    refs.set(url, entry);
  }
  return entry;
}

// `inFlight` is separate from `resolved`: "no value yet" and "no answer coming" are different
// states, and the reveal gate depends on the difference.
const layoutChanging = vi.fn<() => void>();
const inFlight = new Set<string>();
const flightBump = ref(0);

// Every export is a lazy arrow: a `vi.mock` factory runs before this file's module-level consts
// initialise, so a value export (`previewRevision: ref(0)`) dies at collection.
vi.mock('../../composables/useLinkPreview.js', () => ({
  useLinkPreview: (url: string) => entryRef(url),
  previewLayoutChanging: () => layoutChanging(),
  usePreviewsSettled: (urls: Ref<readonly string[]>) =>
    computed(() => {
      void flightBump.value;
      return urls.value.every((url) => !inFlight.has(url));
    }),
}));

function setInFlight(...urls: string[]): void {
  for (const url of urls) inFlight.add(url);
  flightBump.value++;
}

function answer(p: LinkPreview): void {
  entryRef(p.url).value = p;
  inFlight.delete(p.url);
  flightBump.value++;
}

function preview(over: Partial<LinkPreview> & { url: string }): LinkPreview {
  return {
    status: 'ok',
    kind: 'page',
    expiresAt: '2099-01-01T00:00:00Z',
    ...over,
  } as LinkPreview;
}

const YOUTUBE = preview({
  url: 'https://www.youtube.com/watch?v=6yRUqNmcI_M',
  kind: 'video-embed',
  title: 'PAPA NUGS & DJ ADHD - THE VOICES',
  siteName: 'YouTube',
  author: 'Maslow Unknown',
  thumb: '/api/link-preview/media/tok',
  embedUrl: 'https://www.youtube-nocookie.com/embed/6yRUqNmcI_M?autoplay=1&rel=0',
});

const IMAGE = preview({
  url: 'https://e.test/a.png',
  kind: 'image',
  src: '/api/link-preview/media/tok2',
  thumbWidth: 800,
  thumbHeight: 600,
  mime: 'image/png',
});

// Top-level, not inside `seedSettings`: a test that builds its own Pinia would otherwise render
// the previous test's refs.
beforeEach(() => {
  refs.clear();
  inFlight.clear();
});

function seedSettings({ inlineMedia = true, linkPreviews = true, feature = true } = {}) {
  setActivePinia(createPinia());
  // The instance feature flag gates both user settings; `feature: false` covers the gate itself.
  useConfigStore().features = { linkPreviews: feature, bouncer: false, dcc: false, markup: false };
  const settings = useSettingsStore();
  // Seeded state: `effective` is a Pinia getter returning a closure, so it cannot be spied.
  settings.values = {
    'chat.inline_media.enabled': inlineMedia,
    'chat.link_previews.enabled': linkPreviews,
    'chat.image_modal.enabled': true,
  };
  settings.loaded = true;
}

describe('MessageAttachment — video embed', () => {
  beforeEach(() => seedSettings());

  it('renders a card for a resolved YouTube descriptor', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    expect(wrapper.find('.card').exists()).toBe(true);
    expect(wrapper.text()).toContain('PAPA NUGS');
    // `siteName` and `author` stay on the wire, but the web card does not show them.
    expect(wrapper.text()).not.toContain('YouTube');
    expect(wrapper.text()).not.toContain('Maslow Unknown');
  });

  it('gives a video the player box whatever shape its thumbnail is', () => {
    // The small square would leave the play control in a 72px box.
    const wrapper = mount(MessageAttachment, {
      props: { preview: preview({ ...YOUTUBE, thumbWidth: 480, thumbHeight: 480 }) },
    });
    expect(wrapper.find('.card-media .card-play').exists()).toBe(true);
    expect(wrapper.find('.card-thumb').exists()).toBe(false);
  });

  it('shows the play facade, and NOT an iframe, before any click', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    expect(wrapper.find('.card-play').exists()).toBe(true);
    expect(wrapper.find('iframe').exists()).toBe(false);
  });

  it('creates the iframe only once the play button is clicked', async () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    await wrapper.find('.card-play').trigger('click');
    expect(wrapper.find('iframe').attributes('src')).toContain('youtube-nocookie.com');
  });

  it('sends the origin to the player, because no-referrer breaks every video', async () => {
    // YouTube's embedded player validates the embedding page from `Referer`; with `no-referrer`
    // every video answers "Error 153". `origin` sends `scheme://host` and never the path.
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    await wrapper.find('.card-play').trigger('click');
    expect(wrapper.find('iframe').attributes('referrerpolicy')).toBe('origin');
  });

  it('points the thumbnail at our proxy, never at the origin', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    expect(wrapper.find('.card-thumb-wide').attributes('src')).toBe('/api/link-preview/media/tok');
  });

  it('keeps the play control when the video thumbnail fails to load', async () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    layoutChanging.mockClear();
    await wrapper.find('.card-thumb-wide').trigger('error');
    expect(wrapper.find('.card-thumb-wide').exists()).toBe(false);
    expect(wrapper.find('.card-play').exists()).toBe(true);
    // The player's box stays, so no height changes and nothing is announced.
    expect(layoutChanging).not.toHaveBeenCalled();
  });

  it('falls back to a plain card when the kind says video but no embedUrl came with it', () => {
    // `kind: 'video-embed'` and `embedUrl` are not a guaranteed pair on the wire: the origin
    // allowlist can withhold the embed URL. Assuming the pair renders a play button wired to
    // `src="undefined"`.
    const wrapper = mount(MessageAttachment, {
      props: { preview: preview({ ...YOUTUBE, embedUrl: undefined }) },
    });
    expect(wrapper.find('.card').exists()).toBe(true);
    expect(wrapper.find('.card-play').exists()).toBe(false);
    expect(wrapper.find('iframe').exists()).toBe(false);
    // YOUTUBE declares no dimensions, so the thumbnail takes the default hero.
    expect(wrapper.find('.card-hero-img').attributes('src')).toBe('/api/link-preview/media/tok');
    expect(wrapper.find('.card-title').attributes('href')).toBe(YOUTUBE.url);
  });

  it('keeps the box, and the play control, for a video with no thumbnail at all', () => {
    // An oEmbed reply with a title and no thumbnail_url leaves `thumb` undefined with `embedUrl`
    // set. Gating the box on the thumbnail leaves a video that cannot be played.
    const wrapper = mount(MessageAttachment, {
      props: { preview: preview({ ...YOUTUBE, thumb: undefined }) },
    });
    expect(wrapper.find('.card-media').exists()).toBe(true);
    expect(wrapper.find('.card-play').exists()).toBe(true);
    expect(wrapper.find('.card-thumb-wide').exists()).toBe(false);
  });

  it('names the degraded embed record the server deliberately stores', () => {
    // `pageRecord` keeps a video embed with no title, description or thumbnail (oEmbed
    // rate-limited, scrape found nothing), so the heading falls back to the hostname.
    const wrapper = mount(MessageAttachment, {
      props: {
        preview: preview({
          url: 'https://www.youtube.com/watch?v=abc123',
          kind: 'video-embed',
          siteName: 'www.youtube.com',
          embedUrl: 'https://www.youtube-nocookie.com/embed/abc123',
        }),
      },
    });
    expect(wrapper.find('.card-play').exists()).toBe(true);
    expect(wrapper.find('a.card-title').text()).toBe('www.youtube.com');
    expect(wrapper.find('a.card-title').attributes('href')).toBe(
      'https://www.youtube.com/watch?v=abc123',
    );
    // The control is named from the same fallback, so play buttons do not all read "Play video".
    expect(wrapper.find('.card-play').attributes('aria-label')).toBe('Play www.youtube.com');
  });
});

describe('MessageAttachment — the two card shapes', () => {
  beforeEach(() => seedSettings());

  // The shape comes from the descriptor's declared image size, never from the loaded image:
  // measuring on load would re-arrange every card on decode. The #692 line clamps and the hero's
  // `aspect-ratio`/`object-fit` are pure CSS, which happy-dom does not apply, so they are untested.

  const page = (over: Partial<LinkPreview> = {}) =>
    preview({
      url: 'https://news.example/article',
      kind: 'page',
      title: 'A headline',
      description: 'A standfirst.',
      thumb: '/api/link-preview/media/tokP',
      ...over,
    });

  // Sizes read off the live sites.
  it('gives a landscape image the hero band, under the text', () => {
    for (const [w, h] of [
      [1200, 600], // GitHub
      [1200, 630], // firecore.com/infuse — the og:image convention
    ]) {
      const wrapper = mount(MessageAttachment, {
        props: { preview: page({ thumbWidth: w, thumbHeight: h }) },
      });
      expect(wrapper.find('.card-hero-img').attributes('src')).toBe('/api/link-preview/media/tokP');
      expect(wrapper.find('.card-thumb').exists()).toBe(false);
      // In a row the hero's `width: 100%` basis leaves `.card-text` 0px wide, and the text
      // vanishes behind its own `overflow: hidden`.
      expect(wrapper.find('.card').classes()).toContain('card-column');
      const kids = [...wrapper.find('.card').element.children].map((el) => el.className);
      expect(kids).toEqual(['card-text', 'card-hero']);
    }
  });

  // A failed image left a broken-image glyph in the band for the life of the row (lurker#1240).
  it('drops a hero that fails to load, and says so before the row changes', async () => {
    layoutChanging.mockClear();
    const wrapper = mount(MessageAttachment, {
      props: { preview: page({ thumbWidth: 1200, thumbHeight: 600 }) },
    });
    await wrapper.find('.card-hero-img').trigger('error');
    await nextTick();
    expect(wrapper.find('.card-hero').exists()).toBe(false);
    expect(wrapper.find('.card').classes()).not.toContain('card-column');
    expect(wrapper.find('.card-title').exists()).toBe(true);
    expect(layoutChanging).toHaveBeenCalledTimes(1);
  });

  it('drops a square thumbnail that fails to load', async () => {
    const wrapper = mount(MessageAttachment, {
      props: { preview: page({ thumbWidth: 256, thumbHeight: 256 }) },
    });
    await wrapper.find('.card-thumb').trigger('error');
    await nextTick();
    expect(wrapper.find('.card-thumb').exists()).toBe(false);
    expect(wrapper.find('.card-title').exists()).toBe(true);
  });

  it('shows the picture again when the preview brings a different one', async () => {
    const wrapper = mount(MessageAttachment, {
      props: { preview: page({ thumbWidth: 1200, thumbHeight: 600 }) },
    });
    await wrapper.find('.card-hero-img').trigger('error');
    await wrapper.setProps({
      preview: page({ thumbWidth: 1200, thumbHeight: 600, thumb: '/api/link-preview/media/tokQ' }),
    });
    expect(wrapper.find('.card-hero-img').attributes('src')).toBe('/api/link-preview/media/tokQ');
  });

  // A clip's poster can be gone from the byte cache: the file card is what it has without one.
  it('falls back to the file card when a clip poster fails to load', async () => {
    const wrapper = mount(MessageAttachment, {
      props: {
        preview: preview({
          url: 'https://cdn.e.test/holiday.mp4',
          kind: 'video',
          mime: 'video/mp4',
          thumb: '/api/link-preview/poster/abc123',
          thumbWidth: 640,
          thumbHeight: 360,
        }),
      },
    });
    await wrapper.find('.media-reserve img').trigger('error');
    expect(wrapper.find('.media-reserve').exists()).toBe(false);
    expect(wrapper.find('.card-file .card-title').attributes('href')).toBe(
      'https://cdn.e.test/holiday.mp4',
    );
  });

  it('keeps the small square for a logo, which is what reddit ships', () => {
    // A hero band would crop a portrait's subject and stretch a logo.
    for (const [w, h] of [
      [256, 256], // reddit.com and /r/irc
      [512, 512], // Ars Technica — a logo, though it declares `summary_large_image`
      [869, 1200], // Wikipedia — portrait
    ]) {
      const wrapper = mount(MessageAttachment, {
        props: { preview: page({ thumbWidth: w, thumbHeight: h }) },
      });
      expect(wrapper.find('.card-thumb').attributes('src')).toBe('/api/link-preview/media/tokP');
      expect(wrapper.find('.card-hero').exists()).toBe(false);
      expect(wrapper.find('.card').classes()).not.toContain('card-column');
      const kids = [...wrapper.find('.card').element.children].map((el) => el.className);
      expect(kids).toEqual(['card-text', 'card-thumb']);
    }
  });

  it('defaults an UNDECLARED image to the hero', () => {
    // NYT, BBC and bradroot.me declare an og:image with no size and want a hero. An undeclared
    // square logo is letterboxed by `object-fit: contain` instead of cropped.
    const wrapper = mount(MessageAttachment, { props: { preview: page() } });
    expect(wrapper.find('.card-hero-img').exists()).toBe(true);
    expect(wrapper.find('.card-thumb').exists()).toBe(false);
  });

  it('treats a HALF-declared shape as undeclared', () => {
    for (const over of [{ thumbWidth: 256 }, { thumbHeight: 256 }, { thumbWidth: 0 }]) {
      const wrapper = mount(MessageAttachment, { props: { preview: page(over) } });
      expect(wrapper.find('.card-hero-img').exists()).toBe(true);
    }
  });

  it('never lets the PLAYER box be talked into a card shape', () => {
    const wrapper = mount(MessageAttachment, {
      props: { preview: preview({ ...YOUTUBE, thumbWidth: 480, thumbHeight: 480 }) },
    });
    expect(wrapper.find('.card-media .card-play').exists()).toBe(true);
    expect(wrapper.find('.card-hero').exists()).toBe(false);
    expect(wrapper.find('.card-thumb').exists()).toBe(false);
  });

  it('degrades to text only when the card has no image', () => {
    // `pageRecord` returns ok on a title or an image, so an imageless card is an ordinary answer.
    const wrapper = mount(MessageAttachment, { props: { preview: page({ thumb: undefined }) } });
    expect(wrapper.find('.card').exists()).toBe(true);
    expect(wrapper.text()).toContain('A headline');
    expect(wrapper.find('.card-thumb').exists()).toBe(false);
  });

  it('is never empty, never nameless, and never without a link', () => {
    // `pageRecord` stores ok records with no title. The heading falls back to `siteName`, which
    // `pageRecord` sets on every ok record, then to the URL host. The fixture's `siteName`
    // differs from the host so the two rungs can be told apart.
    const cases = [
      [
        'an image, no title, real site name',
        page({ title: undefined, siteName: 'Example News' }),
        'Example News',
      ],
      ['a description and no title', page({ title: undefined }), 'news.example'],
      [
        'nothing at all',
        preview({ url: 'https://news.example/article', kind: 'page' }),
        'news.example',
      ],
      // The URL rung uses `hostname`, as the server does: `URL.host` appends the port.
      [
        'a non-default port',
        preview({ url: 'https://nas.local:8096/share/x', kind: 'page' }),
        'nas.local',
      ],
    ] as const;

    for (const [what, p, expected] of cases) {
      const wrapper = mount(MessageAttachment, { props: { preview: p } });
      const link = wrapper.find('a.card-title');
      // `${what}` is in the assertion so a failure names its case.
      expect(`${what}: ${link.exists()}`).toBe(`${what}: true`);
      expect(`${what}: ${link.attributes('href')}`).toBe(`${what}: ${p.url}`);
      expect(`${what}: ${link.text()}`).toBe(`${what}: ${expected}`);
    }
  });

  it('prefers the page title over the fallback, so the host shows up nowhere', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: page() } });
    expect(wrapper.find('a.card-title').text()).toBe('A headline');
    expect(wrapper.text()).not.toContain('news.example');
  });

  it('keeps a video card a COLUMN, or its text collapses to nothing', () => {
    // Without `card-video` the card stays a row: `.card-text` (basis 0%) beside `.card-media`
    // (`width: 100%`) resolves to 0px wide, and the text vanishes behind `overflow: hidden`.
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    expect(wrapper.find('.card').classes()).toContain('card-video');
    // A page card with it would drop its thumbnail below the text.
    const card = mount(MessageAttachment, { props: { preview: page() } });
    expect(card.find('.card').classes()).not.toContain('card-video');
  });
});

describe('MessageAttachment — text-only cards (#1706)', () => {
  beforeEach(() => {
    seedSettings();
    useSettingsStore().values['chat.link_previews.text_only'] = true;
    layoutChanging.mockClear();
  });

  const article = preview({
    url: 'https://news.example/article',
    kind: 'page',
    title: 'A headline',
    description: 'A standfirst.',
    thumb: '/api/link-preview/media/tokP',
    thumbWidth: 1200,
    thumbHeight: 630,
  });

  it('keeps the title and description and drops the picture, whatever its shape', () => {
    for (const [w, h] of [
      [1200, 630],
      [400, 400],
    ]) {
      const wrapper = mount(MessageAttachment, {
        props: { preview: preview({ ...article, thumbWidth: w, thumbHeight: h }) },
      });
      expect(wrapper.find('.card-title').text()).toBe('A headline');
      expect(wrapper.find('.card-desc').text()).toBe('A standfirst.');
      expect(wrapper.find('img').exists()).toBe(false);
      expect(wrapper.find('.card').classes()).toContain('card-text-only');
      // A column is the hero's arrangement; with no picture the card is a plain row.
      expect(wrapper.find('.card').classes()).not.toContain('card-column');
    }
  });

  it('gives a video no player; its title still links to it', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    expect(wrapper.find('.card-media').exists()).toBe(false);
    expect(wrapper.find('.card-play').exists()).toBe(false);
    expect(wrapper.find('.card-title').attributes('href')).toBe(YOUTUBE.url);
  });

  it('does not start a video again when the setting is turned off', async () => {
    const values = useSettingsStore().values;
    values['chat.link_previews.text_only'] = false;
    const wrapper = mount(MessageAttachment, { props: { preview: YOUTUBE } });
    await wrapper.find('.card-play').trigger('click');
    expect(wrapper.find('iframe').exists()).toBe(true);

    values['chat.link_previews.text_only'] = true;
    await nextTick();
    expect(wrapper.find('iframe').exists()).toBe(false);

    // Back to the play control: the iframe's URL autoplays, so it may only follow a click.
    values['chat.link_previews.text_only'] = false;
    await nextTick();
    expect(wrapper.find('iframe').exists()).toBe(false);
    expect(wrapper.find('.card-play').exists()).toBe(true);
  });

  it('leaves an inline image alone: that is the inline media setting', () => {
    const wrapper = mount(MessageAttachment, {
      props: {
        preview: preview({ url: 'https://e.test/a.png', kind: 'image', src: '/api/lp/media/a' }),
      },
    });
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
  });

  it('tells the list before a card changes height on a flip of the setting', async () => {
    const wrapper = mount(MessageAttachment, { props: { preview: article } });
    expect(layoutChanging).not.toHaveBeenCalled();
    useSettingsStore().values['chat.link_previews.text_only'] = false;
    // Synchronously: the list measures its anchor row before the re-render.
    expect(layoutChanging).toHaveBeenCalledTimes(1);
    await nextTick();
    expect(wrapper.find('.card-hero-img').exists()).toBe(true);
  });
});

describe('MessageAttachment — inline image', () => {
  beforeEach(() => seedSettings());

  it('renders through the proxy with its real dimensions', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE } });
    const img = wrapper.find('img.inline-image');
    expect(img.attributes('src')).toBe('/api/link-preview/media/tok2');
    // These do not reserve the box: `.inline-image` sets `width: auto`, which leaves an unloaded
    // image with no box in Blink (lurker#705). The wrapper reserves; these give the UA the ratio.
    expect(img.attributes('width')).toBe('800');
    expect(img.attributes('height')).toBe('600');
  });

  it('fills its cell, and drops its own sizing, when it is a mosaic tile', () => {
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE, tiled: true } });
    expect(wrapper.find('img').classes()).toContain('tile-item');
    expect(wrapper.find('img').classes()).not.toContain('in-reserve');
  });
});

describe('MessageAttachment — the click must not be eaten', () => {
  it('lets the click reach the row when the media viewer is switched off', async () => {
    // A `@click.stop` kills propagation before the handler's `image_modal` guard discards the
    // event. On touch the row's click is the only opener of the message-actions sheet.
    seedSettings();
    useSettingsStore().values['chat.image_modal.enabled'] = false;
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE } });
    const img = wrapper.find('.inline-image');

    let reachedRow = false;
    img.element.addEventListener('click', (e) => {
      if (!e.cancelBubble) reachedRow = true;
    });
    await img.trigger('click');
    expect(reachedRow).toBe(true);
    expect(wrapper.emitted('activate')).toBeUndefined();
    // No affordance for a click it will not honour.
    expect(img.attributes('role')).toBeUndefined();
    expect(img.attributes('tabindex')).toBeUndefined();
  });

  it('is reachable from the keyboard when the viewer IS on, and is NAMED', () => {
    // `alt=""` stops naming the element once `role="button"` is applied. The filename keeps a
    // mosaic's buttons from sharing one name.
    seedSettings();
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE } });
    const img = wrapper.find('.inline-image');
    expect(img.attributes('role')).toBe('button');
    expect(img.attributes('tabindex')).toBe('0');
    expect(img.attributes('aria-label')).toBe('Open image: a.png');
  });

  it('carries no name, and no role, when it is not a control', () => {
    seedSettings();
    useSettingsStore().values['chat.image_modal.enabled'] = false;
    const img = mount(MessageAttachment, { props: { preview: IMAGE } }).find('.inline-image');
    expect(img.attributes('role')).toBeUndefined();
    expect(img.attributes('aria-label')).toBeUndefined();
    // An empty alt marks it decorative.
    expect(img.attributes('alt')).toBe('');
  });

  it('activates on Enter and Space, not only on a mouse click', async () => {
    seedSettings();
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE } });
    await wrapper.find('.inline-image').trigger('keydown.enter');
    await wrapper.find('.inline-image').trigger('keydown.space');
    expect(wrapper.emitted('activate')).toHaveLength(2);
  });
});

describe('MessageAttachment — growth the list can react to', () => {
  // A `<video>` or `<audio>` element fetches on mount (`preload="metadata"` at minimum), which is
  // the fetch the proxy prevents. The fixture sets `src` on purpose: a stale descriptor in an open
  // tab must not mount a player against a token the route 404s.
  for (const [kind, url, glyph] of [
    ['video', 'https://e.test/c.mp4', '▶'],
    ['audio', 'https://e.test/s.mp3', '♪'],
  ] as const) {
    it(`renders ${kind} as a file card, never a player, even with a stale src`, () => {
      seedSettings();
      const p = preview({ url, kind, src: '/api/lp/media/x', mime: `${kind}/mp4` });
      const wrapper = mount(MessageAttachment, { props: { preview: p } });
      expect(wrapper.find('video').exists()).toBe(false);
      expect(wrapper.find('audio').exists()).toBe(false);
      expect(wrapper.find('.card-file').exists()).toBe(true);
      expect(wrapper.find('.file-badge').text()).toBe(glyph);
      // The link points at the origin, not the proxy.
      expect(wrapper.find('.card-file .card-title').attributes('href')).toBe(url);
    });
  }

  it('names a media file by its filename, not by its hostname', () => {
    // With no title or siteName, the shared `heading` would fall through to the hostname.
    seedSettings();
    const p = preview({
      url: 'https://cdn.e.test/holiday%20clip.mp4',
      kind: 'video',
      mime: 'video/mp4',
    });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    expect(wrapper.find('.card-file .card-title').text()).toBe('holiday clip.mp4');
    expect(wrapper.find('.card-file .card-desc').text()).toBe('Video · MP4');
  });

  it('renders a stored poster as inline MEDIA — no card, badge, viewer on click', async () => {
    // The poster is served from a local route, so showing it fetches nothing from the origin;
    // clip bytes move only on the click.
    seedSettings();
    const p = preview({
      url: 'https://cdn.e.test/holiday.mp4',
      kind: 'video',
      mime: 'video/mp4',
      thumb: '/api/link-preview/poster/abc123',
      thumbWidth: 640,
      thumbHeight: 360,
    });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    expect(wrapper.find('.card').exists()).toBe(false);
    const img = wrapper.find('.media-reserve img.inline-image');
    expect(img.attributes('src')).toBe('/api/link-preview/poster/abc123');
    expect(img.attributes('role')).toBe('button');
    expect(wrapper.find('.media-badge').text()).toBe('▶');
    expect(wrapper.find('.media-reserve').attributes('style')).toContain('aspect-ratio');
    expect(wrapper.find('video').exists()).toBe(false);
    await img.trigger('click');
    expect(wrapper.emitted('activate')).toHaveLength(1);
  });

  it('audio cover art gets the same treatment, with its own glyph', () => {
    seedSettings();
    const p = preview({
      url: 'https://cdn.e.test/song.mp3',
      kind: 'audio',
      mime: 'audio/mpeg',
      thumb: '/api/link-preview/poster/def456',
      thumbWidth: 300,
      thumbHeight: 300,
    });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    expect(wrapper.find('.media-badge').text()).toBe('♪');
    expect(wrapper.find('.card').exists()).toBe(false);
  });

  it('keeps the poster reachable as a plain link when the viewer is off', () => {
    // The body hides the URL text for inline-rendered media, so with the viewer off this anchor
    // is the only path to the clip.
    seedSettings();
    useSettingsStore().values['chat.image_modal.enabled'] = false;
    const p = preview({
      url: 'https://cdn.e.test/holiday.mp4',
      kind: 'video',
      mime: 'video/mp4',
      thumb: '/api/link-preview/poster/abc123',
      thumbWidth: 640,
      thumbHeight: 360,
    });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    const link = wrapper.find('a.media-link');
    expect(link.attributes('href')).toBe('https://cdn.e.test/holiday.mp4');
    expect(link.find('img').attributes('src')).toBe('/api/link-preview/poster/abc123');
  });

  it('keeps the posterless file card, whose title now plays in place', async () => {
    // Posterless when the cache is off, the decode failed, or the row predates posters.
    seedSettings();
    const p = preview({ url: 'https://e.test/c.mp4', kind: 'video', mime: 'video/mp4' });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    expect(wrapper.find('.media-reserve').exists()).toBe(false);
    expect(wrapper.find('.file-badge').text()).toBe('▶');
    const title = wrapper.find('.card-title');
    expect(title.attributes('href')).toBe('https://e.test/c.mp4');
    await title.trigger('click');
    expect(wrapper.emitted('activate')).toHaveLength(1);
  });

  it('leaves modifier-clicks on the file card title to the browser', async () => {
    // preventDefault on a cmd-click would eat open-in-new-tab.
    seedSettings();
    const p = preview({ url: 'https://e.test/c.mp4', kind: 'video', mime: 'video/mp4' });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    await wrapper.find('.card-title').trigger('click', { metaKey: true });
    expect(wrapper.emitted('activate')).toBeUndefined();
  });

  it('emits no measurement for a file card, which has nothing to load', () => {
    seedSettings();
    const p = preview({ url: 'https://e.test/c.mp4', kind: 'video', mime: 'video/mp4' });
    const wrapper = mount(MessageAttachment, { props: { preview: p } });
    expect(wrapper.emitted('measured')).toBeUndefined();
  });

  it('tells the list when an image decodes, even though its box was reserved', async () => {
    // Kept although the reserved box should make it redundant: Blink reserved 0x0 until the
    // bytes landed (lurker#705).
    seedSettings();
    const wrapper = mount(MessageAttachment, { props: { preview: IMAGE } });
    await wrapper.find('img.inline-image').trigger('load');
    expect(wrapper.emitted('measured')).toHaveLength(1);
  });
});

describe('MessageAttachments — arrangement', () => {
  beforeEach(() => resolved.clear());

  function seed(...previews: LinkPreview[]) {
    for (const p of previews) resolved.set(p.url, p);
  }

  const img = (n: number, w: number, h: number) =>
    preview({
      url: `https://e.test/${n}.png`,
      kind: 'image',
      src: `/api/link-preview/media/t${n}`,
      thumbWidth: w,
      thumbHeight: h,
    });

  function mountFor(text: string, opts = {}) {
    seedSettings(opts);
    return mount(MessageBody, { props: { text, segments: [] } });
  }

  it('leaves a single image on its own rather than in a one-cell mosaic', () => {
    seed(img(1, 800, 600));
    const wrapper = mountFor('https://e.test/1.png');
    expect(wrapper.find('.mosaic').exists()).toBe(false);
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
  });

  it('puts two or more images into one mosaic', () => {
    seed(img(1, 800, 600), img(2, 800, 600));
    const mosaic = mountFor('https://e.test/1.png https://e.test/2.png').find('.mosaic');
    expect(mosaic.exists()).toBe(true);
    expect(mosaic.findAll('img').length).toBe(2);
  });

  it('takes the mosaic shape from the COUNT, never from the pictures', () => {
    // The same count gets the same layout whatever the image shapes, so no late descriptor can
    // change a message's height. Asserted as the class binding: the geometry is CSS and happy-dom
    // applies no stylesheet.
    seed(img(1, 800, 600), img(2, 1200, 500));
    expect(
      mountFor('https://e.test/1.png https://e.test/2.png').find('.mosaic').classes(),
    ).not.toContain('odd');

    resolved.clear();
    seed(img(1, 600, 900), img(2, 500, 1000));
    expect(
      mountFor('https://e.test/1.png https://e.test/2.png').find('.mosaic').classes(),
    ).not.toContain('odd');
  });

  it('leads an ODD count with the three-up block, at three and at nine alike', () => {
    // `.odd` selects the three-up block at any odd count; the remainder is even and pairs up
    // behind it. A class keyed on the exact count (`.n3`) leaves five as a two-column grid with a
    // hole.
    for (const n of [3, 5, 9]) {
      resolved.clear();
      const urls: string[] = [];
      for (let i = 1; i <= n; i++) {
        urls.push(`https://e.test/${i}.png`);
        seed(img(i, 800, 600));
      }
      const mosaic = mountFor(urls.join(' ')).find('.mosaic');
      expect(mosaic.classes()).toContain('odd');
      expect(mosaic.findAll('.tile').length).toBe(n);
    }
  });

  it('tiles EVERY image, with no four-cell cap and no overflow count', () => {
    // lurker#773. `MAX_MEDIA_PER_MESSAGE` (20) bounds the worst case upstream.
    const urls: string[] = [];
    for (let n = 1; n <= 6; n++) {
      urls.push(`https://e.test/${n}.png`);
      seed(img(n, 800, 600));
    }
    const wrapper = mountFor(urls.join(' '));
    expect(wrapper.findAll('.mosaic .tile')).toHaveLength(6);
    expect(wrapper.find('.more').exists()).toBe(false);
  });

  it('renders each image exactly ONCE — in the grid, never again below it', () => {
    // Counts every image in the block, not only `.mosaic .tile`: an image the grid took must not
    // render a second time in `stacked` below it.
    const urls: string[] = [];
    for (let n = 1; n <= 6; n++) {
      urls.push(`https://e.test/${n}.png`);
      seed(img(n, 800, 600));
    }
    const wrapper = mountFor(urls.join(' '));
    expect(wrapper.findAll('.mosaic .tile')).toHaveLength(6);
    expect(wrapper.findAll('img.inline-image')).toHaveLength(6);
  });

  it('still stacks a LONE image, which the mosaic never stands in for', () => {
    // With no mosaic the single image has to reach `stacked`, or a one-image message renders no
    // picture.
    seed(img(1, 800, 600));
    const wrapper = mountFor('https://e.test/1.png');
    expect(wrapper.find('.mosaic').exists()).toBe(false);
    expect(wrapper.findAll('img.inline-image')).toHaveLength(1);
  });

  it('caps CARDS against the server answer, not against the extension guess', () => {
    // An image-looking URL that resolves as a page (an extensionless CDN link, a .png redirecting
    // to HTML) becomes a card, so the card cap applies to the resolved kind.
    const urls: string[] = [];
    for (let n = 0; n < 8; n++) {
      const url = `https://e.test/looks-like-media${n}.png`;
      urls.push(url);
      resolved.set(url, preview({ url, kind: 'page', title: `T${n}` }));
    }
    const wrapper = mountFor(urls.join(' '));
    expect(wrapper.findAll('.card')).toHaveLength(MAX_CARDS_PER_MESSAGE);
  });

  it('keeps cards out of the mosaic', () => {
    seed(img(1, 800, 600), img(2, 800, 600), YOUTUBE);
    const wrapper = mountFor(`https://e.test/1.png https://e.test/2.png ${YOUTUBE.url}`);
    expect(wrapper.find('.mosaic').findAll('img').length).toBe(2);
    expect(wrapper.find('.card').exists()).toBe(true);
  });

  it('stacks a video card at full width instead of cropping it into a cell', () => {
    // Cropped into a cell, a file card would lose its filename.
    seed(img(1, 800, 600), img(2, 800, 600));
    const video = preview({ url: 'https://e.test/c.mp4', kind: 'video', mime: 'video/mp4' });
    seed(video);
    const wrapper = mountFor(`https://e.test/1.png https://e.test/2.png ${video.url}`);
    expect(wrapper.findAll('.mosaic .tile')).toHaveLength(2);
    expect(wrapper.find('.mosaic .card-file').exists()).toBe(false);
    expect(wrapper.find('.card-file').exists()).toBe(true);
  });

  it('charges video cards to the CARD cap, not the generous media budget', () => {
    // A card costs vertical space whatever kind produced it; charged to the media budget (20),
    // eight clips would render eight full-width cards.
    const clips = Array.from({ length: 8 }, (_, i) =>
      preview({ url: `https://e.test/clip${i}.mp4`, kind: 'video', mime: 'video/mp4' }),
    );
    seed(...clips);
    const wrapper = mountFor(clips.map((c) => c.url).join(' '));
    expect(wrapper.findAll('.card-file').length).toBe(MAX_CARDS_PER_MESSAGE);
  });

  // These mount with real segments: with `segments: []` there is no body text for a URL to be
  // kept in or dropped from, and the assertion would pass vacuously.
  function mountWithBody(url: string) {
    seedSettings();
    return mount(MessageBody, {
      props: {
        text: `look at this ${url}`,
        segments: [{ text: 'look at this ' }, { text: url, url }],
      },
    });
  }

  it('keeps the address in the text for a POSTERLESS video, which is still a card', () => {
    // The URL is dropped from the body only when the media itself is on screen; a card only
    // names the file.
    const video = preview({ url: 'https://e.test/a1b2c3.mp4', kind: 'video', mime: 'video/mp4' });
    seed(video);
    const wrapper = mountWithBody(video.url);
    expect(wrapper.find('.card-file').exists()).toBe(true);
    expect(wrapper.text()).toContain(video.url);
  });

  it('drops the address for a video whose poster is on screen, the image rule exactly', () => {
    const video = preview({
      url: 'https://e.test/framed.mp4',
      kind: 'video',
      mime: 'video/mp4',
      thumb: '/api/link-preview/poster/abc123',
      thumbWidth: 640,
      thumbHeight: 360,
    });
    seed(video);
    const wrapper = mountWithBody(video.url);
    expect(wrapper.find('.media-reserve').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(video.url);
  });

  it('still drops the address for an image, which IS on screen', () => {
    // Guards the other half of the rule against a fix for the posterless case.
    seed(img(1, 800, 600));
    const wrapper = mountWithBody('https://e.test/1.png');
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('https://e.test/1.png');
  });

  it('renders nothing at all when both settings are off', () => {
    seed(img(1, 800, 600), YOUTUBE);
    const wrapper = mountFor(`https://e.test/1.png ${YOUTUBE.url}`, {
      inlineMedia: false,
      linkPreviews: false,
    });
    expect(wrapper.find('.attachments').exists()).toBe(false);
  });

  it('gates media and cards on their own settings, by the server answer', () => {
    seed(img(1, 800, 600), YOUTUBE);
    const text = `https://e.test/1.png ${YOUTUBE.url}`;

    const mediaOnly = mountFor(text, { inlineMedia: true, linkPreviews: false });
    expect(mediaOnly.find('img.inline-image').exists()).toBe(true);
    expect(mediaOnly.find('.card').exists()).toBe(false);

    const pagesOnly = mountFor(text, { inlineMedia: false, linkPreviews: true });
    expect(pagesOnly.find('img.inline-image').exists()).toBe(false);
    expect(pagesOnly.find('.card').exists()).toBe(true);
  });

  it('renders nothing when the INSTANCE has the feature off', () => {
    // Both user settings are on; only the instance feature flag is off.
    seed(img(1, 800, 600), YOUTUBE);
    const wrapper = mountFor(`https://e.test/1.png ${YOUTUBE.url}`, { feature: false });
    expect(wrapper.find('.attachments').exists()).toBe(false);
  });

  it('renders nothing for an unavailable preview', () => {
    seed(preview({ url: 'https://e.test/gone', status: 'unavailable' }));
    expect(mountFor('https://e.test/gone').find('.attachments').exists()).toBe(false);
  });

  it('renders nothing while a preview is still unresolved', () => {
    // The normal early state; a placeholder here would later collapse.
    expect(mountFor('https://e.test/not-primed').find('.attachments').exists()).toBe(false);
  });
});

describe('MessageBody — atomic reveal', () => {
  // No layout may depend on when a sibling resolves: a lone image re-arranging into a group
  // moves a scrolled-up reader. The mosaic's geometry comes from the count, but the count still
  // changes as siblings land, which the gate covers.

  beforeEach(() => resolved.clear());

  const img = (n: number, w = 800, h = 600) =>
    preview({
      url: `https://e.test/${n}.png`,
      kind: 'image',
      src: `/api/link-preview/media/t${n}`,
      thumbWidth: w,
      thumbHeight: h,
    });

  const TWO = 'https://e.test/1.png https://e.test/2.png';

  it('shows nothing while a sibling is still in flight, then the whole block at once', async () => {
    // Without the gate this renders a lone `.inline-image`, the arrangement that then flips.
    resolved.set(img(1).url, img(1));
    seedSettings();
    setInFlight(img(2).url);
    const wrapper = mount(MessageBody, { props: { text: TWO, segments: [] } });
    expect(wrapper.find('.attachments').exists()).toBe(false);
    expect(wrapper.find('.inline-image').exists()).toBe(false);

    answer(img(2));
    await nextTick();

    expect(wrapper.find('.mosaic').exists()).toBe(true);
    expect(wrapper.findAll('.mosaic img')).toHaveLength(2);
  });

  it('decides the mosaic SHAPE once, from the complete group', async () => {
    // Two images are resolved first: one is never a group, so a single seeded image passes with
    // the gate reverted. Five in total so the finished shape differs from the mid-flight one in
    // parity class as well as tile count (2 and 4 are both even).
    resolved.set(img(1).url, img(1));
    resolved.set(img(2).url, img(2));
    seedSettings();
    setInFlight(img(3).url, img(4).url, img(5).url);
    const wrapper = mount(MessageBody, {
      props: {
        text: `${TWO} https://e.test/3.png https://e.test/4.png https://e.test/5.png`,
        segments: [],
      },
    });
    expect(wrapper.find('.mosaic').exists()).toBe(false);

    answer(img(3));
    answer(img(4));
    answer(img(5));
    await nextTick();

    expect(wrapper.find('.mosaic').classes()).toContain('odd');
    expect(wrapper.findAll('.mosaic .tile')).toHaveLength(5);
  });

  it('does not stall on a URL no answer is coming for', () => {
    // `useLinkPreview` returns a permanently-null ref for an unprimed URL, so a gate of "every
    // entry has a value" would blank the message forever. This suite mocks `usePreviewsSettled`, so
    // it covers only the component half; the pending rule is tested in `useLinkPreview.test.ts`.
    resolved.set(img(1).url, img(1));
    seedSettings();
    const wrapper = mount(MessageBody, { props: { text: TWO, segments: [] } });
    expect(wrapper.find('.inline-image').exists()).toBe(true);
  });

  it('does not hide a block already on screen when a URL goes back in flight', async () => {
    // A re-asked transient failure (`runReask`) puts a settled URL back in the pending set;
    // un-revealing would shrink the row under the reader.
    resolved.set(img(1).url, img(1));
    resolved.set(img(2).url, img(2));
    seedSettings();
    const wrapper = mount(MessageBody, { props: { text: TWO, segments: [] } });
    expect(wrapper.find('.mosaic').exists()).toBe(true);

    setInFlight(img(2).url);
    await nextTick();

    expect(wrapper.find('.mosaic').exists()).toBe(true);
  });

  it('survives an unrelated settings write while a URL is back in flight', async () => {
    // `urls` is a computed that allocates a fresh array on any settings write, because the store
    // replaces `values` wholesale. A watcher on array identity would re-gate on an identical URL
    // list and hide the group.
    resolved.set(img(1).url, img(1));
    resolved.set(img(2).url, img(2));
    seedSettings();
    const wrapper = mount(MessageBody, { props: { text: TWO, segments: [] } });
    expect(wrapper.find('.mosaic').exists()).toBe(true);

    // A cache eviction plus a repost re-primes a URL against a fresh null ref, so `settled` goes
    // false under the latch.
    setInFlight(img(2).url);
    useSettingsStore().values = {
      ...useSettingsStore().values,
      'chat.highlight_sound.enabled': true,
    };
    await nextTick();

    expect(wrapper.find('.mosaic').exists()).toBe(true);
  });

  it('shows a URL added by a settings flip that was ALREADY resolved', async () => {
    // `shown` grows in a watcher on `settled`, which Vue runs only when the value changes. An
    // already-cached URL leaves `settled` true before and after, so the watcher alone never
    // admits it.
    const CARD = 'https://news.example/article';
    resolved.set(CARD, preview({ url: CARD, kind: 'page', title: 'A page' }));
    resolved.set(img(1).url, img(1));
    seedSettings({ inlineMedia: false, linkPreviews: true });
    const wrapper = mount(MessageBody, {
      props: { text: `https://e.test/1.png ${CARD}`, segments: [] },
    });
    expect(wrapper.find('.card').exists()).toBe(true);
    expect(wrapper.find('.inline-image').exists()).toBe(false);

    // Nothing goes in flight: the image was resolved all along, just not previewable.
    useSettingsStore().values['chat.inline_media.enabled'] = true;
    await nextTick();

    expect(wrapper.find('.inline-image').exists()).toBe(true);
    expect(wrapper.find('.card').exists()).toBe(true);
  });

  it('holds back only the NEW URLs when a settings flip grows the set', async () => {
    // A settings flip changes `urls` without remounting. The new image must not paint until it
    // settles, and the card already on screen must stay: re-deriving one shared `revealed` flag
    // from `settled` tears down the whole block.
    const CARD = 'https://news.example/article';
    resolved.set(CARD, preview({ url: CARD, kind: 'page', title: 'A page' }));
    seedSettings({ inlineMedia: false, linkPreviews: true });
    const wrapper = mount(MessageBody, {
      props: { text: `https://e.test/1.png ${CARD}`, segments: [] },
    });
    expect(wrapper.find('.card').exists()).toBe(true);

    setInFlight(img(1).url);
    useSettingsStore().values['chat.inline_media.enabled'] = true;
    await nextTick();

    expect(wrapper.find('.inline-image').exists()).toBe(false);
    expect(wrapper.find('.card').exists()).toBe(true);

    answer(img(1));
    await nextTick();
    expect(wrapper.find('.inline-image').exists()).toBe(true);
    expect(wrapper.find('.card').exists()).toBe(true);
  });
});

describe('MessageAttachment — a box that does not depend on bytes', () => {
  beforeEach(() => seedSettings());

  // These assert the class binding; the height is CSS and happy-dom applies no stylesheet.

  const unmeasured = preview({
    url: 'https://e.test/exotic',
    kind: 'image',
    src: '/api/link-preview/media/tokX',
  });

  it('reserves the box on a WRAPPER for every untiled image, measured or not', () => {
    // One test: split apart, the negative `not.toContain` case stays green with the binding
    // deleted. The box is on a handler-less wrapper; on the `<img>` its letterbox would swallow
    // the row tap. ico and bmp arrive with null dimensions and take the flat `.dim-fallback` box.
    const lone = mount(MessageAttachment, { props: { preview: unmeasured } });
    expect(lone.find('.dim-reserve').exists()).toBe(true);
    expect(lone.find('.dim-reserve img.inline-image').exists()).toBe(true);
    expect(lone.find('.dim-reserve').classes()).toContain('dim-fallback');
    expect(lone.find('.dim-reserve').attributes('style')).toBeUndefined();

    // lurker#705: where author CSS sets `width: auto`, width/height attributes reserved 319x240 in
    // Safari but 0x0 in Chrome until decode. The wrapper carries a definite width and the ratio.
    const measured = mount(MessageAttachment, { props: { preview: IMAGE } });
    const box = measured.find('.dim-reserve');
    expect(box.exists()).toBe(true);
    expect(box.classes()).not.toContain('dim-fallback');
    // 800x600: 240 * 4/3 = 320px wide, so the height lands on the 240 cap. The cap is applied to
    // the width because `max-height` cannot bite until the natural width is known.
    expect(box.attributes('style')).toContain('width: 320px');
    expect(box.attributes('style')).toContain('aspect-ratio: 800 / 600');

    // Never upscaled: a 16x16 favicon takes its own width, not the 240px cap.
    const tiny = mount(MessageAttachment, {
      props: { preview: preview({ ...IMAGE, thumbWidth: 16, thumbHeight: 16 }) },
    });
    expect(tiny.find('.dim-reserve').attributes('style')).toContain('width: 16px');

    // The width stays fractional: `aspect-ratio` multiplies a rounding error by h/w, so 13x1200
    // rounded to 3px would be 277px tall against the 240 cap (#737).
    const sliver = mount(MessageAttachment, {
      props: { preview: preview({ ...IMAGE, thumbWidth: 13, thumbHeight: 1200 }) },
    });
    expect(sliver.find('.dim-reserve').attributes('style')).toContain('width: 2.6px');

    // In a mosaic the cell decides the box; the wrapper is `display: contents` and generates none.
    const tile = mount(MessageAttachment, { props: { preview: unmeasured, tiled: true } });
    expect(tile.find('.dim-reserve').exists()).toBe(false);
    expect(tile.find('img').classes()).toContain('tile-item');
    const measuredTile = mount(MessageAttachment, { props: { preview: IMAGE, tiled: true } });
    expect(measuredTile.find('.dim-passthrough').attributes('style')).toBeUndefined();
  });
});

describe('MessageAttachments — the lightbox is a gallery over the whole message', () => {
  beforeEach(() => {
    resolved.clear();
    useMediaViewer().close();
  });

  const img = (n: number) =>
    preview({
      url: `https://e.test/${n}.png`,
      kind: 'image',
      src: `/api/link-preview/media/t${n}`,
      thumbWidth: 800,
      thumbHeight: 600,
    });

  it('opens every image in the mosaic, positioned on the one clicked', async () => {
    for (const n of [1, 2, 3]) resolved.set(img(n).url, img(n));
    seedSettings();
    const wrapper = mount(MessageBody, {
      props: {
        text: 'https://e.test/1.png https://e.test/2.png https://e.test/3.png',
        segments: [],
      },
    });

    await wrapper.findAll('.mosaic img')[1].trigger('click');

    const viewer = useMediaViewer();
    expect(viewer.isOpen.value).toBe(true);
    expect(viewer.count.value).toBe(3);
    expect(viewer.index.value).toBe(1);
    // The proxy path, not the origin: `preview.url` would send the click to the remote host and
    // fail an `http://` image as mixed content. The query gives the lightbox its own decode:
    // Safari 27 sizes a second `<img>` on the same URL to the inline one's (lurker#1163).
    expect(viewer.url.value).toBe('/api/link-preview/media/t2?view=full');
    expect(viewer.items.value.map((i) => i.url)).toEqual([
      '/api/link-preview/media/t1?view=full',
      '/api/link-preview/media/t2?view=full',
      '/api/link-preview/media/t3?view=full',
    ]);
    expect(viewer.hasPrev.value).toBe(true);
    expect(viewer.hasNext.value).toBe(true);
    // Copy link hands over the origin: the proxy path is relative and behind requireAuth.
    expect(viewer.shareUrl.value).toBe('https://e.test/2.png');
    expect(viewer.items.value.map((i) => i.shareUrl)).toEqual([
      'https://e.test/1.png',
      'https://e.test/2.png',
      'https://e.test/3.png',
    ]);
  });

  it('opens a clip’s poster on the ORIGIN url — a player, not a gallery entry', async () => {
    // A clip plays only on a deliberate click, so it goes straight to the origin, not the proxy,
    // and as a gallery of one: the arrow set is pictures.
    const clip = preview({
      url: 'https://cdn.e.test/holiday.mp4',
      kind: 'video',
      mime: 'video/mp4',
      thumb: '/api/link-preview/poster/abc123',
      thumbWidth: 640,
      thumbHeight: 360,
    });
    resolved.set(clip.url, clip);
    seedSettings();
    const wrapper = mount(MessageBody, {
      props: { text: clip.url, segments: [{ text: clip.url, url: clip.url }] },
    });

    await wrapper.find('.media-reserve img').trigger('click');

    const viewer = useMediaViewer();
    expect(viewer.isOpen.value).toBe(true);
    expect(viewer.count.value).toBe(1);
    expect(viewer.url.value).toBe('https://cdn.e.test/holiday.mp4');
    expect(viewer.shareUrl.value).toBe('https://cdn.e.test/holiday.mp4');
    // The server's kind rides along: an extensionless clip would otherwise open as a broken <img>.
    expect(viewer.current.value?.kind).toBe('video');
  });

  it('arrows through the whole message from whichever tile was clicked', async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) resolved.set(img(n).url, img(n));
    seedSettings();
    const wrapper = mount(MessageBody, {
      props: {
        text: [1, 2, 3, 4, 5, 6].map((n) => `https://e.test/${n}.png`).join(' '),
        segments: [],
      },
    });
    expect(wrapper.findAll('.mosaic .tile')).toHaveLength(6);

    await wrapper.findAll('.mosaic img')[3].trigger('click');
    const viewer = useMediaViewer();
    expect(viewer.count.value).toBe(6);
    expect(viewer.index.value).toBe(3);
    expect(viewer.hasNext.value).toBe(true);
  });

  it('carries the origin for a lone image too', () => {
    const one = img(9);
    resolved.set(one.url, one);
    seedSettings();
    const wrapper = mount(MessageBody, { props: { text: one.url, segments: [] } });
    void wrapper.find('.inline-image').trigger('click');
    const viewer = useMediaViewer();
    expect(viewer.url.value).toBe('/api/link-preview/media/t9?view=full');
    expect(viewer.shareUrl.value).toBe('https://e.test/9.png');
  });

  it('opens a lone image as a gallery of one, also through the proxy', () => {
    resolved.set(img(1).url, img(1));
    seedSettings();
    const wrapper = mount(MessageBody, {
      props: { text: 'https://e.test/1.png', segments: [] },
    });
    wrapper.find('img.inline-image').trigger('click');
    expect(useMediaViewer().count.value).toBe(1);
    expect(useMediaViewer().url.value).toBe('/api/link-preview/media/t1?view=full');
  });

  it('does not open anything when the media viewer is switched off', async () => {
    for (const n of [1, 2]) resolved.set(img(n).url, img(n));
    // Hand-built rather than via seedSettings: image_modal must be off.
    setActivePinia(createPinia());
    useConfigStore().features = { linkPreviews: true, bouncer: false, dcc: false, markup: false };
    const settings = useSettingsStore();
    settings.values = {
      'chat.inline_media.enabled': true,
      'chat.link_previews.enabled': true,
      'chat.image_modal.enabled': false,
    };
    settings.loaded = true;
    const wrapper = mount(MessageBody, {
      props: { text: 'https://e.test/1.png https://e.test/2.png', segments: [] },
    });
    await wrapper.findAll('.mosaic img')[0].trigger('click');
    expect(useMediaViewer().isOpen.value).toBe(false);
  });
});

describe('MessageBody — the address gives way to the picture', () => {
  beforeEach(() => resolved.clear());

  const IMG = 'https://e.test/1.png';
  const PAGE = 'https://news.example/article';

  function seedImage() {
    resolved.set(
      IMG,
      preview({
        url: IMG,
        kind: 'image',
        src: '/api/link-preview/media/t1',
        thumbWidth: 800,
        thumbHeight: 600,
      }),
    );
  }

  // The real body split, so the renderer and the resolver parse the same string.
  function mountBody(text: string, opts = {}) {
    seedSettings(opts);
    return mount(MessageBody, {
      props: { text, segments: splitTextByTokens(text, null, null, null) },
    });
  }

  it('drops the address of a message that is nothing but a link', () => {
    seedImage();
    const wrapper = mountBody(IMG);
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(IMG);
  });

  it('drops it from the end of a sentence, and keeps the sentence', () => {
    seedImage();
    const wrapper = mountBody(`look at this ${IMG}`);
    expect(wrapper.text()).toContain('look at this');
    expect(wrapper.text()).not.toContain(IMG);
    expect(wrapper.text().trim()).toBe('look at this');
  });

  it('KEEPS an address with prose on both sides of it', () => {
    seedImage();
    const wrapper = mountBody(`I read ${IMG} this morning`);
    expect(wrapper.text()).toContain(IMG);
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
  });

  it('never takes a CARD its link, because the card is a note ABOUT a page', () => {
    // A card's heading is different text from its URL, which a reader copies before clicking.
    resolved.set(PAGE, preview({ url: PAGE, kind: 'page', title: 'An article' }));
    const wrapper = mountBody(PAGE);
    expect(wrapper.find('.card').exists()).toBe(true);
    expect(wrapper.text()).toContain(PAGE);
  });

  it('keeps the address until the picture is actually on screen', async () => {
    // Hiding the text on `settled` instead would blank the URL before the picture replaced it.
    seedImage();
    setInFlight(IMG);
    const wrapper = mountBody(IMG);
    expect(wrapper.text()).toContain(IMG);
    expect(wrapper.find('img.inline-image').exists()).toBe(false);

    answer(
      preview({
        url: IMG,
        kind: 'image',
        src: '/api/link-preview/media/t1',
        thumbWidth: 800,
        thumbHeight: 600,
      }),
    );
    await nextTick();

    expect(wrapper.text()).not.toContain(IMG);
    expect(wrapper.find('img.inline-image').exists()).toBe(true);
  });

  it('keeps the address of a link that never resolves', () => {
    const wrapper = mountBody(`${IMG} https://e.test/never.png`);
    expect(wrapper.text()).toContain('https://e.test/never.png');
  });

  it('marks an attachments-only body, so the row can top-align its nick', () => {
    // happy-dom applies no stylesheet, so only the class is testable. It selects
    // `align-items: start`; under `baseline` a body with no line box drops the nick down the image.
    seedImage();
    expect(mountBody(IMG).find('.attachments').classes()).toContain('body-only');

    // `words <url>` hides the address but leaves text with a line box, so `baseline` must stay.
    expect(mountBody(`words ${IMG}`).find('.attachments').classes()).not.toContain('body-only');
    expect(mountBody(`I read ${IMG} today`).find('.attachments').classes()).not.toContain(
      'body-only',
    );
  });

  it('renders no preview at all for a bracketed link, and keeps its text', () => {
    seedImage();
    const wrapper = mountBody(`<${IMG}>`);
    expect(wrapper.find('img.inline-image').exists()).toBe(false);
    expect(wrapper.text()).toContain(IMG);
    expect(wrapper.text()).not.toContain('<');
    expect(wrapper.text()).not.toContain('>');
  });
});
