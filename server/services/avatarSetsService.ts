// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Uploaded avatar tile sets (/api/avatar-sets, #607). Emits 'change' so
// wsHub can tell the user's other devices to refetch.

import { EventEmitter } from 'events';
import fs from 'node:fs';
import yauzl from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';
import sharp from 'sharp';
import { fileTypeFromBuffer } from 'file-type';
import {
  AVATAR_SET_IMAGE_MAX_BYTES,
  AVATAR_SET_MAX_TILES,
  AVATAR_SET_UNPACKED_MAX_BYTES,
  AVATAR_SET_MIN_TILES,
  AVATAR_SET_ZIP_MAX_ENTRIES,
  AVATAR_TILE_SIZE,
  MAX_AVATAR_SETS_PER_USER,
  avatarSetNameError,
  normalizeAvatarSetName,
  type AvatarSetSummary,
} from '../../shared/avatarSets.js';
import {
  countAvatarSetsForUser,
  createAvatarSet,
  deleteAvatarSet,
  findAvatarSetByName,
  getAvatarSet,
  getAvatarTile,
  listAvatarSetsForUser,
} from '../db/avatarSets.js';
import { getUserSettings } from '../db/settings.js';
import settingsService from './settingsService.js';

export const AVATAR_SET_POINTER_KEY = 'look.avatars.set';

type Result<T = undefined> =
  | (T extends undefined ? { ok: true } : { ok: true } & T)
  | { ok: false; error: string; status?: number };

export interface SkippedEntry {
  name: string;
  reason: string;
}

export interface ImageEntry {
  name: string;
  data: Buffer;
}

const IMAGE_MIMES = new Set(['image/png', 'image/webp', 'image/jpeg', 'image/gif', 'image/avif']);

// '' when the name is usable, else the reason.
function nameError(userId: number, raw: string): string {
  const shared = avatarSetNameError(raw);
  if (shared) return shared;
  const existing = findAvatarSetByName(userId, normalizeAvatarSetName(raw));
  return existing ? `a set named "${existing.name}" already exists` : '';
}

