// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// APNs/FCM wire formats (#490). A wrong key in `aps` fails no typecheck and no
// request; it only renders wrong on the device.

import { describe, it, expect } from 'vitest';
import { buildApnsRequest } from './apnsSender.js';
import { buildFcmMessage } from './fcmSender.js';
import type { ApnsCredentials } from './credentials.js';
import type { PushSubscription } from '../../db/pushSubscriptions.js';
import {
  clampPushText,
  composeNotification,
  fitPushBody,
  MAX_PUSH_BODY_BYTES,
  MAX_PUSH_NETWORK_NAME_BYTES,
  prepareNotification,
  pushBody,
  RELAY_APNS_WRAPPER,
  type PushPayload,
} from './notificationContent.js';

const creds: ApnsCredentials = {
  keyPem: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
  keyId: 'KEYID',
  teamId: 'TEAM',
  bundleId: 'chat.lurker.app',
  sandbox: false,
};

const sub = (endpoint = 'devicetoken123'): PushSubscription => ({
  id: 1,
  user_id: 1,
  endpoint,
  transport: 'apns',
  p256dh: null,
  auth: null,
  user_agent: null,
  enabled: true,
  created_at: '',
  last_seen_at: '',
  fail_count: 0,
});

const payload = (over: Partial<PushPayload> = {}): PushPayload => ({
  kind: 'dm',
  networkId: 7,
  networkName: 'Libera',
  target: 'bob',
  nick: 'bob',
  text: 'hey there',
  messageId: 42,
  badge: 3,
  ...over,
});

describe('buildApnsRequest', () => {
  const build = (p: PushPayload = payload(), s = sub()) =>
    buildApnsRequest(s, p, composeNotification(p), creds, 'JWT');

  it('addresses the device and identifies the app', () => {
    const { headers } = build();
    expect(headers[':method']).toBe('POST');
    expect(headers[':path']).toBe('/3/device/devicetoken123');
    expect(headers['apns-topic']).toBe('chat.lurker.app');
    expect(headers.authorization).toBe('bearer JWT');
  });

  it('asks for immediate delivery of an alert', () => {
    const { headers } = build();
    // Apple rejects a request without apns-push-type since iOS 13. Priority 5
    // lets APNs delay delivery to save power.
    expect(headers['apns-push-type']).toBe('alert');
    expect(headers['apns-priority']).toBe('10');
  });

  it('expires an undelivered push after 48 hours, as Web Push and FCM do', () => {
    // Without an expiration APNs holds the push until the phone comes back.
    const now = Math.floor(Date.now() / 1000);
    const expiration = Number(build().headers['apns-expiration']);
    expect(expiration).toBeGreaterThanOrEqual(now + 48 * 60 * 60);
    expect(expiration).toBeLessThanOrEqual(now + 48 * 60 * 60 + 5);
  });

  it('builds an aps dict with the composed copy', () => {
    const body = JSON.parse(build().body);
    expect(body.aps).toMatchObject({
      alert: { title: 'bob (Libera)', body: 'hey there' },
      badge: 3,
      sound: 'default',
      'thread-id': '7::bob',
    });
  });

  it('carries the routing keys tap-to-open needs, beside aps not inside it', () => {
    // Apple reserves `aps`; custom keys go at the top level.
    const body = JSON.parse(build().body);
    expect(body).toMatchObject({ networkId: 7, target: 'bob', messageId: 42, kind: 'dm' });
    expect(body.aps.networkId).toBeUndefined();
  });

  it('omits the badge rather than sending 0 when there is none', () => {
    // A badge-less push leaves the app icon alone (#451); `badge: 0` clears it.
    const p = payload({ badge: undefined });
    const body = JSON.parse(build(p).body);
    expect('badge' in body.aps).toBe(false);
  });

  it('sends a zero badge when the total genuinely is zero', () => {
    const body = JSON.parse(build(payload({ badge: 0 })).body);
    expect(body.aps.badge).toBe(0);
  });

  it('collapses per buffer', () => {
    expect(build(payload({ text: 'one' })).headers['apns-collapse-id']).toBe(
      build(payload({ text: 'two' })).headers['apns-collapse-id'],
    );
    expect(build(payload({ target: '#other' })).headers['apns-collapse-id']).not.toBe(
      build().headers['apns-collapse-id'],
    );
  });

  it('hashes a collapse id that would exceed Apple 64-byte cap', () => {
    // APNs rejects a longer one with BadCollapseId. The cap is in bytes: 40
    // emoji are under 64 characters and over 64 bytes.
    const longTarget = '#' + '🎉'.repeat(40);
    const p = payload({ target: longTarget });
    const id = build(p).headers['apns-collapse-id'];
    expect(Buffer.byteLength(id, 'utf8')).toBeLessThanOrEqual(64);
    // Truncation would collide two buffers sharing a long prefix.
    const other = build(payload({ target: longTarget + 'x' })).headers['apns-collapse-id'];
    expect(id).not.toBe(other);
  });

  it('leaves a short collapse id readable', () => {
    expect(build().headers['apns-collapse-id']).toBe('7::bob');
  });
});

