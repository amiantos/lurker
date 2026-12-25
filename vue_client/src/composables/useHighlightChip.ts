// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed, type ComputedRef } from 'vue';
import { useBuffersStore } from '../stores/buffers.js';
import { useSettingsStore } from '../stores/settings.js';
import { unreadLabel } from '../utils/unreadLabel.js';

export interface HighlightChip {
  count: ComputedRef<number>;
  label: ComputedRef<string>;
  show: ComputedRef<boolean>;
  /** A highlight waits somewhere: the Activity bell's colour. */
  waiting: ComputedRef<boolean>;
  activityTitle: ComputedRef<string>;
}

// Highlight-count chip for the controls that reveal a hidden buffer list (#636).
// The count is totalHighlights, the getter behind the app-icon badge, so the two
// always agree; the active buffer contributes 0.
export function useHighlightChip(): HighlightChip {
  const buffers = useBuffersStore();
  const settings = useSettingsStore();

  const count = computed(() => buffers.totalHighlights);
  // `off` leaves row colour as the only cue, so the chip goes too.
  const show = computed(
    () => count.value > 0 && settings.effective('look.buffer_list.unread_display') !== 'off',
  );

  // The Activity bell is coloured while a highlight waits (#1529), even under
  // `off`, which keeps colour as the cue. Channels only: its feed lists no DMs.
  const label = computed(() => unreadLabel(count.value));
  const inFeed = computed(() => buffers.channelHighlights);
  const waiting = computed(() => inFeed.value > 0);
  const activityTitle = computed(() =>
    waiting.value
      ? `Activity — ${unreadLabel(inFeed.value)} highlight${inFeed.value === 1 ? '' : 's'}`
      : 'Activity',
  );
  return { count, label, show, waiting, activityTitle };
}
