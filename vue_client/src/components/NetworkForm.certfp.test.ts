// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The CertFP block in the network form (#459).

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { useNetworksStore, type Network } from '../stores/networks.js';
import { useNetworkPresetsStore } from '../stores/networkPresets.js';
import NetworkForm from './NetworkForm.vue';

const CERT_PEM = '-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----';
const KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----';

async function pickFiles(form: ReturnType<typeof mount>, contents: string[]): Promise<void> {
  const input = form.find('input[type="file"]');
  const files = contents.map(
    (text, i) => new File([text], `part-${i}.pem`, { type: 'text/plain' }),
  );
  Object.defineProperty(input.element, 'files', { value: files, configurable: true });
  await input.trigger('change');
  // The handler reads the files asynchronously.
  await new Promise((r) => setTimeout(r, 0));
  await form.vm.$nextTick();
}

const DIGEST = {
  sha256: 'a'.repeat(64),
  sha1: 'b'.repeat(40),
  sha512: '9'.repeat(128),
  subject: 'CN=nick',
  validFrom: '2026-01-01T00:00:00.000Z',
  validTo: '2036-01-01T00:00:00.000Z',
};

let mounted: ReturnType<typeof mount>[] = [];

function network(extra: Record<string, unknown> = {}): Network {
  return {
    id: 7,
    name: 'Libera',
    host: 'irc.libera.chat',
    port: 6697,
    nick: 'nick',
    tls: true,
    autoconnect: true,
    trusted_certificates: true,
    ...extra,
  } as Network;
}

function open(extra: Record<string, unknown> = {}) {
  const form = mount(NetworkForm, { props: { network: network(extra) } });
  mounted.push(form);
  return form;
}

// The block is under Advanced, which is collapsed for a network with nothing
// advanced set and opens by itself once a certificate is attached.
async function openWithAdvanced(extra: Record<string, unknown> = {}) {
  const form = open(extra);
  const toggle = form.findAll('button').find((b) => b.text().includes('Advanced options'));
  if (toggle) await toggle.trigger('click');
  return form;
}

