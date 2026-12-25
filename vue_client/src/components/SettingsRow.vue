<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <li
    class="row"
    :class="{ modified, inactive: !!hint }"
    :data-setting-key="opt.key"
    :title="modified ? 'modified from default' : ''"
  >
    <div class="head">
      <span class="headline">{{ opt.label || opt.key }}</span>
      <span class="type">{{ opt.type }}</span>
      <button v-if="modified" class="reset" @click="$emit('reset')" title="reset to default">
        reset
      </button>
    </div>
    <div class="key-sub">
      <code>{{ opt.key }}</code>
    </div>
    <div class="desc">{{ opt.description }}</div>
    <div class="editor">
      <label v-if="opt.type === 'bool'" class="bool">
        <input
          type="checkbox"
          :checked="!!value"
          :disabled="!!hint"
          @change="$emit('commit', ($event.target as HTMLInputElement).checked)"
        />
        <span>{{ value ? 'on' : 'off' }}</span>
      </label>
      <input
        v-else-if="opt.type === 'int'"
        type="number"
        :min="opt.min"
        :max="opt.max"
        :value="value"
        :disabled="!!hint"
        @change="onIntChange"
      />
      <select
        v-else-if="opt.type === 'enum'"
        :value="value"
        :disabled="!!hint"
        @change="$emit('commit', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="c in opt.choices" :key="c" :value="c">
          {{ opt.choiceLabels?.[c] ?? c }}
        </option>
      </select>
      <span v-else-if="opt.type === 'color'" class="color-edit">
        <!-- The text field stays for values the picker can't draw (var(), color-mix()).
             Click only opens: a toggle would race ColorPicker's outside-click close. -->
        <button
          ref="swatchEl"
          type="button"
          class="swatch"
          :style="{ background: value as string }"
          :disabled="!!hint"
          title="pick a color"
          aria-label="pick a color"
          :aria-expanded="pickerOpen"
          @click="pickerOpen = true"
        ></button>
        <input
          type="text"
          :value="value"
          :disabled="!!hint"
          @change="$emit('commit', ($event.target as HTMLInputElement).value)"
        />
        <ColorPicker
          v-if="pickerOpen"
          :value="String(value ?? '')"
          :anchor="swatchEl"
          :setting-key="opt.key"
          @commit="$emit('commit', $event)"
          @close="pickerOpen = false"
        />
      </span>
      <textarea
        v-else-if="opt.type === 'string-list'"
        :value="(Array.isArray(value) ? value : []).join('\n')"
        :disabled="!!hint"
        @change="
          $emit(
            'commit',
            ($event.target as HTMLTextAreaElement).value
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
          )
        "
        rows="6"
      ></textarea>
      <span v-else-if="opt.type === 'secret'" class="secret-edit">
        <input
          :type="revealed ? 'text' : 'password'"
          autocomplete="off"
          spellcheck="false"
          :value="value"
          :disabled="!!hint"
          @change="$emit('commit', ($event.target as HTMLInputElement).value)"
        />
        <button type="button" class="reveal" @click="revealed = !revealed">
          {{ revealed ? 'hide' : 'show' }}
        </button>
      </span>
      <input
        v-else
        type="text"
        :value="value"
        :disabled="!!hint"
        @change="$emit('commit', ($event.target as HTMLInputElement).value)"
      />
    </div>
    <p v-if="intError" class="error inline">{{ intError }}</p>
    <p v-if="hint" class="dep-hint">{{ hint }}</p>
    <p v-if="note" class="dep-hint">{{ note }}</p>
    <div v-if="modified" class="default-line">
      default:
      <code>{{ formatDefault(opt, baseline !== undefined ? baseline : opt.default) }}</code>
    </div>
  </li>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import type { SettingOption, SettingValue } from '../../../shared/settingsRegistry.js';
import ColorPicker from './pickers/ColorPicker.vue';

