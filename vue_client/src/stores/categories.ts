// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { socketSend } from '../composables/useSocket.js';
import { idFor, useBuffersStore } from './buffers.js';
import { sameName } from '../utils/foldName.js';

// Custom categories (#1531): named, ordered groups of buffers from any
// network, shown in the sidebar under FRIENDS and FAVORITES and above the
// networks. A buffer in one leaves its network group, and has one home: a
// category, or Favorites/Friends, or its network.
//
// The server is the source of truth. Every change is a WS message answered
// with `categories-changed`, the whole state, which replaces this store's
// wholesale; the same frame seeds the connect burst.

export interface CategoryEntry {
  networkId: number;
  target: string;
  bufferId: number;
}

export interface Category {
  id: number;
  name: string;
  collapsed: boolean;
  buffers: CategoryEntry[];
}

/** The built-in sections, which fold as a category does. */
export type SidebarSection = 'friends' | 'favorites';
export type SectionFolds = Partial<Record<SidebarSection, { collapsed?: boolean }>>;

/** The longest name a category takes; the server cuts at the same length. */
export const CATEGORY_NAME_MAX = 64;

// The name dialog: a new category (optionally filing a buffer in it once it
// exists), or a rename of one.
interface NameEditor {
  open: boolean;
  renameId: number | null;
  place: { networkId: number; target: string } | null;
}

export const useCategoriesStore = defineStore('categories', {
  state: () => ({
    categories: [] as Category[],
    // Whether FRIENDS and FAVORITES are folded.
    sectionCollapsed: { friends: false, favorites: false } as Record<SidebarSection, boolean>,
    editor: { open: false, renameId: null, place: null } as NameEditor,
  }),
  getters: {
    byId: (state) => (id: number) => state.categories.find((c) => c.id === id),
    // By name, without case, as the server holds names unique.
    byName: (state) => (name: string) => {
      const want = name.trim().toLowerCase();
      return state.categories.find((c) => c.name.toLowerCase() === want);
    },
    /** The category a buffer is in, or undefined. */
    categoryOf: (state) => (networkId: number | string | null, target: string) =>
      networkId == null
        ? undefined
        : state.categories.find((c) =>
            c.buffers.some(
              (e) => e.networkId === Number(networkId) && sameName(networkId, e.target, target),
            ),
          ),
    // Each category with its entries resolved to this client's buffers, in
    // order: what the sidebar draws and keyboard nav walks. An entry whose
    // buffer hasn't arrived yet is skipped, and `target` takes the local
    // buffer's casing (see favorites.sections for why).
    sections(state): Category[] {
      const buffers = useBuffersStore();
      return state.categories.map((c) => ({
        ...c,
        buffers: c.buffers.flatMap((e) => {
          const buf = buffers.findByTarget(e.networkId, e.target);
          if (!buf || buf.kind === 'server' || buf.kind === 'system') return [];
          return [buf.target === e.target ? e : { ...e, target: buf.target }];
        }),
      }));
    },
    // `${networkId}::${lowercased target}` of every buffer in any category:
    // what the network groups leave out. Keyed as favorites.favoriteKeys is,
    // but from `sections`, so the name is the local buffer's own: an entry the
    // server spells another way under the network's casemapping still matches.
    memberKeys(): Set<string> {
      return new Set(
        this.sections.flatMap((c) =>
          c.buffers.map((e) => `${e.networkId}::${e.target.toLowerCase()}`),
        ),
      );
    },
  },
  actions: {
    apply(categories: Category[], sections?: SectionFolds) {
      // Absent says nothing (an older frame): the folds stay as they are.
      for (const section of ['friends', 'favorites'] as const) {
        const collapsed = sections?.[section]?.collapsed;
        if (typeof collapsed === 'boolean') this.sectionCollapsed[section] = collapsed;
      }
      this.categories = Array.isArray(categories)
        ? categories.map((c) => ({
            id: c.id,
            name: c.name,
            collapsed: !!c.collapsed,
            buffers: Array.isArray(c.buffers) ? [...c.buffers] : [],
          }))
        : [];
    },
    // Make a category. With `place`, the buffer is filed in it in the same
    // step: the server mints the id, and does both.
    create(name: string, place: { networkId: number; target: string } | null = null): boolean {
      return socketSend({
        type: 'create-category',
        name,
        ...(place
          ? {
              networkId: place.networkId,
              target: place.target,
              bufferId: idFor(place.networkId, place.target),
            }
          : {}),
      });
    },
    rename(id: number, name: string): boolean {
      return socketSend({ type: 'rename-category', id, name });
    },
    remove(id: number): boolean {
      return socketSend({ type: 'delete-category', id });
    },
    reorder(ids: number[]): boolean {
      return socketSend({ type: 'reorder-categories', ids });
    },
    // Fold or unfold. Applied here at once, as a network's fold is, so the
    // click doesn't wait on the round trip; the echo settles it.
    setCollapsed(id: number, collapsed: boolean) {
      if (!socketSend({ type: 'set-category-collapsed', id, collapsed })) return;
      const category = this.byId(id);
      if (category) category.collapsed = collapsed;
    },
    // The same for FRIENDS or FAVORITES.
    setSectionCollapsed(section: SidebarSection, collapsed: boolean) {
      if (!socketSend({ type: 'set-section-collapsed', section, collapsed })) return;
      this.sectionCollapsed[section] = collapsed;
    },
    /** File a buffer in a category; `null` takes it out of the one it is in. */
    place(networkId: number | string, target: string, categoryId: number | null): boolean {
      return socketSend({
        type: 'set-buffer-category',
        networkId,
        target,
        bufferId: idFor(networkId, target),
        categoryId,
      });
    },
    reorderBuffers(categoryId: number, bufferIds: number[]): boolean {
      return socketSend({ type: 'reorder-category-buffers', categoryId, bufferIds });
    },
    openCreate(place: { networkId: number; target: string } | null = null) {
      this.editor = { open: true, renameId: null, place };
    },
    openRename(id: number) {
      this.editor = { open: true, renameId: id, place: null };
    },
    closeEditor() {
      this.editor = { open: false, renameId: null, place: null };
    },
    // Lifecycle hooks (lib/bufferLifecycle.ts), as the favorites store has
    // them: the server's echo is authoritative, and these keep the mirror
    // honest until it lands.
    dropBuffer(networkId: number | string | null, target: string) {
      if (networkId == null) return;
      for (const c of this.categories) {
        c.buffers = c.buffers.filter(
          (e) => !(e.networkId === Number(networkId) && sameName(networkId, e.target, target)),
        );
      }
    },
    rekeyBuffer(networkId: number | string | null, from: string, to: string) {
      if (networkId == null) return;
      const on = (e: CategoryEntry, name: string) =>
        e.networkId === Number(networkId) && sameName(networkId, e.target, name);
      // The destination wins a collision: if another entry is filed as `to`,
      // the source's goes rather than making a second row for one buffer. A
      // rename that only changes case finds no other entry, and is a rekey.
      const toFiled = this.categories.some((c) => c.buffers.some((e) => on(e, to) && !on(e, from)));
      for (const c of this.categories) {
        c.buffers = toFiled
          ? c.buffers.filter((e) => !on(e, from))
          : c.buffers.map((e) => (on(e, from) ? { ...e, target: to } : e));
      }
    },
  },
});
