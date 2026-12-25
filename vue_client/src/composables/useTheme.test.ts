// @vitest-environment happy-dom
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll } from 'vitest';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { useTheme } from './useTheme.js';
import { useSettingsStore } from '../stores/settings.js';

const root = document.documentElement;
const read = (name: string) => root.style.getPropertyValue(name);

describe('useTheme — compact density variables', () => {
  // useTheme installs once per page, so every test shares one pinia and store.
  beforeAll(() => {
    setActivePinia(createPinia());
    useTheme();
  });

  it('writes the registry defaults on install, in the units the CSS consumes', async () => {
    await nextTick();
    expect(read('--modern-group-gap')).toBe('10px');
    expect(read('--modern-line-height')).toBe('1.55');
    expect(read('--modern-indent')).toBe('1ch');
  });

  // Unset, the CSS rule falls back to the row's own colour, alternating rows
  // included, instead of forcing var(--fg) (#1268).
  it('leaves the own-message colour variable unset until one is chosen', async () => {
    await nextTick();
    expect(read('--self-fg')).toBe('');
    useSettingsStore().values = { 'look.color.message.self_fg': '#ffd866' } as never;
    await nextTick();
    expect(read('--self-fg')).toBe('#ffd866');
    useSettingsStore().values = {} as never;
    await nextTick();
    expect(read('--self-fg')).toBe('');
  });

  it('follows a changed setting live: percent becomes a unitless multiplier', async () => {
    useSettingsStore().values = {
      'look.message.modern.group_gap': 0,
      'look.message.modern.line_height': 120,
      'look.message.modern.indent': 0,
    } as never;
    await nextTick();
    expect(read('--modern-group-gap')).toBe('0px');
    expect(read('--modern-line-height')).toBe('1.2');
    expect(read('--modern-indent')).toBe('0ch');
  });

  // The floor counts the cell's 1ch of padding; the cap is the text alone (#1405).
  it('writes the nick column limits, and none by default', async () => {
    useSettingsStore().values = {} as never;
    await nextTick();
    expect(read('--nick-col-min')).toBe('0px');
    expect(read('--nick-col-max')).toBe('none');
    useSettingsStore().values = {
      'look.message.traditional.nick_column_min': 16,
      'look.message.traditional.nick_column_max': 20,
    } as never;
    await nextTick();
    expect(read('--nick-col-min')).toBe('17ch');
    expect(read('--nick-col-max')).toBe('20ch');
  });

  it('holds a minimum over the maximum to the maximum: a fixed column', async () => {
    useSettingsStore().values = {
      'look.message.traditional.nick_column_min': 30,
      'look.message.traditional.nick_column_max': 16,
    } as never;
    await nextTick();
    expect(read('--nick-col-min')).toBe('17ch');
    expect(read('--nick-col-max')).toBe('16ch');
  });

  // The scheme comes from the background, not from which theme is on (#1521).
  it('marks the root light or dark from the background', async () => {
    useSettingsStore().values = { 'look.color.bg': '#fcfcfa' } as never;
    await nextTick();
    expect(root.dataset.scheme).toBe('light');
    expect(root.style.colorScheme).toBe('light');
    useSettingsStore().values = { 'look.color.bg': '#101014' } as never;
    await nextTick();
    expect(root.dataset.scheme).toBe('dark');
  });

  it('writes the buffer list colours, following the palette by default', async () => {
    useSettingsStore().values = {} as never;
    await nextTick();
    expect(read('--buffer-header')).toBe('var(--fg)');
    expect(read('--buffer-name')).toBe('var(--fg)');
    expect(read('--buffer-muted')).toBe('var(--fg-muted)');
    expect(read('--buffer-offline')).toBe('var(--fg-muted)');
    useSettingsStore().values = {
      'look.color.buffer.header': '#ab9df2',
      'look.color.buffer.name': '#78dce8',
      'look.color.buffer.muted': '#727072',
      'look.color.buffer.offline': '#ff6188',
    } as never;
    await nextTick();
    expect(read('--buffer-header')).toBe('#ab9df2');
    expect(read('--buffer-name')).toBe('#78dce8');
    expect(read('--buffer-muted')).toBe('#727072');
    expect(read('--buffer-offline')).toBe('#ff6188');
  });

  it('a reset falls back to the default without a stale override lingering', async () => {
    useSettingsStore().values = {} as never;
    await nextTick();
    expect(read('--modern-group-gap')).toBe('10px');
    expect(read('--modern-indent')).toBe('1ch');
  });
});
