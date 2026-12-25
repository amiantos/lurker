// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Admin-issued account recovery links (#855). Both routers are mounted so issue and
// redeem run end to end instead of through hand-built rows.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Express } from 'express';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  testRequest,
} from '../test-utils/testApp.js';
import type { LurkerTestAgent } from '../test-utils/testApp.js';

const ctx = setupTestDb('routes-account-recovery');

let app: Express;
let adminAgent: LurkerTestAgent;
let createUser: typeof import('../db/users.js').createUser;
let setPasswordHash: typeof import('../db/users.js').setPasswordHash;
let getPasswordHash: typeof import('../db/users.js').getPasswordHash;
let hashPassword: typeof import('../services/auth/password.js').hashPassword;
let verifyPassword: typeof import('../services/auth/password.js').verifyPassword;
let recovery: typeof import('../db/accountRecovery.js');
let admin: ReturnType<typeof import('../db/users.js').createUser>;

async function issue(userId: number): Promise<{ token: string; url: string; status: number }> {
  const res = await adminAgent.post(`/api/admin/users/${userId}/recovery`);
  const url: string = res.body?.recovery?.url ?? '';
  return { token: url.split('/recover/')[1] ?? '', url, status: res.status };
}

beforeAll(async () => {
  ({ createUser, setPasswordHash, getPasswordHash } = await import('../db/users.js'));
  ({ hashPassword, verifyPassword } = await import('../services/auth/password.js'));
  recovery = await import('../db/accountRecovery.js');
  const authRouter = (await import('./auth.js')).default;
  const adminRouter = (await import('./admin.js')).default;
  app = createTestApp({ '/api/auth': authRouter, '/api/admin': adminRouter });
  admin = createUser('recovery-admin', { role: 'admin' });
  adminAgent = await createAuthedAgent(app, admin.id);
});

afterAll(() => ctx.cleanup());