const props = withDefaults(
  defineProps<{
    opt: SettingOption;
    value?: SettingValue;
    modified?: boolean;
    /**
     * What reset restores: a themed key under a non-default theme resets to
     * the theme's value, not `opt.default`.
     */
    baseline?: SettingValue;
    /** Non-empty when `dependsOn` does not hold: shown, and disables the editor. */
    hint?: string;
    /**
     * A runtime fact shown under the editor, e.g. the instance ceiling on the upload
     * cap (#1131). Not the input's `max`: the browser would flag a value above it,
     * while the server accepts one as the ceiling.
     */
    note?: string;
  }>(),
  {
    value: undefined,
    modified: false,
    baseline: undefined,
    hint: '',
    note: '',
  },
);

const emit = defineEmits<{
  commit: [value: SettingValue];
  reset: [];
}>();

const revealed = ref(false);
const pickerOpen = ref(false);
const swatchEl = ref<HTMLElement | null>(null);

// minNonzero leaves a hole (valid: 0 or >= floor) that <input min/max> can't
// express. The wording matches the server's error.
const intError = ref('');
function onIntChange(e: Event) {
  const n = Number((e.target as HTMLInputElement).value);
  const o = props.opt;
  if (o.type === 'int' && typeof o.minNonzero === 'number' && n !== 0 && n < o.minNonzero) {
    intError.value = `Must be 0 or at least ${o.minNonzero.toLocaleString()}.`;
    return;
  }
  intError.value = '';
  emit('commit', n);
}

function formatDefault(opt: SettingOption, v: SettingValue): string {
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  // Same label the <select> shows, so the default does not read as a different value.
  if (opt.type === 'enum') return opt.choiceLabels?.[String(v)] ?? String(v);
  return String(v);
}
</script>

<style scoped>
.row {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4) 0 var(--space-4) var(--space-4);
  border-top: 1px solid var(--border);
  border-left: 2px solid transparent;
  list-style: none;
}
.row:first-child {
  border-top: none;
}
.row:hover {
  background: var(--bg-soft);
}
.row.modified {
  border-left-color: var(--warn);
}
.row.modified .headline {
  color: var(--warn);
}

/* Dimmed, not hidden: an inactive setting still shows what it would do. */
.row.inactive .headline,
.row.inactive .desc,
.row.inactive .editor {
  opacity: 0.55;
}
.dep-hint {
  margin: 0;
  color: var(--fg-muted);
  font-style: italic;
}

.head {
  display: flex;
  align-items: center;
  gap: var(--space-5);
}
.headline {
  font-weight: 600;
}
/* No box: a box reads as a button. */
.type {
  color: color-mix(in srgb, var(--fg-muted) 55%, var(--bg));
  text-transform: lowercase;
}
.key-sub code {
  color: var(--fg-muted);
  background: var(--bg-soft);
  padding: 0 var(--space-2);
}
.desc {
  color: var(--fg-muted);
}

.editor {
  margin-top: var(--space-1);
}
.editor input[type='text'],
.editor select {
  min-width: 280px;
}
.editor input[type='number'] {
  width: 120px;
}
.editor textarea {
  width: 100%;
  max-width: 480px;
  resize: vertical;
}
.editor .bool {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  cursor: pointer;
}
.editor .color-edit {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.editor .secret-edit {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.editor .secret-edit input {
  flex: 1;
}
.editor .secret-edit .reveal {
  white-space: nowrap;
}
.editor .swatch {
  width: 1.3em;
  height: 1.3em;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  display: inline-block;
  cursor: pointer;
  flex: none;
}
.editor .swatch:disabled {
  cursor: not-allowed;
}
.default-line {
  color: var(--fg-muted);
}
.default-line code {
  background: var(--bg-soft);
  padding: 0 var(--space-2);
}

/* No block padding, so it does not make the headline taller. */
.reset {
  padding: 0 var(--space-2);
  color: var(--fg-muted);
}
</style>
