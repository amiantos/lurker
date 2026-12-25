// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import { startRegistration, startAuthentication } from '@simplewebauthn/browser';
import { api, clearAuthRecoveryGuard } from '../api.js';
import { resetSession } from '../composables/useSessionReset.js';
import { useConfigStore } from './config.js';
import type { AccountRestrictions } from '../../../shared/accountRestrictions.js';

export interface AuthUser {
  id: number;
  username: string;
  role: 'admin' | 'user';
  // Read-only account: can browse history, but is disconnected from IRC and
  // barred from sending.
  is_paused?: boolean;
  // Absent on an older server, which reads as unrestricted.
  restrictions?: AccountRestrictions;
}

export interface SetupStatus {
  needsSetup: boolean;
  mode?: string;
  username?: string;
}

export interface Passkey {
  id: string;
  label: string | null;
  createdAt: string;
}

// Concurrent callers (the router guard, App.vue's boot) share one GET
// /api/auth/me, which is rate limited. Module-scoped to stay non-reactive.
let inflight: Promise<AuthUser | null> | null = null;

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as AuthUser | null,
    checked: false,
    error: null as string | null,
    setupStatus: null as SetupStatus | null,
  }),
  getters: {
    isPaused: (s): boolean => s.user?.is_paused === true,
    isAdmin: (s): boolean => s.user?.role === 'admin',
    // null means any host. The server enforces this; the picker only hides.
    allowedNetworkHosts: (s): string[] | null => s.user?.restrictions?.networks ?? null,
    canUpload: (s): boolean => s.user?.restrictions?.uploads !== false,
    // On a hosted cell only a free account is barred from uploading.
    uploadsOffTitle: (): string =>
      useConfigStore().isNode
        ? 'subscribe to upload files'
        : 'uploads are not enabled for this account',
  },
  actions: {
    // Every sign-in path goes through here to re-arm api.ts's one-shot
    // stale-session bounce; otherwise a tab that bounced once and then signed in
    // would not recover from a later session loss.
    adoptSession(user: AuthUser) {
      this.user = user;
      this.checked = true;
      clearAuthRecoveryGuard();
    },
    setPaused(paused: boolean) {
      if (this.user) this.user.is_paused = paused;
    },
    setRestrictions(restrictions: AccountRestrictions) {
      if (this.user) this.user.restrictions = restrictions;
    },
    async fetchMe() {
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const { user } = await api('/api/auth/me');
          this.user = user;
          this.checked = true;
          // Only a live session may re-arm the stale-session bounce; re-arming
          // on any 2xx loops a logged-out tab.
          if (user) clearAuthRecoveryGuard();
        } catch (err: any) {
          // Only a 401 proves "not signed in". On a network error, 5xx or 429,
          // `checked` stays false so a later navigation retries; latching it
          // would strand a signed-in user at /login.
          if (err?.status === 401) {
            this.user = null;
            this.checked = true;
          }
        }
        return this.user;
      })();
      try {
        return await inflight;
      } finally {
        inflight = null;
      }
    },
    // A hosted cell only knows a synthetic `acct-N` username; the email lives
    // on the control plane. null off the hosted service, where the endpoint 404s.
    async fetchHostedAccountEmail(): Promise<string | null> {
      return (await this.fetchHostedAccount())?.email ?? null;
    },
    // The control-plane account id is the N in the cell's `acct-N`.
    async fetchHostedAccount(): Promise<{ id: number; email: string } | null> {
      try {
        const { account } = await api('/_cp/auth/me');
        return typeof account?.id === 'number' && typeof account?.email === 'string'
          ? { id: account.id, email: account.email }
          : null;
      } catch (_err) {
        return null;
      }
    },
    async fetchSetupStatus() {
      try {
        this.setupStatus = await api('/api/auth/setup-status');
      } catch (_err) {
        this.setupStatus = { needsSetup: false };
      }
      return this.setupStatus;
    },
    async fetchAuthMethods() {
      try {
        return await api('/api/auth/auth-methods');
      } catch (_err) {
        return { passkey: false };
      }
    },
    async loginWithPasskey() {
      this.error = null;
      try {
        const { options } = await api('/api/auth/login/options', { method: 'POST' });
        const response = await startAuthentication({ optionsJSON: options });
        const { user } = await api('/api/auth/login/verify', {
          method: 'POST',
          body: { response },
        });
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'login failed');
        throw err;
      }
    },
    async setupFirstPasskey({ username }: { username?: string } = {}) {
      this.error = null;
      try {
        const { options } = await api('/api/auth/setup/options', {
          method: 'POST',
          body: { username },
        });
        const response = await startRegistration({ optionsJSON: options });
        const { user } = await api('/api/auth/setup/verify', {
          method: 'POST',
          body: { response },
        });
        this.adoptSession(user);
        this.setupStatus = { needsSetup: false };
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'setup failed');
        throw err;
      }
    },
    async setupFirstPassword({
      username,
      password,
    }: { username?: string; password?: string } = {}) {
      this.error = null;
      try {
        const { user } = await api('/api/auth/setup/password', {
          method: 'POST',
          body: { username, password },
        });
        this.adoptSession(user);
        this.setupStatus = { needsSetup: false };
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'setup failed');
        throw err;
      }
    },
    async loginWithPassword({ username, password }: { username?: string; password?: string } = {}) {
      this.error = null;
      try {
        const { user } = await api('/api/auth/login/password', {
          method: 'POST',
          body: { username, password },
        });
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'login failed');
        throw err;
      }
    },
    async fetchInviteStatus(token: string) {
      // Does not throw on a missing or expired token: { valid, expired? }.
      const data = await api(`/api/auth/invite/${encodeURIComponent(token)}`);
      return data;
    },
    async acceptInvite({
      token,
      username,
      label,
    }: { token?: string; username?: string; label?: string } = {}) {
      this.error = null;
      try {
        const { options } = await api(`/api/auth/invite/${encodeURIComponent(token!)}/options`, {
          method: 'POST',
          body: { username },
        });
        const response = await startRegistration({ optionsJSON: options });
        const { user } = await api(`/api/auth/invite/${encodeURIComponent(token!)}/verify`, {
          method: 'POST',
          body: { response, label },
        });
        // Wipe any prior user's state first. `user` is cleared before
        // resetSession so the WS onclose handler does not arm a reconnect.
        this.user = null;
        resetSession();
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'invite redemption failed');
        throw err;
      }
    },
    async acceptInviteWithPassword({
      token,
      username,
      password,
    }: { token?: string; username?: string; password?: string } = {}) {
      this.error = null;
      try {
        const { user } = await api(`/api/auth/invite/${encodeURIComponent(token!)}/password`, {
          method: 'POST',
          body: { username, password },
        });
        this.user = null;
        resetSession();
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'invite redemption failed');
        throw err;
      }
    },
    // Account recovery (#855): an admin-issued link. Redeeming it signs every
    // other device out server-side.
    async fetchRecoveryStatus(token: string) {
      // { valid: false } covers expired, already used and never existed.
      return await api(`/api/auth/recovery/${encodeURIComponent(token)}`);
    },
    async recoverWithPassword({ token, password }: { token?: string; password?: string } = {}) {
      this.error = null;
      try {
        const { user } = await api(`/api/auth/recovery/${encodeURIComponent(token!)}/password`, {
          method: 'POST',
          body: { password },
        });
        this.user = null;
        resetSession();
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'account recovery failed');
        throw err;
      }
    },
    async recoverWithPasskey({ token, label }: { token?: string; label?: string } = {}) {
      this.error = null;
      try {
        const { options } = await api(`/api/auth/recovery/${encodeURIComponent(token!)}/options`, {
          method: 'POST',
        });
        const response = await startRegistration({ optionsJSON: options });
        const { user } = await api(`/api/auth/recovery/${encodeURIComponent(token!)}/verify`, {
          method: 'POST',
          body: { response, label },
        });
        this.user = null;
        resetSession();
        this.adoptSession(user);
        return user as AuthUser;
      } catch (err: any) {
        this.error = friendlyError(err, 'account recovery failed');
        throw err;
      }
    },
    async addPasskey({ label }: { label?: string } = {}) {
      const { options } = await api('/api/auth/passkeys/options', { method: 'POST' });
      const response = await startRegistration({ optionsJSON: options });
      const { passkey } = await api('/api/auth/passkeys/verify', {
        method: 'POST',
        body: { response, label },
      });
      return passkey as Passkey;
    },
    async listPasskeys() {
      const { passkeys } = await api('/api/auth/passkeys');
      return passkeys as Passkey[];
    },
    async renamePasskey(id: string, label: string) {
      await api(`/api/auth/passkeys/${id}`, { method: 'PATCH', body: { label } });
    },
    async deletePasskey(id: string) {
      await api(`/api/auth/passkeys/${id}`, { method: 'DELETE' });
    },
    async fetchPasswordStatus() {
      try {
        const { hasPassword } = await api('/api/auth/password');
        return !!hasPassword;
      } catch (_) {
        return false;
      }
    },
    async setPassword({
      password,
      currentPassword,
    }: { password?: string; currentPassword?: string } = {}) {
      await api('/api/auth/password', {
        method: 'PUT',
        body: { password, currentPassword },
      });
    },
    async removePassword() {
      await api('/api/auth/password', { method: 'DELETE' });
    },
    // Resolves true when every sign-out call landed.
    async logout(): Promise<boolean> {
      // Each call is best-effort: local state is cleared even if one fails.
      let signedOut = true;
      try {
        await api('/api/auth/logout', { method: 'POST' });
      } catch (_err) {
        signedOut = false;
      }
      // A hosted cell's user also holds an httpOnly control-plane cookie
      // (cp_session) that the cell's logout does not clear; without this call
      // the user stays signed in to the proxy and /billing. Config is fetched
      // at boot, before any sign-out click, so isNode is reliable here.
      if (useConfigStore().isNode) {
        try {
          await api('/_cp/auth/logout', { method: 'POST' });
        } catch (_err) {
          signedOut = false;
        }
      }
      // Cleared before resetSession so a late WS onclose handler sees no user
      // and skips its reconnect.
      this.user = null;
      resetSession();
      return signedOut;
    },
  },
});

function friendlyError(err: any, fallback: string): string {
  if (!err) return fallback;
  // The browser reports a cancelled passkey prompt as NotAllowedError.
  if (err.name === 'NotAllowedError') return 'cancelled';
  if (err.name === 'InvalidStateError') return 'this passkey is already registered';
  return err.message || fallback;
}