describe('POST /api/admin/users/:id/recovery', () => {
  it('issues a link, and the URL is the only place the token exists', async () => {
    const u = createUser('link-issued');
    const { status, url, token } = await issue(u.id);
    expect(status).toBe(200);
    expect(url).toContain(`/recover/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    // Stored hashed: the listing reports an outstanding link but cannot re-show it.
    expect(recovery.getRecoveryTokenForUser(u.id)).toMatchObject({ createdBy: admin.id });
    const list = await adminAgent.get('/api/admin/users');
    const row = list.body.users.find((r: { id: number }) => r.id === u.id);
    expect(row.recoveryExpiresAt).toBeTruthy();
    expect(JSON.stringify(list.body)).not.toContain(token);
  });

  it('reports every outstanding link in one listing', async () => {
    const a = createUser('listing-a');
    const b = createUser('listing-b');
    const none = createUser('listing-none');
    await issue(a.id);
    await issue(b.id);
    const list = await adminAgent.get('/api/admin/users');
    const row = (id: number) => list.body.users.find((r: { id: number }) => r.id === id);
    expect(row(a.id).recoveryExpiresAt).toBeTruthy();
    expect(row(b.id).recoveryExpiresAt).toBeTruthy();
    expect(row(none.id).recoveryExpiresAt).toBeNull();
  });

  it('404s for an account that does not exist', async () => {
    const res = await adminAgent.post('/api/admin/users/999999/recovery');
    expect(res.status).toBe(404);
  });

  it('is refused for a non-admin', async () => {
    const member = createUser('link-nonadmin');
    const target = createUser('link-nonadmin-target');
    const memberAgent = await createAuthedAgent(app, member.id);
    const res = await memberAgent.post(`/api/admin/users/${target.id}/recovery`);
    expect(res.status).toBe(403);
    expect(recovery.getRecoveryTokenForUser(target.id)).toBeNull();
  });

  it('is refused for an anonymous caller', async () => {
    const target = createUser('link-anon-target');
    const res = await testRequest(app).post(`/api/admin/users/${target.id}/recovery`);
    expect(res.status).toBe(401);
    expect(recovery.getRecoveryTokenForUser(target.id)).toBeNull();
  });

  it('re-issuing invalidates the previous link', async () => {
    const u = createUser('link-reissued');
    const first = await issue(u.id);
    const second = await issue(u.id);
    expect(second.token).not.toBe(first.token);
    const probe = await testRequest(app).get(`/api/auth/recovery/${first.token}`);
    expect(probe.body.valid).toBe(false);
    const live = await testRequest(app).get(`/api/auth/recovery/${second.token}`);
    expect(live.body.valid).toBe(true);
  });
});

describe('DELETE /api/admin/users/:id/recovery', () => {
  it('revokes an outstanding link', async () => {
    const u = createUser('link-revoked');
    const { token } = await issue(u.id);
    const res = await adminAgent.delete(`/api/admin/users/${u.id}/recovery`);
    expect(res.status).toBe(200);
    const probe = await testRequest(app).get(`/api/auth/recovery/${token}`);
    expect(probe.body.valid).toBe(false);
  });

  it('404s when there is nothing outstanding', async () => {
    const u = createUser('link-nothing-to-revoke');
    const res = await adminAgent.delete(`/api/admin/users/${u.id}/recovery`);
    expect(res.status).toBe(404);
  });
});

describe('GET /api/auth/recovery/:token', () => {
  it('names the account and reports whether it already has a password', async () => {
    const u = createUser('probe-target');
    setPasswordHash(u.id, hashPassword('originalpassword'));
    const { token } = await issue(u.id);
    const res = await testRequest(app).get(`/api/auth/recovery/${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, username: 'probe-target', hasPassword: true });
  });

  it('answers an unknown token exactly as it answers an expired one', async () => {
    const u = createUser('probe-expired');
    const { token } = await issue(u.id);
    const { default: db } = await import('../db/index.js');
    db.prepare('UPDATE account_recovery_tokens SET expires_at = ? WHERE user_id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      u.id,
    );
    const expired = await testRequest(app).get(`/api/auth/recovery/${token}`);
    const unknown = await testRequest(app).get('/api/auth/recovery/not-a-real-token');
    expect(expired.body).toEqual({ valid: false });
    expect(unknown.body).toEqual(expired.body);
  });

  it('does not spend the link', async () => {
    const u = createUser('probe-nondestructive');
    const { token } = await issue(u.id);
    await testRequest(app).get(`/api/auth/recovery/${token}`);
    await testRequest(app).get(`/api/auth/recovery/${token}`);
    const res = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'a-fresh-password' });
    expect(res.status).toBe(200);
  });
});

