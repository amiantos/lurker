// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A permanent misread as a strike keeps a dead device for five more pushes; a
// transient misread as permanent deletes a live device (#490).

import { describe, it, expect } from 'vitest';
import { webpushSender } from './webpushSender.js';
import { apnsSender, ApnsError } from './apnsSender.js';
import { fcmSender, FcmError } from './fcmSender.js';

describe('webpush classify', () => {
  const c = (statusCode?: number) => webpushSender.classify({ statusCode });

  it('drops an endpoint the push service says is gone', () => {
    expect(c(404)).toBe('permanent');
    expect(c(410)).toBe('permanent');
  });

  it('keeps the subscription through a bad moment', () => {
    expect(c(429)).toBe('transient');
    expect(c(500)).toBe('transient');
    expect(c(503)).toBe('transient');
    // No statusCode: a DNS or connect failure, or a timeout.
    expect(c(undefined)).toBe('transient');
    expect(webpushSender.classify(new Error('socket hang up'))).toBe('transient');
  });

  it('strikes a concrete 4xx', () => {
    expect(c(400)).toBe('strike');
    expect(c(403)).toBe('strike');
    expect(c(413)).toBe('strike');
  });
});

describe('apns classify', () => {
  const c = (status: number | null, reason: string | null = null) =>
    apnsSender.classify(new ApnsError(status, reason, 'test'));

  it('drops a device Apple says is gone', () => {
    expect(c(410, 'Unregistered')).toBe('permanent');
    expect(c(400, 'BadDeviceToken')).toBe('permanent');
    // A sandbox token sent to production.
    expect(c(400, 'DeviceTokenNotForTopic')).toBe('permanent');
    expect(c(410, null)).toBe('permanent');
  });

  it('never strikes a device for OUR broken credentials', () => {
    // A bad .p8 fails identically for every device; striking would disable
    // the user's whole fleet.
    expect(c(403, 'InvalidProviderToken')).toBe('transient');
    expect(c(403, 'ExpiredProviderToken')).toBe('transient');
    expect(c(403, 'MissingProviderToken')).toBe('transient');
    expect(c(403, null)).toBe('transient');
  });

  it('keeps the device through Apple throttling or an outage', () => {
    expect(c(429, 'TooManyRequests')).toBe('transient');
    expect(c(500, 'InternalServerError')).toBe('transient');
    expect(c(503, 'ServiceUnavailable')).toBe('transient');
    // A timeout: no status, no reason.
    expect(c(null, null)).toBe('transient');
  });

  it('strikes a rejection that is specific to this request', () => {
    expect(c(400, 'PayloadTooLarge')).toBe('strike');
    // IdleTimeout is Apple closing the connection, not a verdict on the device.
    expect(c(400, 'IdleTimeout')).toBe('transient');
  });
});

describe('apns classify — our configuration, not the device', () => {
  it.each(['TopicDisallowed', 'BadTopic', 'MissingTopic', 'BadEnvironmentKeyInToken'])(
    "doesn't strike devices over %s (a wrong bundle id or key environment)",
    (reason) => {
      expect(apnsSender.classify(new ApnsError(400, reason, 't'))).toBe('transient');
    },
  );
});

describe('fcm classify', () => {
  const c = (status: number | null, reason: string | null = null) =>
    fcmSender.classify(new FcmError(status, reason, 'test'));

  it('drops a device Google says is gone', () => {
    expect(c(404, 'UNREGISTERED')).toBe('permanent');
  });

  it("doesn't delete over a 404 that isn't UNREGISTERED — that's our URL", () => {
    // FCM documents 404 only as UNREGISTERED, carried in details. A bare
    // NOT_FOUND is a wrong project id.
    expect(c(404, 'NOT_FOUND')).toBe('transient');
    expect(c(404, null)).toBe('transient');
  });

  it('drops a token that can never work for this project', () => {
    // The token was minted against a different Firebase project.
    expect(c(403, 'SENDER_ID_MISMATCH')).toBe('permanent');
    expect(fcmSender.classify(new FcmError(400, 'INVALID_ARGUMENT', 'bad token', true))).toBe(
      'permanent',
    );
  });

  it('strikes, never deletes, for a message we built wrong', () => {
    // INVALID_ARGUMENT also means "over 4 KB" or "reserved data key", identical
    // for every device. Permanent would delete the whole fleet.
    expect(c(400, 'INVALID_ARGUMENT')).toBe('strike');
  });

  it('never strikes a device for OUR broken service account', () => {
    expect(c(401, null)).toBe('transient');
    expect(c(403, null)).toBe('transient');
    expect(c(400, 'OAUTH_FAILED')).toBe('transient');
  });

  it('keeps the device through Google throttling or an outage', () => {
    expect(c(429, 'QUOTA_EXCEEDED')).toBe('transient');
    expect(c(500, 'INTERNAL')).toBe('transient');
    expect(c(503, 'UNAVAILABLE')).toBe('transient');
    expect(c(null, null)).toBe('transient');
  });

  it('strikes an otherwise-unexplained 4xx', () => {
    expect(c(413, 'PAYLOAD_TOO_LARGE')).toBe('strike');
  });
});

// deliver() calls classify() for control flow and a caller may call it again to
// log. The credential reset lives in onFailure(), once per failed delivery.
describe('classify is pure', () => {
  it('returns the same verdict however many times it is asked', () => {
    const err = new ApnsError(403, 'ExpiredProviderToken', 'test');
    expect(apnsSender.classify(err)).toBe('transient');
    expect(apnsSender.classify(err)).toBe('transient');
    expect(apnsSender.classify(err)).toBe('transient');
  });

  it('exposes the credential reaction as an explicit hook, not a hidden effect', () => {
    expect(typeof apnsSender.onFailure).toBe('function');
    expect(typeof fcmSender.onFailure).toBe('function');
    // Web Push has no cached credential to invalidate.
    expect(webpushSender.onFailure).toBeUndefined();
  });
});

describe('onFailure', () => {
  it('does not re-mint on TooManyProviderTokenUpdates', () => {
    // Apple returns this when provider tokens are minted too often; re-minting
    // in response would keep it failing.
    const err = new ApnsError(429, 'TooManyProviderTokenUpdates', 'test');
    expect(apnsSender.classify(err)).toBe('transient');
    expect(() => apnsSender.onFailure?.(err, 'transient')).not.toThrow();
  });

  it('is safe to call for a failure with no credential involvement', () => {
    // deliver() calls onFailure for every failure, not just credential ones.
    for (const err of [
      new ApnsError(410, 'Unregistered', 'gone'),
      new ApnsError(null, null, 'timeout'),
      new ApnsError(500, 'InternalServerError', 'apple down'),
    ]) {
      expect(() => apnsSender.onFailure?.(err, apnsSender.classify(err))).not.toThrow();
    }
    for (const err of [new FcmError(404, 'UNREGISTERED', 'gone'), new FcmError(null, null, 't')]) {
      expect(() => fcmSender.onFailure?.(err, fcmSender.classify(err))).not.toThrow();
    }
  });
});

describe('classification ordering', () => {
  it('reads SENDER_ID_MISMATCH as permanent even though it arrives as a 403', () => {
    // 403 is also the broken-credentials signal; checking the status before
    // the reason would return transient.
    expect(fcmSender.classify(new FcmError(403, 'SENDER_ID_MISMATCH', 't'))).toBe('permanent');
  });

  it('reads BadDeviceToken as permanent even though it arrives as a 400', () => {
    expect(apnsSender.classify(new ApnsError(400, 'BadDeviceToken', 't'))).toBe('permanent');
  });
});
