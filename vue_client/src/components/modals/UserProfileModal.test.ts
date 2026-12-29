// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// @vitest-environment happy-dom

// The no-such-user state must show in the DOM, not only in a computed (#818).
// irc-framework synthesizes `error: 'not_found'` on RPL_ENDOFWHOIS when
// nothing filled the whois cache.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

vi.mock('../../composables/useSocket.js', () => ({
  socketSend: vi.fn<(payload: Record<string, unknown>) => boolean>(() => true),
}));

import { useWhoisStore } from '../../stores/whois.js';
import { useSettingsStore } from '../../stores/settings.js';
import { useNetworksStore } from '../../stores/networks.js';
import { useNickMetadataStore } from '../../stores/nickMetadata.js';
import { useContextMenu } from '../../composables/useContextMenu.js';
import UserProfileModal from './UserProfileModal.vue';

const NET = 1;

function open(nick: string) {
  return mount(UserProfileModal, { props: { nick, networkId: NET } });
}

describe('UserProfileModal — no such user', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('says so when the whois came back not-found', () => {
    useWhoisStore().applyResult(NET, { nick: 'fartboy', error: 'not_found' });
    expect(open('fartboy').text()).toContain("fartboy isn't on this network.");
  });

  it('shows the waiting state instead while the reply is still out', () => {
    const w = open('fartboy');
    expect(w.text()).toContain('Waiting for whois reply');
    expect(w.text()).not.toContain("isn't on this network");
  });

  it('says nothing of the sort once an identity lands', () => {
    useWhoisStore().applyResult(NET, { nick: 'someone', ident: 'u', hostname: 'h.test' });
    const w = open('someone');
    expect(w.text()).not.toContain("isn't on this network");
    expect(w.text()).not.toContain('Waiting for whois reply');
  });

  it('reads the missing nick as offline, not unknown', () => {
    // With no MONITOR data a not-found nick would otherwise read as "Unknown".
    useWhoisStore().applyResult(NET, { nick: 'fartboy', error: 'not_found' });
    const dot = open('fartboy').find('.dot');
    expect(dot.classes()).toContain('offline');
    expect(dot.attributes('aria-label')).toBe('Offline');
  });

  it('goes back to waiting while a fresh lookup is out over a stale miss', () => {
    // A cached miss is stale once a refresh is out: they may have connected since.
    const whois = useWhoisStore();
    whois.applyResult(NET, { nick: 'fartboy', error: 'not_found' });
    whois.openViewer(NET, 'fartboy');

    const w = open('fartboy');
    expect(w.text()).toContain('Waiting for whois reply');
    expect(w.text()).not.toContain("isn't on this network");
  });

  it('stays quiet for a peer MONITOR already knows is offline', () => {
    // A WHOIS is always in flight on open; that alone must not show the
    // spinner when MONITOR already says offline.
    const networks = useNetworksStore();
    networks.states[NET] = {
      state: 'connected',
      peerPresence: {
        fartboy: { nick: 'fartboy', state: 'offline', stateAt: null, awayMessage: null },
      },
    } as never;
    useWhoisStore().openViewer(NET, 'fartboy');

    const w = open('fartboy');
    expect(w.text()).not.toContain('Waiting for whois reply');
    expect(w.text()).not.toContain("isn't on this network");
  });

  it('hides Send DM for a nick that is not there', () => {
    useWhoisStore().applyResult(NET, { nick: 'fartboy', error: 'not_found' });
    expect(open('fartboy').find('button[title="Send DM"]').exists()).toBe(false);
  });

  it('opens the DM on the server, so an empty one can be pinned (#1182)', async () => {
    const { socketSend } = await import('../../composables/useSocket.js');
    vi.mocked(socketSend).mockClear();
    useWhoisStore().applyResult(NET, { nick: 'someone', ident: 'u', hostname: 'h.test' });
    await open('someone').find('button[title="Send DM"]').trigger('click');
    expect(socketSend).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'open-buffer', networkId: NET, target: 'someone' }),
    );
  });
});

