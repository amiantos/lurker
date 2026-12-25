<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <section id="admin-users" class="settings-pane">
    <h2>users</h2>
    <p class="section-desc">
      Everyone with an account on this instance. The last admin and your own account can't be
      deleted.
    </p>
    <p v-if="canAssignIdents" class="section-desc">
      Each account's <strong>ident</strong> is the name networks see in
      <code>nick!ident@host</code>. Everyone here shares this server's IP, so it's what lets an
      operator tell your members apart — assigned by you, not chosen by them. It defaults to the
      account name.
    </p>
    <p v-else-if="adminStore.usersLoaded && !config.isNode" class="muted small">
      Networks can't ask this server who its users are — set
      <code>LURKER_IDENTD_ENABLED</code> (or <code>LURKER_OIDENTD_FILE</code>)
      <template v-if="identOnEngine">on the engine</template> to run an ident daemon, and each
      account gets an ident you can assign here.
      <!-- The engine holds the sockets, so it answers ident (#1139). -->
      <template v-if="identOnEngine">Setting them on this server does nothing.</template>
    </p>
    <!-- With both modes on, one may still answer, so this doesn't claim nothing does (#1139).
         Hidden on a hosted cell, whose admin has no logs. -->
    <p v-if="adminStore.ident.status === 'failed' && !config.isNode" class="error inline">
      Ident is set up on {{ identOnEngine ? 'the engine' : 'this server' }} but isn't working, so
      networks may not be able to verify these idents. Its <code>[identd]</code> or
      <code>[oidentd]</code> log line says why.
    </p>
    <!-- 'unknown': the engine link is down or the engine is too old to report (#1138). -->
    <p
      v-if="canAssignIdents && identOnEngine && adminStore.ident.status === 'unknown'"
      class="muted small"
    >
      Ident runs on the engine, which this server can't check right now — the engine's
      <code>[engine] ident:</code> startup line says whether it's on.
    </p>
    <p v-if="adminError" class="error inline">{{ adminError }}</p>

    <ul v-if="users.length" class="device-list">
      <li v-for="u in users" :key="u.id" class="device stacked user-row">
        <span class="ua">
          {{ u.username }}
          <span v-if="u.role === 'admin'" class="role-tag">admin</span>
          <span v-if="u.isPaused" class="paused-tag">paused</span>
          <span v-if="isLimited(u)" class="limited-tag" :title="limitsSummary(u)"> limited </span>
          <span
            v-if="identShown && u.effectiveIdent"
            class="ident-tag"
            :title="
              u.ident
                ? 'ident assigned by an admin'
                : 'ident derived from the account name — networks see this in nick!ident@host'
            "
          >
            ident {{ u.effectiveIdent }}
          </span>
          <span
            v-if="identShown && u.identConflict"
            class="conflict-tag"
            title="another account answers this same ident — until one of them is given its own, a network can't tell these two apart"
          >
            duplicate
          </span>
          <span
            v-if="u.recoveryExpiresAt"
            class="recovery-tag"
            :title="`recovery link issued, unused, expires ${userDateTime(u.recoveryExpiresAt ?? '') || u.recoveryExpiresAt}`"
          >
            recovery pending
          </span>
          <span
            class="last-seen"
            :title="`joined ${u.createdAt}${u.lastSeenAt ? ` · last seen ${u.lastSeenAt}` : ''}`"
          >
            <template v-if="u.lastSeenAt">last seen {{ formatRelative(u.lastSeenAt) }}</template>
            <template v-else>joined {{ formatRelative(u.createdAt) }}</template>
          </span>
        </span>

        <!-- The placeholder is the derived ident, not the username: they differ when the
             username isn't ident-legal, and retyping the username would 400. -->
        <form
          v-if="canAssignIdents && editingIdentFor === u.id"
          class="ident-edit"
          @submit.prevent="onSaveIdent(u)"
        >
          <label>
            <span>ident</span>
            <input
              v-model="identDraft"
              :placeholder="u.effectiveIdent"
              :maxlength="MAX_IDENT_LENGTH"
              spellcheck="false"
              autocapitalize="off"
            />
          </label>
          <button type="submit" :disabled="adminBusy">save</button>
          <button type="button" :disabled="adminBusy" @click="editingIdentFor = null">
            cancel
          </button>
          <small class="muted">
            Leave blank to use the account name. Applies the next time they connect.
          </small>
        </form>

        <form
          v-if="editingLimitsFor === u.id"
          class="limits-edit"
          @submit.prevent="onSaveLimits(u)"
        >
          <RestrictionsFields v-model="limitsDraft" :disabled="adminBusy" />
          <button type="submit" :disabled="adminBusy">save</button>
          <button type="button" :disabled="adminBusy" @click="editingLimitsFor = null">
            cancel
          </button>
          <small class="muted">
            Hosts this account may connect to, comma-separated; an empty list means none.
            Connections outside the list drop at once; nothing is deleted.
          </small>
        </form>

        <!-- Only the hash is stored, so this URL cannot be shown again. -->
        <div v-if="freshRecovery && freshRecovery.userId === u.id" class="recovery-fresh">
          <code>{{ freshRecovery.url }}</code>
          <button @click="onCopyRecovery(freshRecovery.url)">
            {{ freshRecovery.copied ? 'copied' : 'copy' }}
          </button>
          <small class="muted">
            Send this to {{ u.username }} over a channel you trust. Single use, expires in 24 hours,
            and shown only now.
          </small>
          <!-- The clipboard API is absent outside a secure context (plain-HTTP LAN installs),
               and this is the only copy of the URL. -->
          <small v-if="freshRecovery.copyFailed" class="error">
            clipboard unavailable — select and copy the link above manually
          </small>
        </div>

        <span class="btn-bar">
          <button
            v-if="canAssignIdents"
            :disabled="adminBusy"
            title="set the ident networks see for this account"
            @click="onEditIdent(u)"
          >
            ident
          </button>
          <button
            v-if="!config.isNode"
            :disabled="(u.role === 'admin' && !isLimited(u)) || adminBusy"
            :title="
              u.role === 'admin'
                ? isLimited(u)
                  ? 'lift the limits on this admin account'
                  : u.id === auth.user?.id
                    ? 'cannot limit yourself'
                    : 'cannot limit an admin'
                : 'limit which networks this account may join and whether it may upload'
            "
            @click="onEditLimits(u)"
          >
            limits
          </button>
          <button
            v-if="!config.isNode"
            :disabled="u.id === auth.user?.id || adminBusy"
            :title="
              u.id === auth.user?.id
                ? 'cannot pause yourself'
                : u.isPaused
                  ? 'resume — reconnect to IRC'
                  : 'pause — disconnect from IRC and make read-only'
            "
            @click="u.isPaused ? onResumeUser(u) : onPauseUser(u)"
          >
            {{ u.isPaused ? 'resume' : 'pause' }}
          </button>
          <button
            v-if="!config.isNode"
            :disabled="adminBusy"
            title="issue a single-use link that lets this member set a password or add a passkey"
            @click="onIssueRecovery(u)"
          >
            {{ u.recoveryExpiresAt ? 'reissue recovery' : 'recovery link' }}
          </button>
          <button
            v-if="!config.isNode && u.recoveryExpiresAt"
            :disabled="adminBusy"
            title="revoke the outstanding recovery link"
            @click="onRevokeRecovery(u)"
          >
            revoke recovery
          </button>
          <button
            class="bad"
            :disabled="u.id === auth.user?.id || adminBusy"
            :title="u.id === auth.user?.id ? 'cannot delete yourself' : 'delete user'"
            @click="onDeleteUser(u)"
          >
            delete
          </button>
        </span>
      </li>
    </ul>
    <p v-else-if="adminStore.usersLoaded" class="muted small">No users.</p>
  </section>
</template>

<script setup lang="ts">
import { userDateTime } from '../../utils/userClock.js';
import { ref, computed, onMounted } from 'vue';
import { useAuthStore } from '../../stores/auth.js';
import { useAdminStore } from '../../stores/admin.js';
import { useConfigStore } from '../../stores/config.js';
import type { AdminUser } from '../../stores/admin.js';
import { formatRelative } from '../../utils/timestamp.js';
import { MAX_IDENT_LENGTH } from '../../../../shared/ident.js';
import {
  isUnrestricted,
  UNRESTRICTED,
  type AccountRestrictions,
} from '../../../../shared/accountRestrictions.js';
import { describeRestrictions } from '../../utils/accountRestrictions.js';
import RestrictionsFields from '../RestrictionsFields.vue';

const auth = useAuthStore();
const adminStore = useAdminStore();
// Node edition hides pause/resume and ident editing: the control plane owns them (routes 409).
const config = useConfigStore();

const users = computed(() => adminStore.users);

// Idents are shown whenever anything may answer lookups, but assigned only standalone:
// a hosted cell derives `lu<accountId>` from the control plane.
// 'unknown' (engine ident not visible, #1138) and 'failed' still count as shown.
const identShown = computed(() => adminStore.ident.status !== 'off');
const identOnEngine = computed(() => adminStore.ident.host === 'engine');
const canAssignIdents = computed(() => identShown.value && !config.isNode);

const adminError = ref('');
const adminBusy = ref(false);

const editingIdentFor = ref<number | null>(null);
const identDraft = ref('');

const editingLimitsFor = ref<number | null>(null);
const limitsDraft = ref<AccountRestrictions>({ ...UNRESTRICTED });

function isLimited(user: AdminUser): boolean {
  return !!user.restrictions && !isUnrestricted(user.restrictions);
}
function limitsSummary(user: AdminUser): string {
  return describeRestrictions(user.restrictions);
}
function onEditLimits(user: AdminUser) {
  adminError.value = '';
  const r = user.restrictions;
  limitsDraft.value = r ? { ...r } : { ...UNRESTRICTED };
  editingLimitsFor.value = editingLimitsFor.value === user.id ? null : user.id;
}
async function onSaveLimits(user: AdminUser) {
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.setUserRestrictions(user.id, limitsDraft.value);
    editingLimitsFor.value = null;
  } catch (e: any) {
    adminError.value = e.message || 'failed to set limits';
  } finally {
    adminBusy.value = false;
  }
}

// Not in the store: it lives only while this screen is open and cannot be re-fetched.
const freshRecovery = ref<{
  userId: number;
  url: string;
  copied: boolean;
  copyFailed: boolean;
} | null>(null);

function onEditIdent(user: AdminUser) {
  adminError.value = '';
  // Seed with the override only: saving a derived value would pin it as an override.
  identDraft.value = user.ident || '';
  editingIdentFor.value = editingIdentFor.value === user.id ? null : user.id;
}

async function onSaveIdent(user: AdminUser) {
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.setUserIdent(user.id, identDraft.value.trim() || null);
    editingIdentFor.value = null;
  } catch (e: any) {
    adminError.value = e.message || 'failed to set ident';
  } finally {
    adminBusy.value = false;
  }
}

