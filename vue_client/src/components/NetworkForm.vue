<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<template>
  <AppModal
    :word="isEdit ? 'edit' : 'network'"
    :title="isEdit ? 'edit network' : 'add network'"
    size="sm"
    :fill-height="step === 'pick'"
    @close="$emit('close')"
  >
    <NetworkPicker v-if="step === 'pick'" @select="onPick" @manual="onManual" />

    <form v-else class="modal-form" @submit.prevent="submit">
      <div class="net-form">
        <button v-if="!isEdit" type="button" class="back-link" @click="step = 'pick'">
          ← {{ picked ? picked.name : 'pick a network' }}
        </button>
        <label>
          <span>Name</span>
          <input v-model="form.name" placeholder="Libera" required />
        </label>
        <div class="row">
          <label class="grow">
            <span>Host</span>
            <input v-model="form.host" placeholder="irc.libera.chat" required />
          </label>
          <label class="port">
            <span>Port</span>
            <input v-model.number="form.port" type="number" min="1" max="65535" />
          </label>
          <label class="tls">
            <span>TLS</span>
            <input v-model="form.tls" type="checkbox" />
          </label>
        </div>
        <label>
          <span>Nick</span>
          <input v-model="form.nick" required />
        </label>
        <label>
          <span>Real name (optional)</span>
          <input v-model="form.realname" />
        </label>
        <p v-if="showSaslHint && picked?.isInstance" class="sasl-hint">
          <strong>{{ picked.name }}</strong> requires an account, so the SASL account and password
          below are <strong>not optional</strong> — register your nick with the network first, then
          enter it here.
        </p>
        <p v-else-if="showSaslHint" class="sasl-hint">
          <strong>{{ picked?.name }}</strong> blocks unauthenticated connections from hosted
          servers, so the SASL account and password below are <strong>not optional</strong> —
          register your nick with the network first, then enter it here.
        </p>
        <div class="row">
          <label class="grow">
            <span>SASL account{{ saslRequired ? '' : ' (optional)' }}</span>
            <input
              v-model="form.sasl_account"
              :placeholder="form.nick || 'defaults to nick'"
              autocomplete="off"
            />
          </label>
          <label class="grow">
            <span class="field-label">
              <span>SASL password{{ saslRequired ? '' : ' (optional)' }}</span>
              <button
                v-if="isEdit && props.network?.has_sasl_password"
                type="button"
                class="clear-link"
                :aria-label="saslPasswordClearLabel"
                @click="toggleClearSasl"
              >
                {{ clearSaslPassword ? 'keep' : 'clear' }}
              </button>
            </span>
            <input
              v-model="form.sasl_password"
              type="password"
              autocomplete="off"
              :disabled="clearSaslPassword"
              :placeholder="saslPasswordPlaceholder"
            />
          </label>
        </div>
        <label v-if="!isEdit">
          <span>Channels to join</span>
          <input v-model="form.default_channel" :placeholder="channelPlaceholder" />
          <small>Comma-separated, e.g. #lurker, #libera</small>
        </label>
        <button type="button" class="advanced-toggle" @click="showAdvanced = !showAdvanced">
          {{ showAdvanced ? '− Advanced options' : '+ Advanced options' }}
        </button>
        <div v-if="showAdvanced" class="advanced">
          <label>
            <span class="field-label">
              <span>Server password (optional)</span>
              <button
                v-if="isEdit && props.network?.has_password"
                type="button"
                class="clear-link"
                :aria-label="serverPasswordClearLabel"
                @click="toggleClearServer"
              >
                {{ clearServerPassword ? 'keep' : 'clear' }}
              </button>
            </span>
            <input
              v-model="form.server_password"
              type="password"
              autocomplete="off"
              :disabled="clearServerPassword"
              :placeholder="serverPasswordPlaceholder"
            />
          </label>
          <hr class="divider" />
          <label>
            <span>Commands to run on connect</span>
            <textarea
              v-model="form.connect_commands"
              rows="4"
              autocomplete="off"
              spellcheck="false"
              :placeholder="connectCommandsPlaceholder"
            />
            <small
              >Raw IRC protocol lines (not /commands), one per line, sent to the server verbatim
              once connected — e.g. for identifying or opering up. A line like
              <code>WAIT 15</code> pauses that many seconds before the next one.</small
            >
          </label>
          <hr class="divider" />
          <div class="certfp">
            <span class="field-label">
              <span>Client certificate (CertFP)</span>
              <button
                v-if="cert"
                type="button"
                class="clear-link"
                :disabled="certBusy"
                @click="removeCertificate"
              >
                remove
              </button>
            </span>
            <p v-if="pendingCert" class="cert-pending">
              {{ pendingCert }}
              <button type="button" class="clear-link" @click="clearPendingCert">undo</button>
            </p>
            <p v-else-if="certUnusable" class="cert-bad">
              This certificate can’t be read, and the network won’t connect while it’s attached.
              Remove it, then generate a new one.
            </p>
            <template v-else-if="certInfo">
              <!-- No fingerprints: a bare `CERT ADD` from the certificate's own
                   connection suits nearly every network. `/network cert <network>`
                   prints them for the rest (ergo requires the argument). -->
              <p class="cert-actions">
                <button type="button" class="btn-secondary" @click="downloadCertificate">
                  <DownloadIcon />
                  Download
                </button>
              </p>
              <small>Expires {{ certExpiry }}</small>
            </template>
            <template v-else>
              <p class="cert-actions">
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="certBusy || !form.tls"
                  @click="generateCertificate"
                >
                  {{ certBusy ? 'Working…' : 'Generate' }}
                </button>
                <button
                  type="button"
                  class="btn-secondary"
                  :disabled="certBusy || !form.tls"
                  @click="certFile?.click()"
                >
                  Import
                </button>
                <span v-if="!form.tls" class="cert-note">TLS only.</span>
                <!-- `multiple`: irssi documents, and ergo's openssl instructions
                     produce, a key in a separate file. -->
                <input
                  ref="certFile"
                  type="file"
                  accept=".pem,.crt,.cer,.key,.txt,application/x-pem-file,text/plain"
                  multiple
                  hidden
                  @change="onCertFiles"
                />
              </p>
            </template>
            <p v-if="certError" class="error">{{ certError }}</p>
          </div>
          <hr class="divider" />
          <div class="proxy">
            <label class="check">
              <input v-model="form.proxy_enabled" type="checkbox" />
              <span>Connect through a proxy</span>
            </label>
            <template v-if="form.proxy_enabled">
              <label>
                <span>Proxy type</span>
                <select v-model="form.proxy_type">
                  <option value="socks5">SOCKS5</option>
                  <option value="http">HTTP CONNECT</option>
                </select>
              </label>
              <label>
                <span>Proxy address</span>
                <span class="proxy-address">
                  <input
                    v-model.trim="form.proxy_host"
                    placeholder="127.0.0.1"
                    autocomplete="off"
                    spellcheck="false"
                  />
                  <span aria-hidden="true">:</span>
                  <input
                    v-model.number="form.proxy_port"
                    type="number"
                    min="1"
                    max="65535"
                    :placeholder="proxyPortPlaceholder"
                    aria-label="Proxy port"
                  />
                </span>
                <small>
                  For Tor, that's <code>127.0.0.1</code> port <code>9050</code>. The server name is
                  resolved by the proxy, not here — which is what makes
                  <code>.onion</code> addresses work. File transfers (DCC) are turned off while a
                  proxy is set, because they would connect directly and give away your address.
                </small>
              </label>
              <label>
                <span>Proxy username (optional)</span>
                <input v-model.trim="form.proxy_username" autocomplete="off" />
              </label>
              <label>
                <span class="field-label">
                  <span>Proxy password (optional)</span>
                  <button
                    v-if="proxyHasPassword"
                    type="button"
                    class="clear-link"
                    @click="toggleClearProxyPassword"
                  >
                    {{ clearProxyPassword ? 'keep' : 'clear' }}
                  </button>
                </span>
                <input
                  v-model="form.proxy_password"
                  type="password"
                  autocomplete="off"
                  :disabled="clearProxyPassword"
                  :placeholder="proxyHasPassword ? 'leave blank to keep saved password' : ''"
                />
              </label>
            </template>
          </div>
          <hr class="divider" />
          <label class="check">
            <input v-model="form.autoconnect" type="checkbox" />
            <span>Reconnect automatically</span>
          </label>
          <label class="check">
            <input v-model="form.trusted_certificates" type="checkbox" />
            <span>Only allow trusted certificates</span>
          </label>
          <label class="check">
            <input v-model="form.flood_protection" type="checkbox" />
            <span>Flood protection</span>
          </label>
          <small v-if="!form.flood_protection"
            >Lines go out as fast as you send them. Only for a network that exempts you, or a
            bouncer that paces upstream itself; elsewhere the server disconnects you for
            flooding.</small
          >
        </div>
        <p v-if="error" class="error">{{ error }}</p>
      </div>
      <footer class="modal-footer">
        <button
          v-if="isEdit"
          type="button"
          class="btn-secondary danger"
          :disabled="loading"
          @click="remove"
        >
          Delete
        </button>
        <button
          v-if="isEdit"
          type="button"
          class="btn-secondary"
          :disabled="loading"
          @click="reconnect"
        >
          Reconnect
        </button>
        <span class="spacer"></span>
        <button type="button" class="btn-secondary" @click="$emit('close')">Cancel</button>
        <button type="submit" class="btn-primary" :disabled="loading">
          {{ loading ? 'Saving…' : isEdit ? 'Save' : 'Save & connect' }}
        </button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { reactive, ref, computed, watch } from 'vue';
