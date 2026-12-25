<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  The leading section of the Appearance pane. Applying a theme clears the
  per-setting overrides, which would otherwise keep overriding it.
-->

<template>
  <h3 id="themes" class="subhead" data-setting-group="themes">Themes</h3>
  <p class="section-desc">
    A theme saves the font, colors and spacing below. Also managed with <code>/theme</code>. Find
    more at
    <a href="https://themes.lurker.chat" target="_blank" rel="noopener noreferrer"
      >themes.lurker.chat</a
    >.
  </p>
  <p v-if="error" class="error inline">{{ error }}</p>
  <p v-else-if="notice" class="muted small">{{ notice }}</p>

  <ul class="device-list">
    <li v-for="t in themes.all" :key="t.id" class="device">
      <span class="ua">
        <span class="name">{{ t.name }}</span>
        <span v-if="t.builtin" class="tag">built-in</span>
        <span v-if="t.id === themes.activeThemeId" class="tag active">
          {{ drifted ? 'active · modified' : 'active' }}
        </span>
      </span>
      <span class="btn-bar">
        <button v-if="t.id !== themes.activeThemeId" :disabled="busy" @click="apply(t)">
          Apply
        </button>
        <template v-else-if="drifted">
          <button v-if="!t.builtin" :disabled="busy" @click="updateActive(t)">Save changes</button>
          <!-- Re-applying the active theme discards the drift. -->
          <button :disabled="busy" @click="apply(t)">Discard changes</button>
        </template>
        <!-- A built-in ships with Lurker, so it has no export (#1517). -->
        <button
          v-if="!t.builtin"
          :disabled="busy"
          title="Save this theme as a file"
          @click="exportTheme(t)"
        >
          Export
        </button>
        <button v-if="!t.builtin" class="bad" :disabled="busy" @click="remove(t)">Delete</button>
      </span>
    </li>
  </ul>

  <div class="theme-save">
    <input
      :value="newName"
      @input="onNameInput"
      type="text"
      :maxlength="THEME_NAME_MAX"
      :disabled="busy"
      placeholder="Save current look as…"
      @keydown.enter.prevent="onNameEnter"
    />
    <button :disabled="busy || !newName.trim()" @click="saveNew">Save theme</button>
    <button :disabled="busy" @click="importInputEl?.click()">Import theme…</button>
    <input
      ref="importInputEl"
      type="file"
      accept=".json,application/json"
      class="file-hidden"
      @change="onImportFile"
    />
  </div>

  <div class="theme-mode">
    <label>
      <span class="mode-label">Theme selection</span>
      <select
        :value="mode"
        :disabled="busy"
        @change="setMode(($event.target as HTMLSelectElement).value)"
      >
        <option value="single">One theme everywhere</option>
        <option value="system">Follow system light/dark</option>
      </select>
    </label>
    <template v-if="mode === 'system'">
      <label>
        <span class="mode-label">In light mode</span>
        <select
          :value="slotValue('look.theme.light')"
          :disabled="busy"
          @change="setSlot('look.theme.light', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="t in themes.all" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </label>
      <label>
        <span class="mode-label">In dark mode</span>
        <select
          :value="slotValue('look.theme.dark')"
          :disabled="busy"
          @change="setSlot('look.theme.dark', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="t in themes.all" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </label>
      <p class="muted small">
        This device is in {{ prefersDark ? 'dark' : 'light' }} mode right now. The mapping syncs to
        every device; each device follows its own OS setting.
      </p>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { useSettingsStore } from '../../stores/settings.js';
import { useThemesStore } from '../../stores/themes.js';
import { prefersDark } from '../../utils/prefersDark.js';
import { THEME_NAME_MAX, themeNameError } from '../../../../shared/themePresets.js';
import type { ThemePreset } from '../../../../shared/themePresets.js';
import {
  THEME_FILE_MAX_BYTES,
  droppedSettingsNote,
  themeNameFromFileName,
} from '../../../../shared/themeFile.js';
import { isImeKey, useImeSafeInput } from '../../composables/useImeSafeInput.js';

const settings = useSettingsStore();
const themes = useThemesStore();

const error = ref('');
const notice = ref('');
const importInputEl = ref<HTMLInputElement | null>(null);
const busy = ref(false);
const newName = ref('');
const onNameInput = useImeSafeInput(newName);

// The Enter that confirms an IME candidate must not save: the model holds raw
// preedit while a composition is live.
function onNameEnter(e: KeyboardEvent) {
  if (isImeKey(e)) return;
  saveNew();
}

const drifted = computed(() => settings.themeDriftKeys.length > 0);
const mode = computed(() => String(settings.effective('look.theme.mode') ?? 'single'));

// A slot pointing at a deleted theme reads as Dark, matching the resolver.
function slotValue(key: string): string {
  const id = String(settings.effective(key) ?? 'dark');
  return themes.byId(id) ? id : 'dark';
}

async function run(fn: () => Promise<void>) {
  // Re-entrancy guard: Enter in the save box and key auto-repeat bypass the
  // buttons' :disabled, and two interleaved create+apply runs would paint a
  // spurious "already exists" error over a good save.
  if (busy.value) return;
  error.value = '';
  notice.value = '';
  busy.value = true;
  try {
    await fn();
  } catch (e: any) {
    error.value = e?.message || 'failed';
  } finally {
    busy.value = false;
  }
}

function setMode(value: string) {
  void run(() => settings.setValue('look.theme.mode', value));
}

function setSlot(key: string, value: string) {
  void run(() => settings.setValue(key, value));
}

function apply(t: ThemePreset) {
  const n = settings.themeDriftKeys.length;
  if (
    n > 0 &&
    !confirm(
      `Applying ${t.name} resets ${n} modified appearance setting${n === 1 ? '' : 's'} to the theme. ` +
        `Save the current look as a theme first if you want to keep it.`,
    )
  ) {
    return;
  }
  void run(() => themes.applyTheme(t.id));
}

function updateActive(t: ThemePreset) {
  void run(async () => {
    await themes.saveCurrentInto(Number(t.id));
  });
}

function saveNew() {
  const name = newName.value.trim();
  if (!name) return;
  const err = themeNameError(name);
  if (err) {
    error.value = err;
    return;
  }
  void run(async () => {
    await themes.saveCurrentAs(name);
    newName.value = '';
  });
}

// Exports the theme as saved; the current look with edits is `/theme export`.
function exportTheme(t: ThemePreset) {
  error.value = '';
  const { file, problem } = themes.exportTheme(t);
  notice.value = problem ? `Saved ${file}. It will not import as it is: ${problem}` : '';
}

function onImportFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  void run(async () => {
    // Checked before reading: a huge wrong file would freeze the tab.
    if (file.size > THEME_FILE_MAX_BYTES) throw new Error('that file is too large to be a theme');
    const { theme, dropped } = await themes.importTheme(
      await file.text(),
      themeNameFromFileName(file.name),
    );
    notice.value =
      `Imported ${theme.name}. Apply it to use it.` +
      (dropped.length ? ` ${droppedSettingsNote(dropped.length)}` : '');
  });
}

function remove(t: ThemePreset) {
  const active = t.id === themes.activeThemeId;
  // The dangling pointer resets to its own slot's default: the light slot
  // falls back to the light built-in.
  const revertsTo = themes.byId(
    themes.activePointerKey === 'look.theme.light' ? 'light' : 'dark',
  )!.name;
  if (
    !confirm(
      `Delete theme ${t.name}? This can't be undone.${active ? ` Your appearance reverts to ${revertsTo}.` : ''}`,
    )
  ) {
    return;
  }
  void run(() => themes.remove(Number(t.id)));
}
</script>

<style src="./panes.css"></style>
<style scoped>
.tag {
  font-size: 0.85em;
  color: var(--fg-muted);
}
.tag.active {
  color: var(--accent);
}
.theme-save {
  display: flex;
  gap: 8px;
  align-items: center;
  margin: 10px 0 0;
}
.theme-save input {
  flex: 0 1 24ch;
  font: inherit;
  color: var(--fg);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 4px);
  padding: 4px 8px;
}
.file-hidden {
  display: none;
}
.theme-mode {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.theme-mode label {
  display: flex;
  align-items: center;
  gap: 10px;
}
.mode-label {
  min-width: 12ch;
  color: var(--fg-muted);
}
</style>
