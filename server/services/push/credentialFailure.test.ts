// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A misconfigured native credential fails at boot and does not take down the
// other transports (#490).

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { apnsSender } from './apnsSender.js';
import { fcmSender } from './fcmSender.js';
import { assertPushCredentials, resetCredentialCache } from './credentials.js';

const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8_PEM = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const ENV = [
  'LURKER_APNS_KEY',
  'LURKER_APNS_KEY_ID',
  'LURKER_APNS_TEAM_ID',
  'LURKER_APNS_BUNDLE_ID',
  'LURKER_APNS_SANDBOX',
  'LURKER_FCM_SERVICE_ACCOUNT',
];

function clearEnv(): void {
  for (const k of ENV) delete process.env[k];
  resetCredentialCache();
}

beforeEach(clearEnv);
afterEach(clearEnv);

describe('isConfigured never throws', () => {
  it('reports false for a partially-configured APNs rather than throwing', () => {
    // deliver() calls isConfigured() inside a filter; a throwing predicate
    // aborts the filter and silences every transport, Web Push included.
    process.env.LURKER_APNS_KEY = P8_PEM;
    process.env.LURKER_APNS_KEY_ID = 'KEYID';
    resetCredentialCache();
    expect(() => apnsSender.isConfigured()).not.toThrow();
    expect(apnsSender.isConfigured()).toBe(false);
  });

  it('reports false for a malformed APNs key rather than throwing', () => {
    process.env.LURKER_APNS_KEY = 'not-a-key';
    process.env.LURKER_APNS_KEY_ID = 'KEYID';
    process.env.LURKER_APNS_TEAM_ID = 'TEAM';
    process.env.LURKER_APNS_BUNDLE_ID = 'chat.lurker.app';
    resetCredentialCache();
    expect(() => apnsSender.isConfigured()).not.toThrow();
    expect(apnsSender.isConfigured()).toBe(false);
  });

  it('reports false for a malformed FCM service account rather than throwing', () => {
    process.env.LURKER_FCM_SERVICE_ACCOUNT = '{not json';
    resetCredentialCache();
    expect(() => fcmSender.isConfigured()).not.toThrow();
    expect(fcmSender.isConfigured()).toBe(false);
  });

  it('reports false when nothing is configured at all', () => {
    expect(apnsSender.isConfigured()).toBe(false);
    expect(fcmSender.isConfigured()).toBe(false);
  });
});

describe('assertPushCredentials', () => {
  it('passes when nothing is configured — self-hosting is not a misconfiguration', () => {
    expect(() => assertPushCredentials()).not.toThrow();
  });

  it('treats EMPTY vars as unconfigured, not as a partial config', () => {
    // cell-cloud-init.sh renders every var unconditionally, so a hosted cell
    // without push keys boots with them empty, not absent. Read as set, every
    // such cell would crash-loop on boot.
    process.env.LURKER_APNS_KEY = '';
    process.env.LURKER_APNS_KEY_ID = '';
    process.env.LURKER_APNS_TEAM_ID = '';
    process.env.LURKER_APNS_BUNDLE_ID = '';
    process.env.LURKER_FCM_SERVICE_ACCOUNT = '';
    resetCredentialCache();
    expect(() => assertPushCredentials()).not.toThrow();
    expect(apnsSender.isConfigured()).toBe(false);
    expect(fcmSender.isConfigured()).toBe(false);
  });

  it('still catches a partial config when the OTHER vars are empty rather than absent', () => {
    process.env.LURKER_APNS_KEY = P8_PEM;
    process.env.LURKER_APNS_KEY_ID = '';
    process.env.LURKER_APNS_TEAM_ID = '';
    process.env.LURKER_APNS_BUNDLE_ID = '';
    resetCredentialCache();
    expect(() => assertPushCredentials()).toThrow(/LURKER_APNS_KEY_ID/);
  });

  it('passes on a complete APNs config', () => {
    process.env.LURKER_APNS_KEY = P8_PEM;
    process.env.LURKER_APNS_KEY_ID = 'KEYID';
    process.env.LURKER_APNS_TEAM_ID = 'TEAM';
    process.env.LURKER_APNS_BUNDLE_ID = 'chat.lurker.app';
    resetCredentialCache();
    expect(() => assertPushCredentials()).not.toThrow();
  });

  it('throws at boot naming the missing APNs pieces', () => {
    // Without the boot check the throw comes on the first push, where it is
    // swallowed as a transient failure.
    process.env.LURKER_APNS_KEY = P8_PEM;
    process.env.LURKER_APNS_KEY_ID = 'KEYID';
    resetCredentialCache();
    expect(() => assertPushCredentials()).toThrow(/LURKER_APNS_TEAM_ID, LURKER_APNS_BUNDLE_ID/);
  });

  it('throws at boot on a malformed FCM service account', () => {
    process.env.LURKER_FCM_SERVICE_ACCOUNT = '{not json';
    resetCredentialCache();
    expect(() => assertPushCredentials()).toThrow(/LURKER_FCM_SERVICE_ACCOUNT/);
  });
});
