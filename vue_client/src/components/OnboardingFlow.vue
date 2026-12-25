<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  First-run flow (#300): pick a look, pick a network, then nick and channels in
  one submit. NetworkForm is not reused: it is its own modal shell and cannot nest.
-->

<template>
  <AppModal
    word="welcome"
    size="lg"
    :fill-height="step === 'pick'"
    close-title="Close for now"
    @close="onboarding.dismiss"
  >
    <template #actions>
      <button type="button" class="link skip" @click="skip">Skip setup</button>
    </template>
    <template #title>
      <h2 v-if="step === 'look'">welcome to lurker</h2>
      <h2 v-else-if="step === 'pick'">pick a network</h2>
      <h2 v-else>{{ picked ? `connect to ${picked.name}` : 'connect to a network' }}</h2>
    </template>
    <template #subtitle>
      <span v-if="step === 'look'">
        How should chat look? You can change it any time in Settings.
      </span>
      <span v-else-if="step === 'pick'">
        IRC is a collection of independent networks. Pick one to get started — you can add more
        whenever you like.
      </span>
      <span v-else>Choose a nick and where to land.</span>
    </template>

    <div v-if="step === 'look'" class="modal-form">
      <div class="setup">
        <LayoutPicker v-model="look" :disabled="savingLook" />
      </div>
      <footer class="modal-footer">
        <span class="spacer"></span>
        <button type="button" class="btn-primary" :disabled="savingLook" @click="confirmLook">
          Continue
        </button>
      </footer>
    </div>

    <NetworkPicker v-else-if="step === 'pick'" auto-pick-sole @select="onPick" @manual="onManual" />

    <form v-else class="modal-form" @submit.prevent="submit">
      <div class="setup">
        <button v-if="!solePick" type="button" class="back-link" @click="back">
          ← pick a different network
        </button>

        <template v-if="!picked">
          <label>
            <span>Network name</span>
            <input v-model="form.name" placeholder="My network" required />
          </label>
          <div class="row">
            <label class="grow">
              <span>Host</span>
              <input v-model="form.host" placeholder="irc.example.org" required />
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
        </template>

        <label>
          <span>Nick</span>
          <input v-model="form.nick" placeholder="your nickname" required autocomplete="off" />
          <small>This is the name people on IRC will see. You can change it later.</small>
        </label>

        <template v-if="saslRequired">
          <p v-if="picked?.isInstance" class="sasl-hint">
            <strong>{{ picked.name }}</strong> requires an account, so these are
            <strong>not optional</strong> — register your nick with the network first, then enter it
            here.
          </p>
          <p v-else class="sasl-hint">
            <strong>{{ picked?.name }}</strong> blocks unauthenticated connections from hosted
            servers, so these are <strong>not optional</strong> — register your nick with the
            network first, then enter it here.
          </p>
          <div class="row">
            <label class="grow">
              <span>SASL account</span>
              <input
                v-model="form.sasl_account"
                :placeholder="form.nick || 'defaults to nick'"
                autocomplete="off"
              />
            </label>
            <label class="grow">
              <span>SASL password</span>
              <input v-model="form.sasl_password" type="password" autocomplete="off" />
            </label>
          </div>
        </template>

        <label>
          <span>Channels to join</span>
          <input
            v-model="channels"
            :placeholder="FALLBACK_CHANNEL"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          />
          <small>
            Comma-separated. Leave blank to land in the server buffer and browse with /list.
          </small>
        </label>

        <p v-if="error" class="error">{{ error }}</p>
      </div>

      <footer class="modal-footer">
        <span class="spacer"></span>
        <button type="submit" class="btn-primary" :disabled="loading">
          {{ loading ? 'Connecting…' : 'Connect' }}
        </button>
      </footer>
    </form>
  </AppModal>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import AppModal from './AppModal.vue';
import LayoutPicker from './LayoutPicker.vue';
import NetworkPicker from './NetworkPicker.vue';
import { useNetworksStore } from '../stores/networks.js';
import { useConfigStore } from '../stores/config.js';
import { useAuthStore } from '../stores/auth.js';
import { LOOK_ANSWERED_SETTING, useOnboarding } from '../composables/useOnboarding.js';
import { useSettingsStore } from '../stores/settings.js';
import { useViewport } from '../composables/useViewport.js';
import {
  AVATARS_KEY,
  LAYOUT_KEY,
  currentLayoutChoice,
  firstRunLayoutChoice,
  layoutChoices,
  layoutChoiceWrites,
  skippedLayoutWrites,
  type LayoutChoice,
} from '../lib/layoutChoice.js';
import { nickFromUsername } from '../utils/ircNick.js';
import {
  FALLBACK_CHANNEL,
  suggestedChannels,
  type NetworkPreset,
} from '../utils/builtinNetworks.js';

const networks = useNetworksStore();
const config = useConfigStore();
const auth = useAuthStore();
const onboarding = useOnboarding();
const settings = useSettingsStore();
const { isMobile } = useViewport();

// The look is asked once per account, though the flow itself can be offered again.
const lookAnswered = (): boolean =>
  onboarding.lookAnswered.value || settings.effective(LOOK_ANSWERED_SETTING) === true;
const step = ref<'look' | 'pick' | 'setup'>(lookAnswered() ? 'pick' : 'look');
// Answered in another tab or on another device: move on and keep that answer.
watch(
  () => settings.effective(LOOK_ANSWERED_SETTING) === true,
  (answered) => {
    if (answered && step.value === 'look') step.value = 'pick';
  },
);

// True when neither look key is stored. An account that has one starts on its
// current look and keeps its avatars setting.
const freshLook = (): boolean =>
  !Object.hasOwn(settings.values, LAYOUT_KEY) && !Object.hasOwn(settings.values, AVATARS_KEY);

// Nothing is written until Continue, so Esc leaves the account as it was.
// A click holds only while the viewport still offers it: a phone has no Traditional.
const clickedLook = ref<LayoutChoice | null>(null);
const look = computed<LayoutChoice>({
  get: () => {
    if (clickedLook.value && layoutChoices(isMobile.value).includes(clickedLook.value)) {
      return clickedLook.value;
    }
    return freshLook()
      ? firstRunLayoutChoice(isMobile.value)
      : currentLayoutChoice(
          settings.effective(LAYOUT_KEY),
          settings.effective(AVATARS_KEY),
          isMobile.value,
        );
  },
  set: (choice) => {
    clickedLook.value = choice;
  },
});
const savingLook = ref(false);

async function confirmLook(): Promise<void> {
  if (lookAnswered()) {
    step.value = 'pick';
    return;
  }
  savingLook.value = true;
  try {
    await settings.patchMany({
      ...layoutChoiceWrites(look.value, { isMobile: isMobile.value, firstRun: freshLook() }),
      [LOOK_ANSWERED_SETTING]: true,
    });
  } catch {
    // A failed save does not block connecting; Settings has the same picker.
  }
  savingLook.value = false;
  onboarding.lookAnswered.value = true;
  step.value = 'pick';
}
// The picker auto-picked the only network on offer.
const solePick = ref(false);
const picked = ref<NetworkPreset | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);

