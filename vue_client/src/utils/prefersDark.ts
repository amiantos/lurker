// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The OS color-scheme preference as a live ref. Dark, the product default,
// where matchMedia is unavailable (jsdom).

import { ref } from 'vue';

const query =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

export const prefersDark = ref(query ? query.matches : true);

query?.addEventListener('change', (e) => {
  prefersDark.value = e.matches;
});
