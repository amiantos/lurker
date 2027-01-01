<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  The settings that can differ in one buffer or on one network (#1768). Each row
  is either left at what it inherits or set here; a change saves at once.
-->

<template>
  <AppModal word="settings" :title="title" size="md" @close="$emit('close')">
    <TabStrip v-if="tabs.length > 1" v-model="tab" :tabs="tabs" label="Settings for" />
    <div class="body">
      <p class="muted">{{ intro }}</p>
      <ul class="rows">
        <li v-if="named" class="row" :class="{ set: !!ownName }">
          <label class="headline" for="buffer-settings-name">Name</label>
          <span class="desc">Shown in place of {{ named.target }}, to you only.</span>
          <div class="name-field">
            <input
              id="buffer-settings-name"
              :value="nameDraft"
              type="text"
              :maxlength="nameMax"
              :placeholder="named.target"
              autocomplete="off"
              @input="onNameInput"
              @keydown.enter="onNameEnter"
              @blur="saveName"
            />
            <button v-if="ownName" type="button" class="btn-secondary" @click="resetName">
              Reset
            </button>
          </div>
          <span v-if="nameError" class="error">{{ nameError }}</span>
        </li>
        <template v-for="row in rows" :key="row.opt.key">
          <SettingsRow
            v-if="row.set && !row.pick"
            :opt="row.opt"
            :value="row.value"
            modified
            :baseline="row.inherited"
            :hint="row.hint"
            @commit="(v) => write(row.opt.key, v)"
            @reset="clear(row.opt.key)"
          />
          <li v-else class="row" :class="{ set: row.set, inactive: !!row.hint }">
            <span class="headline">{{ row.opt.label || row.opt.key }}</span>
            <span class="desc">{{ row.opt.description }}</span>
            <select
              v-if="row.pick"
              :value="row.set ? String(row.value) : ''"
              :disabled="!!row.hint || busy"
              :aria-label="row.opt.label || row.opt.key"
              @change="onPick(row.opt, ($event.target as HTMLSelectElement).value)"
            >
              <option value="">Default ({{ show(row.opt, row.inherited) }})</option>
              <option v-for="c in row.pick" :key="c.value" :value="c.value">{{ c.label }}</option>
            </select>
            <button
              v-else
              type="button"
              class="btn-secondary"
              :disabled="!!row.hint || busy"
              @click="row.inherited !== undefined && write(row.opt.key, row.inherited)"
            >
              Set here (now {{ show(row.opt, row.inherited) }})
            </button>
            <span v-if="row.hint" class="hint">{{ row.hint }}</span>
          </li>
        </template>
      </ul>
      <p v-if="error" class="error">{{ error }}</p>
    </div>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import AppModal from '../AppModal.vue';
import TabStrip from '../TabStrip.vue';
import SettingsRow from '../SettingsRow.vue';
import { useBuffersStore, keyOfId } from '../../stores/buffers.js';
import { useConfigStore } from '../../stores/config.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import { nameRefusal } from '../../lib/commands/bufferName.js';
import { imeSafeValue, isImeKey } from '../../composables/useImeSafeInput.js';
import { isChannelTarget } from '../../../../shared/channels.js';
import { METADATA_VALUE_MAX_CHARS } from '../../../../shared/metadataKeys.js';
import type { SettingScope, SettingScopeTarget } from '../../stores/settings.js';
import { settingHere } from '../../lib/scopedSetting.js';
import { REGISTRY, getOption, optionEnabled, optionVisible } from '../../utils/settingsRegistry.js';
import type { SettingOption, SettingValue } from '../../../../shared/settingsRegistry.js';
import type { BufferSettingsTab } from '../../composables/useBufferSettingsModal.js';

const props = defineProps<{
  networkId: number | null;
  bufferId: number | null;
  initialTab: BufferSettingsTab;
}>();
defineEmits<{ close: [] }>();

const buffers = useBuffersStore();
const networks = useNetworksStore();
const settings = useSettingsStore();
const config = useConfigStore();

const buffer = computed(() =>
  props.bufferId == null ? undefined : buffers.byKey(keyOfId(props.bufferId)),
);
const network = computed(() =>
  props.networkId == null ? undefined : networks.networkById(props.networkId),
);
const bufferName = computed(() => {
  const target = buffer.value?.target ?? '';
  if (target.startsWith(':server:')) return 'Server buffer';
  if (target.startsWith(':')) return 'System buffer';
  return target || 'This buffer';
});
const networkName = computed(() => network.value?.name ?? 'Network');

const tabs = computed(() => {
  const out: Array<{ id: BufferSettingsTab; label: string }> = [];
  if (props.bufferId != null) out.push({ id: 'buffer', label: bufferName.value });
  if (props.networkId != null) out.push({ id: 'network', label: networkName.value });
  return out;
});
const tab = ref<BufferSettingsTab>(
  props.initialTab === 'network' && props.networkId != null
    ? 'network'
    : props.bufferId != null
      ? 'buffer'
      : 'network',
);

const title = computed(() => (tab.value === 'buffer' ? bufferName.value : networkName.value));
const intro = computed(() =>
  tab.value === 'buffer'
    ? 'Set here, a setting applies to this buffer only.'
    : `Set here, a setting applies to every buffer on ${networkName.value}.`,
);

// Where the tab's rows are written, and what a row left alone inherits from.
const target = computed<SettingScopeTarget | null>(() => {
  if (tab.value === 'buffer') return props.bufferId == null ? null : { bufferId: props.bufferId };
  return props.networkId == null ? null : { networkId: props.networkId };
});
const here = computed<SettingScope>(() =>
  tab.value === 'buffer'
    ? { networkId: props.networkId, bufferId: props.bufferId }
    : { networkId: props.networkId },
);
const above = computed<SettingScope | null>(() =>
  tab.value === 'buffer' ? { networkId: props.networkId } : null,
);

interface Row {
  opt: SettingOption;
  set: boolean;
  value: SettingValue | undefined;
  inherited: SettingValue | undefined;
  // The values a select offers; null for a type edited by SettingsRow.
  pick: Array<{ value: string; label: string }> | null;
  hint: string;
}

function choicesOf(opt: SettingOption): Row['pick'] {
  if (opt.type === 'bool') {
    return [
      { value: 'true', label: 'On' },
      { value: 'false', label: 'Off' },
    ];
  }
  if (opt.type === 'enum') {
    return opt.choices.map((c) => ({ value: c, label: opt.choiceLabels?.[c] ?? c }));
  }
  return null;
}

const rows = computed<Row[]>(() => {
  const level = tab.value;
  const id = level === 'buffer' ? props.bufferId : props.networkId;
  const held = (id == null ? undefined : settings.scoped[`${level}s`][id]) ?? {};
  return REGISTRY.filter(
    (o) =>
      (level === 'network' ? !!o.scope : o.scope === 'buffer') &&
      optionVisible(o, { isNode: config.isNode, features: config.features }),
  ).map((opt) => {
    const set = Object.hasOwn(held, opt.key);
    const enabled = optionEnabled(opt, (key) => settingHere(key, here.value));
    const needs = opt.dependsOn?.[0] ? getOption(opt.dependsOn[0].key) : null;
    return {
      opt,
      set,
      value: set ? held[opt.key] : undefined,
      inherited: settingHere(opt.key, above.value),
      pick: choicesOf(opt),
      hint: enabled ? '' : `Needs ${needs?.label ?? 'another setting'}.`,
    };
  });
});

function show(opt: SettingOption, value: SettingValue | undefined): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (Array.isArray(value)) return value.join(', ');
  if (opt.type === 'enum') return opt.choiceLabels?.[String(value)] ?? String(value);
  return String(value ?? '');
}

