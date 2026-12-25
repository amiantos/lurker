// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// JWT minting and token caching for the native push providers (#490).

import crypto from 'crypto';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** ES256 for an EC P-256 key (APNs), RS256 for an RSA key (FCM service accounts). */
export function signJwt(
  alg: 'ES256' | 'RS256',
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const encodedHeader = b64url(JSON.stringify({ alg, typ: 'JWT', ...header }));
  const encodedClaims = b64url(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedClaims}`;
  const signature = crypto.createSign('SHA256').update(signingInput).sign({
    key: privateKeyPem,
    // ES256 requires the raw 64-byte r||s pair (RFC 7518); Node emits DER for EC
    // keys by default, which APNs rejects. Ignored for RSA.
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${b64url(signature)}`;
}

/**
 * Both providers punish over-minting: APNs rejects a provider token refreshed
 * more than once every 20 minutes (TooManyProviderTokenUpdates), and Google
 * rate-limits the OAuth2 endpoint.
 */
export class TokenCache {
  private token: string | null = null;
  private expiresAtMs = 0;
  private inFlight: Promise<string> | null = null;

  constructor(
    private readonly mint: () => Promise<{ token: string; lifetimeSeconds: number }>,
    /** Refresh this long before actual expiry, so a token can't die in flight. */
    private readonly skewSeconds = 300,
  ) {}

  async get(nowMs: number = Date.now()): Promise<string> {
    if (this.token && nowMs < this.expiresAtMs) return this.token;
    // A push fans out to every device at once; concurrent callers share one mint.
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const { token, lifetimeSeconds } = await this.mint();
        this.token = token;
        this.expiresAtMs = nowMs + Math.max(0, lifetimeSeconds - this.skewSeconds) * 1000;
        return token;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  reset(): void {
    this.token = null;
    this.expiresAtMs = 0;
  }
}
