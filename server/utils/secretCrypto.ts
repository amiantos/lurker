// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// At-rest AES-256-GCM for stored IRC network secrets, keyed by LURKER_SECRET_KEY. Hosted
// cells replicate their SQLite to R2, so the file must hold them only as ciphertext. With no key
// (self-host) values stay plaintext. This protects backups and dumps, not a live cell.
//
// Stored form: lk1.<keyid>.<base64url(iv | tag | ciphertext)>, keyid = first 8 hex of
// sha256(key). Any other value is legacy plaintext and is returned unchanged on read.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const ENVELOPE_PREFIX = 'lk1';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEYID_HEX_LEN = 8;
const PRIMARY_KEY_ENV = 'LURKER_SECRET_KEY';

// Matches the whole envelope, so a plaintext secret that starts with "lk1." is not taken
// for ciphertext.
const ENVELOPE_RE = new RegExp(
  `^${ENVELOPE_PREFIX}\\.[0-9a-f]{${KEYID_HEX_LEN}}\\.[A-Za-z0-9_-]+$`,
);

interface KeyEntry {
  keyid: string;
  key: Buffer;
}

interface Registry {
  primary: KeyEntry;
  byId: Map<string, KeyEntry>;
}

// Accepts base64, base64url or 64-char hex. Throws unless it is 32 bytes, so a bad key
// fails at boot instead of downgrading a hosted cell to plaintext.
function decodeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, 'hex')
    : Buffer.from(trimmed, 'base64'); // Buffer.from tolerates base64 and base64url
  if (buf.length !== KEY_BYTES) {
    throw new Error(
      `${PRIMARY_KEY_ENV} must decode to ${KEY_BYTES} bytes (got ${buf.length}); ` +
        `generate one with: openssl rand -base64 32`,
    );
  }
  return buf;
}

function fingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, KEYID_HEX_LEN);
}

// null when no key is configured. Only LURKER_SECRET_KEY is loaded, so changing it makes
// existing ciphertext undecryptable; the keyid leaves room for multi-key rotation.
let registry: Registry | null = null;
let registryBuilt = false;

function buildRegistry(): Registry | null {
  const primaryRaw = process.env[PRIMARY_KEY_ENV];
  if (!primaryRaw || primaryRaw.trim() === '') return null;
  const key = decodeKey(primaryRaw);
  const primary: KeyEntry = { keyid: fingerprint(key), key };
  return { primary, byId: new Map([[primary.keyid, primary]]) };
}

function getRegistry(): Registry | null {
  if (!registryBuilt) {
    registry = buildRegistry();
    registryBuilt = true;
  }
  return registry;
}

/** Test-only: lets a suite change LURKER_SECRET_KEY. */
export function resetKeyRegistryForTests(): void {
  registry = null;
  registryBuilt = false;
}

export function hasSecretKey(): boolean {
  return getRegistry() !== null;
}

export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && ENVELOPE_RE.test(value);
}

// null, empty and already-encrypted values pass through, as does everything when no key is set.
export function encryptSecret(plain: string | null): string | null {
  if (plain == null || plain === '') return plain;
  if (isEncrypted(plain)) return plain;
  const reg = getRegistry();
  if (!reg) return plain;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, reg.primary.key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, tag, ct]).toString('base64url');
  return `${ENVELOPE_PREFIX}.${reg.primary.keyid}.${payload}`;
}

// null and legacy plaintext pass through. Throws on a malformed envelope, unknown keyid or
// failed auth tag, so ciphertext never reaches an IRC server or the UI.
export function decryptSecret(stored: string | null): string | null {
  if (stored == null || !isEncrypted(stored)) return stored;
  const parts = stored.split('.');
  if (parts.length !== 3) throw new Error('secretCrypto: malformed envelope');
  const [, keyid, payloadB64] = parts;
  const entry = getRegistry()?.byId.get(keyid);
  if (!entry) {
    throw new Error(
      `secretCrypto: no key for id "${keyid}" — is ${PRIMARY_KEY_ENV} set to the right value?`,
    );
  }
  const payload = Buffer.from(payloadB64, 'base64url');
  if (payload.length < IV_BYTES + TAG_BYTES) throw new Error('secretCrypto: truncated envelope');
  const iv = payload.subarray(0, IV_BYTES);
  const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ct = payload.subarray(IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGORITHM, entry.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (err) {
    throw new Error(
      `secretCrypto: failed to decrypt (wrong key or tampered ciphertext): ${(err as Error).message}`,
      { cause: err },
    );
  }
}