// Images are identified by their bytes later, not their names. Caps are
// enforced while walking, so a zip bomb stops at the first oversize entry.
function readZipImages(
  zipPath: string,
): Promise<{ images: ImageEntry[]; skipped: SkippedEntry[] }> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip: ZipFile | undefined) => {
      if (err || !zip) {
        reject(new Error('not a zip file'));
        return;
      }
      const images: ImageEntry[] = [];
      const skipped: SkippedEntry[] = [];
      let seen = 0;
      let unpacked = 0;
      const fail = (e: Error) => {
        zip.close();
        reject(e);
      };
      zip.on('error', fail);
      zip.on('end', () => resolve({ images, skipped }));
      zip.on('entry', (entry: Entry) => {
        seen += 1;
        if (seen > AVATAR_SET_ZIP_MAX_ENTRIES) {
          fail(new Error(`more than ${AVATAR_SET_ZIP_MAX_ENTRIES} entries in the zip`));
          return;
        }
        const name = entry.fileName;
        const base = name.split('/').pop() ?? '';
        if (name.endsWith('/') || !base || base.startsWith('.') || name.includes('__MACOSX/')) {
          zip.readEntry();
          return;
        }
        if (entry.uncompressedSize > AVATAR_SET_IMAGE_MAX_BYTES) {
          skipped.push({ name, reason: 'too large' });
          zip.readEntry();
          return;
        }
        // Header sizes can lie; the stream below counts the actual bytes.
        if (unpacked + entry.uncompressedSize > AVATAR_SET_UNPACKED_MAX_BYTES) {
          fail(new Error('the images unpack to more than this server will hold at once'));
          return;
        }
        zip.openReadStream(entry, (e2, stream) => {
          if (e2 || !stream) {
            fail(e2 ?? new Error('failed to read a zip entry'));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          let oversize = false;
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            unpacked += chunk.length;
            if (unpacked > AVATAR_SET_UNPACKED_MAX_BYTES) {
              fail(new Error('the images unpack to more than this server will hold at once'));
              stream.destroy();
            } else if (size > AVATAR_SET_IMAGE_MAX_BYTES) {
              oversize = true;
              stream.destroy(new Error('oversize'));
            } else chunks.push(chunk);
          });
          stream.on('error', () => {
            // A damaged entry errors without being destroyed, and yauzl holds the
            // upload's file open while an entry stream lives, past its own close.
            stream.destroy();
            if (unpacked > AVATAR_SET_UNPACKED_MAX_BYTES) return; // failed above
            skipped.push({ name, reason: oversize ? 'too large' : 'damaged' });
            zip.readEntry();
          });
          stream.on('end', () => {
            images.push({ name, data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

// Static images only: an animation is refused rather than flattened to its
// first frame.
async function normaliseTile(data: Buffer): Promise<{ tile: Buffer } | { reason: string }> {
  const type = await fileTypeFromBuffer(data);
  if (!type || !IMAGE_MIMES.has(type.mime)) return { reason: 'not an image' };
  try {
    const meta = await sharp(data).metadata();
    if ((meta.pages ?? 1) > 1) return { reason: 'animated' };
    // Already a tile (an exported set): keep the bytes, so a round trip is lossless.
    if (
      type.mime === 'image/webp' &&
      meta.width === AVATAR_TILE_SIZE &&
      meta.height === AVATAR_TILE_SIZE
    ) {
      return { tile: data };
    }
    const tile = await sharp(data)
      .rotate()
      .resize(AVATAR_TILE_SIZE, AVATAR_TILE_SIZE, { fit: 'cover' })
      .webp({ quality: 82, alphaQuality: 90 })
      .toBuffer();
    return { tile };
  } catch {
    return { reason: 'could not be decoded' };
  }
}

class AvatarSetsService extends EventEmitter {
  list(userId: number): AvatarSetSummary[] {
    return listAvatarSetsForUser(userId);
  }

  get(userId: number, id: number): AvatarSetSummary | null {
    return getAvatarSet(userId, id);
  }

  tile(userId: number, setId: number, idx: number): Buffer | null {
    return getAvatarTile(userId, setId, idx);
  }

  async createFromZip(
    userId: number,
    rawName: unknown,
    zipPath: string,
  ): Promise<Result<{ set: AvatarSetSummary; skipped: SkippedEntry[] }>> {
    let read: { images: ImageEntry[]; skipped: SkippedEntry[] };
    try {
      read = await readZipImages(zipPath);
    } catch (e) {
      return { ok: false, error: (e as Error).message || 'could not read the zip' };
    }
    return this.createFromImages(userId, rawName, read.images, read.skipped);
  }

  /** Sorted by name so the tile numbering is stable. */
  async createFromImages(
    userId: number,
    rawName: unknown,
    images: ImageEntry[],
    skipped: SkippedEntry[] = [],
  ): Promise<Result<{ set: AvatarSetSummary; skipped: SkippedEntry[] }>> {
    const refused = this.refusal(userId, rawName);
    if (refused) return refused;
    const sorted = [...images].sort((a, b) => a.name.localeCompare(b.name, 'en'));
    const tiles: Buffer[] = [];
    const notes = [...skipped];
    for (const image of sorted) {
      if (tiles.length >= AVATAR_SET_MAX_TILES) {
        notes.push({ name: image.name, reason: `past the ${AVATAR_SET_MAX_TILES}-tile limit` });
        continue;
      }
      const result = await normaliseTile(image.data);
      if ('tile' in result) tiles.push(result.tile);
      else notes.push({ name: image.name, reason: result.reason });
    }
    if (tiles.length < AVATAR_SET_MIN_TILES) {
      const why = notes.length
        ? ` (${notes.length} skipped: ${notes
            .slice(0, 3)
            .map((n) => `${n.name}: ${n.reason}`)
            .join(', ')}${notes.length > 3 ? ', …' : ''})`
        : '';
      return {
        ok: false,
        error: `a set needs at least ${AVATAR_SET_MIN_TILES} usable images, found ${tiles.length}${why}`,
      };
    }
    // Normalising is slow: another upload may have taken the name or the last
    // slot meanwhile. The UNIQUE constraint backstops the race.
    const late = this.refusal(userId, rawName);
    if (late) return late;
    let set: AvatarSetSummary;
    try {
      set = createAvatarSet(userId, normalizeAvatarSetName(rawName as string), tiles);
    } catch (e) {
      if ((e as { code?: string }).code?.startsWith('SQLITE_CONSTRAINT')) {
        return {
          ok: false,
          error: `a set named "${normalizeAvatarSetName(rawName as string)}" already exists`,
        };
      }
      throw e;
    }
    this.emit('change', { userId });
    return { ok: true, set, skipped: notes };
  }

  private refusal(
    userId: number,
    rawName: unknown,
  ): { ok: false; error: string; status?: number } | null {
    if (typeof rawName !== 'string') return { ok: false, error: 'name is required' };
    const err = nameError(userId, rawName);
    if (err) return { ok: false, error: err };
    if (countAvatarSetsForUser(userId) >= MAX_AVATAR_SETS_PER_USER) {
      return { ok: false, error: `avatar set limit reached (${MAX_AVATAR_SETS_PER_USER})` };
    }
    return null;
  }

  remove(userId: number, id: number): Result {
    if (!deleteAvatarSet(userId, id))
      return { ok: false, error: 'avatar set not found', status: 404 };
    // Reset a pointer at the deleted set server-side, so every device
    // re-tiles in step.
    const stored = getUserSettings(userId);
    if (stored[AVATAR_SET_POINTER_KEY] === String(id)) {
      settingsService.update(userId, {}, [AVATAR_SET_POINTER_KEY]);
    }
    this.emit('change', { userId });
    return { ok: true };
  }
}

export async function discardZip(path: string | undefined): Promise<void> {
  if (!path) return;
  try {
    await fs.promises.unlink(path);
  } catch {
    /* already gone */
  }
}

const avatarSetsService = new AvatarSetsService();
export default avatarSetsService;
