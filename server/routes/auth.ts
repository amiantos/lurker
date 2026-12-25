// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { Router } from 'express';
import type { Request, Response } from 'express';
import type {
  VerifiedRegistrationResponse,
  VerifiedAuthenticationResponse,
} from '@simplewebauthn/server';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

import {
  findUserById,
  findUserByUsername,
  usernameTaken,
  countUsers,
  createUser,
  deleteUser,
  getPasswordHash,
  userHasPassword,
  setPasswordHash,
  listUsers,
  restrictionsOf,
} from '../db/users.js';
import { inviteStatus, consumeInvite, inviteRestrictions } from '../db/invites.js';
import { isUnrestricted } from '../../shared/accountRestrictions.js';
import {
  findLiveRecoveryToken,
  getRecoveryTokenForUser,
  spendRecoveryAndEnroll,
  spendRecoveryAndSetPassword,
} from '../db/accountRecovery.js';
import { isValidUsername, isValidLoginUsername } from '../../shared/username.js';
import {
  listForUser as listCredentialsForUser,
  findByCredentialId,
  countAll as countAllCredentials,
  countForUser as countCredentialsForUser,
  insertCredential,
  updateCounter,
  updateLabel,
  deleteById as deleteCredentialById,
} from '../db/webauthnCredentials.js';
import { createSession, deleteSession, deleteSessionsForUser } from '../db/sessions.js';
import { closeSocketsForUser, closeSocketsForOAuthTokens } from '../services/ws/wsHub.js';
import { isNodeMode } from '../utils/edition.js';
import { dropSessionsForUser as dropBouncerSessionsForUser } from '../services/bouncer/bouncer.js';
import { revokeAllForUser as revokeApiTokensForUser } from '../db/apiTokens.js';
import { deleteOAuthForUser, deleteTokenByRaw as deleteOAuthTokenByRaw } from '../db/oauth.js';
import { deleteAllForUser as deletePushSubscriptionsForUser } from '../db/pushSubscriptions.js';
import { SESSION_COOKIE, getCookieOptions, requireAuth, bearerToken } from '../middleware/auth.js';
import {
  rpConfig,
  saveChallenge,
  consumeChallenge,
  hasLiveChallenge,
  userIdToHandle,
} from '../services/auth/webauthn.js';
import {
  hashPassword,
  verifyPassword,
  isValidPassword,
  passwordRequirementsMessage,
} from '../services/auth/password.js';
import {
  guardCredentialAttempt,
  limitRequests,
  loginFailureThrottle,
  authRequestThrottle,
} from '../middleware/rateLimit.js';
import { capText } from '../utils/capText.js';

const CHALLENGE_COOKIE = 'lurker_webauthn_challenge';

// Pinned to Ed25519, ES256 and RS256. @simplewebauthn/server 14 would put ML-DSA-44
// (-48) first, and a passkey made with it can't be verified on a Node that lacks it.
const PASSKEY_ALGORITHM_IDS = [-8, -7, -257];

function challengeCookieOptions(): ReturnType<typeof getCookieOptions> & { maxAge: number } {
  const base = getCookieOptions();
  return { ...base, maxAge: 5 * 60 * 1000 };
}

function setChallengeCookie(res: Response, token: string): void {
  res.cookie(CHALLENGE_COOKIE, token, challengeCookieOptions());
}

function clearChallengeCookie(res: Response): void {
  res.clearCookie(CHALLENGE_COOKIE, { ...challengeCookieOptions(), maxAge: undefined });
}