onMounted(() => {
  // Refetch on every mount: changes made elsewhere leave the store cache stale (#613).
  adminStore.fetchUsers().catch((e: any) => {
    adminError.value = e.message;
  });
});

async function onIssueRecovery(user: AdminUser) {
  if (
    user.recoveryExpiresAt &&
    !confirm(`Issue a new recovery link for ${user.username}? The one already sent stops working.`)
  )
    return;
  adminError.value = '';
  adminBusy.value = true;
  freshRecovery.value = null;
  try {
    const recovery = await adminStore.createRecoveryLink(user.id);
    freshRecovery.value = { userId: user.id, url: recovery.url, copied: false, copyFailed: false };
    // reportFailure is false: Safari may revoke transient user activation across the await,
    // so writeText can reject with NotAllowedError though the clipboard works.
    await onCopyRecovery(recovery.url, false);
  } catch (e: any) {
    adminError.value = e.message || 'failed to issue recovery link';
  } finally {
    adminBusy.value = false;
  }
}

async function onRevokeRecovery(user: AdminUser) {
  if (!confirm(`Revoke ${user.username}'s recovery link? Anyone holding it can no longer use it.`))
    return;
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.revokeRecoveryLink(user.id);
    if (freshRecovery.value?.userId === user.id) freshRecovery.value = null;
  } catch (e: any) {
    adminError.value = e.message || 'failed to revoke recovery link';
  } finally {
    adminBusy.value = false;
  }
}

