// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Driver contract for the uploader. A driver is the mechanism that gets bytes
// to a destination; a configured uploader (uploader_config row) is a named
// instance of a driver. A separate module avoids an import cycle with index.ts.

import type { UploadSource } from './source.js';

// image: decoded and re-encoded by the sharp pipeline (optimize, metadata strip)
// text: passthrough
// media: passthrough, metadata scrubbed in place (services/media/mediaScrub.ts)
// binary: reserved, no driver declares it; DCC is the file-transfer path.
export type ContentClass = 'image' | 'text' | 'media' | 'binary';

/** One field a driver needs configured. `secret` fields are encrypted at rest
 *  and never projected to the client. */
export interface ConfigField {
  key: string;
  label: string;
  type: 'string' | 'secret';
  required: boolean;
  default?: string;
  description: string;
}

export interface DriverCapabilities {
  // true: the driver returns a public URL on another origin. false: the bytes
  // are served locally and the route builds the URL.
  storesRemotely: boolean;
  // Whether the driver can remove stored bytes given a ref. A row is deletable
  // only per deletableWith() in resolve.ts: this, canDeleteWith(config), and a
  // ref present. Hosted dropper uploads are deleted through the control plane.
  supportsDelete: boolean;
  // true where the driver constructs the storage key. Preserve-original-filename
  // (#517) is a no-op where the remote host names the file.
  mintsKeys: boolean;
  // Defense in depth; the effective gate is instance policy ∩ this.
  acceptsContentClasses: ContentClass[];
  selfHostOnly?: boolean;
  // Whether a new instance can be added in the management UI (#514). Gates the
  // "add an uploader" list only; existing rows of a non-creatable driver keep
  // working. Absent means false.
  creatable?: boolean;
}

export interface UploadMeta {
  filename: string;
  mime: string;
  contentClass?: ContentClass;
  // Asks the in-house dropper to store a thumbnail under a `thumbs/` prefix.
  // Hosts that do not understand it ignore it.
  kind?: 'thumb';
  // Byte progress for the server-to-provider leg (#545). A driver may ignore it
  // (`local` renames the temp file, so there is nothing to count); the client
  // then shows an indeterminate phase.
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

export interface UploadResult {
  url: string;
  // Opaque delete handle (object key / disk key); absent when not deletable.
  ref?: string;
  bytes?: number;
}

export interface UploadDriver {
  driver: string; // stable id, matches uploader_config.driver
  label: string; // default human label
  capabilities: DriverCapabilities;
  configSchema: ConfigField[];
  // A passthrough source can be hundreds of MB in a temp file. A driver streams
  // it and must not read it into memory (#543).
  upload(
    source: UploadSource,
    meta: UploadMeta,
    config: Record<string, string>,
  ): Promise<UploadResult>;
  // Present iff capabilities.supportsDelete. Must be idempotent: the route drops
  // the DB row only after delete() succeeds, so a lost response is retried
  // against bytes already gone. Must not resolve on an ambiguous outcome: a
  // resolved delete() lets the route destroy the only record of the file.
  delete?(ref: string, config: Record<string, string>): Promise<void>;
  // Whether delete() can work with this config (catbox: only with a userhash).
  // Absent means yes.
  canDeleteWith?(config: Record<string, string>): boolean;
  // Checks values the schema cannot express: an error message, or null. A PATCH
  // passes only the fields it changes.
  validateConfig?(values: Record<string, string>): string | null;
}
