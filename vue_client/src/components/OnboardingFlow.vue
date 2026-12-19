<!--
  Copyright (c) 2026 Brad Root
  SPDX-License-Identifier: MPL-2.0
-->

<!--
  First-run flow (#300). First how chat should look (LayoutPicker: the one
  setting with no default that suits everyone, so a new account is asked), then
  two steps, not three, to get connected: NetworkPicker (reused verbatim
  from the add-network flow), then one screen that takes a nick and the channels
  to land in. Identity and channels share a screen because they share a submit —
  channels are passed to POST /api/networks as `default_channel`, which the
  server splits and turns into autojoin rows. One create call, no partial state,
  and the connect that follows lands the user directly in a populated channel.

  Deliberately NOT reusing NetworkForm: that component is a modal shell in its
  own right (it can't nest inside this one), and it carries an edit mode, a
  delete button, a reconnect button and an advanced-options section that have no
  business in a first run. The reuse that matters happens a layer down — both
  submit through the same networks.create() action.

  Or neither step: someone with a .lurk, from another Lurker or converted from
  another client, imports it here and lands in the account it makes.
-->

<template>
  <AppModal
    word="welcome"
    size="lg"
    :fill-height="step === 'pick'"
    close-title="Close for now"
    @close="close"
  >
    <template #actions>
      <button type="button" class="link skip" :disabled="importing" @click="skip">
        Skip setup
      </button>
    </template>
    <template #title>
      <h2 v-if="step === 'look'">welcome to lurker</h2>
      <h2 v-else-if="step === 'start'">getting started</h2>
      <h2 v-else-if="step === 'pick'">pick a network</h2>
      <h2 v-else-if="step === 'import'">import from another client</h2>
      <h2 v-else>{{ picked ? `connect to ${picked.name}` : 'connect to a network' }}</h2>
    </template>
    <template #subtitle>
      <span v-if="step === 'look'">
        How should chat look? You can change it any time in Settings.
      </span>
      <span v-else-if="step === 'start'">
        Start fresh, or bring your old client's history with you.
      </span>
      <span v-else-if="step === 'pick'">
        IRC is a collection of independent networks. Pick one to get started — you can add more
        whenever you like.
      </span>
      <span v-else-if="step === 'import'">
        Bring your networks, channels and history with you.
      </span>
      <span v-else>Choose a nick and where to land.</span>
      <button v-if="step === 'pick'" type="button" class="sub-link" @click="step = 'start'">
        ← back
      </button>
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

    <div v-else-if="step === 'start'" class="setup">
      <div class="starts">
        <button type="button" class="start" data-start="connect" @click="step = 'pick'">
          <span class="start-name">Connect to a network</span>
          <span>Pick an IRC network and a nick. You can add more networks later.</span>
        </button>
        <button type="button" class="start" data-start="import" @click="openImport">
          <span class="start-name">Import from another client</span>
          <span>
            Bring your networks, channels and history from soju, The Lounge or another Lurker.
          </span>
        </button>
      </div>
    </div>

    <NetworkPicker v-else-if="step === 'pick'" auto-pick-sole @select="onPick" @manual="onManual" />

    <div v-else-if="step === 'import'" class="setup">
      <button type="button" class="back-link" :disabled="importing" @click="step = 'start'">
        ← back
      </button>
      <ol class="import-steps">
        <li>
          <strong>Make the file</strong>
          <span>
            Run <a :href="CONVERTER_URL" target="_blank" rel="noopener">lurker-import</a> on the
            machine your old client runs on. It reads soju and The Lounge.
          </span>
          <span class="aside">
            From another Lurker, export under Settings &gt; data there instead.
          </span>
        </li>
        <li>
          <strong>Choose it here</strong>
          <ArchiveImport v-model:importing="importing" :limits="importLimits" />
        </li>
      </ol>
      <p class="aside">
        Networks from lurker-import stay disconnected until you connect them, so your old client can
        stay online until you are ready.
      </p>
    </div>

    <form v-else class="modal-form" @submit.prevent="submit">
      <div class="setup">
        <!-- When the picker chose for them there is no different network. -->
        <button type="button" class="back-link" :disabled="loading" @click="back">
          {{ solePick ? '← back' : '← pick a different network' }}
        </button>

        <!-- Manual entry has no preset behind it, so the connection details the
             picker would have supplied have to be asked for. -->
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

        <!-- Same condition (and same warning) as NetworkForm: a hosted cell
             connects from a datacenter IP, which some networks refuse without
             SASL. Self-hosted users don't hit this, so they aren't asked. -->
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

        <!-- One text field, as the add-network form has, filled in with the
             channels we can vouch for. They were toggle pills above a second
             field for "any others". -->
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
import ArchiveImport, { type ImportLimits } from './ArchiveImport.vue';
import LayoutPicker from './LayoutPicker.vue';
import NetworkPicker from './NetworkPicker.vue';
import { api } from '../api.js';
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

// The look is asked once per account: the flow is offered again after an Esc,
// and to an old account with no networks, and neither is asked twice.
const lookAnswered = (): boolean =>
  onboarding.lookAnswered.value || settings.effective(LOOK_ANSWERED_SETTING) === true;
const step = ref<'look' | 'start' | 'pick' | 'setup' | 'import'>(lookAnswered() ? 'start' : 'look');
// Answered in another tab or on another device while this one still shows the
// question: move on, and leave that answer as it is.
watch(
  () => settings.effective(LOOK_ANSWERED_SETTING) === true,
  (answered) => {
    if (answered && step.value === 'look') step.value = 'start';
  },
);

// An account that has said nothing about its look: neither key is stored. One
// that has (an account from before this question, with the flow offered to it
// because it has no networks) starts on what it has, and its avatars stay as
// they are whatever it picks.
const freshLook = (): boolean =>
  !Object.hasOwn(settings.values, LAYOUT_KEY) && !Object.hasOwn(settings.values, AVATARS_KEY);

// The look step. Nothing is written until Continue: the cards are a choice
// being made, and Esc out of the flow should leave the account as it was.
// What the user clicked holds only while this screen still offers it — a
// phone has no Traditional — and otherwise the screen's own starting look.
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
    step.value = 'start';
    return;
  }
  savingLook.value = true;
  try {
    await settings.patchMany({
      ...layoutChoiceWrites(look.value, { isMobile: isMobile.value, firstRun: freshLook() }),
      [LOOK_ANSWERED_SETTING]: true,
    });
  } catch {
    // A look that did not save is not a reason to hold up getting connected:
    // the account keeps the defaults and Settings has the same picker.
  }
  savingLook.value = false;
  onboarding.lookAnswered.value = true;
  step.value = 'start';
}
// The picker picked the one network on offer; nothing to go back to.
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

