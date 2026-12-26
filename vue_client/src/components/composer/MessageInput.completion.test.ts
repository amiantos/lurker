// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// Tab-completion runs only in response to real key events, so unit tests of
// the candidate builders cannot reach it.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { useNetworksStore } from '../../stores/networks.js';
import { parseModeSpec } from '../../../../shared/channelModes.js';
import { useBuffersStore } from '../../stores/buffers.js';
import { useRecentBuffersStore } from '../../stores/recentBuffers.js';
import { useDraftStore } from '../../stores/drafts.js';
import {
  useComposerOverlay,
  selectNick,
  addressNick,
} from '../../composables/useComposerOverlay.js';
import { useViewport } from '../../composables/useViewport.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useConfigStore } from '../../stores/config.js';
import { useScrollState } from '../../composables/useScrollState.js';
import MessageInput from './MessageInput.vue';
import NickPicker from '../pickers/NickPicker.vue';

// Module-level singleton: a test that sets it to mobile must reset it (afterEach).
const { isMobile } = useViewport();

// socketSendWithAck keeps the real signature: it returns a promise when the
// socket is open, and some tests resolve it to simulate a delivered send.
vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<() => void>(),
  socketSendWithAck: vi.fn<() => Promise<AckResult> | null>(() => null),
  onSocketOpen: vi.fn<() => () => void>(() => () => {}),
}));

// `sendOrToast` fires socketSend; anything wanting delivery confirmation
// (`ackedSend`, so every message-shaped command) uses socketSendWithAck.
import { socketSend, socketSendWithAck, type AckResult } from '../../composables/useSocket.js';

// Draft saves ride the same acknowledged path and are filtered out.
const ackedSends = () =>
  vi
    .mocked(socketSendWithAck)
    .mock.calls.map((c) => (c as unknown[])[0] as Record<string, unknown>)
    .filter((f) => !String(f.type).startsWith('draft-'));

const CHANNELS = ['#apple', '#mango', '#zebra'];
// `mallory` is a second m-nick beside the own nick, so the own-nick test can
// see their order.
const MEMBERS = ['alice', 'alexis', 'bob', 'mallory', 'me'];

function seedStores(activeTarget = '#zebra', recent: string[] = []) {
  // A server that reads `markup` (#1610); without it the composer rewrites the text itself.
  useConfigStore().features.markup = true;
  const networks = useNetworksStore();
  const buffers = useBuffersStore();
  const recentBuffers = useRecentBuffersStore();

  networks.networks = [{ id: 1, name: 'testnet' }] as never;
  networks.states = { 1: { nick: 'me' } } as never;

  for (const target of CHANNELS) {
    buffers.buffers[`1::${target}`] = {
      key: `1::${target}`,
      networkId: 1,
      target,
      members: MEMBERS.map((nick) => ({ nick, modes: [], away: false })),
      messages: [],
    } as never;
  }
  networks.activeKey = `1::${activeTarget}`;
  // Most-recent first; the active buffer always leads.
  recentBuffers.keys = [`1::${activeTarget}`, ...recent.map((t) => `1::${t}`)];
  return { networks, buffers, recentBuffers };
}

// Unmounted in afterEach: onMounted adds a window listener and registers with
// the setComposerOverlayHandlers singleton, so a leaked mount stays wired to
// the overlay handlers.
let mounted: VueWrapper[] = [];

async function mountComposer() {
  const wrapper = mount(MessageInput, { attachTo: document.body });
  mounted.push(wrapper);
  await flush();
  const textarea = wrapper.find('textarea');
  expect(textarea.exists()).toBe(true);
  return { wrapper, textarea, el: textarea.element as HTMLTextAreaElement };
}

// Lets Vue's render and applyCompletion's queueMicrotask (which parks the
// caret and records it on the session) run before the next keystroke.
async function flush() {
  await new Promise((r) => setTimeout(r, 0));
}

async function type(el: HTMLTextAreaElement, value: string) {
  el.value = value;
  el.setSelectionRange(value.length, value.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await flush();
}

async function tab(el: HTMLTextAreaElement, opts: { shift?: boolean } = {}) {
  el.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Tab', shiftKey: !!opts.shift, bubbles: true }),
  );
  await flush();
}

// While composing, the DOM value updates per keystroke but v-model would not
// track it (vModelText bails on `el.composing`), so the composer binds
// `:value` + `@input`. Android soft keyboards compose every word.
function composeStart(el: HTMLTextAreaElement) {
  el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
}

// Fires compositionend alone, with no trailing `input`: the case the
// composer's compositionend listener covers.
async function commitComposition(el: HTMLTextAreaElement) {
  el.dispatchEvent(new Event('compositionend', { bubbles: true }));
  await flush();
}