function passkeyLabel(req: Request): string | null {
  return capText((req.body?.label || '').toString().trim(), 64) || null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function publicCredential(c: any): Record<string, unknown> {
  return {
    id: c.id,
    label: c.label,
    deviceType: c.deviceType,
    backedUp: c.backedUp,
    transports: c.transports,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  };
}

const router = Router();

// Per-IP cap across the whole auth surface; the credential endpoints stack a tighter
// failure throttle on top. Both fail open on an untrusted client key (#568).
router.use(limitRequests(authRequestThrottle));

router.get('/setup-status', (_req: Request, res: Response) => {
  if (setupPending()) {
    res.json({ needsSetup: true, mode: 'create-user' });
    return;
  }
  res.json({ needsSetup: false });
});

// /setup/options creates the admin before the passkey ceremony, so an unfinished one leaves a
// lone admin with no credential; the next setup attempt deletes it, unless a setup ceremony is
// live: a second /setup/options would otherwise delete the operator's user mid-ceremony. Exempt: a
// live recovery link (the delete would cascade it), and hosted cells (CP sign-in).
function strandedAdmin(): { id: number } | null {
  if (isNodeMode()) return null;
  if (countUsers() !== 1 || countAllCredentials() > 0) return null;
  const [user] = listUsers();
  if (!user || user.role !== 'admin' || userHasPassword(user.id)) return null;
  if (getRecoveryTokenForUser(user.id)) return null;
  return user;
}

// /setup/verify consumes its challenge before awaiting the signature check; this
// holds the reservation through that await.
let setupVerifying = 0;

function setupInProgress(): boolean {
  return setupVerifying > 0 || hasLiveChallenge('setup');
}

function abandonedSetupAdmin(): { id: number } | null {
  const stranded = strandedAdmin();
  return stranded && !setupInProgress() ? stranded : null;
}

function setupPending(): boolean {
  return countUsers() === 0 || abandonedSetupAdmin() !== null;
}

// A ceremony in progress gets its own 409: "already complete" would send the operator
// looking for a login.
function refuseSetup(res: Response): void {
  if (strandedAdmin() && setupInProgress()) {
    res.status(409).json({ error: 'setup in progress; try again in a few minutes' });
    return;
  }
  res.status(409).json({ error: 'setup already complete' });
}

function reclaimAbandonedSetup(): void {
  const stranded = abandonedSetupAdmin();
  if (stranded) deleteUser(stranded.id);
}

router.post('/setup/options', async (req: Request, res: Response) => {
  if (!setupPending()) {
    refuseSetup(res);
    return;
  }
  const requested = (req.body?.username || '').trim();
  if (!isValidUsername(requested)) {
    res.status(400).json({ error: 'invalid username' });
    return;
  }
  // After validation: a bad request must not cost the stranded account its slot.
  reclaimAbandonedSetup();
  if (usernameTaken(requested)) {
    res.status(409).json({ error: 'username already taken' });
    return;
  }
  const user = createUser(requested, { role: 'admin' });
  const { rpID, rpName } = rpConfig();
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.username,
    userID: new Uint8Array(userIdToHandle(user.id)),
    userDisplayName: user.username,
    attestationType: 'none',
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
    excludeCredentials: [],
  });

  const token = saveChallenge({
    purpose: 'setup',
    challenge: options.challenge,
    userId: user.id,
  });
  setChallengeCookie(res, token);
  res.json({ options, mode: 'create-user', username: user.username });
});