import AppModal from './AppModal.vue';
import NetworkPicker from './NetworkPicker.vue';
import { useNetworksStore, type ClientCertInfo, type Network } from '../stores/networks.js';
import { userDate } from '../utils/userClock.js';
import { useConfigStore } from '../stores/config.js';
import { partsFromPem } from '../../../shared/clientCertPem.js';
import {
  FALLBACK_CHANNEL,
  LURKER_CHANNEL,
  suggestedChannels,
  type NetworkPreset,
} from '../utils/builtinNetworks.js';
import { DownloadIcon } from '@lucide/vue';

const props = withDefaults(
  defineProps<{
    network?: Network | null;
  }>(),
  {
    network: null,
  },
);
const emit = defineEmits<{ close: [] }>();
const networks = useNetworksStore();
const config = useConfigStore();

const isEdit = computed(() => !!props.network);

// Loose record for API fields the typed Network interface does not declare.
const netRaw = props.network as Record<string, unknown> | null;
// The proxy password arrives as a boolean, never the password itself.
const proxyRaw = (netRaw?.proxy ?? null) as Record<string, unknown> | null;

const form = reactive({
  name: props.network?.name ?? '',
  host: props.network?.host ?? '',
  port: props.network?.port ?? 6697,
  tls: props.network ? !!props.network.tls : true,
  trusted_certificates: netRaw ? netRaw.trusted_certificates !== false : true,
  nick: props.network?.nick ?? '',
  realname: (netRaw?.realname as string | undefined) ?? '',
  server_password: '',
  sasl_account: (netRaw?.sasl_account as string | undefined) ?? '',
  sasl_password: '',
  default_channel: LURKER_CHANNEL,
  autoconnect: netRaw ? !!netRaw.autoconnect : true,
  // Off only where the server exempts the user (#1193).
  flood_protection: netRaw ? netRaw.flood_protection !== false : true,
  connect_commands: (netRaw?.connect_commands as string | undefined) ?? '',
  // Add flow only: carried on the create request so the server mints the
  // certificate before the first dial, the connection it is registered from.
  generate_client_cert: false,
  // An imported pair, carried on the create request the same way.
  client_cert: '',
  client_key: '',
  // Parts, not a URL (#303): the server never returns the password, so a URL
  // would need it retyped on any edit. Details can stay saved while disabled.
  proxy_enabled: !!proxyRaw?.enabled,
  proxy_type: (proxyRaw?.type as string | undefined) ?? 'socks5',
  proxy_host: (proxyRaw?.host as string | undefined) ?? '',
  proxy_port: (proxyRaw?.port as number | undefined) ?? 1080,
  // `proxy_port` is `number | ''` in practice: `v-model.number` on an emptied
  // input yields ''. Coerced in proxyPortValue.
  proxy_username: (proxyRaw?.username as string | undefined) ?? '',
  proxy_password: '',
});