describe('buildFcmMessage', () => {
  const build = (p: PushPayload = payload()) =>
    buildFcmMessage(sub('fcmtoken456'), p, composeNotification(p)) as {
      message: Record<string, any>;
    };

  it('addresses the device with a data-only message', () => {
    const { message } = build();
    expect(message.token).toBe('fcmtoken456');
    // With a `notification` block Android draws the alert itself when the app
    // is backgrounded and the app's handler never runs, so a relayed push is
    // never decrypted (#1045).
    expect('notification' in message).toBe(false);
    expect('notification' in message.android).toBe(false);
  });

  it('asks for high priority and stays non-collapsible', () => {
    const { message } = build();
    expect(message.android.priority).toBe('HIGH');
    // FCM's default is four weeks.
    expect(message.android.ttl).toBe('172800s');
    // FCM keeps four collapse keys per offline device and drops the rest, so
    // per-buffer keys would lose whole buffers' notifications.
    expect('collapse_key' in message.android).toBe(false);
  });

  // Typed Required so a field added to PushPayload must be added here, where
  // the reserved-key and scalar checks cover it.
  const full: Required<PushPayload> = {
    kind: 'dm',
    networkId: 7,
    networkName: 'Libera',
    target: 'bob',
    bufferId: 9,
    nick: 'bob',
    text: 'hey there',
    time: '2026-10-05T12:00:00.000Z',
    messageId: 42,
    displayName: 'bob',
    badge: 3,
  };

  it('carries the Web Push body, key for key', () => {
    // One renderer on the device reads both the FCM data map and the Web Push body.
    const { message } = build(full);
    expect(message.data).toEqual({
      kind: 'dm',
      networkId: '7',
      networkName: 'Libera',
      target: 'bob',
      bufferId: '9',
      nick: 'bob',
      time: '2026-10-05T12:00:00.000Z',
      messageId: '42',
      displayName: 'bob',
      badge: '3',
      title: 'bob (Libera)',
      body: 'hey there',
      tag: '7::bob',
    });
    expect(Object.keys(message.data).toSorted()).toEqual(
      Object.keys(pushBody(full, composeNotification(full))).toSorted(),
    );
  });

  it('uses no key FCM reserves, and no value that is not a scalar', () => {
    // FCM refuses a reserved key in `data` with INVALID_ARGUMENT, and an object
    // value would arrive as "[object Object]".
    const reserved = (key: string) =>
      ['from', 'notification', 'message_type'].includes(key) || /^(google|gcm)/i.test(key);
    const kinds: PushPayload['kind'][] = [
      'dm',
      'highlight',
      'always_notify',
      'friend_online',
      'kicked',
    ];
    for (const kind of kinds) {
      const { message } = build({ ...full, kind });
      expect(Object.keys(message.data).filter(reserved)).toEqual([]);
      expect(Object.values(message.data).filter((v) => String(v).startsWith('[object'))).toEqual(
        [],
      );
    }
  });

  // The worst push deliver() can build: names at their longest (64 is a generous
  // CHANNELLEN), text at its clamp. Four-byte characters are worst for raw bytes;
  // quotes and control characters that survive stripping (a CTCP \x01) once escaped.
  const worstCases = ['😀'.repeat(4000), '"'.repeat(4000), '\x01'.repeat(4000)].map((raw) =>
    payload({
      kind: 'highlight',
      networkId: 123456,
      networkName: clampPushText('n'.repeat(500), MAX_PUSH_NETWORK_NAME_BYTES),
      target: `#${'c'.repeat(63)}`,
      bufferId: 9999999,
      nick: 'n'.repeat(30),
      text: clampPushText(raw),
      time: '2026-10-05T12:00:00.000Z',
      messageId: 123456789012,
      badge: 9999,
    }),
  );

  it('fits a long multiline paste under the 4 KB message cap once clamped', () => {
    for (const p of worstCases) {
      const { message } = build(p);
      expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(4096);
    }
  });

  // Names IRC leaves unbounded (ergo takes UTF-8 nicks and channels). A kick
  // puts the kicker, channel and network in the title, and the channel again in
  // `target` and `tag`.
  const hostile: PushPayload[] = ['😀'.repeat(4000), '"'.repeat(4000)].flatMap((text) =>
    (['kicked', 'highlight', 'dm', 'friend_online'] as const).map((kind) => ({
      kind,
      networkId: 2147483647,
      networkName: '🌐'.repeat(500),
      target: `#${'📣'.repeat(120)}`,
      bufferId: 2147483647,
      nick: '👤'.repeat(64),
      displayName: '👤'.repeat(64),
      text,
      time: '2026-10-05T12:00:00.000Z',
      messageId: 2147483647,
      badge: 99999,
    })),
  );

  it('fits every push inside a relayed APNs payload, cutting text before routing', () => {
    // The relay puts the encrypted Web Push body, base64url, into a 4 KB APNs
    // payload beside its own `aps` placeholder. Over that it answers 413 and the
    // server strikes the device.
    for (const raw of [...worstCases, ...hostile]) {
      const { payload: p, content, fits } = prepareNotification(raw);
      expect(fits).toBe(true);
      const plain = Buffer.byteLength(JSON.stringify(pushBody(p, content)));
      expect(plain).toBeLessThanOrEqual(MAX_PUSH_BODY_BYTES);
      const relayed =
        Buffer.byteLength(RELAY_APNS_WRAPPER) + Math.ceil(((86 + plain + 1 + 16) * 4) / 3);
      expect(relayed).toBeLessThanOrEqual(4096);
      // A shortened target would open the wrong buffer.
      expect(p.target).toBe(raw.target);
      expect(p.networkId).toBe(raw.networkId);
      expect(p.bufferId).toBe(raw.bufferId);
      expect(content.tag).toBe(composeNotification(p).tag);
    }
  });

  it("says so when even the cut-down push can't fit", () => {
    // Control characters JSON-escape to six bytes each, and `target` and `tag`
    // are never cut.
    const { fits } = prepareNotification(
      payload({
        kind: 'kicked',
        networkId: 1,
        networkName: 'Libera',
        target: `#${'\x10'.repeat(240)}`,
        nick: 'bob',
        text: 'reason',
      }),
    );
    expect(fits).toBe(false);
  });

  it("empties a field rather than 'shortening' it to a longer ellipsis", () => {
    // The title is sized to put the body over by two bytes: no room for any of
    // "abc" plus a three-byte ellipsis.
    const base = payload({
      kind: 'dm',
      networkId: 1,
      networkName: 'L',
      target: 'bob',
      nick: 'bob',
    });
    const size = (title: string, body: string) =>
      Buffer.byteLength(
        JSON.stringify(pushBody(base, { ...composeNotification(base), title, body })),
      );
    const title = 'x'.repeat(MAX_PUSH_BODY_BYTES - 1 - size('', ''));
    const { content, fits } = fitPushBody(base, {
      ...composeNotification(base),
      title,
      body: 'abc',
    });
    expect(fits).toBe(true);
    expect(content.body).toBe('');
    expect(content.title).toBe(title);
  });

  it('leaves an ordinary push untouched', () => {
    const raw = payload({
      kind: 'dm',
      networkId: 1,
      networkName: 'Libera',
      target: 'bob',
      nick: 'bob',
      text: 'hey',
    });
    const { payload: p, content } = prepareNotification(raw);
    expect(p).toEqual(raw);
    expect(content).toEqual(composeNotification(raw));
  });

  it('stringifies every data value', () => {
    // FCM answers a non-string data value with 400 INVALID_ARGUMENT, which
    // classify() reads as permanent and deletes the device over.
    const { message } = build();
    for (const [key, value] of Object.entries(message.data)) {
      expect(typeof value, `data.${key} must be a string`).toBe('string');
    }
  });

  it('omits optional data keys rather than sending "undefined"', () => {
    // String(undefined) is "undefined", which FCM would accept.
    const { message } = build(payload({ messageId: null, badge: undefined, nick: null }));
    expect('messageId' in message.data).toBe(false);
    expect('badge' in message.data).toBe(false);
    expect('nick' in message.data).toBe(false);
  });
});