// #1032: the channel list peels the network's rank symbols, not a fixed set.
describe('UserProfileModal — channel list', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const channels = (raw: string) => {
    useWhoisStore().applyResult(NET, { nick: 'someone', ident: 'u', channels: raw });
    return open('someone')
      .findAll('.channels .channel')
      .map((b) => [b.find('.ch-prefix').text(), b.text().replace(b.find('.ch-prefix').text(), '')]);
  };

  it("splits on the network's own symbols", () => {
    useNetworksStore().states[NET] = {
      state: 'connected',
      modeSpec: {
        prefix: [
          { mode: 'Y', symbol: '!' },
          { mode: 'o', symbol: '@' },
        ],
      },
    } as never;
    expect(channels('!#lounge @#ops')).toEqual([
      ['!', '#lounge'],
      ['@', '#ops'],
    ]);
  });

  it('leaves a channel type that is also a rank symbol on the name', () => {
    expect(channels('&local @&ops +#voiced')).toEqual([
      ['', '&local'],
      ['@', '&ops'],
      ['+', '#voiced'],
    ]);
  });
});

// Their clock now (#1450), from their time zone or one set on them (#1449).
describe('UserProfileModal — local time', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const row = (w: ReturnType<typeof open>, label: string) => {
    const dt = w.findAll('dt').find((d) => d.text() === label);
    return dt ? (dt.element.nextElementSibling as HTMLElement).textContent!.trim() : null;
  };

  it('shows the time where they are, with the zone', () => {
    useNetworksStore().applyUserMetadata(NET, 'bob', { tz: 'Asia/Tokyo' });
    expect(row(open('bob'), 'Local time')).toMatch(/^\w{3} \d{1,2}:\d\d\s+\(Asia\/Tokyo\)$/);
  });

  it('takes a zone the user set on them, and has no row without one', () => {
    expect(row(open('bob'), 'Local time')).toBeNull();
    useNickMetadataStore().applyUpdate(NET, 'bob', { timezone: 'Europe/Berlin' });
    expect(row(open('bob'), 'Local time')).toMatch(/\(Europe\/Berlin\)$/);
  });
});

// What the server says of them that has no row of its own.
describe('UserProfileModal — the rest of the whois', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const also = (w: ReturnType<typeof open>) => w.findAll('dd.also span').map((s) => s.text());

  it('lists modes, fingerprints, special lines, country, ASN and unmodelled lines', () => {
    useWhoisStore().applyResult(NET, {
      nick: 'bob',
      ident: 'u',
      hostname: 'h.test',
      operator: 'is a Network Administrator',
      modes: 'is using modes +iwx',
      certfp: 'has client certificate fingerprint ab12',
      certfps: [
        'has client certificate fingerprint ab12',
        'has client certificate fingerprint cd34',
      ],
      special: ['is a Network Helper'],
      country: 'is connecting from Germany',
      asn: 'is connecting from AS64496',
      other: ['is logged in from 2 sessions'],
    });
    expect(also(open('bob'))).toEqual([
      'is a Network Administrator',
      'is using modes +iwx',
      'has client certificate fingerprint ab12',
      'has client certificate fingerprint cd34',
      'is a Network Helper',
      'is connecting from Germany',
      'is connecting from AS64496',
      'is logged in from 2 sessions',
    ]);
  });

  it('has no row when there is nothing to list', () => {
    useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', hostname: 'h.test' });
    expect(open('bob').find('dd.also').exists()).toBe(false);
  });

  it('counts as details on its own', () => {
    useWhoisStore().applyResult(NET, { nick: 'bob', other: ['is a ghost'] });
    expect(also(open('bob'))).toEqual(['is a ghost']);
  });
});

// "Is this me" folds the way the network does, as the whois cache does.
describe('UserProfileModal — own nick', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const footer = (casemapping: string, nick: string) => {
    useNetworksStore().states[NET] = { state: 'connected', nick: 'Me[x]', casemapping } as never;
    return open(nick).find('.modal-footer');
  };

  it('knows its own nick in another rfc1459 spelling', () => {
    const f = footer('rfc1459', 'me{x}');
    expect(f.find('button[title="Edit your profile"]').exists()).toBe(true);
    expect(f.find('button[title="Send DM"]').exists()).toBe(false);
  });

  it('takes that spelling for someone else on an ascii network', () => {
    const f = footer('ascii', 'me{x}');
    expect(f.find('button[title="Edit your profile"]').exists()).toBe(false);
    expect(f.find('button[title="Send DM"]').exists()).toBe(true);
  });
});

// #1661: the sign-on time keeps the clock of the message timestamps.
describe('UserProfileModal — sign-on clock', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const logon = Math.floor(new Date(2026, 11, 11, 15, 4).getTime() / 1000);
  const signedOn = (format: string) => {
    useSettingsStore().values['look.buffer.time_format'] = format;
    useWhoisStore().applyResult(NET, { nick: 'bob', logon });
    return open('bob').text();
  };

  it('is 24-hour under a 24-hour timestamp format', () => {
    expect(signedOn('HH:mm:ss')).toContain('15:04');
  });

  it('is 12-hour under a 12-hour timestamp format', () => {
    expect(signedOn('h:mm a')).toMatch(/3:04\s*PM/i);
  });
});

