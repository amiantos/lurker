// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// archiver v8 ships no types, and @types/archiver describes the v7 CommonJS API.
// Declares only the subset in use.

declare module 'archiver' {
  import type { Readable, Transform } from 'stream';

  interface ZipArchiveOptions {
    zlib?: { level?: number };
    comment?: string;
    forceLocalTime?: boolean;
    forceZip64?: boolean;
    store?: boolean;
  }

  interface AppendOptions {
    name: string;
    date?: Date | string;
    mode?: number;
    prefix?: string;
  }

  export class ZipArchive extends Transform {
    constructor(options?: ZipArchiveOptions);
    append(source: Buffer | Readable | string, options: AppendOptions): this;
    finalize(): Promise<void>;
    /** Drops what is queued and ends the archive. */
    abort(): this;
  }
}
