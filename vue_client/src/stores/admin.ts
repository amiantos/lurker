// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { defineStore } from 'pinia';
import type { AccountRestrictions } from '../../../shared/accountRestrictions.js';
import { api, type ApiError } from '../api.js';
import type { RelayStatus } from '../../../shared/relayStatus.js';
import type { AdminUploader, UploaderDriver } from '../utils/uploaders.js';
import type { LiveClient, PushLogRow } from '../utils/pushLog.js';

/** The server's default page of push log rows; a full page means there may be more. */
const PUSH_LOG_PAGE = 100;

export const IDENT_STATUSES = ['on', 'off', 'failed', 'unknown'] as const;

export interface AdminIdent {
  status: (typeof IDENT_STATUSES)[number];
  host: 'server' | 'engine';
}

export interface AdminUser {
  id: number;
  username: string;
  role?: 'admin' | 'user';
  createdAt: string;
  lastSeenAt?: string | null;
  isPaused?: boolean;
  /** Admin-assigned identd override; null means "derived from the username". */
  ident?: string | null;
  /** What the identd actually answers for this account (#643). */
  effectiveIdent?: string;
  /** Another account answers this same ident — neither one attributes anything. */
  identConflict?: boolean;
  restrictions?: AccountRestrictions;
  /**
   * Expiry of the outstanding recovery link, or null for none (#855).
   * Only the link's hash is stored, so it cannot be shown again.
   */
  recoveryExpiresAt?: string | null;
}

/** The URL is shown once and never again. */
export interface AdminRecoveryLink {
  username: string;
  url: string;
  expiresAt: string;
}

/** An address refused for too many failed logins (#1039). */
export interface AdminLoginLockout {
  source: 'web' | 'bouncer';
  address: string;
  /** Seconds, as of the fetch. */
  retryAfter: number;
  /** ISO timestamp. */
  liftsAt: string;
}

export interface AdminLoginLockoutPolicy {
  maxFailures: number;
  windowMinutes: number;
  backoffMinutes: number;
}

export interface AdminInvite {
  token: string;
  url: string;
  status: string;
  createdAt: string;
  expiresAt: string | null;
  usedAt: string | null;
  usedByUsername?: string | null;
  /** What the redeeming account starts with. */
  restrictions?: AccountRestrictions;
}

export interface AdminNetworkPreset {
  id: number;
  name: string;
  host: string;
  port: number;
  tls: boolean;
  saslLikelyRequired: boolean;
  /** Recommended channels, pre-checked for users in the first-run flow. */
  channels: string[];
  /** Shown on the network's card in the picker, each only when given. */
  tags: string[];
  users: number | null;
  channelCount: number | null;
  enabled: boolean;
  position: number;
}

// The server ignores `enabled`: a listed network is an offered one.
export type AdminNetworkPresetInput = Omit<AdminNetworkPreset, 'id' | 'position' | 'enabled'>;

/** The push relay opt-in (RELAY_PLAN.md §5a). */
export interface AdminPushConfig {
  /** The VAPID public key, which the admin registers with the relay. */
  publicKey: string;
  /** The contact sent with every Web Push; Apple refuses one with no public domain. */
  vapidSubject: { subject: string; appleAccepts: boolean; ignored: string | null };
  /** Transports this server can deliver on ('webpush', 'apns', 'fcm'). */
  transports: string[];
  relay: {
    url: string;
    enabled: boolean;
    devices: number;
    /** push.lurker.chat's answer for this server's key (RELAY_PLAN.md §6.5); null
     *  until the admin opts in or checks. */
    status: RelayStatus | null;
  };
}

export type { RelayStatus as AdminRelayStatus } from '../../../shared/relayStatus.js';

/** A connected user and the sockets keeping them connected. */
export interface AdminPresenceRow {
  userId: number;
  username: string | null;
  openSockets: number;
  visibleSockets: number;
  sockets: LiveClient[];
  away: {
    networkId: number;
    active: boolean;
    autoSet: boolean;
    since: string | null;
    message: string | null;
  }[];
}

