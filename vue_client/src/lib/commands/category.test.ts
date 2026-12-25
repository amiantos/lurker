// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { parseCategoryCommand, splitMoveArgs } from './category.js';

describe('parseCategoryCommand', () => {
  it('lists with no arguments, or when asked', () => {
    for (const line of ['', '  ', 'list', 'ls']) {
      expect(parseCategoryCommand(line)).toEqual({ kind: 'list' });
    }
  });

  it('adds a category, the name quoted or not', () => {
    expect(parseCategoryCommand('add Work')).toEqual({ kind: 'add', name: 'Work' });
    expect(parseCategoryCommand('add Side Projects')).toEqual({
      kind: 'add',
      name: 'Side Projects',
    });
    expect(parseCategoryCommand('new "Side Projects"')).toEqual({
      kind: 'add',
      name: 'Side Projects',
    });
    expect(parseCategoryCommand('add')).toMatchObject({ kind: 'error' });
    // Unquoted, the name is the line as typed: an apostrophe is a letter.
    expect(parseCategoryCommand("add  Mom's   Stuff")).toEqual({
      kind: 'add',
      name: "Mom's Stuff",
    });
    expect(parseCategoryCommand("remove Mom's Stuff")).toEqual({
      kind: 'remove',
      name: "Mom's Stuff",
    });
    expect(parseCategoryCommand("order Mom's Stuff 2")).toEqual({
      kind: 'order',
      name: "Mom's Stuff",
      position: 2,
    });
    expect(parseCategoryCommand('order "Side Projects" 2')).toMatchObject({
      name: 'Side Projects',
      position: 2,
    });
  });

  it('renames, with a space in either name quoted', () => {
    expect(parseCategoryCommand('rename Work Office')).toEqual({
      kind: 'rename',
      name: 'Work',
      to: 'Office',
    });
    expect(parseCategoryCommand('rename "Side Projects" "Night Work"')).toEqual({
      kind: 'rename',
      name: 'Side Projects',
      to: 'Night Work',
    });
    // Three bare words are ambiguous: either pair could be one name.
    expect(parseCategoryCommand('rename Side Projects Work')).toMatchObject({ kind: 'error' });
    expect(parseCategoryCommand('rename Work')).toMatchObject({ kind: 'error' });
  });

  it('removes, under its aliases', () => {
    for (const verb of ['remove', 'rm', 'del', 'delete']) {
      expect(parseCategoryCommand(`${verb} Side Projects`)).toEqual({
        kind: 'remove',
        name: 'Side Projects',
      });
    }
    expect(parseCategoryCommand('remove')).toMatchObject({ kind: 'error' });
  });

  it('orders a category to a position counted from 1', () => {
    expect(parseCategoryCommand('order Work 1')).toEqual({
      kind: 'order',
      name: 'Work',
      position: 1,
    });
    expect(parseCategoryCommand('order Side Projects 3')).toEqual({
      kind: 'order',
      name: 'Side Projects',
      position: 3,
    });
    for (const bad of [
      'order Work',
      'order Work 0',
      'order Work top',
      'order 2',
      'order Work 1.5',
    ]) {
      expect(parseCategoryCommand(bad)).toMatchObject({ kind: 'error' });
    }
  });

  it('hands move its words, and unmove its buffer', () => {
    expect(parseCategoryCommand('move Work')).toEqual({ kind: 'move', words: ['Work'] });
    expect(parseCategoryCommand('move #ops "Side Projects"')).toEqual({
      kind: 'move',
      words: ['#ops', 'Side Projects'],
    });
    expect(parseCategoryCommand('move')).toMatchObject({ kind: 'error' });
    expect(parseCategoryCommand('unmove')).toEqual({ kind: 'unmove', buffer: null });
    expect(parseCategoryCommand('unmove #ops')).toEqual({ kind: 'unmove', buffer: '#ops' });
    expect(parseCategoryCommand('unmove #ops #dev')).toMatchObject({ kind: 'error' });
  });

  it('errors on a subcommand it does not have', () => {
    expect(parseCategoryCommand('frobnicate Work')).toMatchObject({ kind: 'error' });
  });
});

describe('splitMoveArgs', () => {
  const known =
    (...names: string[]) =>
    (name: string) =>
      names.some((n) => n.toLowerCase() === name.toLowerCase());

  it('reads one word as the category, for the current buffer', () => {
    expect(splitMoveArgs(['Work'], known('Work'))).toEqual({ buffer: null, category: 'Work' });
    // An unknown name is still returned, so the caller can report it by name.
    expect(splitMoveArgs(['Nope'], known())).toEqual({ buffer: null, category: 'Nope' });
  });

  it('reads a buffer and a category', () => {
    expect(splitMoveArgs(['#ops', 'Work'], known('Work'))).toEqual({
      buffer: '#ops',
      category: 'Work',
    });
    expect(splitMoveArgs(['alice', 'Side', 'Projects'], known('Side Projects'))).toEqual({
      buffer: 'alice',
      category: 'Side Projects',
    });
  });

  it('reads the words together as the category when that is one', () => {
    expect(splitMoveArgs(['side', 'projects'], known('Side Projects', 'projects'))).toEqual({
      buffer: null,
      category: 'side projects',
    });
  });
});
