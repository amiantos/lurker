// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import db from './index.js';
import { resolveBuffer } from './bufferResolve.js';

// Custom categories (#1531): named, ordered groups of buffers from any
// network, shown in the sidebar above the networks. Favorites and Friends are
// the built-in twins of this (favoriteBuffers.ts) and stay their own table.
//
// A buffer has ONE home: `category_buffers` is keyed (user_id, buffer_id), so
// placing a buffer in a category moves it out of whichever it was in. The
// other homes (a favorite, a pin) are cleared by the caller in wsHub, as
// favorite⇔pin already is.
//
// Positions order, and need not be dense: every reorder rewrites the whole
// set it was handed, and an append takes MAX + 1. So a row that cascades away
// with its buffer or its category leaves a hole nobody has to close.

/** A buffer in a category, as the categories-changed frame ships it. */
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

/** The longest name a category takes. */
export const CATEGORY_NAME_MAX = 64;

const listStmt = db.prepare(`
  SELECT id, name, collapsed FROM buffer_categories
  WHERE user_id = ?
  ORDER BY position ASC, id ASC
`);

// A row a merge is still draining (merged_into set) is not a buffer the
// sidebar shows; its membership, if any, rode to the survivor.
const listBuffersStmt = db.prepare(`
  SELECT c.category_id AS categoryId, b.network_id AS networkId, b.target AS target,
         c.buffer_id AS bufferId
  FROM category_buffers c JOIN buffers b ON b.id = c.buffer_id
  WHERE c.user_id = ? AND b.merged_into IS NULL
  ORDER BY c.position ASC, b.target ASC
`);

const ownedStmt = db.prepare(`SELECT id FROM buffer_categories WHERE user_id = ? AND id = ?`);
const idsStmt = db.prepare(
  `SELECT id FROM buffer_categories WHERE user_id = ? ORDER BY position ASC, id ASC`,
);
const byNameStmt = db.prepare(
  `SELECT id FROM buffer_categories WHERE user_id = ? AND name = ? COLLATE NOCASE`,
);
const nextCategoryPositionStmt = db.prepare(
  `SELECT COALESCE(MAX(position), -1) + 1 AS next FROM buffer_categories WHERE user_id = ?`,
);
const insertCategoryStmt = db.prepare(
  `INSERT INTO buffer_categories (user_id, name, position) VALUES (?, ?, ?)`,
);
const renameStmt = db.prepare(`UPDATE buffer_categories SET name = ? WHERE user_id = ? AND id = ?`);
const deleteCategoryStmt = db.prepare(`DELETE FROM buffer_categories WHERE user_id = ? AND id = ?`);
const setCategoryPositionStmt = db.prepare(
  `UPDATE buffer_categories SET position = ? WHERE user_id = ? AND id = ?`,
);
const setCollapsedStmt = db.prepare(
  `UPDATE buffer_categories SET collapsed = ? WHERE user_id = ? AND id = ?`,
);

// The built-in sections, FRIENDS and FAVORITES, fold too. They are not rows
// of buffer_categories (they have no name to keep or order to hold), so their
// fold has a table of its own.
export const SIDEBAR_SECTIONS = ['friends', 'favorites'] as const;
export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];
export type SectionFolds = Record<SidebarSection, { collapsed: boolean }>;

const sectionFoldsStmt = db.prepare(
  `SELECT section, collapsed FROM sidebar_sections WHERE user_id = ?`,
);
const setSectionFoldStmt = db.prepare(
  `INSERT INTO sidebar_sections (user_id, section, collapsed) VALUES (?, ?, ?)
   ON CONFLICT (user_id, section) DO UPDATE SET collapsed = excluded.collapsed`,
);

export function isSidebarSection(value: unknown): value is SidebarSection {
  return SIDEBAR_SECTIONS.includes(value as SidebarSection);
}

/** Which built-in sections the user has folded; every section is named. */
export function listSectionFolds(userId: number): SectionFolds {
  const out: SectionFolds = { friends: { collapsed: false }, favorites: { collapsed: false } };
  for (const row of sectionFoldsStmt.all(userId) as Array<{ section: string; collapsed: number }>) {
    if (isSidebarSection(row.section)) out[row.section] = { collapsed: !!row.collapsed };
  }
  return out;
}

export function setSectionCollapsed(
  userId: number,
  section: SidebarSection,
  collapsed: boolean,
): void {
  setSectionFoldStmt.run(userId, section, collapsed ? 1 : 0);
}

const memberStmt = db.prepare(
  `SELECT category_id AS categoryId FROM category_buffers WHERE user_id = ? AND buffer_id = ?`,
);
const memberIdsStmt = db.prepare(`
  SELECT buffer_id AS bufferId FROM category_buffers
  WHERE user_id = ? AND category_id = ?
  ORDER BY position ASC
`);
const nextMemberPositionStmt = db.prepare(`
  SELECT COALESCE(MAX(position), -1) + 1 AS next FROM category_buffers
  WHERE user_id = ? AND category_id = ?
`);
const placeStmt = db.prepare(`
  INSERT INTO category_buffers (user_id, buffer_id, category_id, position)
  VALUES (@userId, @bufferId, @categoryId, @position)
  ON CONFLICT(user_id, buffer_id) DO UPDATE SET
    category_id = excluded.category_id,
    position = excluded.position
`);
const removeMemberStmt = db.prepare(
  `DELETE FROM category_buffers WHERE user_id = ? AND buffer_id = ?`,
);
const setMemberPositionStmt = db.prepare(
  `UPDATE category_buffers SET position = ? WHERE user_id = ? AND buffer_id = ?`,
);