const showAdvanced = ref(
  !!props.network &&
    (!!netRaw?.has_password ||
      !!netRaw?.connect_commands ||
      netRaw?.autoconnect === false ||
      !!netRaw?.client_cert ||
      !!proxyRaw ||
      netRaw?.trusted_certificates === false ||
      netRaw?.flood_protection === false),
);

// The server never sends the password, so an empty field means unchanged and
// this flag is the only way to remove one.
const clearProxyPassword = ref(false);
const proxyHasPassword = computed(() => !!proxyRaw?.has_password);
function toggleClearProxyPassword(): void {
  clearProxyPassword.value = !clearProxyPassword.value;
  if (clearProxyPassword.value) form.proxy_password = '';
}
const proxyPortPlaceholder = computed(() => (form.proxy_type === 'http' ? '3128' : '1080'));

// The default port follows the type; a port the user chose is left alone.
watch(
  () => form.proxy_type,
  (next, prev) => {
    const wasDefault = form.proxy_port === (prev === 'http' ? 3128 : 1080);
    if (wasDefault) form.proxy_port = next === 'http' ? 3128 : 1080;
  },
);

/** An emptied number input gives '', which must not reach the INTEGER column. */
function proxyPortValue(): number {
  const n = Number(form.proxy_port);
  return Number.isInteger(n) && n > 0 ? n : form.proxy_type === 'http' ? 3128 : 1080;
}

