// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { computed } from 'vue';
import { useConfigStore } from '../stores/config.js';
import { useSettingsStore } from '../stores/settings.js';
import type { SettingScope } from '../stores/settings.js';

/**
 * Which lines' bodies go through MessageBody (text, inline media, link
 * previews) rather than straight to RenderSegments.
 */
export function usePreviewBody(scope: () => SettingScope | null = () => null) {
  const config = useConfigStore();
  const settings = useSettingsStore();

  /**
   * Whether an attachment could render at all. Checked at the mount site so a
   * default-off feature does not mount a component and run the URL regex per row.
   */
  const previewsActive = computed(
    () =>
      config.linkPreviews &&
      (settings.effectiveFor('chat.inline_media.enabled', scope()) === true ||
        settings.effectiveFor('chat.link_previews.enabled', scope()) === true),
  );

  /**
   * MessageBody builds a computed and runs the URL regex per instance, so only
   * lines that could unfurl mount it. `notice` is excluded: unfurling one means
   * unfurling whatever NickServ or a bot sends.
   */
  function previewBody(m: { type?: string; text?: string | null } | null | undefined): boolean {
    return (
      (m?.type === 'message' || m?.type === 'action') &&
      previewsActive.value &&
      mightHaveLink(m?.text)
    );
  }

  return { previewBody, previewsActive };
}

/** No scheme, no possible attachment: skips the URL regex for most rows. */
function mightHaveLink(text: string | null | undefined): boolean {
  return !!text && text.includes('://');
}
