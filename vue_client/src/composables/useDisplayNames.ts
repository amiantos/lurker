// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Display names from IRCv3 metadata (#607), behind look.nick.display_names.
// The nick stays the identity (colours, sorting, mentions); this only picks what is printed.

import { computed } from 'vue';
import { useNetworksStore } from '../stores/networks.js';
import { useSettingsStore } from '../stores/settings.js';
import { useNickMetadataStore } from '../stores/nickMetadata.js';
import { isChannelTarget } from '../../../shared/channels.js';
import { stripFormatting } from '../../../shared/textMatch.js';

type Networks = ReturnType<typeof useNetworksStore>;
type Settings = ReturnType<typeof useSettingsStore>;
type NetworkId = number | string | null | undefined;

// For a caller that can't afford a composable of its own (one sidebar row per buffer).
export function displayNamesEnabled(settings: Settings): boolean {
  return settings.effective('look.nick.display_names') !== false;
}

// The name with its formatting codes, or null when unset or the setting is off.
export function displayNameIn(
  networks: Networks,
  enabled: boolean,
  networkId: NetworkId,
  nick: string,
): string | null {
  if (!enabled) return null;
  const name = networks.metadataFor(networkId, nick)?.displayName;
  // The server refuses a name that strips to nothing; an older one may not.
  return name && stripFormatting(name).trim() ? name : null;
}

// Plain text for surfaces that can't draw formatting.
export function plainDisplayNameIn(
  networks: Networks,
  enabled: boolean,
  networkId: NetworkId,
  nick: string,
): string | null {
  const name = displayNameIn(networks, enabled, networkId, nick);
  if (!name) return null;
  const plain = stripFormatting(name).trim();
  return plain ? plain : null;
}

// The name the user gave a channel (#1698), plain, or null. Not behind
// look.nick.display_names: nobody else chose it.
export function channelNameIn(networkId: NetworkId, target: string): string | null {
  if (networkId == null || !isChannelTarget(target)) return null;
  const name = useNickMetadataStore().valuesFor(networkId, target)?.['display-name'];
  const plain = name ? stripFormatting(name).trim() : '';
  return plain || null;
}

// What a buffer's row prints: the user's name for a channel, a person's display
// name, else the target.
export function bufferLabelIn(
  networks: Networks,
  settings: Settings,
  networkId: NetworkId,
  target: string,
): string {
  if (networkId == null || target.startsWith(':server:')) return target;
  const name = isChannelTarget(target)
    ? channelNameIn(networkId, target)
    : plainDisplayNameIn(networks, displayNamesEnabled(settings), networkId, target);
  return name ?? target;
}

export function useDisplayNames() {
  const networks = useNetworksStore();
  const settings = useSettingsStore();

  const enabled = computed(() => displayNamesEnabled(settings));

  function displayNameFor(networkId: NetworkId, nick: string): string | null {
    return displayNameIn(networks, enabled.value, networkId, nick);
  }

  function plainDisplayNameFor(networkId: NetworkId, nick: string): string | null {
    return plainDisplayNameIn(networks, enabled.value, networkId, nick);
  }

  function labelFor(networkId: NetworkId, nick: string): string {
    return plainDisplayNameFor(networkId, nick) ?? nick;
  }

  return { enabled, displayNameFor, plainDisplayNameFor, labelFor };
}