/** Only the proxy columns this save changes: a rename carries no proxy payload. */
function proxyPatch(): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  const before = proxyRaw;
  if (form.proxy_enabled !== !!before?.enabled) next.proxy_enabled = form.proxy_enabled;
  if (form.proxy_type !== ((before?.type as string | undefined) ?? 'socks5')) {
    next.proxy_type = form.proxy_type;
  }
  if (form.proxy_host !== ((before?.host as string | undefined) ?? '')) {
    next.proxy_host = form.proxy_host;
  }
  // Only when the network has a proxy or one is being set up; otherwise the
  // default compares against `undefined` and is sent on every save.
  if ((before || form.proxy_enabled) && proxyPortValue() !== (before?.port as number | undefined)) {
    next.proxy_port = proxyPortValue();
  }
  if (form.proxy_username !== ((before?.username as string | undefined) ?? '')) {
    next.proxy_username = form.proxy_username;
  }
  if (form.proxy_password) next.proxy_password = form.proxy_password;
  else if (clearProxyPassword.value) next.proxy_password = '';
  return next;
}

// CertFP (#459): on an existing network these actions write straight to the server
// instead of waiting for Save, since the fingerprint to register exists only once
// the pair is stored. In the add flow they ride on the create request.
const cert = ref<ClientCertInfo | null>((netRaw?.client_cert as ClientCertInfo | null) ?? null);
const certBusy = ref(false);
const certError = ref('');
const certFile = ref<HTMLInputElement | null>(null);