export const useAdminStore = defineStore('admin', {
  state: () => ({
    users: [] as AdminUser[],
    // 'off' makes the per-user idents inert. 'failed' is ident set up but not
    // answering. 'unknown' is the server unable to tell (engine link down or
    // engine too old); the pane keeps the editor then.
    ident: { status: 'off', host: 'server' } as AdminIdent,
    invites: [] as AdminInvite[],
    loginLockouts: [] as AdminLoginLockout[],
    /** null = the public Jitsi server; undefined until fetched. */
    jitsiUrl: undefined as string | null | undefined,
    loginLockoutPolicy: null as AdminLoginLockoutPolicy | null,
    uploaders: [] as AdminUploader[],
    uploaderDrivers: [] as UploaderDriver[],
    allowUserDefined: true,
    // Hosted: the control plane manages the uploader by env, so it is read-only.
    uploadersManaged: false,
    // The most any account may be allowed (#1131).
    uploadCeilingMb: null as number | null,
    // Independent of the uploader policy's allowUserDefined (#298).
    networkPresets: [] as AdminNetworkPreset[],
    allowUserDefinedNetworks: true,
    networksLoaded: false,
    push: null as AdminPushConfig | null,
    // Status answers come from several requests (background read, check, turn-on).
    // Each takes a number at start; an answer is applied unless a later request's
    // already landed (RELAY_PLAN.md §6.5).
    relayStatus: null as RelayStatus | null,
    relayStatusIssued: 0,
    relayStatusLanded: 0,
    // Only the latest toggle's answer is applied, so a late older response
    // cannot flip the checkbox back.
    pushMutationSeq: 0,
    usersLoaded: false,
    invitesLoaded: false,
    uploadersLoaded: false,
    // Per-resource fetch generation. Panes refetch on every mount (#613), so a
    // GET can be in flight when a mutation patches the list; a fetch drops its
    // payload if a newer fetch or a mutation bumped the seq.
    usersFetchSeq: 0,
    invitesFetchSeq: 0,
    lockoutsFetchSeq: 0,
    pushFetchSeq: 0,
    pushLog: [] as PushLogRow[],
    pushLogLoaded: false,
    pushLogHasMore: false,
    pushLogSeq: 0,
    presence: [] as AdminPresenceRow[],
    presenceSeq: 0,
    loading: false,
    error: '',
  }),
  actions: {
    async fetchUsers() {
      const seq = ++this.usersFetchSeq;
      this.error = '';
      try {
        const { users, ident } = await api('/api/admin/users');
        if (seq !== this.usersFetchSeq) return;
        this.users = users || [];
        // Anything unrecognised is 'unknown', never 'off': off hides the editor.
        this.ident = {
          status: IDENT_STATUSES.includes(ident?.status) ? ident.status : 'unknown',
          host: ident?.host === 'engine' ? 'engine' : 'server',
        };
        this.usersLoaded = true;
      } catch (e: any) {
        if (seq !== this.usersFetchSeq) return;
        this.error = e.message || 'failed to load users';
        throw e;
      }
    },
    async deleteUser(id: number) {
      await api(`/api/admin/users/${id}`, { method: 'DELETE' });
      this.usersFetchSeq++;
      this.users = this.users.filter((u) => u.id !== id);
    },
    async pauseUser(id: number) {
      await api(`/api/admin/users/${id}/pause`, { method: 'POST' });
      this.usersFetchSeq++;
      const u = this.users.find((x) => x.id === id);
      if (u) u.isPaused = true;
    },
    async resumeUser(id: number) {
      await api(`/api/admin/users/${id}/resume`, { method: 'POST' });
      this.usersFetchSeq++;
      const u = this.users.find((x) => x.id === id);
      if (u) u.isPaused = false;
    },
    async setUserRestrictions(id: number, restrictions: AccountRestrictions) {
      const res = await api(`/api/admin/users/${id}/restrictions`, {
        method: 'PUT',
        body: restrictions,
      });
      const u = this.users.find((x) => x.id === id);
      if (u) u.restrictions = res.restrictions;
    },
    async setUserIdent(id: number, ident: string | null) {
      const res = await api(`/api/admin/users/${id}/ident`, { method: 'PUT', body: { ident } });
      this.usersFetchSeq++;
      const u = this.users.find((x) => x.id === id);
      if (u) {
        u.ident = res.ident ?? null;
        u.effectiveIdent = res.effectiveIdent;
      }
      // identConflict depends on the whole set of accounts, so only a refetch
      // can update it. Its failure is swallowed: the write already landed.
      await this.fetchUsers().catch(() => {
        // fetchUsers sets the shared error, which the other admin panes render.
        this.error = '';
      });
      return res as { ident: string | null; effectiveIdent: string };
    },
    // The response is the only place the URL exists (#855); the caller must
    // show it immediately.
    async createRecoveryLink(id: number) {
      const { recovery } = await api(`/api/admin/users/${id}/recovery`, { method: 'POST' });
      this.usersFetchSeq++;
      const u = this.users.find((x) => x.id === id);
      if (u) u.recoveryExpiresAt = recovery.expiresAt;
      return recovery as AdminRecoveryLink;
    },
    async revokeRecoveryLink(id: number) {
      await api(`/api/admin/users/${id}/recovery`, { method: 'DELETE' });
      this.usersFetchSeq++;
      const u = this.users.find((x) => x.id === id);
      if (u) u.recoveryExpiresAt = null;
    },
    async fetchGeneral() {
      const data = await api('/api/admin/general');
      this.jitsiUrl = typeof data.jitsiUrl === 'string' ? data.jitsiUrl : null;
    },
    /** '' goes back to the public server. */
    async setJitsiUrl(url: string) {
      const data = await api('/api/admin/general/jitsi', { method: 'PUT', body: { url } });
      this.jitsiUrl = typeof data.jitsiUrl === 'string' ? data.jitsiUrl : null;
    },
    async fetchLoginLockouts() {
      const seq = ++this.lockoutsFetchSeq;
      const { lockouts, policy } = await api('/api/admin/login-lockouts');
      if (seq !== this.lockoutsFetchSeq) return;
      this.loginLockouts = lockouts || [];
      this.loginLockoutPolicy = policy || null;
    },
    async clearLoginLockouts() {
      await api('/api/admin/login-lockouts', { method: 'DELETE' });
      this.lockoutsFetchSeq++;
      this.loginLockouts = [];
    },
    async fetchInvites() {
      const seq = ++this.invitesFetchSeq;
      this.error = '';
      try {
        const { invites } = await api('/api/admin/invites');
        if (seq !== this.invitesFetchSeq) return;
        this.invites = invites || [];
        this.invitesLoaded = true;
      } catch (e: any) {
        if (seq !== this.invitesFetchSeq) return;
        this.error = e.message || 'failed to load invites';
        throw e;
      }
    },
    async createInvite({
      expiresInDays,
      restrictions,
    }: { expiresInDays?: number; restrictions?: AccountRestrictions } = {}) {
      const { invite } = await api('/api/admin/invites', {
        method: 'POST',
        body: {
          ...(expiresInDays ? { expiresInDays } : {}),
          ...(restrictions ? { restrictions } : {}),
        },
      });
      this.invitesFetchSeq++;
      this.invites = [invite, ...this.invites];
      return invite as AdminInvite;
    },
    async deleteInvite(token: string) {
      await api(`/api/admin/invites/${encodeURIComponent(token)}`, { method: 'DELETE' });
      this.invitesFetchSeq++;
      this.invites = this.invites.filter((i) => i.token !== token);
    },

    // Create, update, set-default and delete refetch instead of patching: the flags
    // are interdependent server-side (setting one default clears the incumbent) (#514).
    async fetchUploaders() {
      this.error = '';
      try {
        const data = await api('/api/admin/uploaders');
        this.uploaders = data.uploaders || [];
        this.uploaderDrivers = data.drivers || [];
        this.allowUserDefined = data.allowUserDefined !== false;
        this.uploadersManaged = !!data.managed;
        this.uploadCeilingMb = typeof data.maxUploadMb === 'number' ? data.maxUploadMb : null;
        this.uploadersLoaded = true;
      } catch (e: any) {
        this.error = e.message || 'failed to load uploaders';
        throw e;
      }
    },
    async createUploader(body: { driver: string; label: string; values: Record<string, string> }) {
      await api('/api/admin/uploaders', { method: 'POST', body });
      await this.fetchUploaders();
    },
    async updateUploader(
      id: number,
      body: {
        label?: string;
        values?: Record<string, string>;
        enabled?: boolean;
        offeredToUsers?: boolean;
      },
    ) {
      await api(`/api/admin/uploaders/${id}`, { method: 'PATCH', body });
      await this.fetchUploaders();
    },
    async setDefaultUploader(id: number) {
      await api(`/api/admin/uploaders/${id}/default`, { method: 'PUT' });
      await this.fetchUploaders();
    },
    async deleteUploader(id: number) {
      await api(`/api/admin/uploaders/${id}`, { method: 'DELETE' });
      await this.fetchUploaders();
    },
    async setAllowUserDefined(allowUserDefined: boolean) {
      await api('/api/admin/uploaders/policy', {
        method: 'PUT',
        body: { allowUserDefined },
      });
      this.allowUserDefined = allowUserDefined;
    },
    async setUploadCeilingMb(maxUploadMb: number) {
      const data = await api('/api/admin/uploaders/ceiling', {
        method: 'PUT',
        body: { maxUploadMb },
      });
      this.uploadCeilingMb = typeof data.maxUploadMb === 'number' ? data.maxUploadMb : maxUploadMb;
    },

    // Network preset mutations refetch too: the server refuses some combinations
    // (lockdown with no presets, deleting the last one while locked down) (#298).
    async fetchNetworkPresets() {
      this.error = '';
      try {
        const data = await api('/api/admin/networks');
        this.networkPresets = data.presets || [];
        this.allowUserDefinedNetworks = data.allowUserDefined !== false;
        this.networksLoaded = true;
      } catch (e: any) {
        this.error = e.message || 'failed to load networks';
        throw e;
      }
    },
    async createNetworkPreset(body: AdminNetworkPresetInput) {
      await api('/api/admin/networks', { method: 'POST', body });
      await this.fetchNetworkPresets();
    },
    async updateNetworkPreset(id: number, body: Partial<AdminNetworkPresetInput>) {
      await api(`/api/admin/networks/${id}`, { method: 'PATCH', body });
      await this.fetchNetworkPresets();
    },
    async deleteNetworkPreset(id: number) {
      await api(`/api/admin/networks/${id}`, { method: 'DELETE' });
      await this.fetchNetworkPresets();
    },
    async setAllowUserDefinedNetworks(allowUserDefined: boolean) {
      await api('/api/admin/networks/policy', { method: 'PUT', body: { allowUserDefined } });
      await this.fetchNetworkPresets();
    },
    // The refresh button can overlap the pane's first load.
    async fetchPushLog() {
      const seq = ++this.pushLogSeq;
      const { log } = await api('/api/admin/push/log');
      if (seq !== this.pushLogSeq) return;
      this.pushLog = log || [];
      this.pushLogLoaded = true;
      this.pushLogHasMore = this.pushLog.length >= PUSH_LOG_PAGE;
    },
    async fetchOlderPushLog() {
      const last = this.pushLog.at(-1);
      if (!last) return;
      const seq = ++this.pushLogSeq;
      const { log } = await api(`/api/admin/push/log?before=${last.id}`);
      if (seq !== this.pushLogSeq) return;
      const older: PushLogRow[] = log || [];
      this.pushLog = [...this.pushLog, ...older];
      this.pushLogHasMore = older.length >= PUSH_LOG_PAGE;
    },
    async fetchPresence() {
      const seq = ++this.presenceSeq;
      const { presence } = await api('/api/admin/presence');
      if (seq !== this.presenceSeq) return;
      this.presence = presence || [];
    },
    async fetchPush() {
      const seq = ++this.pushFetchSeq;
      const data: AdminPushConfig = await api('/api/admin/push');
      if (seq !== this.pushFetchSeq) return;
      this.push = data;
      // The GET carries the server's last-known status: it seeds the line and
      // never overrides a real status answer.
      if (this.relayStatusLanded === 0 && data.relay.status) this.relayStatus = data.relay.status;
    },
    landRelayStatus(seq: number, status: RelayStatus | null) {
      if (seq <= this.relayStatusLanded) return; // a later request's answer is here

      this.relayStatusLanded = seq;
      this.relayStatus = status;
    },
    async refreshRelayStatus() {
      const seq = ++this.relayStatusIssued;
      const { status } = await api('/api/admin/push/relay/status');
      this.landRelayStatus(seq, status);
    },
    async checkPushRelay() {
      const seq = ++this.relayStatusIssued;
      const data: AdminPushConfig = await api('/api/admin/push/relay/check', { method: 'POST' });
      this.landRelayStatus(seq, data.relay.status);
    },
    async setPushRelayEnabled(enabled: boolean) {
      const mutation = ++this.pushMutationSeq;
      const statusSeq = ++this.relayStatusIssued;
      const latest = () => mutation === this.pushMutationSeq;
      const apply = (data: AdminPushConfig) => {
        this.pushFetchSeq++; // any GET in flight predates this
        this.push = data;
        // A turn-on's answer carries the fresh check; turning off asks nothing.
        if (data.relay.status) this.landRelayStatus(statusSeq, data.relay.status);
      };
      try {
        const data = await api('/api/admin/push/relay', { method: 'PUT', body: { enabled } });
        if (latest()) apply(data);
        return data.removed as number;
      } catch (e) {
        // A refused turn-on (409) carries the relay's answer, which a refetch
        // would not: the relay is still off, so the server does not ask. Otherwise
        // refetch so the checkbox shows what the server holds.
        const err = e as ApiError;
        const body = err.data as AdminPushConfig | undefined;
        if (latest()) {
          if (err.status === 409 && body?.relay) apply(body);
          else await this.fetchPush().catch(() => {});
        }
        throw e;
      }
    },
  },
});