// #1661: the whois as text, from the More menu.
describe('UserProfileModal — copy whois', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useContextMenu().close();
  });

  const moreItems = async (w: ReturnType<typeof open>) => {
    await w.find('button[title="More actions"]').trigger('click');
    return useContextMenu().state.items;
  };

  it('copies the reply as the card reads it, not the raw lines (#1736)', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    useWhoisStore().applyResult(NET, {
      nick: 'bob',
      ident: 'u',
      hostname: 'h.test',
      real_name: 'Bob Example',
      server: 'irc.example.test',
      server_info: 'Example',
      channels: '@#foo #bar',
      secure: true,
      actual_username: 'realuser',
      actual_hostname: 'real.test',
      actual_ip: '192.0.2.7',
      operator: 'is an IRC Operator',
      registered_nick: 'has identified for this nick',
      country: 'is connecting from Germany',
      country_code: 'DE',
      modes: '\x02is using modes\x02 +i',
      raw: [':irc.example.test 311 me bob u h.test * :Bob Example'],
    });
    // What the nick published is not the whois.
    useNetworksStore().applyUserMetadata(NET, 'bob', { pronouns: 'he/him' });
    const items = await moreItems(open('bob'));
    items.find((i) => i.label === 'Copy whois')?.onClick?.();
    expect(writeText).toHaveBeenCalledWith(
      [
        'Nick: bob',
        'Real name: Bob Example',
        'Hostmask: bob!u@h.test',
        'Connected from: realuser@real.test 192.0.2.7',
        'Server: irc.example.test (Example)',
        // The operator line once, though its chip says it too.
        'Also: is an IRC Operator',
        'Also: is using modes +i',
        'Also: is connecting from Germany (DE)',
        'Channels: @#foo #bar',
        'TLS: yes',
        'Also: has identified for this nick',
      ].join('\n'),
    );
    vi.unstubAllGlobals();
  });

  // A selection, then the copy event the browser would send.
  const copyAll = (w: ReturnType<typeof open>, from = 'dl', to = from) => {
    const range = document.createRange();
    range.setStartBefore(w.find(from).element);
    range.setEndAfter(w.find(to).element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const data: Record<string, string> = {};
    const e = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', {
      value: { setData: (type: string, text: string) => (data[type] = text) },
    });
    document.dispatchEvent(e);
    selection.removeAllRanges();
    return { text: data['text/plain'], prevented: e.defaultPrevented };
  };

  it('copies a selection across rows as label and value lines (#1736)', () => {
    useWhoisStore().applyResult(NET, {
      nick: 'bob',
      ident: 'u',
      hostname: 'h.test',
      real_name: 'Bob Example',
      actual_hostname: 'real.test',
      account: 'bobacct',
      server: 'irc.example.test',
      server_info: 'Example',
      idle: 300,
      channels: '@#foo #bar',
      modes: 'is using modes +i',
      certfp: 'has client certificate fingerprint ab12',
    });
    useNetworksStore().applyUserMetadata(NET, 'bob', {
      displayName: '\x02Bobby\x02',
      pronouns: 'he/him',
      status: 'afk',
      tz: 'Asia/Tokyo',
      homepage: 'https://bob.test',
    });
    const w = mount(UserProfileModal, {
      props: { nick: 'bob', networkId: NET },
      attachTo: document.body,
    });
    const copied = copyAll(w);
    expect(copied.prevented).toBe(true);
    const lines = copied.text!.split('\n');
    expect(lines).toContain('Display name: Bobby');
    expect(lines).toContain('Hostmask: bob!u@h.test');
    expect(lines).toContain('Server: irc.example.test (Example)');
    expect(lines).toContain('Idle: 5m');
    expect(lines).toContain('Also: is using modes +i');
    expect(lines).toContain('Also: has client certificate fingerprint ab12');
    expect(lines).toContain('Channels: @#foo #bar');
    // Every row drawn has its line, in the order drawn: the template and the
    // row list are kept by hand.
    const drawn = w.findAll('dt').map((dt) => dt.text());
    expect(drawn.length).toBeGreaterThanOrEqual(12);
    expect([...new Set(lines.map((line) => line.slice(0, line.indexOf(': '))))]).toEqual(drawn);
    for (const dt of w.findAll('dt')) {
      const dd = dt.element.nextElementSibling as HTMLElement;
      expect(dd.dataset.row).toBe((dt.element as HTMLElement).dataset.row);
      const squashed = dd.textContent!.replace(/\s+/g, '');
      const mine = lines
        .filter((line) => line.startsWith(`${dt.text()}: `))
        .map((line) => line.slice(dt.text().length + 2))
        .join('');
      expect(mine.replace(/\s+/g, '')).toBe(squashed);
    }
    w.unmount();
  });

  const connectedFrom = (whois: Record<string, unknown>) => {
    useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', hostname: 'h.test', ...whois });
    const w = open('bob');
    const dt = w.findAll('dt').find((el) => el.text() === 'Connected from');
    return dt ? (dt.element.nextElementSibling as HTMLElement).textContent!.trim() : null;
  };

  it('reads the real username off a 378, which the library drops', () => {
    const host = { actual_hostname: 'real.test', actual_ip: '192.0.2.7' };
    expect(
      connectedFrom({
        ...host,
        raw: [':irc.example.test 378 me bob :is connecting from realuser@real.test 192.0.2.7'],
      }),
    ).toBe('realuser@real.test 192.0.2.7');
    expect(
      connectedFrom({
        ...host,
        raw: [':irc.example.test 378 me bob :is connecting from *@real.test 192.0.2.7'],
      }),
    ).toBe('real.test 192.0.2.7');
    expect(connectedFrom(host)).toBe('real.test 192.0.2.7');
  });

  it('adds a country code the line does not say as a word', () => {
    const also = (whois: Record<string, unknown>) => {
      useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', ...whois });
      return open('bob')
        .findAll('dd.also span')
        .map((s) => s.text());
    };
    expect(also({ country: 'is connecting from CANADA', country_code: 'CA' })).toEqual([
      'is connecting from CANADA (CA)',
    ]);
    expect(also({ country: 'is connecting from Canada (CA)', country_code: 'CA' })).toEqual([
      'is connecting from Canada (CA)',
    ]);
  });

  const attached = () =>
    mount(UserProfileModal, { props: { nick: 'bob', networkId: NET }, attachTo: document.body });

  it('pairs the rows of a selection that runs on over the chips', () => {
    useWhoisStore().applyResult(NET, {
      nick: 'bob',
      ident: 'u',
      hostname: 'h.test',
      real_name: 'Bob Example',
      secure: true,
      bot: 'is a bot',
    });
    const w = attached();
    expect(copyAll(w, 'dl', '.chips').text).toBe(
      ['Real name: Bob Example', 'Hostmask: bob!u@h.test', 'TLS: yes', 'Also: is a bot'].join('\n'),
    );
    w.unmount();
  });

  it('trims a one-value selection that ends past the rows', () => {
    useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', hostname: 'h.test' });
    const w = attached();
    // A triple-click on the last value ends at the start of the next section.
    const range = document.createRange();
    range.setStart(w.find('dd code').element.firstChild!, 0);
    range.setEnd(w.find('.note-section').element, 0);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    vi.spyOn(selection, 'toString').mockReturnValue('bob!u@h.test\n\n');
    const data: Record<string, string> = {};
    const e = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'clipboardData', {
      value: { setData: (type: string, text: string) => (data[type] = text) },
    });
    document.dispatchEvent(e);
    expect(data['text/plain']).toBe('bob!u@h.test');
    vi.restoreAllMocks();
    selection.removeAllRanges();
    w.unmount();
  });

  it('leaves a selection with words from outside the details to the browser', () => {
    useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', hostname: 'h.test' });
    const w = attached();
    expect(copyAll(w, 'h2', 'dl').prevented).toBe(false);
    w.unmount();
  });

  it('leaves a copy alone once the card is gone', () => {
    useWhoisStore().applyResult(NET, { nick: 'bob', ident: 'u', hostname: 'h.test' });
    const w = mount(UserProfileModal, {
      props: { nick: 'bob', networkId: NET },
      attachTo: document.body,
    });
    w.unmount();
    const e = new Event('copy', { bubbles: true, cancelable: true });
    document.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
  });

  it('is not offered with no reply, or for a nick that is not there', async () => {
    const labels = async (nick: string) => (await moreItems(open(nick))).map((i) => i.label);
    expect(await labels('nobody')).not.toContain('Copy whois');
    useContextMenu().close();
    useWhoisStore().applyResult(NET, {
      nick: 'ghost',
      error: 'not_found',
      raw: [':irc.example.test 318 me ghost :End of /WHOIS list.'],
    });
    expect(await labels('ghost')).not.toContain('Copy whois');
  });
});