router.post('/setup/verify', async (req: Request, res: Response) => {
  const token = req.signedCookies?.[CHALLENGE_COOKIE];
  const entry = consumeChallenge(token);
  clearChallengeCookie(res);
  if (!entry || entry.purpose !== 'setup') {
    res.status(400).json({ error: 'no pending setup' });
    return;
  }
  // Another tab may have finished setup between options and verify. An anonymous
  // request must not add a credential to the admin that now exists.
  if (countAllCredentials() > 0) {
    res.status(409).json({ error: 'setup already complete' });
    return;
  }
  const { rpID, expectedOrigin } = rpConfig();
  let verification: VerifiedRegistrationResponse;
  setupVerifying += 1;
  try {
    verification = await verifyRegistrationResponse({
      response: req.body?.response,
      expectedChallenge: entry.challenge as string,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: false,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
  } catch (err) {
    const e = err as { message?: string };
    res.status(400).json({ error: e.message || 'verification failed' });
    return;
  } finally {
    setupVerifying -= 1;
  }
  if (!verification.verified || !verification.registrationInfo) {
    res.status(400).json({ error: 'verification failed' });
    return;
  }

  const user = findUserById(entry.userId as number);
  if (!user) {
    res.status(500).json({ error: 'user vanished mid-setup' });
    return;
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const label = passkeyLabel(req);
  insertCredential({
    userId: user.id,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports || [],
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    label,
  });

  const { token: sessionToken } = createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

router.post('/setup/password', (req: Request, res: Response) => {
  if (!setupPending()) {
    refuseSetup(res);
    return;
  }
  const requested = (req.body?.username || '').trim();
  const password: unknown = req.body?.password;
  if (!isValidUsername(requested)) {
    res.status(400).json({ error: 'invalid username' });
    return;
  }
  if (!isValidPassword(password)) {
    res.status(400).json({ error: passwordRequirementsMessage() });
    return;
  }
  reclaimAbandonedSetup();
  if (usernameTaken(requested)) {
    res.status(409).json({ error: 'username already taken' });
    return;
  }
  const user = createUser(requested, { role: 'admin' });
  setPasswordHash(user.id, hashPassword(password as string));
  const { token: sessionToken } = createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

// Public probe. Reveals nothing about who created the invite or for whom. The restrictions
// the account will be born with ride along when there are any; they are the link holder's business.
router.get('/invite/:token', (req: Request<{ token: string }>, res: Response) => {
  const result = inviteStatus(req.params.token);
  if (result.status === 'valid') {
    const restrictions = inviteRestrictions(result.invite);
    res.json({ valid: true, ...(isUnrestricted(restrictions) ? {} : { restrictions }) });
    return;
  }
  if (result.status === 'expired') {
    res.json({ valid: false, expired: true });
    return;
  }
  res.json({ valid: false });
});

router.post('/invite/:token/options', async (req: Request<{ token: string }>, res: Response) => {
  const result = inviteStatus(req.params.token);
  if (result.status !== 'valid') {
    res.status(404).json({ error: 'invalid or used invite' });
    return;
  }
  const requested = (req.body?.username || '').trim();
  if (!isValidUsername(requested)) {
    res.status(400).json({ error: 'invalid username' });
    return;
  }
  if (usernameTaken(requested)) {
    res.status(409).json({ error: 'username already taken' });
    return;
  }
  // Created up front for a stable WebAuthn user handle. An abandoned flow leaves a
  // username squatter the admin can remove.
  const user = createUser(requested, {
    role: 'user',
    restrictions: inviteRestrictions(result.invite),
  });
  const { rpID, rpName } = rpConfig();
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.username,
    userID: new Uint8Array(userIdToHandle(user.id)),
    userDisplayName: user.username,
    attestationType: 'none',
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
    excludeCredentials: [],
  });
  const token = saveChallenge({
    purpose: 'invite',
    challenge: options.challenge,
    userId: user.id,
    inviteToken: req.params.token,
  });
  setChallengeCookie(res, token);
  res.json({ options, username: user.username });
});

router.post('/invite/:token/verify', async (req: Request<{ token: string }>, res: Response) => {
  const challengeToken = req.signedCookies?.[CHALLENGE_COOKIE];
  const entry = consumeChallenge(challengeToken);
  clearChallengeCookie(res);
  if (!entry || entry.purpose !== 'invite' || entry.inviteToken !== req.params.token) {
    res.status(400).json({ error: 'no pending invite' });
    return;
  }
  const entryUserId = entry.userId as number;
  // The invite may have been revoked or redeemed between options and verify.
  if (inviteStatus(req.params.token).status !== 'valid') {
    deleteUser(entryUserId);
    res.status(409).json({ error: 'invite is no longer valid' });
    return;
  }
  const { rpID, expectedOrigin } = rpConfig();
  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response: req.body?.response,
      expectedChallenge: entry.challenge as string,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: false,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
  } catch (err) {
    deleteUser(entryUserId);
    const e = err as { message?: string };
    res.status(400).json({ error: e.message || 'verification failed' });
    return;
  }
  if (!verification.verified || !verification.registrationInfo) {
    deleteUser(entryUserId);
    res.status(400).json({ error: 'verification failed' });
    return;
  }

  const user = findUserById(entryUserId);
  if (!user) {
    res.status(500).json({ error: 'user vanished mid-setup' });
    return;
  }

  // Atomic: only one parallel redemption wins.
  if (!consumeInvite(req.params.token, user.id)) {
    deleteUser(user.id);
    res.status(409).json({ error: 'invite is no longer valid' });
    return;
  }

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const label = passkeyLabel(req);
  insertCredential({
    userId: user.id,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports || [],
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    label,
  });

  const { token: sessionToken } = createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

router.post('/invite/:token/password', (req: Request<{ token: string }>, res: Response) => {
  const result = inviteStatus(req.params.token);
  if (result.status !== 'valid') {
    res.status(404).json({ error: 'invalid or used invite' });
    return;
  }
  const requested = (req.body?.username || '').trim();
  const password: unknown = req.body?.password;
  if (!isValidUsername(requested)) {
    res.status(400).json({ error: 'invalid username' });
    return;
  }
  if (!isValidPassword(password)) {
    res.status(400).json({ error: passwordRequirementsMessage() });
    return;
  }
  if (usernameTaken(requested)) {
    res.status(409).json({ error: 'username already taken' });
    return;
  }
  const user = createUser(requested, {
    role: 'user',
    restrictions: inviteRestrictions(result.invite),
  });
  // Atomic: only one parallel redemption wins.
  if (!consumeInvite(req.params.token, user.id)) {
    deleteUser(user.id);
    res.status(409).json({ error: 'invite is no longer valid' });
    return;
  }
  setPasswordHash(user.id, hashPassword(password as string));
  const { token: sessionToken } = createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

// Redemption of an admin-issued recovery link (#855). A lockout is indistinguishable
// from a takeover, so redeeming leaves one way into the account: the credential just
// established. Every path ends in finishRecovery(), which signs the account out everywhere.

// A cell's sign-in belongs to the control plane. Issuing already refuses there, but a
// link minted before the instance became a cell, or by the CLI, would drop session rows
// the control plane still believes are live.
function recoveryUnavailableInNodeMode(res: Response): boolean {
  if (!isNodeMode()) return false;
  res.status(404).json({ error: 'account recovery is managed by the control plane' });
  return true;
}

function finishRecovery(res: Response, user: { id: number; username: string; role: string }): void {
  deleteSessionsForUser(user.id);
  // Sockets authenticate at the /ws upgrade only. Closed before the new session is
  // minted; the recovering device reconnects with the new cookie.
  closeSocketsForUser(user.id, 'account recovered');
  // A bouncer session authenticates at login and keeps its userId for the connection.
  dropBouncerSessionsForUser(user.id, 'Account recovered');
  // Bearer credentials that outlive every session.
  revokeApiTokensForUser(user.id);
  // Includes approvals not yet exchanged, which would otherwise mint a token after the
  // recovery (#891). Their sockets went with closeSocketsForUser above.
  deleteOAuthForUser(user.id);
  // Keyed on user_id with no session linkage; an evicted device would keep receiving
  // message content as push.
  deletePushSubscriptionsForUser(user.id);
  const { token: sessionToken } = createSession(user.id);
  res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
}

// Expired and unknown tokens answer identically, so a probe cannot confirm a token once
// existed. The username is returned because the link holder can already take the
// account over.
router.get('/recovery/:token', (req: Request<{ token: string }>, res: Response) => {
  if (recoveryUnavailableInNodeMode(res)) return;
  const info = findLiveRecoveryToken(req.params.token);
  const user = info ? findUserById(info.userId) : null;
  if (!user) {
    res.json({ valid: false });
    return;
  }
  res.json({
    valid: true,
    username: user.username,
    expiresAt: info!.expiresAt,
    hasPassword: userHasPassword(user.id),
  });
});

// The password is validated before the token is spent, so a bad one doesn't burn a
// single-use link. No guardCredentialAttempt: its 429 pre-check would turn away an IP in
// login backoff, which is the person recovering, and a 32-byte token can't be brute-forced.
router.post('/recovery/:token/password', (req: Request<{ token: string }>, res: Response) => {
  if (recoveryUnavailableInNodeMode(res)) return;
  const password: unknown = req.body?.password;
  if (!isValidPassword(password)) {
    res.status(400).json({ error: passwordRequirementsMessage() });
    return;
  }
  // One transaction: a half-applied recovery leaves the account unreachable or still
  // open to whoever held it.
  const userId = spendRecoveryAndSetPassword(req.params.token, hashPassword(password as string));
  if (userId === null) {
    res.status(400).json({ error: 'that recovery link is invalid or has expired' });
    return;
  }
  const user = findUserById(userId);
  if (!user) {
    // The account was deleted between the consume and this read.
    res.status(404).json({ error: 'that account no longer exists' });
    return;
  }
  finishRecovery(res, user);
});

// Enrolls a fresh passkey, authorized by a recovery link instead of a session:
// a passkey-only member has no password to reset.
router.post('/recovery/:token/options', async (req: Request<{ token: string }>, res: Response) => {
  if (recoveryUnavailableInNodeMode(res)) return;
  const info = findLiveRecoveryToken(req.params.token);
  const user = info ? findUserById(info.userId) : null;
  if (!user) {
    res.status(404).json({ error: 'invalid or expired recovery link' });
    return;
  }
  const { rpID, rpName } = rpConfig();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const existing = listCredentialsForUser(user.id) as any[];
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: user.username,
    userID: new Uint8Array(userIdToHandle(user.id)),
    userDisplayName: user.username,
    attestationType: 'none',
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
    // Not a security boundary (redeeming removes them all); stops the browser
    // re-registering an already enrolled key.
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: c.transports,
    })),
  });
  const token = saveChallenge({
    purpose: 'recovery',
    challenge: options.challenge,
    userId: user.id,
    recoveryToken: req.params.token,
  });
  setChallengeCookie(res, token);
  res.json({ options, username: user.username });
});

router.post('/recovery/:token/verify', async (req: Request<{ token: string }>, res: Response) => {
  if (recoveryUnavailableInNodeMode(res)) return;
  const challengeToken = req.signedCookies?.[CHALLENGE_COOKIE];
  const entry = consumeChallenge(challengeToken);
  clearChallengeCookie(res);
  if (!entry || entry.purpose !== 'recovery' || entry.recoveryToken !== req.params.token) {
    res.status(400).json({ error: 'no pending recovery' });
    return;
  }
  const { rpID, expectedOrigin } = rpConfig();
  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response: req.body?.response,
      expectedChallenge: entry.challenge as string,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: false,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
  } catch (err) {
    const e = err as { message?: string };
    res.status(400).json({ error: e.message || 'verification failed' });
    return;
  }
  if (!verification.verified || !verification.registrationInfo) {
    res.status(400).json({ error: 'verification failed' });
    return;
  }

  // The link is spent only after the authenticator answers, so a failed ceremony
  // leaves it usable. Spend and enroll share one transaction: credential_id is
  // unique across accounts, so the insert can fail and must not burn the link.
  const entryUserId = entry.userId as number;
  let userId: number | null = null;
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const label = passkeyLabel(req);
  try {
    userId = spendRecoveryAndEnroll(req.params.token, entryUserId, {
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports || [],
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      label,
    });
  } catch (err) {
    // Only a duplicate credential is a 409; other faults rethrow to the 500
    // path. The transaction rolled back either way, so the link survives.
    if ((err as { code?: string }).code !== 'SQLITE_CONSTRAINT_UNIQUE') throw err;
    res.status(409).json({ error: 'that passkey is already registered on this server' });
    return;
  }
  if (userId === null) {
    res.status(409).json({ error: 'that recovery link is no longer valid' });
    return;
  }
  const user = findUserById(userId);
  if (!user) {
    res.status(404).json({ error: 'that account no longer exists' });
    return;
  }
  finishRecovery(res, user);
});

router.post('/login/options', async (_req: Request, res: Response) => {
  if (countAllCredentials() === 0) {
    res.status(409).json({ error: 'no passkeys registered' });
    return;
  }
  const { rpID } = rpConfig();
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'preferred',
    // Empty lets the browser offer any discoverable passkey, so no username is needed.
    allowCredentials: [],
  });
  const token = saveChallenge({
    purpose: 'login',
    challenge: options.challenge,
  });
  setChallengeCookie(res, token);
  res.json({ options });
});