describe('MessageInput Tab-completion', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
    isMobile.value = false;
  });

  describe('channels', () => {
    it('offers the channel you are in first, not the alphabetical first', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '#');
      await tab(el);

      expect(el.value).toBe('#zebra ');
    });

    it('cycles through the candidates on repeat Tab', async () => {
      // Regression: the commit's trailing space left no token under the caret for
      // the second Tab.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '#');
      await tab(el);
      expect(el.value).toBe('#zebra ');

      await tab(el);
      expect(el.value).toBe('#apple ');

      await tab(el);
      expect(el.value).toBe('#mango ');

      await tab(el);
      expect(el.value).toBe('#zebra ');
    });

    it('walks backwards on Shift+Tab', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '#');
      await tab(el);
      await tab(el, { shift: true });

      expect(el.value).toBe('#mango ');
    });

    it('orders the cycle by recency, then alphabetically', async () => {
      // #mango is the previous buffer; #apple is unvisited.
      seedStores('#zebra', ['#mango']);
      const { el } = await mountComposer();

      await type(el, '#');
      await tab(el);
      expect(el.value).toBe('#zebra ');
      await tab(el);
      expect(el.value).toBe('#mango ');
      await tab(el);
      expect(el.value).toBe('#apple ');
    });

    it('completes mid-sentence without disturbing the surrounding text', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, 'join #a');
      await tab(el);

      expect(el.value).toBe('join #apple ');
      // #apple is the sole match for "#a", so the cycle stays on it.
      await tab(el);
      expect(el.value).toBe('join #apple ');
    });
  });

  describe('nicks', () => {
    it('cycles nicks picked through the @ picker', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, 'hey @al');
      await tab(el);
      expect(el.value).toBe('hey alexis ');

      await tab(el);
      expect(el.value).toBe('hey alice ');
    });

    it('keeps the addressing colon across a cycle at line start', async () => {
      // The ': ' suffix rides on the session; re-deriving it per cycle dropped it.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '@al');
      await tab(el);
      expect(el.value).toBe('alexis: ');

      await tab(el);
      expect(el.value).toBe('alice: ');
    });

    // The setting (#835) stores the mark alone; the space is always appended. The
    // four tests below cover the four paths that seed a line-start session:
    // picker, in-place Tab, strip, Reply.
    it('takes the addressing punctuation from the setting, across the cycle', async () => {
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = ',';
      const { el } = await mountComposer();

      await type(el, '@al');
      await tab(el);
      expect(el.value).toBe('alexis, ');

      await tab(el);
      expect(el.value).toBe('alice, ');
    });

    it('addresses with a bare space when the punctuation setting is empty', async () => {
      // In-place Tab appends nothing mid-line, so it is the path most likely to
      // drop the space when handed ''.
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = '';
      const { el } = await mountComposer();

      await type(el, 'al');
      await tab(el);
      expect(el.value).toBe('alexis ');
    });

    it('applies the setting to a strip pick at line start', async () => {
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = ';';
      isMobile.value = true;
      const { el } = await mountComposer();

      await type(el, 'al');
      selectNick('alexis');
      await flush();
      expect(el.value).toBe('alexis; ');
    });

    it('applies the setting to Reply, and recognises an already-addressed draft', async () => {
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = ',';
      const { el } = await mountComposer();

      await type(el, 'sure');
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob, sure');

      // A second Reply must not stack a second `bob, `: the check compares against
      // the configured suffix.
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob, sure');
    });

    it('Reply recognises a draft addressed under another form', async () => {
      // A draft can predate a settings change or come from a client with its own
      // form (iOS writes `nick: `, and drafts sync); any punctuation after the
      // nick counts.
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = ',';
      const { el } = await mountComposer();

      await type(el, 'bob: sure');
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob: sure');
    });

    it('Reply still addresses a draft that merely opens with the nick as a word', async () => {
      // "will" is a nick and a word. Under a non-empty suffix the
      // already-addressed check must demand punctuation, not just the nick.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, 'will you come?');
      addressNick('will');
      await flush();
      expect(el.value).toBe('will: will you come?');
    });

    it('Reply does not mistake a longer nick for the addressed one', async () => {
      // The mark run must exclude nick characters: Unicode letters (`\w` is
      // ASCII-only) and the RFC specials.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, 'bob_: hi');
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob: bob_: hi');

      await type(el, 'bobł hi');
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob: bobł hi');
    });

    it('under an empty suffix, a draft opening with the nick already counts as addressed', async () => {
      // With an empty suffix the addressed form and the nick-as-a-word form are
      // the same text.
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = '';
      const { el } = await mountComposer();

      await type(el, 'bob is wrong');
      addressNick('bob');
      await flush();
      expect(el.value).toBe('bob is wrong');
    });

    it('drops trailing whitespace typed into the setting instead of doubling it', async () => {
      // `, ` mirrors the `nick: ` form the description shows; a quoted " " from
      // /set asks for space only.
      seedStores('#zebra');
      useSettingsStore().values['input.completion.nick_suffix'] = ', ';
      const { el } = await mountComposer();

      await type(el, '@al');
      await tab(el);
      expect(el.value).toBe('alexis, ');

      useSettingsStore().values['input.completion.nick_suffix'] = ' ';
      await type(el, 'bo');
      await tab(el);
      expect(el.value).toBe('bob ');
    });

    it('offers your own nick last', async () => {
      // Both m-nicks match "@m" (#1496).
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '@m');
      // The picker lists bottom-up, nearest the input first.
      const rows = [...document.querySelectorAll('.vertical-popover .row')]
        .map((r) => r.textContent?.replace(/\s+/g, ' ').trim() ?? '')
        .toReversed();
      expect(rows).toEqual(['mallory', 'me']);
      await tab(el);
      expect(el.value).toBe('mallory: ');
      await tab(el);
      expect(el.value).toBe('me: ');
    });

    it('completes an @-token in place once the picker is dismissed', async () => {
      // Escape closes the picker and Tab falls through to in-place completion,
      // which must strip the '@' before matching nicks.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, 'hey @al');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await flush();

      await tab(el);
      expect(el.value).toBe('hey alexis');
    });
  });

  describe('session staleness', () => {
    it('does not rewrite the wrong span after the caret moves', async () => {
      // A click moves the caret with no keydown to reset the session; applying it
      // would splice the pick in at the old offsets.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '#');
      await tab(el);
      expect(el.value).toBe('#zebra ');

      // No token under the caret at the start, so Tab must leave the text alone.
      el.setSelectionRange(0, 0);
      await tab(el);

      expect(el.value).toBe('#zebra ');
    });
  });

  // A mobile keyboard composes each whole word, and v-model would drop every
  // input event meanwhile. No test accepts with Enter: a soft-keyboard Enter
  // has `isComposing === true`, which the suggester key handlers ignore.
  describe('IME composition', () => {
    it('keeps the model tracking the textarea', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();
      const drafts = useDraftStore();

      composeStart(el);
      await type(el, 'hi');

      expect(drafts.forBuffer(1, '#zebra')).toBe('hi');
    });

    it('leaves the Send button usable during the first composed word', async () => {
      // hasComposerContent reads the model and the soft-keyboard Enter is ignored
      // while composing, so a stale model makes a one-word message unsendable.
      seedStores('#zebra');
      const { wrapper, el } = await mountComposer();

      composeStart(el);
      await type(el, 'hi');

      expect(wrapper.find('.send-btn').attributes('disabled')).toBeUndefined();
    });

    it('filters the @ picker while a composition is in flight', async () => {
      seedStores('#zebra');
      const { wrapper, el } = await mountComposer();

      // '@' commits on its own (punctuation ends the composing run), so the
      // picker opens unfiltered.
      await type(el, '@');
      composeStart(el);
      await type(el, '@b');

      expect(wrapper.findComponent(NickPicker).props('query')).toBe('b');
    });

    it('opens the mobile nick strip while a composition is in flight', async () => {
      // The mobile strip is driven only by refreshPicker.
      seedStores('#zebra');
      isMobile.value = true;
      const { el } = await mountComposer();
      const overlay = useComposerOverlay();

      composeStart(el);
      await type(el, 'bo');

      expect(overlay.nickOpen).toBe(true);
      expect(overlay.nickItems.map((i) => i.nick)).toEqual(['bob']);
    });

    it('writes a tapped pick through to the textarea mid-composition', async () => {
      // v-model would skip its DOM write while composing and keep the pick off
      // screen.
      seedStores('#zebra');
      isMobile.value = true;
      const { el } = await mountComposer();
      const drafts = useDraftStore();

      composeStart(el);
      await type(el, 'hey bo');
      // What tapping a chip on the strip does.
      selectNick('bob');
      await flush();

      expect(el.value).toBe('hey bob ');
      expect(drafts.forBuffer(1, '#zebra')).toBe('hey bob ');
    });

    it('clears the textarea when a message is sent mid-composition', async () => {
      // A clear that lands in the model only leaves the sent text on screen, and
      // the next composed keystroke adopts it as the draft again.
      seedStores('#zebra');
      const { wrapper, el } = await mountComposer();
      const drafts = useDraftStore();
      // Once, so the file-wide `() => null` default returns for the next test.
      vi.mocked(socketSendWithAck).mockReturnValueOnce(Promise.resolve({ ok: true }) as never);

      composeStart(el);
      await type(el, 'hi');
      await wrapper.find('.send-btn').trigger('click');
      await flush();

      expect(el.value).toBe('');
      await type(el, 'x');
      expect(drafts.forBuffer(1, '#zebra')).toBe('x');
    });

    it('does not leak a composed draft into the next buffer on a switch', async () => {
      // A stale textarea would let the next composed keystroke overwrite the new
      // buffer's draft.
      seedStores('#zebra');
      const networks = useNetworksStore();
      const drafts = useDraftStore();
      const { el } = await mountComposer();
      drafts.drafts['1::#apple'] = 'apple draft';

      composeStart(el);
      await type(el, 'zebra text');

      networks.activeKey = '1::#apple';
      await flush();

      expect(el.value).toBe('apple draft');
      expect(drafts.forBuffer(1, '#apple')).toBe('apple draft');
      expect(drafts.forBuffer(1, '#zebra')).toBe('zebra text');
    });

    it('keeps tracking after the composition commits', async () => {
      // The input events on either side carry the text, so the commit itself
      // changes nothing.
      seedStores('#zebra');
      const { el } = await mountComposer();
      const drafts = useDraftStore();

      composeStart(el);
      await type(el, 'hi');
      await commitComposition(el);

      expect(drafts.forBuffer(1, '#zebra')).toBe('hi');

      await type(el, 'hi there');
      expect(drafts.forBuffer(1, '#zebra')).toBe('hi there');
    });

    it('resyncs on compositionend when the commit fires no input event', async () => {
      // Binding :value + @input gets no synthetic `input` on compositionend, and
      // engines disagree on whether a commit or cancel fires one; without the
      // listener the model stays on the preedit.
      seedStores('#zebra');
      const { el } = await mountComposer();
      const drafts = useDraftStore();

      composeStart(el);
      await type(el, 'ami');
      // The IME swaps its preedit for the committed text and fires only
      // compositionend.
      el.value = 'amiantos';
      await commitComposition(el);

      expect(drafts.forBuffer(1, '#zebra')).toBe('amiantos');
    });

    it('keeps tracking after a pick, without waiting for the composition to end', async () => {
      // The splice forges no compositionend; the composer's own input listener
      // keeps the model moving.
      seedStores('#zebra');
      isMobile.value = true;
      const { el } = await mountComposer();
      const drafts = useDraftStore();

      composeStart(el);
      await type(el, 'hey bo');
      selectNick('bob');
      await flush();

      await type(el, 'hey bob !');

      expect(drafts.forBuffer(1, '#zebra')).toBe('hey bob !');
    });

    it('drops a remote draft update aimed at the buffer being composed into', async () => {
      // The store's composing mark guards the focused textarea against a remote
      // draft-updated repaint under a live preedit; it must hold after the
      // debounce flush disarms `pending`.
      seedStores('#zebra');
      const { el } = await mountComposer();
      const drafts = useDraftStore();
      drafts.resetTimers(); // clear any composing mark leaked by earlier tests

      composeStart(el);
      await type(el, 'hei');
      drafts.applyRemoteUpdate(1, '#zebra', 'clobber from another device');
      expect(drafts.forBuffer(1, '#zebra')).toBe('hei');

      // The guard is scoped to the composition, not sticky.
      await commitComposition(el);
      vi.mocked(socketSendWithAck).mockReturnValueOnce(Promise.resolve({ ok: true }) as never);
      drafts.flushBuffer(1, '#zebra');
      await flush(); // the server's answer: the buffer is no longer held
      drafts.applyRemoteUpdate(1, '#zebra', 'now it lands');
      expect(drafts.forBuffer(1, '#zebra')).toBe('now it lands');
    });

    it('defers the debounced draft flush until the composition ends', async () => {
      // A mid-word pause must not flush raw preedit as the cross-device draft.
      // Mount and helpers run under real timers: flush() awaits a setTimeout,
      // which hangs under fake ones. The fake-timer window is synchronous only.
      seedStores('#zebra');
      const { el } = await mountComposer();
      const drafts = useDraftStore();
      drafts.resetTimers();
      vi.mocked(socketSendWithAck).mockClear();
      vi.useFakeTimers();
      try {
        el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        el.value = 'nihongo';
        el.setSelectionRange(7, 7);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        vi.advanceTimersByTime(5000);
        const draftSets = () =>
          vi
            .mocked(socketSendWithAck)
            .mock.calls.filter((c) => ((c as unknown[])[0] as any)?.type === 'draft-set');
        expect(draftSets()).toHaveLength(0);

        el.dispatchEvent(new Event('compositionend', { bubbles: true }));
        vi.advanceTimersByTime(5000);
        expect(draftSets()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores the Enter that confirms a composition on Safari (keyCode 229)', async () => {
      // Safari fires compositionend first, then the confirming Enter's keydown
      // with isComposing false but keyCode 229.
      seedStores('#zebra');
      const { el } = await mountComposer();
      useDraftStore().resetTimers();
      vi.mocked(socketSendWithAck).mockClear();
      await type(el, 'sent by mistake');

      const enter229 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(enter229, 'keyCode', { value: 229 });
      el.dispatchEvent(enter229);
      await flush();

      expect(socketSendWithAck).not.toHaveBeenCalled();
      expect(useDraftStore().forBuffer(1, '#zebra')).toBe('sent by mistake');
    });

    it('keeps Cmd+B from splicing formatting codes under a live preedit', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();
      useDraftStore().resetTimers();

      composeStart(el);
      await type(el, 'bo');
      const cmdB = new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true });
      Object.defineProperty(cmdB, 'isComposing', { value: true });
      el.dispatchEvent(cmdB);
      await flush();

      expect(el.value.includes('\u0002')).toBe(false); // \u0002 = mIRC bold
      expect(useDraftStore().forBuffer(1, '#zebra')).toBe('bo');
      await commitComposition(el);
    });
  });
});