describe('NetworkForm — client certificate', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    // The add flow's picker fetches presets on mount; unstubbed, the request
    // outlives its test.
    vi.spyOn(useNetworkPresetsStore(), 'fetchAll').mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const wrapper of mounted) wrapper.unmount();
    mounted = [];
  });

  // With no network to write to yet, the certificate choice rides on the
  // create request.
  async function openAddForm() {
    const form = mount(NetworkForm, { props: { network: null } });
    mounted.push(form);
    // The add flow opens on the network picker; the form is the second step.
    await form
      .findAll('button')
      .find((b) => b.text().includes('Enter details manually'))!
      .trigger('click');
    const toggle = form.findAll('button').find((b) => b.text().includes('Advanced options'));
    if (toggle) await toggle.trigger('click');
    return form;
  }

  it('offers both generate and import while adding a network', async () => {
    const form = await openAddForm();
    const labels = form.findAll('button').map((b) => b.text());
    expect(form.text()).toContain('Client certificate');
    expect(labels).toContain('Generate');
    expect(labels).toContain('Import');
    expect(form.find('input[type="file"]').exists()).toBe(true);
    // None of the states that need a network to exist.
    expect(labels).not.toContain('Download');
  });

  it('queues a generated certificate onto the create request', async () => {
    const store = useNetworksStore();
    const create = vi.spyOn(store, 'create').mockResolvedValue({ id: 9 } as never);
    const form = await openAddForm();
    await form
      .findAll('button')
      .find((b) => b.text() === 'Generate')!
      .trigger('click');

    expect(form.text()).toContain('will be created with this network');
    await form.find('form').trigger('submit');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ generate_client_cert: true, client_cert: '' }),
    );
  });

  it('carries a picked pair onto the create request instead', async () => {
    const store = useNetworksStore();
    const create = vi.spyOn(store, 'create').mockResolvedValue({ id: 9 } as never);
    const form = await openAddForm();
    await pickFiles(form, [`${KEY_PEM}\n${CERT_PEM}`]);

    expect(form.text()).toContain('will be attached to this network');
    await form.find('form').trigger('submit');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        client_cert: CERT_PEM,
        client_key: KEY_PEM,
        generate_client_cert: false,
      }),
    );
  });

  it('lets a queued certificate be undone before saving', async () => {
    const form = await openAddForm();
    await form
      .findAll('button')
      .find((b) => b.text() === 'Generate')!
      .trigger('click');
    await form
      .findAll('button')
      .find((b) => b.text() === 'undo')!
      .trigger('click');
    expect(form.text()).not.toContain('will be created with this network');
    expect(form.findAll('button').map((b) => b.text())).toContain('Generate');
  });

  // An element inserted into the middle of a v-if / v-else-if / v-else chain
  // detaches the tail, and two states render at once.
  it('renders exactly one certificate state at a time', () => {
    const bad = open({ client_cert: { unusable: true } });
    expect(bad.text()).toMatch(/can’t be read/);
    expect(bad.findAll('button').map((b) => b.text())).not.toContain('Generate');

    const good = open({ client_cert: DIGEST });
    expect(good.text()).not.toMatch(/can’t be read/);
    expect(good.findAll('button').map((b) => b.text())).not.toContain('Generate');
  });

  it('offers to generate one when the network has none', async () => {
    const text = (await openWithAdvanced()).text();
    expect(text).toContain('Client certificate');
    expect(text).toContain('Generate');
    expect(text).toContain('Import');
  });

  // Fingerprints are absent by design: `CERT ADD` with no argument suits nearly
  // every network, and `/network cert <network>` serves the rest.
  it('offers the pair to download, and no fingerprints to paste', () => {
    const form = open({ client_cert: DIGEST });
    const labels = form.findAll('button').map((b) => b.text());
    expect(labels).toContain('Download');
    expect(labels).not.toContain('SHA-512');
    expect(form.text()).not.toContain(DIGEST.sha512);
    expect(form.text()).not.toContain(DIGEST.sha256);
    expect(form.text()).not.toContain(DIGEST.sha1);
    // Expiry stays: data about this certificate, not instructions.
    expect(form.text()).toMatch(/Expires \d/);
  });

  // The download anchor is transient: none is left in the document afterwards.
  it('downloads the pair without leaving the form', async () => {
    const form = open({ client_cert: DIGEST });
    const clicked: string[] = [];
    const realClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute('href') || '');
    };
    try {
      await form
        .findAll('button')
        .find((b) => b.text() === 'Download')!
        .trigger('click');
    } finally {
      HTMLAnchorElement.prototype.click = realClick;
    }
    expect(clicked).toEqual(['/api/networks/7/certificate/export']);
    expect(document.querySelectorAll('a[href*="certificate/export"]')).toHaveLength(0);
  });

  // A certificate hidden under a collapsed Advanced cannot be removed, and two
  // of its states block connecting.
  it('opens Advanced by itself when a certificate is attached', () => {
    expect(open({ client_cert: DIGEST }).text()).toContain('Client certificate');
  });

  // An unreadable certificate is reachable through archive import, which
  // writes the columns verbatim. The dial refuses while it is attached.
  it('says an unreadable certificate is blocking the connection, and offers remove', () => {
    const form = open({ client_cert: { unusable: true } });
    expect(form.text()).toMatch(/can’t be read/);
    expect(form.text()).toContain('remove');
    expect(form.text()).not.toContain('Generate');
  });

  it('writes through to the server rather than waiting for Save', async () => {
    const store = useNetworksStore();
    const minted = { ...DIGEST, sha256: 'c'.repeat(64) };
    const attach = vi.spyOn(store, 'attachCertificate').mockResolvedValue(minted);

    const form = await openWithAdvanced();
    const generate = form
      .findAll('button')
      .find((b) => b.text() === 'Generate' || b.text() === 'Working…')!;
    await generate.trigger('click');
    await new Promise((r) => setTimeout(r, 0));

    expect(attach).toHaveBeenCalledWith(7, { mode: 'generate' });
    // Attached state without a refetch.
    expect(form.findAll('button').map((b) => b.text())).toContain('Download');
  });

  // One .pem holding both halves is what the Download button and the weechat
  // and irssi CertFP guides produce.
  it('imports a picked .pem in one step', async () => {
    const store = useNetworksStore();
    const attach = vi.spyOn(store, 'attachCertificate').mockResolvedValue(DIGEST);
    const form = await openWithAdvanced();
    await pickFiles(form, [`${KEY_PEM}\n${CERT_PEM}\n`]);

    expect(attach).toHaveBeenCalledWith(7, { mode: 'import', cert: CERT_PEM, key: KEY_PEM });
    expect(form.findAll('button').map((b) => b.text())).toContain('Download');
  });

  // irssi documents the key as a separate file "if not included in the
  // certificate file", and ergo's own openssl instructions produce two.
  it('takes the two halves from two files at once', async () => {
    const store = useNetworksStore();
    const attach = vi.spyOn(store, 'attachCertificate').mockResolvedValue(DIGEST);
    const form = await openWithAdvanced();
    await pickFiles(form, [CERT_PEM, KEY_PEM]);
    expect(attach).toHaveBeenCalledWith(7, { mode: 'import', cert: CERT_PEM, key: KEY_PEM });
  });

  it('names the missing half rather than sending an unusable pair', async () => {
    const store = useNetworksStore();
    const attach = vi.spyOn(store, 'attachCertificate');
    const form = await openWithAdvanced();
    await pickFiles(form, [CERT_PEM]);
    expect(form.text()).toContain('no private key');
    expect(attach).not.toHaveBeenCalled();
  });

  it('says so when the file holds neither half', async () => {
    const form = await openWithAdvanced();
    await pickFiles(form, ['just some text']);
    expect(form.text()).toContain("doesn't hold a certificate");
  });

  it('reports a rejected import where the server refused it', async () => {
    const store = useNetworksStore();
    vi.spyOn(store, 'attachCertificate').mockRejectedValue({
      data: { error: "that private key doesn't match that certificate" },
    });
    const form = await openWithAdvanced();
    await pickFiles(form, [`${CERT_PEM}\n${KEY_PEM}`]);
    expect(form.text()).toContain("doesn't match");
  });

  // The server refuses to attach a certificate to a plaintext network.
  it('does not offer to generate one on a plaintext network', async () => {
    const form = await openWithAdvanced({ tls: false, port: 6667 });
    const generate = form.findAll('button').find((b) => b.text() === 'Generate')!;
    expect(generate.attributes('disabled')).toBeDefined();
    expect(form.text()).toContain('TLS only');
  });
});