const certUnusable = computed(() => !!cert.value && 'unusable' in cert.value);
// The readable variant, or null; a template `v-if` cannot narrow the union.
const certInfo = computed(() => (cert.value && !('unusable' in cert.value) ? cert.value : null));
const certExpiry = computed(() => (certInfo.value ? userDate(certInfo.value.validTo) : ''));

async function runCertAction(action: () => Promise<void>): Promise<void> {
  certBusy.value = true;
  certError.value = '';
  try {
    await action();
  } catch (err: any) {
    certError.value = err?.data?.error || err?.message || 'that did not work';
  } finally {
    certBusy.value = false;
  }
}

function generateCertificate(): Promise<void> {
  if (!isEdit.value) {
    form.generate_client_cert = true;
    form.client_cert = '';
    form.client_key = '';
    return Promise.resolve();
  }
  return runCertAction(async () => {
    cert.value = await networks.attachCertificate(props.network!.id, { mode: 'generate' });
  });
}

// Split here only to name a missing half immediately; the server validates
// the pair again.
async function onCertFiles(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = ''; // so picking the same file again still fires
  if (!files.length) return;
  certError.value = '';
  const text = (await Promise.all(files.map((f) => f.text()))).join('\n');
  const parts = partsFromPem(text);
  if (!parts.cert && !parts.key) {
    certError.value = "that file doesn't hold a certificate or a private key";
    return;
  }
  if (!parts.cert || !parts.key) {
    certError.value = parts.cert
      ? 'that file has no private key in it — pick the .pem holding both, or both files at once'
      : 'that file has no certificate in it — pick the .pem holding both, or both files at once';
    return;
  }
  await importCertificate(parts.cert, parts.key);
}

function importCertificate(certPem: string, keyPem: string): Promise<void> {
  if (!isEdit.value) {
    form.client_cert = certPem;
    form.client_key = keyPem;
    form.generate_client_cert = false;
    return Promise.resolve();
  }
  return runCertAction(async () => {
    cert.value = await networks.attachCertificate(props.network!.id, {
      mode: 'import',
      cert: certPem,
      key: keyPem,
    });
  });
}

const pendingCert = computed(() => {
  if (isEdit.value) return '';
  if (form.generate_client_cert) return 'A certificate will be created with this network.';
  if (form.client_cert) return 'Your certificate will be attached to this network.';
  return '';
});

function clearPendingCert(): void {
  form.generate_client_cert = false;
  form.client_cert = '';
  form.client_key = '';
  certError.value = '';
}

function removeCertificate(): Promise<void> {
  return runCertAction(async () => {
    await networks.removeCertificate(props.network!.id);
    cert.value = null;
  });
}

