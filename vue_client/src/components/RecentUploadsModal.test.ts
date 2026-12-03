// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The two ways a row leaves the uploads browser (#1289). A tile offers ONE of
// them: the trash where deleting destroys the stored bytes (can_delete), and
// "remove from list" everywhere else — no delete handle, a destination the
// user removed, a moderation tombstone. The second also appears beside a failed
// delete's reason, so a row that only LOOKS deletable is never stuck.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

type ApiOpts = { method?: string } | undefined;
const api = vi.fn<(url: string, opts?: ApiOpts) => Promise<unknown>>();
vi.mock('../api.js', () => ({ api: (url: string, opts?: ApiOpts) => api(url, opts) }));

import RecentUploadsModal from './RecentUploadsModal.vue';
import { useUploadsStore, type UploadItem } from '../stores/uploads.js';

const confirm = vi.fn<(message?: string) => boolean>(() => true);

function row(id: number, over: Partial<UploadItem> = {}): UploadItem {
  return {
    id,
    url: `https://x.test/${id}.webp`,
    filename: `${id}.webp`,
    mime: 'image/webp',
    favorite: false,
    can_delete: true,
    ...over,
  };
}

// The list request answers with `rows`; every write (DELETE, PUT) succeeds unless
// a test queues a rejection ahead of it.
async function open(rows: UploadItem[]) {
  api.mockImplementation(async (_url, opts) => (opts?.method ? { ok: true } : { items: rows }));
  const wrapper = mount(RecentUploadsModal, {
    attachTo: document.body,
    global: { stubs: { DccFilesTab: true, WordBackdrop: true } },
  });
  await flushPromises();
  return wrapper;
}

type Wrapper = Awaited<ReturnType<typeof open>>;
const tile = (w: Wrapper, id: number) =>
  w.findAll('.tile').find((t) => t.text().includes(`${id}.webp`))!;
const writes = () =>
  api.mock.calls.filter(([, opts]) => opts?.method).map(([url, opts]) => `${opts!.method} ${url}`);