const busy = ref(false);
const error = ref('');

async function save(changes: Record<string, SettingValue>, resets: string[]): Promise<void> {
  if (!target.value) return;
  busy.value = true;
  error.value = '';
  try {
    await settings.patchScoped(target.value, changes, resets);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save.';
  } finally {
    busy.value = false;
  }
}
const write = (key: string, value: SettingValue) => save({ [key]: value }, []);
const clear = (key: string) => save({}, [key]);

function onPick(opt: SettingOption, raw: string): void {
  if (raw === '') void clear(opt.key);
  else void write(opt.key, opt.type === 'bool' ? raw === 'true' : raw);
}

// The name this buffer is shown under (#1698): the record `/name` writes. A
// channel or another person has one; a server buffer, the system buffer and a
// buffer with yourself do not.
const nickMetadata = useNickMetadataStore();
const nameMax = METADATA_VALUE_MAX_CHARS['display-name'];
const named = computed(() => {
  const target = buffer.value?.target;
  const networkId = props.networkId;
  if (tab.value !== 'buffer' || !target || networkId == null || target.startsWith(':')) return null;
  if (!isChannelTarget(target) && networks.isOwnNick(networkId, target)) return null;
  return { networkId, target };
});
const ownName = computed(() =>
  named.value
    ? (nickMetadata.valuesFor(named.value.networkId, named.value.target)?.['display-name'] ?? '')
    : '',
);
const nameDraft = ref(ownName.value);
const nameError = ref('');
// Typed since the field last matched the store. The store changes only on the
// server's echo, which may come from elsewhere: it fills a field left alone
// and never one being typed in.
const nameDirty = ref(false);
watch(ownName, (v) => {
  if (nameDirty.value) return;
  nameDraft.value = v;
  nameError.value = '';
});