const form = reactive({
  name: '',
  host: '',
  port: 6697,
  tls: true,
  nick: nickFromUsername(auth.user?.username, { hosted: config.isNode }),
  sasl_account: '',
  sasl_password: '',
});

// Prefilled only with known channels (#308): joining a guessed one would
// create an empty room. The fallback channel is a placeholder only.
const channels = ref('');

// A builtin's saslLikelyRequired is about datacenter IPs, so it applies only
// on a hosted cell. On an admin's instance preset it applies on every edition.
const saslRequired = computed(() => {
  const net = picked.value;
  if (!net?.saslLikelyRequired) return false;
  return net.isInstance === true || config.isNode;
});

function onPick(net: NetworkPreset, auto = false): void {
  solePick.value = auto;
  picked.value = net;
  form.name = net.name;
  form.host = net.host;
  form.port = net.port;
  form.tls = net.tls;
  // Resets on a re-pick, hand-typed channels included: they belong to the
  // previous network.
  channels.value = suggestedChannels(net).join(', ');
  step.value = 'setup';
}

function onManual(): void {
  picked.value = null;
  form.name = '';
  form.host = '';
  form.port = 6697;
  form.tls = true;
  channels.value = '';
  step.value = 'setup';
}

function back(): void {
  error.value = null;
  step.value = 'pick';
}

async function submit(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    // The server splits default_channel on commas and whitespace into autojoin rows.
    await networks.create({
      name: form.name,
      host: form.host,
      port: form.port,
      tls: form.tls,
      nick: form.nick,
      sasl_account: form.sasl_account,
      sasl_password: form.sasl_password,
      default_channel: channels.value,
    });
    await onboarding.complete();
  } catch (err: unknown) {
    error.value = (err instanceof Error ? err.message : null) || 'failed to connect';
    loading.value = false;
  }
}

// Permanent on every device (#300), unlike × / Esc, which close it for this
// session only. A new account that skips the look question still gets avatars on,
// which the registry default does not give.
function skip(): void {
  const also = !lookAnswered() && freshLook() ? skippedLayoutWrites() : {};
  onboarding.lookAnswered.value = true;
  void onboarding.complete(also);
}
</script>

<style scoped>
.setup {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* Breakout so the scrollbar rides the card border. */
  margin: 0 calc(-1 * var(--card-pad-x));
  padding: 0 var(--card-pad-x) var(--space-7);
}
label {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  color: var(--fg-muted);
}
label span {
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
label input {
  color: var(--fg);
  width: 100%;
  box-sizing: border-box;
}
label small {
  color: var(--fg-muted);
  margin-top: var(--space-1);
  text-transform: none;
  letter-spacing: normal;
}
.row {
  display: flex;
  gap: var(--space-4);
  align-items: end;
}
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
.skip {
  color: var(--fg-muted);
  cursor: pointer;
  text-transform: lowercase;
}
.skip:hover {
  color: var(--fg);
  text-decoration: underline;
}
.back-link {
  align-self: flex-start;
  background: transparent;
  border: 0;
  padding: var(--space-2) 0;
  color: var(--accent);
  cursor: pointer;
  text-transform: lowercase;
}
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
.error {
  color: var(--bad);
  margin: 0;
}
</style>
