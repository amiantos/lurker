// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Must be first: redirects DATABASE_PATH before the static imports below open
// the real data/lurker.db.
import '../../test-utils/isolateDb.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createUser } from '../../db/users.js';
import {
  CAPABILITY_DCC_CHAT,
  CAPABILITY_DCC_RECEIVE,
  setUserCapability,
} from '../../db/userCapabilities.js';
import {
  dccActiveListenAvailable,
  dccAllowPrivateHosts,
  dccChatEnabledForUser,
  dccReceiveEnabledForUser,
  dccListenBindHost,
  dccMasterEnabled,
  dccMaxFileBytes,
  parseDccEnabled,
} from './dccConfig.js';

describe('parseDccEnabled', () => {
  it('treats the conventional truthy values as on (trimmed, case-insensitive)', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
      expect(parseDccEnabled(v)).toBe(true);
    }
  });

  it('is off for unset / empty / anything else (opt-in only)', () => {
    for (const v of [undefined, '', '0', 'false', 'no', 'off', 'maybe']) {
      expect(parseDccEnabled(v)).toBe(false);
    }
  });
});

describe('dcc gate', () => {
  let userId: number;
  beforeAll(() => {
    userId = createUser('gate-alice').id;
  });
  afterEach(() => {
    delete process.env.LURKER_DCC_ENABLED;
    delete process.env.LURKER_DCC_MAX_FILE_MB;
    delete process.env.LURKER_DCC_ALLOW_PRIVATE_HOSTS;
  });

  it('reads the master switch live from LURKER_DCC_ENABLED', () => {
    delete process.env.LURKER_DCC_ENABLED;
    expect(dccMasterEnabled()).toBe(false);
    process.env.LURKER_DCC_ENABLED = '1';
    expect(dccMasterEnabled()).toBe(true);
  });

  it('requires BOTH the master switch and a per-user grant', () => {
    expect(dccReceiveEnabledForUser(userId)).toBe(false);
    setUserCapability(userId, CAPABILITY_DCC_RECEIVE, true);
    expect(dccReceiveEnabledForUser(userId)).toBe(false);
    setUserCapability(userId, CAPABILITY_DCC_RECEIVE, false);
    process.env.LURKER_DCC_ENABLED = '1';
    expect(dccReceiveEnabledForUser(userId)).toBe(false);
    setUserCapability(userId, CAPABILITY_DCC_RECEIVE, true);
    expect(dccReceiveEnabledForUser(userId)).toBe(true);
  });

  // An admin can allow direct chats without letting files land on the box
  // (#1080), so neither grant implies the other.
  it('grants chat and receiving separately', () => {
    process.env.LURKER_DCC_ENABLED = '1';
    setUserCapability(userId, CAPABILITY_DCC_RECEIVE, false);
    setUserCapability(userId, CAPABILITY_DCC_CHAT, true);
    expect(dccChatEnabledForUser(userId)).toBe(true);
    expect(dccReceiveEnabledForUser(userId)).toBe(false);
    setUserCapability(userId, CAPABILITY_DCC_CHAT, false);
    setUserCapability(userId, CAPABILITY_DCC_RECEIVE, true);
    expect(dccChatEnabledForUser(userId)).toBe(false);
    expect(dccReceiveEnabledForUser(userId)).toBe(true);
  });
});

describe('dccMaxFileBytes', () => {
  afterEach(() => delete process.env.LURKER_DCC_MAX_FILE_MB);

  it('is 0 (no cap) when unset / non-positive / unparseable', () => {
    expect(dccMaxFileBytes()).toBe(0);
    for (const v of ['0', '-5', 'abc', '']) {
      process.env.LURKER_DCC_MAX_FILE_MB = v;
      expect(dccMaxFileBytes()).toBe(0);
    }
  });

  it('converts MB to bytes', () => {
    process.env.LURKER_DCC_MAX_FILE_MB = '100';
    expect(dccMaxFileBytes()).toBe(100 * 1024 * 1024);
  });

  it('keeps a fractional cap rather than flooring it to no cap', () => {
    process.env.LURKER_DCC_MAX_FILE_MB = '0.5';
    expect(dccMaxFileBytes()).toBe(512 * 1024);
    // Under a byte is still a cap, never "no cap".
    process.env.LURKER_DCC_MAX_FILE_MB = '1e-7';
    expect(dccMaxFileBytes()).toBe(1);
  });
});

describe('dccAllowPrivateHosts', () => {
  afterEach(() => delete process.env.LURKER_DCC_ALLOW_PRIVATE_HOSTS);

  it('defaults to off and honors the truthy set', () => {
    expect(dccAllowPrivateHosts()).toBe(false);
    process.env.LURKER_DCC_ALLOW_PRIVATE_HOSTS = '1';
    expect(dccAllowPrivateHosts()).toBe(true);
  });
});

// A host that cannot go on the wire reads as not configured, or every active
// offer advertises an address nobody can dial (#973).
describe('dccActiveListenAvailable', () => {
  const setRange = () => {
    process.env.LURKER_DCC_LISTEN_PORT_MIN = '30000';
    process.env.LURKER_DCC_LISTEN_PORT_MAX = '30009';
  };
  afterEach(() => {
    delete process.env.LURKER_DCC_EXTERNAL_HOST;
    delete process.env.LURKER_DCC_LISTEN_PORT_MIN;
    delete process.env.LURKER_DCC_LISTEN_PORT_MAX;
  });

  it.each(['203.0.113.5', '2001:db8::1'])('is available with a usable address: %s', (host) => {
    setRange();
    process.env.LURKER_DCC_EXTERNAL_HOST = host;
    expect(dccActiveListenAvailable()).toBe(true);
  });

  // `1.2.3.4:5` is host:port pasted into the setting.
  it.each(['1.2.3.4:5', '1:2', ':::', 'dcc.example.com'])(
    'is NOT available when the host cannot go on the wire: %s',
    (host) => {
      setRange();
      process.env.LURKER_DCC_EXTERNAL_HOST = host;
      expect(dccActiveListenAvailable()).toBe(false);
    },
  );
});

// Binding 0.0.0.0 while advertising an IPv6 external host sends peers to an
// address nothing listens on.
describe('dccListenBindHost', () => {
  afterEach(() => {
    delete process.env.LURKER_DCC_EXTERNAL_HOST;
    delete process.env.LURKER_DCC_LISTEN_BIND;
  });

  it('listens on IPv6 when it advertises an IPv6 address', () => {
    process.env.LURKER_DCC_EXTERNAL_HOST = '2001:db8::1';
    expect(dccListenBindHost()).toBe('::');
  });

  // Not `::` for everyone: a host with IPv6 disabled can't bind it at all.
  it('stays IPv4 when it advertises an IPv4 address, or none', () => {
    process.env.LURKER_DCC_EXTERNAL_HOST = '203.0.113.5';
    expect(dccListenBindHost()).toBe('0.0.0.0');
    delete process.env.LURKER_DCC_EXTERNAL_HOST;
    expect(dccListenBindHost()).toBe('0.0.0.0');
  });

  it('always honours an explicit LURKER_DCC_LISTEN_BIND', () => {
    process.env.LURKER_DCC_EXTERNAL_HOST = '2001:db8::1';
    process.env.LURKER_DCC_LISTEN_BIND = '10.0.0.5';
    expect(dccListenBindHost()).toBe('10.0.0.5');
  });
});