describe('MessageInput command dispatch', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(socketSend).mockClear();
    vi.mocked(socketSendWithAck).mockClear();
    // sendOrToast toasts a failure on a falsy return.
    vi.mocked(socketSend).mockReturnValue(true as never);
    // ackedSend bails on a null return, before the payload matters.
    vi.mocked(socketSendWithAck).mockReturnValue(Promise.resolve({ ok: true }) as never);
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  // The flush lets submit()'s async body reach socketSend.
  async function enter(el: HTMLTextAreaElement) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
  }

  it('/part [reason] leaves the current channel with that reason', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/part heading out');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith({
      type: 'part',
      networkId: 1,
      channel: '#zebra',
      reason: 'heading out',
    });
  });

  // #809: the composer clears before the ACK, so a not-connected send would
  // otherwise lose the typed text.
  describe('a failed send comes back to the composer', () => {
    async function failingSend(input: string) {
      seedStores('#zebra');
      vi.mocked(socketSendWithAck).mockReturnValue(
        Promise.resolve({ ok: false, error: 'not-connected' }) as never,
      );
      const drafts = useDraftStore();
      const { el } = await mountComposer();
      await type(el, input);
      await enter(el);
      await flush();
      return drafts;
    }

    it('restores a plain message as the buffer draft', async () => {
      const drafts = await failingSend('hello there');
      expect(drafts.forBuffer(1, '#zebra')).toBe('hello there');
    });

    it('restores the whole typed line for a command, not just its body', async () => {
      const drafts = await failingSend('/me waves');
      expect(drafts.forBuffer(1, '#zebra')).toBe('/me waves');
    });

    it('restores a /notice to the buffer it was TYPED IN, not to its target', async () => {
      const drafts = await failingSend('/notice bob psst');
      expect(drafts.forBuffer(1, '#zebra')).toBe('/notice bob psst');
      expect(drafts.forBuffer(1, 'bob')).toBe('');
    });

    it('never clobbers text typed while the ACK was in flight', async () => {
      seedStores('#zebra');
      let settle: (r: { ok: boolean; error: string }) => void = () => {};
      vi.mocked(socketSendWithAck).mockReturnValue(
        new Promise((r) => {
          settle = r as typeof settle;
        }) as never,
      );
      const drafts = useDraftStore();
      const { el } = await mountComposer();
      await type(el, 'first');
      await enter(el);
      await type(el, 'second thoughts');
      settle({ ok: false, error: 'not-connected' });
      await flush();
      expect(drafts.forBuffer(1, '#zebra')).toBe('second thoughts');
    });
  });

  // #785: /disconnect shares /quit's intentional-disconnect path, which sets irc-framework's
  // requested_disconnect flag so the close does not trigger an auto-reconnect.
  it.each([
    ['/quit', undefined],
    ['/disconnect', undefined],
    ['/disconnect back later', 'back later'],
  ])('%s stops the network instead of going out as a raw line', async (input, reason) => {
    seedStores('#zebra');
    const networks = useNetworksStore();
    const disconnect = vi
      .spyOn(networks, 'disconnect')
      .mockResolvedValue(undefined as unknown as void);
    const { el } = await mountComposer();

    await type(el, input);
    await enter(el);

    expect(disconnect).toHaveBeenCalledWith(1, reason);
    expect(socketSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw' }));
  });

  it('reports a failed /disconnect in the buffer rather than swallowing it', async () => {
    seedStores('#zebra');
    const networks = useNetworksStore();
    vi.spyOn(networks, 'disconnect').mockRejectedValue(new Error('network is paused'));
    const buffers = useBuffersStore();
    const pushMessage = vi.spyOn(buffers, 'pushMessage');
    const { el } = await mountComposer();

    await type(el, '/disconnect');
    await enter(el);
    await flush();

    expect(pushMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: '/disconnect failed: network is paused' }),
    );
  });

  it('/part <#chan> [reason] retargets the named channel', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/part #mango cya');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith({
      type: 'part',
      networkId: 1,
      channel: '#mango',
      reason: 'cya',
    });
  });

  it('a bare /part leaves the current channel with no reason', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/part');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith({
      type: 'part',
      networkId: 1,
      channel: '#zebra',
      reason: '',
    });
  });

  describe('||spoiler|| markup in commands (#652)', () => {
    // The server does the rewriting (#1610). The composer only asks for it: a chat
    // send carries the typed text and `markup`, a non-chat command carries neither.
    it('/me asks for its ACTION body to be read', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/me says ||surprise||');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'action',
        networkId: 1,
        target: '#zebra',
        text: 'says ||surprise||',
        markup: 'spoiler',
      });
    });

    it('/msg asks for its body to be read, and never the recipient', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/msg bob ||surprise||');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'send',
        networkId: 1,
        target: 'bob',
        text: '||surprise||',
        markup: 'spoiler',
      });
    });

    it('/notice asks for its NOTICE body to be read', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/notice bob ||surprise||');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'notice',
        networkId: 1,
        target: 'bob',
        text: '||surprise||',
        markup: 'spoiler',
      });
    });

    it('/shrug asks for its text to be read, kaomoji and all', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/shrug ||surprise||');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'send',
        networkId: 1,
        target: '#zebra',
        text: '||surprise|| ¯\\_(ツ)_/¯',
        markup: 'spoiler',
      });
    });

    // `markup` is opt-in per command: these send a raw PRIVMSG to a service, usually
    // `identify <password>`, which must not be rewritten.
    it('/ns and /cs send their body VERBATIM', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/ns identify hunter||2||');
      await enter(el);
      expect(socketSend).toHaveBeenCalledWith({
        type: 'raw',
        networkId: 1,
        issuingTarget: '#zebra',
        line: 'PRIVMSG NickServ :identify hunter||2||',
      });

      await type(el, '/cs op #zebra ||x||');
      await enter(el);
      expect(socketSend).toHaveBeenCalledWith({
        type: 'raw',
        networkId: 1,
        issuingTarget: '#zebra',
        line: 'PRIVMSG ChanServ :op #zebra ||x||',
      });
    });

    // The split estimator drives the outgoing-flood gate: a body it counts as more than one chunk
    // is held for confirmation. 150 one-letter words at MESSAGE_MAX_BYTES 350 are 299 bytes once
    // the send path collapses the separators (one chunk), 448 with the doubled spaces (two).
    it('does not stall a /msg whose extra bytes are whitespace the send path collapses', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      const body = Array.from({ length: 150 }, () => 'a').join('  ');
      await type(el, `/msg bob ${body}`);
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'send',
        networkId: 1,
        target: 'bob',
        text: Array.from({ length: 150 }, () => 'a').join(' '),
        markup: 'spoiler',
      });
    });

    // The trailing space is expected: `/\s+/` on a string ending in whitespace yields a final
    // empty element, which `join(' ')` turns back into one space.
    it('counts a /msg body the way the send path builds it', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/msg bob   hello   world  ');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'send',
        networkId: 1,
        target: 'bob',
        text: 'hello world ',
        markup: 'spoiler',
      });
    });

    it('sends a body with no markup in it the same way', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/me waves');
      await enter(el);

      expect(socketSendWithAck).toHaveBeenCalledWith({
        type: 'action',
        networkId: 1,
        target: '#zebra',
        text: 'waves',
        markup: 'spoiler',
      });
    });
  });

  // Finds the raw call by its verb: the composer also fires typing/draft sends around a
  // submit, so an unfiltered `.at(-1)` is whichever of those landed last.
  const rawLine = (verb: string): string | undefined =>
    vi
      .mocked(socketSend)
      .mock.calls.map(([p]) => p as { type?: string; line?: string })
      .filter((p) => p?.type === 'raw' && p.line?.startsWith(verb))
      .at(-1)?.line;

  // Where a command's first argument may be free text, `+`, `!` and `&` address a channel
  // only when one by that name is open. `#` always does.
  describe('channel-vs-free-text arguments (#724)', () => {
    it('/part &local parts that channel when it exists', async () => {
      const { buffers } = seedStores('#zebra');
      buffers.buffers['1::&local'] = {
        key: '1::&local',
        networkId: 1,
        target: '&local',
        members: [],
        messages: [],
      } as never;
      const { el } = await mountComposer();

      await type(el, '/part &local');
      await enter(el);

      expect(socketSend).toHaveBeenCalledWith({
        type: 'part',
        networkId: 1,
        channel: '&local',
        reason: '',
      });
    });

    it('/part +brb leaves the CURRENT channel with that reason', async () => {
      // No `+brb` buffer exists, so the argument is prose.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/part +brb');
      await enter(el);

      expect(socketSend).toHaveBeenCalledWith({
        type: 'part',
        networkId: 1,
        channel: '#zebra',
        reason: '+brb',
      });
    });

    it('/topic !!! maintenance !!! sets the current channel topic', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/topic !!! maintenance !!!');
      await enter(el);

      expect(rawLine('TOPIC')).toBe('TOPIC #zebra :!!! maintenance !!!');
    });

    it('/mode +local +m targets the channel, not the current buffer flags', async () => {
      // `+local` reads both as flags and as a channel name. An open buffer by that name makes
      // it a channel.
      const { buffers } = seedStores('#zebra');
      buffers.buffers['1::+local'] = {
        key: '1::+local',
        networkId: 1,
        target: '+local',
        members: [],
        messages: [],
      } as never;
      const { el } = await mountComposer();

      await type(el, '/mode +local +m');
      await enter(el);

      expect(rawLine('MODE')).toBe('MODE +local +m');
    });

    it('/mode +m still applies flags to the current channel', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/mode +m');
      await enter(el);

      expect(rawLine('MODE')).toBe('MODE #zebra +m');
    });

    it('/kick &local bob still takes the channel-first form', async () => {
      // /kick's first argument is never prose, so it uses the plain prefix test and needs no
      // open buffer.
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/kick &local bob rude');
      await enter(el);

      expect(rawLine('KICK')).toBe('KICK &local bob :rude');
    });
  });

  describe('mode shortcuts (#727)', () => {
    const rawLines = (verb: string): string[] =>
      vi
        .mocked(socketSend)
        .mock.calls.map(([p]) => p as { type?: string; line?: string })
        .filter((p) => p?.type === 'raw' && !!p.line?.startsWith(verb))
        .map((p) => p.line!);

    function withSpec(
      networks: ReturnType<typeof useNetworksStore>,
      options: Record<string, unknown>,
    ) {
      networks.states[1] = { ...networks.states[1], modeSpec: parseModeSpec(options) } as never;
    }

    beforeEach(() => {
      vi.mocked(socketSend).mockReturnValue(true);
    });

    it('/op splits at the network MODES', async () => {
      const { networks } = seedStores('#zebra');
      withSpec(networks, { MODES: '2' });
      const { el } = await mountComposer();

      await type(el, '/op alice bob mallory');
      await enter(el);

      expect(rawLines('MODE')).toEqual(['MODE #zebra +oo alice bob', 'MODE #zebra +o mallory']);
    });

    it('/op keeps to the default 3 before the network has said', async () => {
      seedStores('#zebra');
      const { el } = await mountComposer();

      await type(el, '/op a b c d');
      await enter(el);

      expect(rawLines('MODE')).toEqual(['MODE #zebra +ooo a b c', 'MODE #zebra +o d']);
    });

    it('/quiet sends +q where q is a quiet list', async () => {
      const { networks } = seedStores('#zebra');
      // solanum: q is a quiet list, and PREFIX has only ops and voices.
      withSpec(networks, {
        CHANMODES: ['eIbq', 'k', 'flj', 'imnst'],
        PREFIX: [
          { mode: 'o', symbol: '@' },
          { mode: 'v', symbol: '+' },
        ],
      });
      const { el } = await mountComposer();

      await type(el, '/quiet troll');
      await enter(el);

      expect(rawLines('MODE')).toEqual(['MODE #zebra +q troll']);
    });

    it('/quiet refuses where +q is the owner rank', async () => {
      // InspIRCd / Unreal: q is a PREFIX mode, not a list.
      const { networks, buffers } = seedStores('#zebra');
      withSpec(networks, {
        CHANMODES: ['beI', 'k', 'l', 'imnst'],
        PREFIX: [
          { mode: 'q', symbol: '~' },
          { mode: 'o', symbol: '@' },
        ],
      });
      const { el } = await mountComposer();

      await type(el, '/quiet bob');
      await enter(el);

      expect(rawLines('MODE')).toEqual([]);
      const texts = buffers.buffers['1::#zebra'].messages.map((m) => m.text);
      expect(texts).toContain('this network has no +q quiet list');
    });
  });

  // #412: without the alias, `/p cya` falls through to `default:` and goes out as a raw IRC line.
  it('/p is an alias for /part, reason parsing and all', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/p heading out');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith({
      type: 'part',
      networkId: 1,
      channel: '#zebra',
      reason: 'heading out',
    });
  });

  // The reason is sliced with `line.slice(1 + cmd.length)`; a hardcoded length would
  // mis-slice the shorter alias.
  it('/p <#chan> [reason] retargets like /part does', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/p #mango cya');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith({
      type: 'part',
      networkId: 1,
      channel: '#mango',
      reason: 'cya',
    });
  });

  // Uses a channel outside the seeded set: joinOrActivate only activates a buffer
  // that is already open and joined, and sends no JOIN.
  it('/j is an alias for /join', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/j #brandnew');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'join', networkId: 1, channel: '#brandnew' }),
    );
  });

  it('/j applies the same #-prefix normalization as /join', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/j brandnew');
    await enter(el);

    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'join', channel: '#brandnew' }),
    );
  });

  // #532: a plain message, not an ACTION.
  it('/shrug says the kaomoji after your text', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/shrug no idea');
    await enter(el);

    expect(socketSendWithAck).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'send',
        networkId: 1,
        target: '#zebra',
        text: 'no idea ¯\\_(ツ)_/¯',
      }),
    );
  });

  // /shrug produces a PRIVMSG body, so bodyForSplit has to count it for the split gate.
  it('gates a long /shrug behind the split confirmation, like plain text', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, `/shrug ${'x'.repeat(900)}`);
    await enter(el);
    expect(ackedSends()).toHaveLength(0);

    await enter(el);
    expect(ackedSends()).toHaveLength(1);
  });

  it('a bare /shrug sends the kaomoji alone, with no leading space', async () => {
    seedStores('#zebra');
    const { el } = await mountComposer();

    await type(el, '/shrug');
    await enter(el);

    expect(socketSendWithAck).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'send', text: '¯\\_(ツ)_/¯' }),
    );
  });
});