describe('RecentUploadsModal — taking a row off the list', () => {
  let wrapper: Wrapper | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    api.mockReset();
    confirm.mockReset().mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
  });

  it('offers the trash or remove-from-list, never both', async () => {
    wrapper = await open([
      row(1),
      row(2, { can_delete: false }),
      row(3, { removed: true, can_delete: false }),
    ]);

    const deletable = tile(wrapper, 1);
    expect(deletable.find('.act.delete').exists()).toBe(true);
    expect(deletable.find('.act.forget').exists()).toBe(false);

    // A destination the user removed, or a host with no delete handle.
    const orphan = tile(wrapper, 2);
    expect(orphan.find('.act.delete').exists()).toBe(false);
    expect(orphan.find('.act.forget').exists()).toBe(true);

    // A tombstone keeps nothing the trash could destroy, so it gets the same exit.
    const tombstone = tile(wrapper, 3);
    expect(tombstone.find('.act.delete').exists()).toBe(false);
    expect(tombstone.find('.act.forget').exists()).toBe(true);
    expect(tombstone.find('.act.forget').classes()).not.toContain('delete');
  });

  it('removes the record and leaves the file, after saying so', async () => {
    wrapper = await open([row(2, { can_delete: false })]);

    await tile(wrapper, 2).find('.act.forget').trigger('click');
    await flushPromises();

    expect(confirm).toHaveBeenCalledTimes(1);
    const message = confirm.mock.calls[0][0]!;
    expect(message).toContain('Remove "2.webp" from your uploads?');
    expect(message).toContain('The file stays where it is');
    // The record route, never the delete.
    expect(writes()).toEqual(['DELETE /api/uploads/2/record']);
    expect(wrapper.findAll('.tile')).toHaveLength(0);
    expect(useUploadsStore().recent).toEqual([]);
  });

  it('does not tell a tombstone’s owner the file stays — it is already gone', async () => {
    wrapper = await open([row(3, { removed: true, can_delete: false })]);

    await tile(wrapper, 3).find('.act.forget').trigger('click');
    await flushPromises();

    expect(confirm.mock.calls[0][0]).toBe('Remove "3.webp" from your uploads?');
    expect(writes()).toEqual(['DELETE /api/uploads/3/record']);
  });

  it('sends nothing when the confirm is declined', async () => {
    wrapper = await open([row(2, { can_delete: false })]);
    confirm.mockReturnValue(false);

    await tile(wrapper, 2).find('.act.forget').trigger('click');
    await flushPromises();

    expect(writes()).toEqual([]);
    expect(wrapper.findAll('.tile')).toHaveLength(1);
  });

  it('shows why a remove failed and keeps the row', async () => {
    wrapper = await open([row(2, { can_delete: false })]);
    api.mockRejectedValueOnce(new Error('this upload is still being recorded — try again shortly'));

    await tile(wrapper, 2).find('.act.forget').trigger('click');
    await flushPromises();

    expect(wrapper.find('p.error').text()).toContain('still being recorded');
    expect(wrapper.findAll('.tile')).toHaveLength(1);
    // The spinner is released: the tile can be tried again.
    expect(tile(wrapper, 2).find('.act.forget').attributes('disabled')).toBeUndefined();
  });

  it('offers remove-from-list beside a failed delete, and it works', async () => {
    wrapper = await open([row(1)]);
    api.mockRejectedValueOnce(new Error('catbox delete failed: file doesn’t exist?'));

    // The tile itself only has the trash; the delete fails and the row stays.
    await tile(wrapper, 1).find('.act.delete').trigger('click');
    await flushPromises();
    expect(writes()).toEqual(['DELETE /api/uploads/1']);
    expect(wrapper.find('p.error').text()).toContain('catbox delete failed');
    expect(wrapper.findAll('.tile')).toHaveLength(1);

    const fallback = wrapper.find('p.error button.link');
    expect(fallback.text()).toBe('Remove it from the list instead');

    await fallback.trigger('click');
    await flushPromises();

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls[1][0]).toContain('The file stays where it is');
    expect(writes()).toEqual(['DELETE /api/uploads/1', 'DELETE /api/uploads/1/record']);
    expect(wrapper.findAll('.tile')).toHaveLength(0);
    expect(wrapper.find('p.error').exists()).toBe(false);
  });

  it('has no fallback for a plain delete that succeeded, or before any error', async () => {
    wrapper = await open([row(1), row(2)]);
    expect(wrapper.find('p.error').exists()).toBe(false);

    await tile(wrapper, 1).find('.act.delete').trigger('click');
    await flushPromises();

    expect(writes()).toEqual(['DELETE /api/uploads/1']);
    expect(wrapper.findAll('.tile')).toHaveLength(1);
    expect(wrapper.find('p.error').exists()).toBe(false);
  });

  it('drops the fallback when a later error replaces the delete’s reason', async () => {
    wrapper = await open([row(1), row(2)]);
    api.mockRejectedValueOnce(new Error('delete failed'));

    await tile(wrapper, 1).find('.act.delete').trigger('click');
    await flushPromises();
    expect(wrapper.find('p.error button.link').exists()).toBe(true);

    // A star on ANOTHER row fails. The error line now explains that failure, so
    // the "remove it" button must not sit beside it pointing at row 1.
    api.mockRejectedValueOnce(new Error('could not star'));
    await tile(wrapper, 2).find('.act.star').trigger('click');
    await flushPromises();

    expect(wrapper.find('p.error').text()).toContain('could not star');
    expect(wrapper.find('p.error button.link').exists()).toBe(false);
    expect(wrapper.findAll('.tile')).toHaveLength(2);
  });
});

