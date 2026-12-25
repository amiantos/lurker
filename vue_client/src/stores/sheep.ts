// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import {
  SHEEP_COLORS,
  isSheepScale,
  type SheepColor,
  type SheepScale,
} from '../lib/sheep/colors.js';
import {
  describeSheep,
  formatFlock,
  newFlockId,
  parseFlock,
  type FlockEntry,
} from '../lib/sheep/flock.js';
import { PetModel, type PetGraph } from '../lib/sheep/model.js';
import type { Pet, PetView } from '../lib/sheep/pet.js';
import { DomStage, SheepWorld } from '../lib/sheep/world.js';
import { useSettingsStore } from './settings.js';

// The flock behind the undocumented /sheep command, a port of the eSheep screen mate (public/sheep/README.md).
// The flock is a synced setting; every client, this one included, reconciles its running pets to it.

const GRAPH_URL = '/sheep/gsheep.json';
const VOLUME = 0.5;
const FLOCK_KEY = 'sheep.flock';
const SOUNDS_KEY = 'sheep.sounds';
const SCALE_KEY = 'sheep.scale';

export interface SheepSprite extends PetView {
  id: number;
  /** The flock entry this sheep (or its parent) belongs to. */
  key: string;
  color: SheepColor;
  name: string;
  isChild: boolean;
}

function playSoundFile(file: string, loop: number): void {
  try {
    const el = new Audio(`/sheep/sounds/${file}`);
    el.volume = VOLUME;
    let replays = Math.max(0, loop);
    el.addEventListener('ended', () => {
      if (replays-- > 0) void el.play().catch(() => {});
    });
    void el.play().catch(() => {});
  } catch {
    // no Audio (tests, odd embeds)
  }
}

// Outside reactive state: the world holds timers and pets. The overlay reads the `sprites` snapshots.
let world: SheepWorld | null = null;
let loading: Promise<SheepWorld> | null = null;
let listening = false;
/** Running top-level pets by flock entry id. */
const petByKey = new Map<string, Pet>();
/**
 * Flock writes are read-modify-write against a non-optimistic settings store,
 * so they queue: overlapping writes would start from the same stale list.
 */
let writes: Promise<unknown> = Promise.resolve();
/** Each running pet's entry as last seen in the flock: a shooed sheep keeps its color through its fade. */
const entryByPet = new Map<number, FlockEntry>();
/** Bumped by reset(): a flock write queued under an earlier session must not run. */
let generation = 0;
/** The phone layout has no room for a flock: nothing runs while parked. */
let parked = false;

function closeFlock(): void {
  for (const p of world?.pets.values() ?? []) p.close();
  petByKey.clear();
  entryByPet.clear();
}

// A hot reload would leave the old world's pets drawing into the new sprites. Pinia keeps
// the store instance, so the entries go too or a reconcile finds closed pets and spawns nothing.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    closeFlock();
    world = null;
    loading = null;
  });
}

export function resetSheepWorldForTests(): void {
  world = null;
  loading = null;
  listening = false;
  generation = 0;
  parked = false;
  petByKey.clear();
  entryByPet.clear();
  writes = Promise.resolve();
}