router.post(
  '/login/verify',
  guardCredentialAttempt(loginFailureThrottle),
  async (req: Request, res: Response) => {
    const token = req.signedCookies?.[CHALLENGE_COOKIE];
    const entry = consumeChallenge(token);
    clearChallengeCookie(res);
    if (!entry || entry.purpose !== 'login') {
      res.status(400).json({ error: 'no pending login' });
      return;
    }
    const response = req.body?.response;
    const credentialId = response?.id;
    if (!credentialId) {
      res.status(400).json({ error: 'missing credential id' });
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stored = findByCredentialId(credentialId) as any;
    if (!stored) {
      res.status(401).json({ error: 'unknown credential' });
      return;
    }

    const { rpID, expectedOrigin } = rpConfig();
    let verification: VerifiedAuthenticationResponse;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: entry.challenge as string,
        expectedOrigin,
        expectedRPID: rpID,
        credential: {
          id: stored.credentialId,
          publicKey: new Uint8Array(stored.publicKey),
          counter: stored.counter,
          transports: stored.transports,
        },
        requireUserVerification: false,
      });
    } catch (err) {
      const e = err as { message?: string };
      res.status(400).json({ error: e.message || 'verification failed' });
      return;
    }
    if (!verification.verified) {
      res.status(401).json({ error: 'verification failed' });
      return;
    }

    updateCounter(stored.id, verification.authenticationInfo.newCounter);

    const user = findUserById(stored.userId);
    if (!user) {
      res.status(500).json({ error: 'user no longer exists' });
      return;
    }

    const { token: sessionToken } = createSession(user.id);
    res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
    res.json({ user: { id: user.id, username: user.username, role: user.role } });
  },
);