async function onCopyRecovery(url: string, reportFailure = true) {
  if (!freshRecovery.value) return;
  try {
    await navigator.clipboard.writeText(url);
    freshRecovery.value.copied = true;
    freshRecovery.value.copyFailed = false;
  } catch (_) {
    freshRecovery.value.copied = false;
    if (reportFailure) freshRecovery.value.copyFailed = true;
  }
}

async function onDeleteUser(user: AdminUser) {
  if (!confirm(`Delete user ${user.username}? This is irreversible.`)) return;
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.deleteUser(user.id);
  } catch (e: any) {
    adminError.value = e.message || 'failed to delete user';
  } finally {
    adminBusy.value = false;
  }
}

async function onPauseUser(user: AdminUser) {
  if (
    !confirm(
      `Pause ${user.username}? They'll be disconnected from IRC and read-only until resumed.`,
    )
  )
    return;
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.pauseUser(user.id);
  } catch (e: any) {
    adminError.value = e.message || 'failed to pause user';
  } finally {
    adminBusy.value = false;
  }
}

async function onResumeUser(user: AdminUser) {
  adminError.value = '';
  adminBusy.value = true;
  try {
    await adminStore.resumeUser(user.id);
  } catch (e: any) {
    adminError.value = e.message || 'failed to resume user';
  } finally {
    adminBusy.value = false;
  }
}
</script>

<style src="../settings-panes/panes.css"></style>
<style scoped>
.user-row .limited-tag {
  color: var(--warn);
  border: 1px solid var(--warn);
  padding: 0 var(--space-2);
  text-transform: uppercase;
}
.user-row .limits-edit {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-3);
}
.user-row .ident-tag {
  color: var(--fg-muted);
  border: 1px solid var(--border);
  padding: 0 var(--space-2);
}
.user-row .ident-edit {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-3);
}
.user-row .ident-edit label {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
}
.user-row .ident-edit input {
  width: 12ch;
}
.user-row .role-tag {
  color: var(--accent);
  border: 1px solid var(--accent);
  padding: 0 var(--space-2);
  text-transform: uppercase;
}
.user-row .conflict-tag {
  color: var(--bad);
  border: 1px solid currentcolor;
  padding: 0 var(--space-2);
  text-transform: uppercase;
}
.user-row .recovery-tag {
  color: var(--warn);
  border: 1px solid var(--warn);
  padding: 0 var(--space-2);
  text-transform: uppercase;
}
.user-row .recovery-fresh {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-3);
}
.user-row .recovery-fresh code {
  overflow-wrap: anywhere;
}
.user-row .paused-tag {
  color: var(--warn);
  border: 1px solid var(--warn);
  padding: 0 var(--space-2);
  text-transform: uppercase;
}
</style>