/** The user's categories in sidebar order, each with its buffers in order:
 *  the categories-changed frame's payload. */
export function listCategoriesForUser(userId: number): Category[] {
  const byId = new Map<number, Category>();
  const out: Category[] = [];
  for (const row of listStmt.all(userId) as Array<{
    id: number;
    name: string;
    collapsed: number;
  }>) {
    const category = { id: row.id, name: row.name, collapsed: !!row.collapsed, buffers: [] };
    byId.set(row.id, category);
    out.push(category);
  }
  for (const row of listBuffersStmt.all(userId) as Array<CategoryEntry & { categoryId: number }>) {
    byId
      .get(row.categoryId)
      ?.buffers.push({ networkId: row.networkId, target: row.target, bufferId: row.bufferId });
  }
  return out;
}

// A name as stored: trimmed, inner runs of whitespace as one space, cut to
// the limit without splitting a surrogate pair. Null when nothing is left.
function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let name = raw.replace(/\s+/g, ' ').trim();
  if (name.length > CATEGORY_NAME_MAX) {
    name = name.slice(0, CATEGORY_NAME_MAX);
    if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
    name = name.trimEnd();
  }
  return name || null;
}

/** Create a category at the end of the order. Returns its id, or null when
 *  the name is empty or already taken (names are unique without case). */
export function createCategory(userId: number, rawName: unknown): number | null {
  const name = cleanName(rawName);
  if (!name) return null;
  let id: number | null = null;
  db.transaction(() => {
    if (byNameStmt.get(userId, name)) return;
    const { next } = nextCategoryPositionStmt.get(userId) as { next: number };
    id = Number(insertCategoryStmt.run(userId, name, next).lastInsertRowid);
  }).immediate();
  return id;
}

/** Rename. False when the category isn't the user's, the name is empty, or
 *  another category has it. Changing only its case is a rename. */
export function renameCategory(userId: number, id: number, rawName: unknown): boolean {
  const name = cleanName(rawName);
  if (!name) return false;
  let changed = false;
  db.transaction(() => {
    const taken = byNameStmt.get(userId, name) as { id: number } | undefined;
    if (taken && taken.id !== id) return;
    changed = renameStmt.run(name, userId, id).changes > 0;
  }).immediate();
  return changed;
}

/** Delete a category. Its buffers go back to their networks: the membership
 *  rows cascade, and a buffer with none is shown under its network. */
export function deleteCategory(userId: number, id: number): boolean {
  return deleteCategoryStmt.run(userId, id).changes > 0;
}

// Whether `ids` is exactly `current`, each once, in any order.
function isPermutation(ids: readonly unknown[], current: readonly number[]): ids is number[] {
  if (ids.length !== current.length) return false;
  const want = new Set(current);
  const seen = new Set<number>();
  for (const id of ids) {
    if (typeof id !== 'number' || !want.has(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** Rewrite the order of the user's categories. `ids` must be the whole set,
 *  each once: anything else is a client working from a stale list, and false
 *  lets the caller echo the authoritative one. */
export function reorderCategories(userId: number, ids: readonly unknown[]): boolean {
  let done = false;
  db.transaction(() => {
    const current = (idsStmt.all(userId) as Array<{ id: number }>).map((r) => r.id);
    if (!isPermutation(ids, current)) return;
    ids.forEach((id, i) => setCategoryPositionStmt.run(i, userId, id));
    done = true;
  }).immediate();
  return done;
}

/** Fold or unfold a category. False when it isn't the user's. */
export function setCategoryCollapsed(userId: number, id: number, collapsed: boolean): boolean {
  return setCollapsedStmt.run(collapsed ? 1 : 0, userId, id).changes > 0;
}

/**
 * Put a buffer in a category, at the end. A buffer already in another moves;
 * one already in this one stays where it is. False, and nothing written, when
 * the category isn't the user's or the target doesn't resolve to an open
 * buffer: a closed one would be a member nobody can see, back in its category
 * unasked when it reopens (favoriteBuffer refuses for the same reason).
 */
export function setBufferCategory(
  userId: number,
  networkId: number,
  target: string,
  categoryId: number,
): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer || buffer.state === 'closed') return false;
  let placed = false;
  db.transaction(() => {
    if (!ownedStmt.get(userId, categoryId)) return;
    const at = memberStmt.get(userId, buffer.id) as { categoryId: number } | undefined;
    if (at?.categoryId === categoryId) return;
    const { next } = nextMemberPositionStmt.get(userId, categoryId) as { next: number };
    placeStmt.run({ userId, bufferId: buffer.id, categoryId, position: next });
    placed = true;
  }).immediate();
  return placed;
}

/** Take a buffer out of its category. False when it was in none. */
export function uncategorizeBuffer(userId: number, networkId: number, target: string): boolean {
  const buffer = resolveBuffer(userId, networkId, target);
  if (!buffer) return false;
  return removeMemberStmt.run(userId, buffer.id).changes > 0;
}

/** Rewrite the order of one category's buffers. `bufferIds` must be all of
 *  them, each once; see reorderCategories. */
export function reorderCategoryBuffers(
  userId: number,
  categoryId: number,
  bufferIds: readonly unknown[],
): boolean {
  let done = false;
  db.transaction(() => {
    const current = (memberIdsStmt.all(userId, categoryId) as Array<{ bufferId: number }>).map(
      (r) => r.bufferId,
    );
    if (!current.length || !isPermutation(bufferIds, current)) return;
    bufferIds.forEach((id, i) => setMemberPositionStmt.run(i, userId, id));
    done = true;
  }).immediate();
  return done;
}
