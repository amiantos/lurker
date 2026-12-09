// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Builds the standalone benchmark pages in bench/ (see bench/sidebar.ts) to
// bench-dist/, to be served as static files: `npm run bench:build`.

import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  root: fileURLToPath(new URL('./bench', import.meta.url)),
  base: './',
  plugins: [vue()],
  // BENCH_LIST=<file> builds the page over another copy of the list (an older
  // one, say), to compare two builds side by side.
  resolve: process.env.BENCH_LIST
    ? {
        alias: [
          {
            find: '../src/components/BufferList.vue',
            replacement: resolve(process.env.BENCH_LIST),
          },
        ],
      }
    : undefined,
  define: { APP_VERSION: JSON.stringify('bench') },
  build: {
    outDir: fileURLToPath(new URL('./bench-dist', import.meta.url)),
    emptyOutDir: true,
    // Readable function names in a profile.
    minify: false,
    rollupOptions: {
      input: ['sidebar', 'messages'].map((page) =>
        fileURLToPath(new URL(`./bench/${page}.html`, import.meta.url)),
      ),
    },
  },
});