// Driven through real keystrokes: only submit() assembles the setting, the
// draft's kind and the detached state. The observable is useScrollState's
// token, the signal MessageList watches.
describe('scroll position on send (#628)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
    vi.mocked(socketSendWithAck).mockReturnValue(null);
  });

  async function enter(el: HTMLTextAreaElement) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
  }

  function keepPosition(on: boolean) {
    useSettingsStore().values['chat.keep_position_on_send'] = on;
  }

  // The shared mock returns null, which submit() reads as a closed socket,
  // bailing before commitInput.
  function allowSend() {
    vi.mocked(socketSendWithAck).mockReturnValue(Promise.resolve({ ok: true }));
  }

  const token = () => useScrollState().scrollToBottomToken.value;

  it('re-pins to the bottom by default', async () => {
    seedStores('#zebra');
    allowSend();
    const { el } = await mountComposer();

    await type(el, 'hello');
    const before = token();
    await enter(el);

    expect(token()).toBeGreaterThan(before);
  });

  it('leaves the viewport alone when the setting is on', async () => {
    seedStores('#zebra');
    keepPosition(true);
    allowSend();
    const { el } = await mountComposer();

    await type(el, 'hello');
    const before = token();
    await enter(el);

    expect(token()).toBe(before);
    expect(socketSendWithAck).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'send', text: 'hello' }),
    );
  });

  it('re-pins for a command even with the setting on', async () => {
    // /commands answers with id-less localInfo rows the "N new ↓" badge never
    // counts, so keeping place would hide the answer below the fold.
    seedStores('#zebra');
    keepPosition(true);
    const { el } = await mountComposer();

    await type(el, '/commands');
    const before = token();
    await enter(el);

    expect(token()).toBeGreaterThan(before);
  });

  // One case per way a command puts something on the wire; classifying by
  // verb misses /slap and /jitsi.
  it.each([
    ['/me waves', 'action'],
    ['/slap bob', 'action'],
    ['/jitsi', 'send'],
  ])('treats %s as the send it is, not a command', async (draft, wireType) => {
    seedStores('#zebra');
    keepPosition(true);
    allowSend();
    const { el } = await mountComposer();

    await type(el, draft);
    const before = token();
    await enter(el);

    expect(token()).toBe(before);
    // Positive control: a command that never reached commitInput would leave
    // the token unchanged too.
    expect(socketSendWithAck).toHaveBeenCalledWith(expect.objectContaining({ type: wireType }));
  });

  it('rejoins live when the send came from a detached slice', async () => {
    // A detached buffer holds the live tail out of the log, so the sent message
    // could never appear in the slice.
    const { buffers } = seedStores('#zebra');
    buffers.buffers['1::#zebra'].detached = true;
    keepPosition(true);
    allowSend();
    const reattach = vi.spyOn(buffers, 'reattachToLive').mockReturnValue(true);
    const { el } = await mountComposer();

    await type(el, 'hello');
    const before = token();
    await enter(el);

    expect(reattach).toHaveBeenCalledWith(1, '#zebra');
    expect(token()).toBeGreaterThan(before);
  });

  it('does not rejoin live for a command run from a detached slice', async () => {
    // A command sends nothing to the live tail, so the history slice stays.
    const { buffers } = seedStores('#zebra');
    buffers.buffers['1::#zebra'].detached = true;
    const reattach = vi.spyOn(buffers, 'reattachToLive').mockReturnValue(true);
    const { el } = await mountComposer();

    await type(el, '/commands');
    await enter(el);

    expect(reattach).not.toHaveBeenCalled();
  });

  it('keeps the place of a reader scrolled back past the ring, with the setting on', async () => {
    // Not a jump (#1711): the reader the setting is for.
    const { buffers } = seedStores('#zebra');
    Object.assign(buffers.buffers['1::#zebra'], { detached: true, pagedAway: true });
    keepPosition(true);
    allowSend();
    const reattach = vi.spyOn(buffers, 'reattachToLive').mockReturnValue(true);
    const { el } = await mountComposer();

    await type(el, 'hello');
    const before = token();
    await enter(el);

    expect(token()).toBe(before);
    expect(reattach).not.toHaveBeenCalled();
    expect(socketSendWithAck).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello' }));
  });

  it('owes the return when a send from past the ring meets a page in flight', async () => {
    const { buffers } = seedStores('#zebra');
    const buf = buffers.buffers['1::#zebra'];
    Object.assign(buf, { detached: true, pagedAway: true, loadingHistory: true });
    allowSend();
    const { el } = await mountComposer();

    await type(el, 'hello');
    await enter(el);

    expect(buf.returnOwed).toBe(true);
  });

  it('goes to the present for a command run from past the ring', async () => {
    // Its output waits there (#1711).
    const { buffers } = seedStores('#zebra');
    Object.assign(buffers.buffers['1::#zebra'], { detached: true, pagedAway: true });
    const reattach = vi.spyOn(buffers, 'reattachToLive').mockReturnValue(true);
    const { el } = await mountComposer();

    await type(el, '/commands');
    await enter(el);

    expect(reattach).toHaveBeenCalledWith(1, '#zebra');
    expect(buffers.buffers['1::#zebra'].heldLocal?.length).toBeGreaterThan(0);
  });

  it('stays put when the rejoin request could not go out', async () => {
    // reattachToLive returns false while another history page is in flight; the
    // buffer stays detached and the message is not loaded.
    const { buffers } = seedStores('#zebra');
    buffers.buffers['1::#zebra'].detached = true;
    allowSend();
    const reattach = vi.spyOn(buffers, 'reattachToLive').mockReturnValue(false);
    const { el } = await mountComposer();

    await type(el, 'hello');
    const before = token();
    await enter(el);

    expect(token()).toBe(before);
    // Positive control: the send reached the detached branch.
    expect(reattach).toHaveBeenCalled();
  });

  // Server precedence: the user's setting, the instance's, then the public one (#527).
  describe('/jitsi', () => {
    async function room(): Promise<string> {
      allowSend();
      const { el } = await mountComposer();
      await type(el, '/jitsi');
      await enter(el);
      return ackedSends().at(-1)?.text as string;
    }

    it('uses meet.jit.si when nothing is set', async () => {
      seedStores('#zebra');
      expect(await room()).toMatch(/^https:\/\/meet\.jit\.si\/lurker-[0-9a-f]{12}$/);
    });

    it("uses the instance's server", async () => {
      seedStores('#zebra');
      useConfigStore().jitsiUrl = 'https://meet.example.org';
      expect(await room()).toMatch(/^https:\/\/meet\.example\.org\/lurker-[0-9a-f]{12}$/);
    });

    it("puts the user's server ahead of the instance's", async () => {
      seedStores('#zebra');
      useConfigStore().jitsiUrl = 'https://meet.example.org';
      useSettingsStore().values['chat.jitsi_url'] = 'https://mine.example/';
      expect(await room()).toMatch(/^https:\/\/mine\.example\/lurker-[0-9a-f]{12}$/);
    });

    // A link cannot be unsent: falling back would post a room on a server the
    // user did not choose.
    it("sends nothing when the user's server is not a URL", async () => {
      const { buffers } = seedStores('#zebra');
      useConfigStore().jitsiUrl = 'https://meet.example.org';
      useSettingsStore().values['chat.jitsi_url'] = 'meet.example.org';
      allowSend();
      const said = vi.spyOn(buffers, 'pushMessage');
      const { el } = await mountComposer();
      await type(el, '/jitsi');
      await enter(el);
      expect(ackedSends()).toHaveLength(0);
      // Positive control: the command ran and refused, not fell out earlier.
      expect(said).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'your Jitsi server setting is not a URL: meet.example.org',
        }),
      );
    });
  });
});