// The field starts with only the channels we can actually vouch for: #lurker
// where there's an active one, plus the network's own documented channel
// (#308). We never fill in a guess — a brand-new user has no way to tell a real
// channel from one we invented, and joining it would silently create an empty
// room. Where we know nothing, #chat is offered as a placeholder only.
const channels = ref('');

// The builtin catalogue's saslLikelyRequired flag is specifically about
// datacenter IPs — some networks refuse unauthenticated connections from one —
// so for a builtin it only applies on a hosted cell. An admin who ticks the flag
// on their OWN instance preset is stating a fact about their network, and that
// holds on every edition.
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
  // Everything we can vouch for starts filled in — the point of the flow is that
  // the happy path is one click. Channel choices are per-network, so the field
  // resets on a re-pick, hand-typed channels included: a "#vim" meant for Libera
  // must not follow the user to Rizon and get silently joined there.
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

// Importing. `importing` holds the flow open: the answer, or the reload, is
// still to come.
const CONVERTER_URL = 'https://github.com/amiantos/lurker-import';
const importing = ref(false);
const importLimits = ref<ImportLimits | null>(null);

async function openImport(): Promise<void> {
  step.value = 'import';
  try {
    importLimits.value = await api('/api/exports/preview');
  } catch {
    // ArchiveImport asks again before it sends anything.
  }
}

function close(): void {
  if (!importing.value) onboarding.dismiss();
}

function back(): void {
  error.value = null;
  // The picker would only choose the same network again.
  step.value = solePick.value ? 'start' : 'pick';
}

async function submit(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    // The server splits this on commas and whitespace, de-duplicates, and writes
    // one autojoin row per channel; create() then connects, so the user lands in
    // these channels rather than an empty server buffer.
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

// "Skip setup" is the deliberate, permanent bail-out #300 asks for — it never
// comes back, on any device. Distinct from the × / Esc, which only close it for
// this session (see onboarding.dismiss): a power user choosing to hand-configure
// has made a decision, while someone hitting Esc has not. From here the + button
// in the sidebar is the ordinary path, and the empty state points at it.
//
// Skipped before the look was answered, a new account still gets what the
// question would have defaulted to that the registry does not: avatars on.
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
  /* Breakout so the scrollbar rides the card border, matching NetworkForm. */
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
/* Sits beside the modal's × in the header actions. Reads as the deliberate
   "I don't want this" next to the ×'s "not now". */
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
.sub-link {
  display: block;
  background: transparent;
  border: 0;
  padding: var(--space-2) 0 0;
  color: var(--accent);
  cursor: pointer;
}
.sub-link:hover {
  text-decoration: underline;
}
/* Two ways in, side by side where both fit. Drawn as LayoutPicker's cards. */
.starts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 28ch), 1fr));
  gap: var(--space-6);
}
.start {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-6);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  color: var(--fg-muted);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.start:hover {
  border-color: var(--accent);
}
.start-name {
  color: var(--fg);
  font-weight: 600;
}
.import-steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  margin: 0;
  padding-left: 3ch;
}
.import-steps li > * {
  display: block;
}
.import-steps li > * + * {
  margin-top: var(--space-3);
}
.aside {
  margin: 0;
  color: var(--fg-muted);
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
