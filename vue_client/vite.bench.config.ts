// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Builds the standalone benchmark pages in bench/ (see bench/sidebar.ts) to
// bench-dist/, to be served as static files: `npm run bench:build`.

import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  root: fileURLToPath(new URL('./bench', import.meta.url)),
  base: './',
  plugins: [vue()],
  define: { APP_VERSION: JSON.stringify('bench') },
  build: {
    outDir: fileURLToPath(new URL('./bench-dist', import.meta.url)),
    emptyOutDir: true,
    // Readable function names in a profile.
    minify: false,
    rollupOptions: {
      input: fileURLToPath(new URL('./bench/sidebar.html', import.meta.url)),
    },
  },
});