describe('POST /api/auth/recovery/:token/password', () => {
  it('sets the new password and signs the redeeming device in', async () => {
    const u = createUser('redeem-happy');
    setPasswordHash(u.id, hashPassword('theoldpassword'));
    const { token } = await issue(u.id);
    const res = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'thenewpassword' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: u.id, username: 'redeem-happy' });
    expect(String(res.headers['set-cookie'])).toContain('lurker_session=');
    const stored = getPasswordHash(u.id);
    expect(verifyPassword('thenewpassword', stored)).toBe(true);
    expect(verifyPassword('theoldpassword', stored)).toBe(false);
  });

  it('works for an account that had no password at all', async () => {
    // A passkey-only member who lost their device has no password to reset.
    const u = createUser('redeem-no-password');
    const { token } = await issue(u.id);
    const res = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'firstpasswordever' });
    expect(res.status).toBe(200);
    expect(verifyPassword('firstpasswordever', getPasswordHash(u.id))).toBe(true);
  });

  it('signs every other device out', async () => {
    const u = createUser('redeem-revokes');
    const oldDevice = await createAuthedAgent(app, u.id);
    expect((await oldDevice.get('/api/auth/me')).status).toBe(200);
    const { token } = await issue(u.id);
    await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'kickeveryoneout' });
    // A lockout looks the same as a takeover, so earlier sessions are treated as hostile.
    expect((await oldDevice.get('/api/auth/me')).status).toBe(401);
  });

  it('rejects a too-short password WITHOUT burning the link', async () => {
    const u = createUser('redeem-short');
    const { token } = await issue(u.id);
    const bad = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'short' });
    expect(bad.status).toBe(400);
    const good = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'longenoughpassword' });
    expect(good.status).toBe(200);
  });

  it('cannot be redeemed twice', async () => {
    const u = createUser('redeem-twice');
    const { token } = await issue(u.id);
    const first = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'thefirstpassword' });
    expect(first.status).toBe(200);
    const second = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'thesecondpassword' });
    expect(second.status).toBe(400);
    expect(verifyPassword('thefirstpassword', getPasswordHash(u.id))).toBe(true);
  });

  it('rejects an unknown token', async () => {
    const res = await testRequest(app)
      .post('/api/auth/recovery/nope/password')
      .send({ password: 'longenoughpassword' });
    expect(res.status).toBe(400);
  });

  it('still works for an IP already throttled by failed logins', async () => {
    // The route skips guardCredentialAttempt: failed sign-ins are how a member comes to
    // need recovery, so a shared login backoff would 429 them.
    const u = createUser('redeem-throttled');
    setPasswordHash(u.id, hashPassword('theoldpassword'));
    const { token } = await issue(u.id);
    for (let i = 0; i < 12; i++) {
      await testRequest(app)
        .post('/api/auth/login/password')
        .send({ username: 'redeem-throttled', password: 'wrongpassword' });
    }
    const blocked = await testRequest(app)
      .post('/api/auth/login/password')
      .send({ username: 'redeem-throttled', password: 'theoldpassword' });
    expect(blocked.status).toBe(429);
    const res = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'thenewpassword' });
    expect(res.status).toBe(200);
  });

  it('revokes API tokens, which outlive every session', async () => {
    const u = createUser('redeem-api-tokens');
    const apiTokens = await import('../db/apiTokens.js');
    apiTokens.createToken({ userId: u.id, name: 'attacker script', scope: 'read-write' });
    expect(apiTokens.listForUser(u.id).filter((t) => !t.revokedAt)).toHaveLength(1);
    const { token } = await issue(u.id);
    await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'revokethetokens' });
    expect(apiTokens.listForUser(u.id).filter((t) => !t.revokedAt)).toHaveLength(0);
  });

  it('revokes OAuth apps, including an approval not yet exchanged (#891)', async () => {
    const u = createUser('redeem-oauth');
    const oauth = await import('../db/oauth.js');
    const oauthApp = oauth.createApp({
      clientName: 'Attacker app',
      clientUri: null,
      redirectUris: ['urn:ietf:wg:oauth:2.0:oob'],
    });
    const accessToken = oauth.createToken(oauthApp.id, u.id);
    // Approved but not yet exchanged: deleting tokens alone would let this code mint one.
    const code = oauth.createCode({
      appId: oauthApp.id,
      userId: u.id,
      redirectUri: 'urn:ietf:wg:oauth:2.0:oob',
      codeChallenge: 'c'.repeat(43),
    });
    const { token } = await issue(u.id);
    await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'revoketheapps' });
    expect(oauth.findTokenByRaw(accessToken)).toBeNull();
    expect(oauth.consumeCode(code)).toBeNull();
  });

  it('drops push registrations, which leak message content to an evicted device', async () => {
    const u = createUser('redeem-push');
    const push = await import('../db/pushSubscriptions.js');
    push.upsertSubscription(u.id, {
      transport: 'webpush',
      endpoint: 'https://push.example/attacker-device',
      p256dh: 'key',
      auth: 'auth',
      userAgent: 'attacker browser',
    });
    expect(push.listAllForUser(u.id)).toHaveLength(1);
    const { token } = await issue(u.id);
    await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'dropthepushsubs' });
    expect(push.listAllForUser(u.id)).toHaveLength(0);
  });

  it('removes every existing passkey, which an attacker could have planted', async () => {
    const u = createUser('redeem-wipes-passkeys');
    const { insertCredential, countForUser } = await import('../db/webauthnCredentials.js');
    insertCredential({
      userId: u.id,
      credentialId: 'cred-planted-by-attacker',
      publicKey: Buffer.from('key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      label: 'attacker laptop',
    });
    const { token } = await issue(u.id);
    const res = await testRequest(app)
      .post(`/api/auth/recovery/${token}/password`)
      .send({ password: 'passwordalongside' });
    expect(res.status).toBe(200);
    expect(countForUser(u.id)).toBe(0);
  });
});