// The server names the file in Content-Disposition; the anchor starts the
// download without navigating away from the form.
function downloadCertificate(): void {
  const link = document.createElement('a');
  link.href = `/api/networks/${props.network!.id}/certificate/export`;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

const step = ref<'pick' | 'form'>(isEdit.value ? 'form' : 'pick');
const picked = ref<NetworkPreset | null>(null);

function onPick(net: NetworkPreset): void {
  form.name = net.name;
  form.host = net.host;
  form.port = net.port;
  form.tls = net.tls;
  // Suggested channels, else #chat, so the user lands in a channel rather than
  // an empty server buffer. The server splits this on commas.
  const suggested = suggestedChannels(net);
  form.default_channel = suggested.length ? suggested.join(', ') : FALLBACK_CHANNEL;
  picked.value = net;
  step.value = 'form';
}
function onManual(): void {
  // Resets only the fields onPick prefills; typed nick/realname/credentials stay.
  picked.value = null;
  form.name = '';
  form.host = '';
  form.port = 6697;
  form.tls = true;
  form.default_channel = LURKER_CHANNEL;
  step.value = 'form';
}

// Hosted cells connect from datacenter IPs, where some networks (e.g. Libera)
// refuse unauthenticated connections, so a built-in's hint is node-only. An
// admin-defined preset (#298) states its own requirement on every edition.
const showSaslHint = computed(() => {
  if (step.value !== 'form') return false;
  const net = picked.value;
  if (!net?.saslLikelyRequired) return false;
  return net.isInstance === true || config.isNode;
});

const saslRequired = computed(() => showSaslHint.value);

// Raw wire lines plus the WAIT pseudo-command, not slash commands (#540).
const connectCommandsPlaceholder = [
  'PRIVMSG NickServ :IDENTIFY hunter2',
  'WAIT 5',
  'OPER admin hunter2',
].join('\n');

const channelPlaceholder = computed(() => {
  if (!picked.value) return LURKER_CHANNEL;
  const suggested = suggestedChannels(picked.value);
  return suggested.length ? suggested.join(', ') : FALLBACK_CHANNEL;
});

// The API never returns the secrets, so a blank field means "keep the saved
// value". These flags make submit() send '' to clear one instead (#363).
const clearServerPassword = ref(false);
const clearSaslPassword = ref(false);

function toggleClearServer(): void {
  clearServerPassword.value = !clearServerPassword.value;
  // A previously typed value would win the truthiness check in submit() and
  // override the clear.
  if (clearServerPassword.value) form.server_password = '';
}
function toggleClearSasl(): void {
  clearSaslPassword.value = !clearSaslPassword.value;
  if (clearSaslPassword.value) form.sasl_password = '';
}

const serverPasswordPlaceholder = computed(() =>
  clearServerPassword.value
    ? '(will be cleared)'
    : isEdit.value && props.network?.has_password
      ? '(saved — type to replace)'
      : '',
);
const saslPasswordPlaceholder = computed(() =>
  clearSaslPassword.value
    ? '(will be cleared)'
    : isEdit.value && props.network?.has_sasl_password
      ? '(saved — type to replace)'
      : '',
);

// Accessible names say which field the toggle acts on; the leading verb matches
// the visible label (WCAG 2.5.3) (#420). The name carries the state; an
// aria-pressed would fight the changing label.
const serverPasswordClearLabel = computed(() =>
  clearServerPassword.value ? 'keep saved server password' : 'clear saved server password',
);
const saslPasswordClearLabel = computed(() =>
  clearSaslPassword.value ? 'keep saved SASL password' : 'clear saved SASL password',
);

const loading = ref(false);
const error = ref<string | null>(null);

async function submit(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    if (isEdit.value && props.network) {
      const patch: Record<string, unknown> = {
        name: form.name,
        host: form.host,
        port: form.port,
        tls: form.tls,
        trusted_certificates: form.trusted_certificates,
        nick: form.nick,
        realname: form.realname,
        sasl_account: form.sasl_account,
        autoconnect: form.autoconnect,
        flood_protection: form.flood_protection,
        connect_commands: form.connect_commands,
      };
      if (form.server_password) patch.server_password = form.server_password;
      else if (clearServerPassword.value) patch.server_password = '';
      if (form.sasl_password) patch.sasl_password = form.sasl_password;
      else if (clearSaslPassword.value) patch.sasl_password = '';
      Object.assign(patch, proxyPatch());
      // Saving never cycles the live connection; connection edits apply on the
      // next connect.
      await networks.update(props.network.id, patch);
    } else {
      // Proxy columns are omitted unless a proxy is configured, so a locked-down
      // instance has no proxy payload to refuse.
      const {
        proxy_enabled,
        proxy_type,
        proxy_host,
        proxy_port,
        proxy_username,
        proxy_password,
        ...rest
      } = form;
      await networks.create({
        ...rest,
        ...(proxy_enabled
          ? {
              proxy_enabled,
              proxy_type,
              proxy_host,
              proxy_port: proxyPortValue(),
              proxy_username,
              proxy_password,
            }
          : {}),
      });
    }
    emit('close');
  } catch (err: unknown) {
    error.value = (err instanceof Error ? err.message : null) || 'failed to save network';
  } finally {
    loading.value = false;
  }
}

