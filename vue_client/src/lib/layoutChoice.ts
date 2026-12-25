// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The message layout as one choice of three looks over two settings. Avatars
// only show in the modern layout.
// A phone-width screen is always modern, and a pick there never writes the
// layout key: that key is the desktop's, and the settings sync.

import type { SettingValue } from '../../../shared/settingsRegistry.js';

export const LAYOUT_KEY = 'look.message.layout';
export const AVATARS_KEY = 'look.message.avatars';

export type LayoutChoice = 'traditional' | 'modern' | 'modern-avatars';

export const LAYOUT_CHOICE_LABELS: Readonly<Record<LayoutChoice, string>> = {
  traditional: 'Traditional',
  modern: 'Modern',
  'modern-avatars': 'Modern + avatars',
};

export function layoutChoices(isMobile: boolean): LayoutChoice[] {
  return isMobile ? ['modern-avatars', 'modern'] : ['traditional', 'modern', 'modern-avatars'];
}

export function currentLayoutChoice(
  layout: unknown,
  avatars: unknown,
  isMobile: boolean,
): LayoutChoice {
  if (!isMobile && layout !== 'modern') return 'traditional';
  return avatars === true ? 'modern-avatars' : 'modern';
}

export function firstRunLayoutChoice(isMobile: boolean): LayoutChoice {
  return isMobile ? 'modern-avatars' : 'traditional';
}

/**
 * Traditional leaves the avatars key alone, except on a first run: the
 * account's phone is modern whatever the desktop is, and a new account's phone
 * starts with avatars.
 */
export function layoutChoiceWrites(
  choice: LayoutChoice,
  opts: { isMobile: boolean; firstRun?: boolean },
): Record<string, SettingValue> {
  const avatars = choice === 'modern-avatars';
  if (opts.isMobile) return { [AVATARS_KEY]: avatars };
  if (choice === 'traditional') {
    return opts.firstRun
      ? { [LAYOUT_KEY]: 'traditional', [AVATARS_KEY]: true }
      : { [LAYOUT_KEY]: 'traditional' };
  }
  return { [LAYOUT_KEY]: 'modern', [AVATARS_KEY]: avatars };
}

export function skippedLayoutWrites(): Record<string, SettingValue> {
  return { [AVATARS_KEY]: true };
}