export const useSheepStore = defineStore('sheep', {
  state: () => ({
    frame: null as { w: number; h: number; tilesX: number; tilesY: number } | null,
    /** Pet name by color; empty until the pet file loads. */
    petNames: {} as Record<string, string>,
    sprites: {} as Record<number, SheepSprite>,
  }),
  getters: {
    flock(): FlockEntry[] {
      return parseFlock(useSettingsStore().effective(FLOCK_KEY));
    },
    sounds(): boolean {
      return useSettingsStore().effective(SOUNDS_KEY) === true;
    },
    scale(): SheepScale {
      const n = Number(useSettingsStore().effective(SCALE_KEY));
      return isSheepScale(n) ? n : 1;
    },
    frameWidth: (state) => state.frame?.w ?? 40,
    frameHeight: (state) => state.frame?.h ?? 40,
    tilesX: (state) => state.frame?.tilesX ?? 16,
    tilesY: (state) => state.frame?.tilesY ?? 19,
    colors: () => SHEEP_COLORS,
    /** A sheep's pet name, or "the blue sheep" before the pet file loads. */
    describe:
      (state) =>
      (e: FlockEntry): string =>
        describeSheep({ color: e.color, name: state.petNames[e.color] ?? '' }),
  },
  actions: {
    async ensureWorld(): Promise<SheepWorld> {
      if (world) return world;
      if (!loading) {
        loading = (async () => {
          const res = await fetch(GRAPH_URL);
          if (!res.ok) throw new Error(`the sheep didn't load (${res.status})`);
          const graph = (await res.json()) as PetGraph;
          this.frame = {
            w: graph.frameWidth,
            h: graph.frameHeight,
            tilesX: graph.tilesX,
            tilesY: graph.tilesY,
          };
          this.petNames = Object.fromEntries(
            Object.entries(graph.colors).map(([color, c]) => [color, c.petName]),
          );
          const w = new SheepWorld(new PetModel(graph), new DomStage(), {
            scale: () => this.scale,
            soundsEnabled: () => this.sounds,
            playSound: playSoundFile,
            onView: (pet) => this.publish(pet),
            onClosed: (pet) => this.retire(pet),
          });
          world = w;
          this.listen();
          return w;
        })().catch((err) => {
          loading = null;
          throw err;
        });
      }
      return loading;
    },

    async reconcile(): Promise<void> {
      if (parked) return;
      if (this.flock.length === 0 && !world) return; // nothing to show: don't load the assets
      const w = await this.ensureWorld();
      // Read the flock and the parked flag after the await: both may have changed while the pet file loaded.
      if (parked) return;
      const entries = this.flock;
      const wanted = new Set(entries.map((e) => e.id));
      for (const [key, pet] of petByKey) {
        if (wanted.has(key)) continue;
        petByKey.delete(key);
        pet.kill();
      }
      for (const entry of entries) {
        let pet = petByKey.get(entry.id);
        if (!pet) {
          pet = w.spawn();
          // listen() only pauses on a visibility change; a sheep spawned in a hidden tab would run unseen.
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            pet.pause();
          }
          petByKey.set(entry.id, pet);
        }
        entryByPet.set(pet.id, entry);
      }
      // Colors live on the entries, so a recolor is a republish.
      for (const pet of w.pets.values()) if (!pet.isClosed) this.publish(pet);
    },

    /** The flock entry a pet (or its parent) belongs to, or belonged to while it fades out. */
    entryOf(pet: Pet): FlockEntry | undefined {
      return entryByPet.get(pet.root.id);
    },

    publish(pet: Pet): void {
      const entry = this.entryOf(pet);
      // A pet draws before reconcile records its entry; the republish right after shows it.
      if (!entry) return;
      this.sprites[pet.id] = {
        id: pet.id,
        key: entry.id,
        color: entry.color,
        name: this.petNames[entry.color] ?? '',
        isChild: pet.isChild,
        ...pet.view,
      };
    },

    retire(pet: Pet): void {
      delete this.sprites[pet.id];
      entryByPet.delete(pet.id);
    },

    /** Leaves the flock setting untouched. */
    closeAll(): void {
      closeFlock();
      this.sprites = {};
    },

    /** On the phone layout a sprite would take the touches. The overlay reconciles on unpark. */
    park(on: boolean): void {
      parked = on;
      if (on) this.closeAll();
    },

    /** Session end (sign-out, invite redemption): the flock belongs to the account and leaves with it. */
    reset(): void {
      generation++;
      this.closeAll();
      writes = Promise.resolve();
    },

    /** `change` gets the current list when its turn in the write queue comes; a null `next` writes nothing. */
    async changeFlock<T>(
      change: (flock: FlockEntry[]) => { next: FlockEntry[] | null; result: T },
    ): Promise<T> {
      const gen = generation;
      const run = async () => {
        if (gen !== generation) throw new Error('signed out');
        const { next, result } = change(this.flock);
        if (next) await useSettingsStore().setValue(FLOCK_KEY, formatFlock(next));
        return result;
      };
      const turn = writes.then(run, run);
      writes = turn.catch(() => {});
      return turn;
    },

    async spawn(color: SheepColor | 'random'): Promise<FlockEntry> {
      // Pet file first: a failed load must not leave an unshowable sheep in the flock.
      const gen = generation;
      await this.ensureWorld();
      if (gen !== generation) throw new Error('signed out');
      const chosen =
        color === 'random' ? SHEEP_COLORS[Math.floor(Math.random() * SHEEP_COLORS.length)] : color;
      const entry = { id: newFlockId(), color: chosen };
      return this.changeFlock((flock) => ({ next: [...flock, entry], result: entry }));
    },

    /** Resolves to the entry, or null if it was already gone. */
    shoo(id: string): Promise<FlockEntry | null> {
      return this.changeFlock((flock) => {
        const entry = flock.find((e) => e.id === id) ?? null;
        return { next: entry ? flock.filter((e) => e.id !== id) : null, result: entry };
      });
    },

    shooLast(): Promise<FlockEntry | null> {
      return this.changeFlock((flock) => {
        const last = flock[flock.length - 1] ?? null;
        return { next: last ? flock.slice(0, -1) : null, result: last };
      });
    },

    /** Resolves to how many there were. */
    shooAll(): Promise<number> {
      return this.changeFlock((flock) => ({
        next: flock.length ? [] : null,
        result: flock.length,
      }));
    },

    recolor(id: string, color: SheepColor): Promise<void> {
      return this.changeFlock((flock) => ({
        // A sheep already shooed elsewhere (still fading here) is no write.
        next: flock.some((e) => e.id === id)
          ? flock.map((e) => (e.id === id ? { ...e, color } : e))
          : null,
        result: undefined,
      }));
    },

    async setSounds(on: boolean): Promise<void> {
      await useSettingsStore().setValue(SOUNDS_KEY, on);
    },

    async setScale(scale: SheepScale): Promise<void> {
      await useSettingsStore().setValue(SCALE_KEY, scale);
    },

    /** For /sheep debug: what each running pet is doing, then the recent trace. */
    status(): string[] {
      if (!world) return [];
      const w = world;
      const who = new Map<number, string>();
      const lines: string[] = [];
      const drawn = (id: number): string => {
        const r = w.drawRate(id);
        if (!r) return '';
        return ` · drawn ${r.perSecond.toFixed(1)}/s`;
      };
      for (const pet of w.pets.values()) {
        const entry = this.entryOf(pet);
        const name = entry ? this.describe(entry) : '?';
        const label = pet.isChild ? `child of ${name}` : name;
        who.set(pet.id, label);
        const a = pet.currentAnimation;
        const p = pet.position;
        lines.push(
          `${pet.isChild ? '  ' : ''}${label} (${entry?.color ?? '?'}) #${pet.id}: #${a.id} ${a.name} at ${Math.round(p.x)},${Math.round(p.y)}` +
            `${pet.movingLeft ? ' ←' : ' →'}${pet.isPaused ? ' paused' : ''}${pet.isDying ? ' fading' : ''}` +
            drawn(pet.id),
        );
      }
      // A sprite with no pet behind it is a ghost: something else is drawing it.
      const ghosts = Object.keys(this.sprites).filter((id) => !w.pets.has(Number(id)));
      if (ghosts.length) lines.push(`ghost sprites: #${ghosts.join(', #')}`);
      if (w.traces.length) {
        const now = w.now();
        lines.push('recently:');
        for (const t of w.traces) {
          const ago = ((now - t.at) / 1000).toFixed(1);
          lines.push(`  -${ago}s ${who.get(t.petId) ?? `#${t.petId}`}: ${t.event}`);
        }
      }
      return lines;
    },

    applyScale(): void {
      world?.setScale(this.scale);
    },

    dragStart(id: number, x: number, y: number): void {
      world?.petById(id)?.dragStart(x, y);
    },
    dragMove(id: number, x: number, y: number): void {
      world?.petById(id)?.dragMove(x, y);
    },
    dragEnd(id: number, x: number, y: number): void {
      world?.petById(id)?.dragEnd(x, y);
    },
    dragCancel(id: number): void {
      world?.petById(id)?.dragCancel();
    },

    /** A hidden tab pauses the flock; resize pulls strays back. */
    listen(): void {
      if (listening || typeof document === 'undefined') return;
      listening = true;
      document.addEventListener('visibilitychange', () => {
        if (!world) return;
        if (document.visibilityState === 'hidden') world.pauseAll();
        else world.resumeAll();
      });
      window.addEventListener('resize', () => world?.recoverLayout());
    },
  },
});