describe('spendRecoveryAndEnroll', () => {
  it('rolls the spend back when the passkey is already registered elsewhere', async () => {
    // credential_id is UNIQUE across the instance but the ceremony excludes only this
    // account's keys, so an authenticator enrolled on another account passes WebAuthn
    // and then fails the insert.
    const other = createUser('enroll-owner');
    const u = createUser('enroll-clash');
    const { insertCredential, countForUser } = await import('../db/webauthnCredentials.js');
    insertCredential({
      userId: other.id,
      credentialId: 'cred-owned-by-someone-else',
      publicKey: Buffer.from('key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      label: null,
    });
    const { token } = await issue(u.id);
    expect(() =>
      recovery.spendRecoveryAndEnroll(token, u.id, {
        credentialId: 'cred-owned-by-someone-else',
        publicKey: Buffer.from('key'),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        label: null,
      }),
    ).toThrow(/UNIQUE constraint failed/);
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
    expect(countForUser(u.id)).toBe(0);
  });

  it('enrolls and spends together on the happy path', async () => {
    const u = createUser('enroll-happy');
    const { countForUser } = await import('../db/webauthnCredentials.js');
    const { token } = await issue(u.id);
    expect(
      recovery.spendRecoveryAndEnroll(token, u.id, {
        credentialId: 'cred-enrolled-by-recovery',
        publicKey: Buffer.from('key'),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        label: null,
      }),
    ).toBe(u.id);
    expect(countForUser(u.id)).toBe(1);
    expect(recovery.findLiveRecoveryToken(token)).toBeNull();
  });

  it('refuses a link belonging to a different account than the challenge', async () => {
    const u = createUser('enroll-pinned');
    const other = createUser('enroll-pinned-other');
    const { token } = await issue(u.id);
    expect(
      recovery.spendRecoveryAndEnroll(token, other.id, {
        credentialId: 'cred-never-written',
        publicKey: Buffer.from('key'),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        label: null,
      }),
    ).toBeNull();
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
  });
});

describe('recovering with a passkey clears the password', () => {
  it('leaves an attacker who SET a password unable to sign back in', async () => {
    // A password is pure knowledge: unlike a planted passkey it needs no authenticator,
    // so one set by an attacker must not survive a passkey recovery.
    const u = createUser('passkey-clears-password');
    setPasswordHash(u.id, hashPassword('theattackerspassword'));
    const { token } = await issue(u.id);
    expect(
      recovery.spendRecoveryAndEnroll(token, u.id, {
        credentialId: 'cred-alices-new-phone',
        publicKey: Buffer.from('key'),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        label: 'new phone',
      }),
    ).toBe(u.id);
    // Asserted on the stored hash: the throttle test above trips this IP's login
    // backoff, so POST /login/password would 429 here.
    expect(getPasswordHash(u.id)).toBeNull();
    expect(verifyPassword('theattackerspassword', getPasswordHash(u.id))).toBe(false);
  });

  it('rolls the credential wipe back when the enroll fails', async () => {
    const other = createUser('wipe-rollback-owner');
    const u = createUser('wipe-rollback');
    const { insertCredential, countForUser } = await import('../db/webauthnCredentials.js');
    setPasswordHash(u.id, hashPassword('thememberspassword'));
    insertCredential({
      userId: u.id,
      credentialId: 'cred-the-member-still-has',
      publicKey: Buffer.from('key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      label: null,
    });
    insertCredential({
      userId: other.id,
      credentialId: 'cred-clashing',
      publicKey: Buffer.from('key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      label: null,
    });
    const { token } = await issue(u.id);
    expect(() =>
      recovery.spendRecoveryAndEnroll(token, u.id, {
        credentialId: 'cred-clashing',
        publicKey: Buffer.from('key'),
        counter: 0,
        transports: ['internal'],
        deviceType: 'singleDevice',
        backedUp: false,
        label: null,
      }),
    ).toThrow(/UNIQUE constraint failed/);
    expect(countForUser(u.id)).toBe(1);
    expect(getPasswordHash(u.id)).toBeTruthy();
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
  });
});

describe('POST /api/auth/recovery/:token/options', () => {
  it('returns registration options for the account named by the link', async () => {
    const u = createUser('passkey-options');
    const { token } = await issue(u.id);
    const res = await testRequest(app).post(`/api/auth/recovery/${token}/options`);
    expect(res.status).toBe(200);
    expect(res.body.username).toBe('passkey-options');
    expect(res.body.options.challenge).toBeTruthy();
    expect(String(res.headers['set-cookie'])).toContain('lurker_webauthn_challenge=');
  });

  it('excludes passkeys already on the account', async () => {
    const u = createUser('passkey-options-exclude');
    const { insertCredential } = await import('../db/webauthnCredentials.js');
    insertCredential({
      userId: u.id,
      credentialId: 'cred-already-enrolled',
      publicKey: Buffer.from('key'),
      counter: 0,
      transports: ['internal'],
      deviceType: 'singleDevice',
      backedUp: false,
      label: null,
    });
    const { token } = await issue(u.id);
    const res = await testRequest(app).post(`/api/auth/recovery/${token}/options`);
    expect(res.body.options.excludeCredentials).toEqual([
      { id: 'cred-already-enrolled', transports: ['internal'], type: 'public-key' },
    ]);
  });

  it('does not spend the link — the ceremony may still be abandoned', async () => {
    const u = createUser('passkey-options-nondestructive');
    const { token } = await issue(u.id);
    await testRequest(app).post(`/api/auth/recovery/${token}/options`);
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
  });

  it('404s for an invalid link', async () => {
    const res = await testRequest(app).post('/api/auth/recovery/nope/options');
    expect(res.status).toBe(404);
  });
});

describe('POST /api/auth/recovery/:token/verify', () => {
  it('refuses without a pending challenge', async () => {
    const u = createUser('passkey-verify-nochallenge');
    const { token } = await issue(u.id);
    const res = await testRequest(app).post(`/api/auth/recovery/${token}/verify`).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('no pending recovery');
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
  });

  it('refuses a challenge issued for a different link', async () => {
    const u = createUser('passkey-verify-crosslink');
    const other = createUser('passkey-verify-crosslink-other');
    const mine = await issue(u.id);
    const theirs = await issue(other.id);
    const agent = (await import('../test-utils/testApp.js')).createAnonAgent(app);
    await agent.post(`/api/auth/recovery/${mine.token}/options`);
    // Same agent, so the challenge cookie from the first link is sent to the second.
    const res = await agent.post(`/api/auth/recovery/${theirs.token}/verify`).send({});
    expect(res.status).toBe(400);
    expect(recovery.findLiveRecoveryToken(theirs.token)).toBeTruthy();
  });

  it('does not spend the link when the authenticator response fails to verify', async () => {
    const u = createUser('passkey-verify-badresponse');
    const { token } = await issue(u.id);
    const agent = (await import('../test-utils/testApp.js')).createAnonAgent(app);
    await agent.post(`/api/auth/recovery/${token}/options`);
    const res = await agent.post(`/api/auth/recovery/${token}/verify`).send({ response: {} });
    expect(res.status).toBe(400);
    expect(recovery.findLiveRecoveryToken(token)).toMatchObject({ userId: u.id });
  });
});
