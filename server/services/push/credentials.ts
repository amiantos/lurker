// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Native push credentials (#490). Unset is normal for a self-hosted server: an
// APNs key signs only for its bundle id and an FCM token is scoped to the APK's
// Firebase project, so these push only to the first-party app builds.

/** Accepts the raw value or its base64; an env var can mangle a multi-line PEM. */
function decodeMaybeBase64(raw: string, rawPrefix: string, envName: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith(rawPrefix)) return trimmed;
  // Buffer.from never throws on bad base64; it returns garbage, so the decoded
  // prefix is the only check.
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (!decoded.startsWith(rawPrefix)) {
    throw new Error(
      `${envName} must be a value starting with ${rawPrefix}, or that value base64-encoded`,
    );
  }
  return decoded;
}

export interface ApnsCredentials {
  /** The .p8 private key, PEM-encoded. */
  keyPem: string;
  /** Apple's key identifier for that .p8 (the `kid` claim). */
  keyId: string;
  /** The Apple developer team id (the `iss` claim). */
  teamId: string;
  /** The app's bundle id — APNs' `apns-topic`. */
  bundleId: string;
  /** Sandbox routes to Apple's development gateway; TestFlight/dev builds need it. */
  sandbox: boolean;
}

export interface FcmCredentials {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
}

let apnsCache: ApnsCredentials | null | undefined;
let fcmCache: FcmCredentials | null | undefined;

/** Test-only. */
export function resetCredentialCache(): void {
  apnsCache = undefined;
  fcmCache = undefined;
  warnedBroken.clear();
}

/** Parsed APNs credentials, or null when unconfigured. Throws when misconfigured. */
export function apnsCredentials(): ApnsCredentials | null {
  if (apnsCache !== undefined) return apnsCache;
  const key = process.env.LURKER_APNS_KEY;
  const keyId = process.env.LURKER_APNS_KEY_ID;
  const teamId = process.env.LURKER_APNS_TEAM_ID;
  const bundleId = process.env.LURKER_APNS_BUNDLE_ID;
  if (!key && !keyId && !teamId && !bundleId) {
    apnsCache = null;
    return null;
  }
  const missing = [
    !key && 'LURKER_APNS_KEY',
    !keyId && 'LURKER_APNS_KEY_ID',
    !teamId && 'LURKER_APNS_TEAM_ID',
    !bundleId && 'LURKER_APNS_BUNDLE_ID',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(`APNs push is partially configured; missing: ${missing.join(', ')}`);
  }
  apnsCache = {
    keyPem: decodeMaybeBase64(key as string, '-----BEGIN', 'LURKER_APNS_KEY'),
    keyId: (keyId as string).trim(),
    teamId: (teamId as string).trim(),
    bundleId: (bundleId as string).trim(),
    sandbox: /^(1|true|yes|sandbox)$/i.test(process.env.LURKER_APNS_SANDBOX || ''),
  };
  return apnsCache;
}

/** Parsed FCM credentials, or null when unconfigured. Throws when misconfigured. */
export function fcmCredentials(): FcmCredentials | null {
  if (fcmCache !== undefined) return fcmCache;
  const raw = process.env.LURKER_FCM_SERVICE_ACCOUNT;
  if (!raw) {
    fcmCache = null;
    return null;
  }
  const json = decodeMaybeBase64(raw, '{', 'LURKER_FCM_SERVICE_ACCOUNT');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`LURKER_FCM_SERVICE_ACCOUNT is not valid JSON: ${(err as Error).message}`, {
      cause: err,
    });
  }
  const projectId = parsed.project_id;
  const clientEmail = parsed.client_email;
  const privateKey = parsed.private_key;
  if (
    typeof projectId !== 'string' ||
    typeof clientEmail !== 'string' ||
    typeof privateKey !== 'string'
  ) {
    throw new Error(
      'LURKER_FCM_SERVICE_ACCOUNT must be a Google service-account JSON with ' +
        'project_id, client_email and private_key',
    );
  }
  fcmCache = {
    projectId,
    clientEmail,
    // Google's JSON carries the PEM with literal \n escapes, which crypto rejects.
    privateKeyPem: privateKey.replace(/\\n/g, '\n'),
  };
  return fcmCache;
}

// The delivery path's accessors never throw: deliver() calls them inside a
// filter, where a throw would take healthy transports down. A broken config
// warns once and reads as unconfigured.
const warnedBroken = new Set<string>();

function configuredOrNull<T>(name: string, read: () => T | null): T | null {
  try {
    return read();
  } catch (err) {
    if (!warnedBroken.has(name)) {
      warnedBroken.add(name);
      console.error(
        `[push] ${name} push is configured but unusable, so it is disabled: ${(err as Error).message}`,
      );
    }
    return null;
  }
}

export function configuredApns(): ApnsCredentials | null {
  return configuredOrNull('apns', apnsCredentials);
}

export function configuredFcm(): FcmCredentials | null {
  return configuredOrNull('fcm', fcmCredentials);
}

/** Boot-time validation: a set-but-broken credential throws so the server refuses to start. */
export function assertPushCredentials(): void {
  apnsCredentials();
  fcmCredentials();
}