// Not v-model, which holds a composition's text back until it ends.
function onNameInput(e: Event): void {
  nameDraft.value = imeSafeValue(e);
  nameDirty.value = true;
}
// The Enter that confirms a composition is not a save.
function onNameEnter(e: KeyboardEvent): void {
  if (isImeKey(e)) return;
  e.preventDefault();
  saveName();
}

const NOT_SENT = 'Not connected to the server. Nothing saved.';

function saveName(): void {
  if (!named.value || !nameDirty.value) return;
  const value = nameDraft.value.trim();
  if (!value) return resetName();
  if (value === ownName.value) {
    nameDirty.value = false;
    return;
  }
  const refused = nameRefusal(value);
  if (refused) {
    nameError.value = `${refused[0]!.toUpperCase()}${refused.slice(1)}.`;
    return;
  }
  const sent = nickMetadata.set(named.value.networkId, named.value.target, 'display-name', value);
  nameError.value = sent ? '' : NOT_SENT;
  if (sent) nameDirty.value = false;
}
function resetName(): void {
  if (!named.value) return;
  // Sent even with no name held: a save may be on its way.
  const sent = nickMetadata.reset(named.value.networkId, named.value.target, 'display-name');
  nameError.value = sent ? '' : NOT_SENT;
  if (!sent) return;
  nameDirty.value = false;
  nameDraft.value = '';
}
</script>

<style scoped>
.body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-bottom: var(--space-7);
}
.muted,
.error {
  margin: 0;
}
.muted {
  color: var(--fg-muted);
}
.error {
  color: var(--bad);
}
.rows {
  margin: 0;
  padding: 0;
}
.row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-4) 0 var(--space-4) var(--space-4);
  border-top: 1px solid var(--border);
  border-left: 2px solid transparent;
  list-style: none;
}
.row:first-child {
  border-top: none;
}
/* The same mark a changed row has in Settings. */
.row.set {
  border-left-color: var(--warn);
}
.row.set .headline {
  color: var(--warn);
}
.row.inactive .headline,
.row.inactive .desc {
  opacity: 0.55;
}
.headline {
  font-weight: 600;
}
.desc,
.hint {
  color: var(--fg-muted);
}
.hint {
  font-style: italic;
}
select {
  min-width: min(280px, 100%);
}
.name-field {
  display: flex;
  gap: var(--space-3);
  width: min(280px, 100%);
}
.name-field input {
  flex: 1;
  min-width: 0;
}
</style>