async function reconnect(): Promise<void> {
  if (!props.network) return;
  loading.value = true;
  error.value = null;
  try {
    await networks.reconnect(props.network.id);
    emit('close');
  } catch (err: unknown) {
    error.value = (err instanceof Error ? err.message : null) || 'failed to reconnect';
    loading.value = false;
  }
}

async function remove(): Promise<void> {
  if (!props.network) return;
  if (!confirm(`Delete network "${props.network.name}"? This disconnects and removes its history.`))
    return;
  loading.value = true;
  error.value = null;
  try {
    await networks.remove(props.network.id);
    emit('close');
  } catch (err: unknown) {
    error.value = (err instanceof Error ? err.message : null) || 'failed to delete network';
    loading.value = false;
  }
}
</script>

<style scoped>
.net-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* Negative margin puts the scrollbar against the card border; bottom padding
     keeps the last field off the footer divider. */
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x) var(--space-7);
}
/* .certfp labels a group of buttons, so it is a <div>, not a <label>. */
label,
.certfp {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  color: var(--fg-muted);
}
label span,
.certfp > .field-label > span {
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
/* Keeps inputs sized to their label rather than their intrinsic (size=20)
   width, so flex columns cannot widen the card. */
label input,
label textarea {
  color: var(--fg);
  width: 100%;
  box-sizing: border-box;
}
label textarea {
  font-family: inherit;
  resize: vertical;
  min-height: 80px;
}
label small {
  color: var(--fg-muted);
  margin-top: var(--space-1);
  text-transform: none;
  letter-spacing: normal;
}
.field-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-3);
}
.clear-link {
  background: transparent;
  border: 0;
  padding: 0;
  color: var(--accent);
  cursor: pointer;
  text-transform: lowercase;
  letter-spacing: normal;
}
.clear-link:hover {
  text-decoration: underline;
}
.advanced-toggle,
.back-link {
  align-self: flex-start;
  background: transparent;
  border: 0;
  padding: var(--space-2) 0;
  color: var(--accent);
  cursor: pointer;
  text-transform: lowercase;
}
.advanced-toggle:hover,
.back-link:hover {
  text-decoration: underline;
}
.sasl-hint {
  margin: 0;
  color: var(--fg-muted);
  border-left: 2px solid var(--accent);
  padding-left: var(--space-3);
}
.sasl-hint strong {
  color: var(--fg);
}
.advanced {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}
.row {
  display: flex;
  gap: var(--space-4);
  align-items: end;
}
/* min-width: 0 lets side-by-side inputs (the SASL row) shrink instead of
   overflowing the card. */
.grow {
  flex: 1;
  min-width: 0;
}
.port {
  width: 80px;
}
.tls {
  width: 48px;
  align-items: center;
}
.tls input {
  width: auto;
  transform: scale(1.1);
}
.check {
  flex-direction: row;
  align-items: center;
  gap: var(--space-4);
}
.check input {
  width: auto;
}
.check span {
  text-transform: none;
  letter-spacing: normal;
  color: var(--fg);
  font-size: inherit;
}
.error {
  color: var(--bad);
  margin: 0;
}
.divider {
  height: 1px;
  width: 100%;
  border: 0;
  margin: 0;
  background: var(--border);
}

.cert-actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin: 0;
  flex-wrap: wrap;
}
.cert-bad {
  margin: 0;
  color: var(--bad);
}
.cert-pending {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  margin: 0;
}
.cert-note {
  color: var(--fg-muted);
}

.proxy {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}
.proxy-address {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}
.proxy-address input:first-of-type {
  flex: 1 1 auto;
  min-width: 0;
}
.proxy-address input[type='number'] {
  flex: 0 0 6.5rem;
}
</style>
