<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0

  Settings.vue's scroll-spy and sidebar read [data-setting-group] headings: RegistryPane
  emits its own, and each bespoke section needs one plus a subsection entry in Settings.vue.
-->

<template>
  <section id="appearance" class="settings-pane">
    <h2>Appearance</h2>
    <LayoutSection />
    <ThemesSection />
    <AvatarsSection />
    <RegistryPane category-id="appearance" embedded />
  </section>
</template>

<script setup lang="ts">
import RegistryPane from './RegistryPane.vue';
import ThemesSection from './ThemesSection.vue';
import LayoutSection from './LayoutSection.vue';
import AvatarsSection from './AvatarsSection.vue';
</script>

<style src="./panes.css"></style>