// Several at once (#1599): Select turns the tiles into ticks, and one Delete
// does to each what its own tile button would.
describe('RecentUploadsModal — selecting several', () => {
  let wrapper: Wrapper | null = null;

  beforeEach(() => {
    setActivePinia(createPinia());
    api.mockReset();
    confirm.mockReset().mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.unstubAllGlobals();
  });

  const button = (w: Wrapper, label: string) =>
    w.findAll('button').find((b) => b.text().trim() === label)!;
  const selectMode = (w: Wrapper) => w.find('button[aria-label="Select several"]');
  const count = (w: Wrapper) => w.find('.selection .count').text();
  const pick = (w: Wrapper, id: number, opts: { shiftKey?: boolean } = {}) =>
    tile(w, id).find('.art-link, .art').trigger('click', opts);

  it('ticks a tile instead of opening it, and unticks on a second click', async () => {
    wrapper = await open([row(1), row(2)]);
    expect(wrapper.find('.selection').exists()).toBe(false);

    await selectMode(wrapper).trigger('click');
    // The tile's own controls step aside for the tick.
    expect(tile(wrapper, 1).find('.actions').exists()).toBe(false);
    expect(tile(wrapper, 1).find('.star-slot').exists()).toBe(false);

    await pick(wrapper, 1);
    expect(count(wrapper)).toBe('1 selected');
    expect(tile(wrapper, 1).classes()).toContain('selected');
    expect(tile(wrapper, 1).find('.pick').attributes('aria-checked')).toBe('true');

    await pick(wrapper, 1);
    expect(count(wrapper)).toBe('0 selected');
    expect(writes()).toEqual([]);
  });

  it('takes a range on shift-click', async () => {
    wrapper = await open([row(1), row(2), row(3), row(4)]);
    await selectMode(wrapper).trigger('click');

    await pick(wrapper, 1);
    await pick(wrapper, 3, { shiftKey: true });

    expect(count(wrapper)).toBe('3 selected');
    expect(tile(wrapper, 4).classes()).not.toContain('selected');
  });

  it('deletes each ticked file after asking once, and goes back to browsing', async () => {
    wrapper = await open([row(1), row(2), row(3)]);
    await selectMode(wrapper).trigger('click');
    await pick(wrapper, 1);
    await pick(wrapper, 3);

    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toBe('Delete 2 files? They are removed from storage.');
    expect(writes()).toEqual(['DELETE /api/uploads/1', 'DELETE /api/uploads/3']);
    expect(wrapper.findAll('.tile')).toHaveLength(1);
    expect(wrapper.find('.selection').exists()).toBe(false);
    expect(tile(wrapper, 2).find('.actions').exists()).toBe(true);
  });

  it('removes from the list what it cannot destroy, and says how many of each', async () => {
    wrapper = await open([
      row(1),
      row(2, { can_delete: false }),
      row(3, { removed: true, can_delete: false }),
    ]);
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');
    expect(count(wrapper)).toBe('3 selected');

    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(confirm.mock.calls[0][0]).toBe(
      'Delete 1 file and remove 2 others from your uploads list? Deleted files are removed from storage.',
    );
    expect(writes()).toEqual([
      'DELETE /api/uploads/1',
      'DELETE /api/uploads/2/record',
      'DELETE /api/uploads/3/record',
    ]);
    expect(wrapper.findAll('.tile')).toHaveLength(0);
  });

  it('sends nothing when the confirm is declined, and keeps the ticks', async () => {
    wrapper = await open([row(1), row(2)]);
    await selectMode(wrapper).trigger('click');
    await pick(wrapper, 1);
    confirm.mockReturnValue(false);

    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(writes()).toEqual([]);
    expect(count(wrapper)).toBe('1 selected');
  });

  it('keeps what failed ticked, deletes the rest, and offers the list exit', async () => {
    wrapper = await open([row(1), row(2), row(3)]);
    api.mockImplementation(async (url, opts) => {
      if (!opts?.method) return { items: [] };
      if (url === '/api/uploads/2') throw new Error('storage said no');
      return { ok: true };
    });
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');

    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    // One failure does not stop the run.
    expect(writes()).toEqual([
      'DELETE /api/uploads/1',
      'DELETE /api/uploads/2',
      'DELETE /api/uploads/3',
    ]);
    expect(wrapper.findAll('.tile')).toHaveLength(1);
    expect(count(wrapper)).toBe('1 selected');
    expect(wrapper.find('.error').text()).toContain(
      '1 share could not be deleted: storage said no.',
    );

    await wrapper.find('.error .link').trigger('click');
    await flushPromises();

    expect(writes().at(-1)).toBe('DELETE /api/uploads/2/record');
    expect(wrapper.findAll('.tile')).toHaveLength(0);
    expect(wrapper.find('.selection').exists()).toBe(false);
  });

  it('forgets the ticks on Cancel', async () => {
    wrapper = await open([row(1), row(2)]);
    await selectMode(wrapper).trigger('click');
    await pick(wrapper, 1);

    await button(wrapper, 'Cancel').trigger('click');
    expect(wrapper.find('.selection').exists()).toBe(false);

    await selectMode(wrapper).trigger('click');
    expect(count(wrapper)).toBe('0 selected');
  });

  it('drops a tick whose tile a new search took out of view', async () => {
    wrapper = await open([row(1), row(2)]);
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');

    api.mockImplementation(async (_url, opts) =>
      opts?.method ? { ok: true } : { items: [row(2)] },
    );
    await useUploadsStore().setFilters({ query: '2' });
    await flushPromises();

    expect(count(wrapper)).toBe('1 selected');
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();
    expect(writes()).toEqual(['DELETE /api/uploads/2']);
  });

  const failing = (status: number, message: string, ids: number[]) =>
    api.mockImplementation(async (url, opts) => {
      if (!opts?.method) return { items: [] };
      if (ids.some((id) => url === `/api/uploads/${id}`)) {
        throw Object.assign(new Error(message), { status });
      }
      return { ok: true };
    });

  it('leaves a failed row alone once it is unticked', async () => {
    wrapper = await open([row(1), row(2), row(3)]);
    failing(500, 'storage said no', [2, 3]);
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();
    expect(count(wrapper)).toBe('2 selected');

    // Keep 3 after all.
    await pick(wrapper, 3);
    await wrapper.find('.error .link').trigger('click');
    await flushPromises();

    expect(confirm.mock.calls.at(-1)![0]).toContain('Remove 1 share from your uploads list?');
    expect(writes().filter((w) => w.endsWith('/record'))).toEqual(['DELETE /api/uploads/2/record']);
    expect(wrapper.findAll('.tile')).toHaveLength(1);
  });

  it('stops at a rate limit, keeps the rest ticked, and offers no list exit', async () => {
    wrapper = await open([row(1), row(2), row(3)]);
    failing(429, 'too many deletes right now', [2, 3]);
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    // 3 was never asked.
    expect(writes()).toEqual(['DELETE /api/uploads/1', 'DELETE /api/uploads/2']);
    expect(count(wrapper)).toBe('2 selected');
    expect(wrapper.find('.error').text()).toBe(
      'Stopped with 2 shares not deleted: too many deletes right now.',
    );
    expect(wrapper.find('.error .link').exists()).toBe(false);
  });

  it('keeps ticks made for the next batch when the list exit is used', async () => {
    wrapper = await open([row(1), row(2), row(3)]);
    failing(500, 'storage said no', [2]);
    await selectMode(wrapper).trigger('click');
    await pick(wrapper, 2);
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    await pick(wrapper, 3);
    await wrapper.find('.error .link').trigger('click');
    await flushPromises();

    expect(wrapper.find('.selection').exists()).toBe(true);
    expect(count(wrapper)).toBe('1 selected');
    expect(tile(wrapper, 3).classes()).toContain('selected');
  });

  it('pages in what is left on the server after a run empties the grid', async () => {
    // A full page: the server has more.
    const first = Array.from({ length: 50 }, (_, i) => row(100 - i));
    wrapper = await open(first);
    api.mockImplementation(async (url, opts) => {
      if (opts?.method) return { ok: true };
      return { items: url.includes('before=51') ? [row(7)] : [] };
    });
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');
    expect(count(wrapper)).toBe('50 selected (of those loaded)');

    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(wrapper.text()).not.toContain('Nothing shared yet');
    expect(wrapper.findAll('.tile')).toHaveLength(1);
    expect(tile(wrapper, 7).exists()).toBe(true);
  });

  it('locks the filters while a run is going, and hands focus back after', async () => {
    wrapper = await open([row(1), row(2)]);
    let release!: () => void;
    api.mockImplementation((_url, opts) =>
      opts?.method
        ? new Promise((resolve) => (release = () => resolve({ ok: true })))
        : Promise.resolve({ items: [] }),
    );
    await selectMode(wrapper).trigger('click');
    await pick(wrapper, 1);
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(wrapper.find('.search-input').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.kinds button').attributes('disabled')).toBeDefined();
    expect(wrapper.find('.selection .bad').text()).toBe('Deleting 1 of 1');

    // Closing waits for the run: its failures would have nowhere to show.
    const closeBtn = document.querySelector<HTMLButtonElement>('.close-btn')!;
    closeBtn.click();
    expect(wrapper.emitted('close')).toBeUndefined();

    release();
    await flushPromises();
    closeBtn.click();
    expect(wrapper.emitted('close')).toHaveLength(1);

    expect(wrapper.find('.search-input').attributes('disabled')).toBeUndefined();
    expect(document.activeElement).toBe(selectMode(wrapper).element);
  });

  it('carries on past a row that is not ready, with each reason said once', async () => {
    wrapper = await open([row(1), row(2), row(3), row(4)]);
    api.mockImplementation(async (url, opts) => {
      if (!opts?.method) return { items: [] };
      if (url === '/api/uploads/1')
        throw Object.assign(new Error('try again shortly'), { status: 503 });
      if (url === '/api/uploads/2')
        throw Object.assign(new Error('storage said no'), { status: 502 });
      if (url === '/api/uploads/3')
        throw Object.assign(new Error('storage said no'), { status: 502 });
      return { ok: true };
    });
    await selectMode(wrapper).trigger('click');
    await button(wrapper, 'Select all').trigger('click');
    await button(wrapper, 'Delete').trigger('click');
    await flushPromises();

    expect(writes()).toHaveLength(4);
    expect(wrapper.find('.error').text()).toContain(
      '3 shares could not be deleted: try again shortly; storage said no.',
    );
    // The list exit is for 2 and 3; 1 only has to wait.
    await wrapper.find('.error .link').trigger('click');
    await flushPromises();
    expect(writes().filter((w) => w.endsWith('/record'))).toEqual([
      'DELETE /api/uploads/2/record',
      'DELETE /api/uploads/3/record',
    ]);
    expect(tile(wrapper, 1).classes()).toContain('selected');
  });

  it('runs on what was on screen when a search was typed and not yet sent', async () => {
    vi.useFakeTimers();
    try {
      wrapper = await open([row(1), row(2)]);
      await selectMode(wrapper).trigger('click');
      await pick(wrapper, 1);
      await wrapper.find('.search-input').setValue('zzz');

      await button(wrapper, 'Delete').trigger('click');
      await vi.advanceTimersByTimeAsync(1000);
      await flushPromises();

      expect(api.mock.calls.filter(([url]) => url.includes('zzz'))).toEqual([]);
      expect(writes()).toEqual(['DELETE /api/uploads/1']);
      expect((wrapper.find('.search-input').element as HTMLInputElement).value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