// Verified on a username miss so it costs the same scrypt work as a real verify
// and response time does not reveal whether the account exists.
const DUMMY_PASSWORD_HASH = `scrypt$32768$8$1$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;

router.post(
  '/login/password',
  guardCredentialAttempt(loginFailureThrottle),
  (req: Request, res: Response) => {
    const username = (req.body?.username || '').trim();
    const password: unknown = req.body?.password;
    if (!isValidLoginUsername(username) || typeof password !== 'string' || password.length === 0) {
      res.status(400).json({ error: 'username and password required' });
      return;
    }
    const user = findUserByUsername(username);
    const stored = user ? getPasswordHash(user.id) : null;
    const ok = verifyPassword(password, stored || DUMMY_PASSWORD_HASH);
    if (!user || !stored || !ok) {
      res.status(401).json({ error: 'invalid username or password' });
      return;
    }
    const { token: sessionToken } = createSession(user.id);
    res.cookie(SESSION_COOKIE, sessionToken, getCookieOptions());
    res.json({ user: { id: user.id, username: user.username, role: user.role } });
  },
);

// Native-app login: the session token is returned in the body and presented as
// `Authorization: Bearer <token>` on REST calls and the /ws upgrade. It is an
// ordinary session row, so expiry and revocation match the web client.
// Public and password-in, token-out, so a credential-stuffing target: it keeps
// /login/password's constant-time miss and per-IP failure throttle (#568).
router.post(
  '/login/token',
  guardCredentialAttempt(loginFailureThrottle),
  (req: Request, res: Response) => {
    const username = (req.body?.username || '').trim();
    const password: unknown = req.body?.password;
    if (!isValidLoginUsername(username) || typeof password !== 'string' || password.length === 0) {
      res.status(400).json({ error: 'username and password required' });
      return;
    }
    const user = findUserByUsername(username);
    const stored = user ? getPasswordHash(user.id) : null;
    const ok = verifyPassword(password, stored || DUMMY_PASSWORD_HASH);
    if (!user || !stored || !ok) {
      res.status(401).json({ error: 'invalid username or password' });
      return;
    }
    const { token, expiresAt } = createSession(user.id);
    res.json({
      token,
      expiresAt,
      user: { id: user.id, username: user.username, role: user.role },
    });
  },
);

// Public probe for the login UI. Discoverable passkey login needs no username,
// so one global flag is enough.
router.get('/auth-methods', (_req: Request, res: Response) => {
  res.json({ passkey: countAllCredentials() > 0 });
});

router.post('/logout', (req: Request, res: Response) => {
  // Cookie for web, bearer for native. A request carrying both signs out both.
  const cookieToken = req.signedCookies?.[SESSION_COOKIE];
  const bearer = bearerToken(req.headers.authorization);
  if (cookieToken) deleteSession(cookieToken);
  if (bearer) {
    deleteSession(bearer);
    // The bearer may instead be a third-party app's OAuth token (#891). At most
    // one of the two deletes can match.
    const revoked = deleteOAuthTokenByRaw(bearer);
    if (revoked) closeSocketsForOAuthTokens(revoked.userId, [revoked.id], 'signed out');
  }
  res.clearCookie(SESSION_COOKIE, { ...getCookieOptions(), maxAge: undefined });
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req: Request, res: Response) => {
  res.json({
    user: {
      id: req.user!.id,
      username: req.user!.username,
      role: req.user!.role,
      is_paused: !!req.user!.is_paused,
      restrictions: restrictionsOf(req.user!),
    },
  });
});

router.get('/passkeys', requireAuth, (req: Request, res: Response) => {
  res.json({ passkeys: listCredentialsForUser(req.user!.id).map(publicCredential) });
});

router.post('/passkeys/options', requireAuth, async (req: Request, res: Response) => {
  const { rpID, rpName } = rpConfig();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const existing = listCredentialsForUser(req.user!.id) as any[];
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userName: req.user!.username,
    userID: new Uint8Array(userIdToHandle(req.user!.id)),
    userDisplayName: req.user!.username,
    attestationType: 'none',
    supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    authenticatorSelection: {
      residentKey: 'required',
      userVerification: 'preferred',
    },
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: c.transports,
    })),
  });
  const token = saveChallenge({
    purpose: 'add-passkey',
    challenge: options.challenge,
    userId: req.user!.id,
  });
  setChallengeCookie(res, token);
  res.json({ options });
});

router.post('/passkeys/verify', requireAuth, async (req: Request, res: Response) => {
  const token = req.signedCookies?.[CHALLENGE_COOKIE];
  const entry = consumeChallenge(token);
  clearChallengeCookie(res);
  if (!entry || entry.purpose !== 'add-passkey' || (entry.userId as number) !== req.user!.id) {
    res.status(400).json({ error: 'no pending registration' });
    return;
  }
  const { rpID, expectedOrigin } = rpConfig();
  let verification: VerifiedRegistrationResponse;
  try {
    verification = await verifyRegistrationResponse({
      response: req.body?.response,
      expectedChallenge: entry.challenge as string,
      expectedOrigin,
      expectedRPID: rpID,
      requireUserVerification: false,
      supportedAlgorithmIDs: PASSKEY_ALGORITHM_IDS,
    });
  } catch (err) {
    const e = err as { message?: string };
    res.status(400).json({ error: e.message || 'verification failed' });
    return;
  }
  if (!verification.verified || !verification.registrationInfo) {
    res.status(400).json({ error: 'verification failed' });
    return;
  }
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const label = passkeyLabel(req);
  const stored = insertCredential({
    userId: req.user!.id,
    credentialId: credential.id,
    publicKey: Buffer.from(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports || [],
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
    label,
  });
  res.json({ passkey: publicCredential(stored) });
});

router.patch('/passkeys/:id', requireAuth, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const label = passkeyLabel(req);
  const ok = updateLabel(id, req.user!.id, label);
  if (!ok) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true });
});

router.delete('/passkeys/:id', requireAuth, (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  if (countCredentialsForUser(req.user!.id) <= 1 && !userHasPassword(req.user!.id)) {
    res
      .status(409)
      .json({ error: 'cannot remove your only sign-in method — set a password first' });
    return;
  }
  const ok = deleteCredentialById(id, req.user!.id);
  if (!ok) {
    res.status(404).json({ error: 'not found' });
    return;
  }
  res.json({ ok: true });
});

router.get('/password', requireAuth, (req: Request, res: Response) => {
  res.json({ hasPassword: userHasPassword(req.user!.id) });
});

router.put(
  '/password',
  requireAuth,
  guardCredentialAttempt(loginFailureThrottle),
  (req: Request, res: Response) => {
    const password: unknown = req.body?.password;
    const currentPassword: unknown = req.body?.currentPassword;
    if (!isValidPassword(password)) {
      res.status(400).json({ error: passwordRequirementsMessage() });
      return;
    }
    // Without the current-password check a stolen session cookie could lock the
    // owner out by rotating the password.
    if (userHasPassword(req.user!.id)) {
      const stored = getPasswordHash(req.user!.id);
      if (typeof currentPassword !== 'string' || !verifyPassword(currentPassword, stored)) {
        res.status(401).json({ error: 'current password is incorrect' });
        return;
      }
    }
    setPasswordHash(req.user!.id, hashPassword(password as string));
    res.json({ ok: true, hasPassword: true });
  },
);

router.delete('/password', requireAuth, (req: Request, res: Response) => {
  if (countCredentialsForUser(req.user!.id) === 0) {
    res.status(409).json({ error: 'cannot remove your only sign-in method — add a passkey first' });
    return;
  }
  setPasswordHash(req.user!.id, null);
  res.json({ ok: true, hasPassword: false });
});

export default router;
