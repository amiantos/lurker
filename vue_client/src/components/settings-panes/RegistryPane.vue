<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Renders one category's registry options, grouped. Also embeds in a bespoke
  pane (UploadsPane) for that category's ordinary registry options.
-->

<template>
  <section
    :id="embedded ? undefined : categoryId"
    :class="embedded ? 'registry-embed' : 'settings-pane'"
  >
    <h2 v-if="!embedded">{{ categoryLabel }}</h2>
    <p v-if="error" class="error inline">{{ error }}</p>

    <template v-for="grp in groups" :key="grp.id">
      <h3
        v-if="embedded || groups.length > 1"
        :id="grp.id"
        class="subhead"
        :data-setting-group="grp.id"
      >
        {{ grp.title }}
      </h3>
      <ul class="rows">
        <SettingsRow
          v-for="opt in grp.items"
          :key="opt.key"
          :opt="opt"
          :value="settings.effective(opt.key)"
          :modified="settings.isModified(opt.key)"
          :baseline="settings.baseline(opt.key)"
          :hint="dependencyHintFor(opt)"
          :note="noteFor(opt)"
          @commit="(v) => onCommit(opt.key, v)"
          @reset="onReset(opt.key)"
        />
      </ul>
    </template>

    <p v-if="!groups.length && !embedded" class="muted small">No settings in this category.</p>
  </section>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { useSettingsStore } from '../../stores/settings.js';
import { useConfigStore } from '../../stores/config.js';
import { useUploadsStore } from '../../stores/uploads.js';
import {
  CATEGORIES,
  GROUPS,
  optionVisible,
  dependencyStateFor,
} from '../../utils/settingsRegistry.js';
import type { SettingOption, SettingValue } from '../../../../shared/settingsRegistry.js';
import SettingsRow from '../SettingsRow.vue';

const props = defineProps<{
  categoryId: string;
  /** No <h2> and no category id, so the host pane keeps a single DOM id. */
  embedded?: boolean;
  /** Restrict to these group ids, in this order. */
  only?: string[];
}>();

const settings = useSettingsStore();
const config = useConfigStore();
const uploads = useUploadsStore();
const error = ref('');

const categoryLabel = computed(() => {
  const cat = CATEGORIES.find((c) => c.id === props.categoryId);
  return cat?.label || props.categoryId;
});

const groups = computed(() => {
  const items = settings.registry.filter(
    (opt) =>
      opt.category === props.categoryId &&
      (!props.only || props.only.includes(opt.group || '_')) &&
      optionVisible(opt, {
        isNode: config.isNode,
        features: { linkPreviews: config.linkPreviews },
      }),
  );
  if (!items.length) return [];
  const groupsMap = new Map<string, SettingOption[]>();
  for (const opt of items) {
    const gid = opt.group || '_';
    if (!groupsMap.has(gid)) groupsMap.set(gid, []);
    groupsMap.get(gid)!.push(opt);
  }
  const built = Array.from(groupsMap, ([gid, gItems]) => ({
    id: gid,
    title: GROUPS[gid] || gid,
    items: gItems,
  }));
  if (!props.only) return built;
  const order = props.only;
  return built.toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
});

// Empty when the option's dependsOn clauses hold. Reads through
// `settings.effective` so it stays reactive to the setting it depends on.
function dependencyHintFor(opt: SettingOption): string {
  return dependencyStateFor(opt, (key) => settings.effective(key));
}

// The instance upload ceiling in whole MB; null until the server advertises it.
// Shown as a note, not the input's max: a value above it is accepted and counts
// as the ceiling (#1131).
const ceilingMb = computed(() =>
  uploads.ceilingBytes == null ? null : Math.floor(uploads.ceilingBytes / (1024 * 1024)),
);

function noteFor(opt: SettingOption): string {
  if (opt.key !== 'uploads.image.max_upload_mb' || ceilingMb.value == null) return '';
  return `This server’s ceiling is ${ceilingMb.value.toLocaleString()} MB. 0 uses it; more counts as it.`;
}

async function onCommit(key: string, value: SettingValue) {
  error.value = '';
  try {
    await settings.setValue(key, value);
  } catch (e: any) {
    error.value = e.message || 'failed to save';
  }
}

async function onReset(key: string) {
  error.value = '';
  try {
    await settings.reset(key);
  } catch (e: any) {
    error.value = e.message || 'failed to reset';
  }
}
</script>

<style src="./panes.css"></style>
<style scoped>
.rows {
  list-style: none;
  margin: 0;
  padding: 0;
}
</style>
