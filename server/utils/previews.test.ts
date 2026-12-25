// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { previewsEnabled, warnRetiredPreviewEnv } from './previews.js';

describe('previewsEnabled', () => {
  const withUrl = (value: string | undefined, run: () => void) => {
    const saved = process.env.LURKER_PREVIEWS_URL;
    if (value === undefined) delete process.env.LURKER_PREVIEWS_URL;
    else process.env.LURKER_PREVIEWS_URL = value;
    try {
      run();
    } finally {
      if (saved === undefined) delete process.env.LURKER_PREVIEWS_URL;
      else process.env.LURKER_PREVIEWS_URL = saved;
    }
  };

  it('defaults OFF — an upgrade with no decoder configured dials nothing', () => {
    withUrl(undefined, () => expect(previewsEnabled()).toBe(false));
    // A half-written compose file delivers unset as present-but-empty.
    withUrl('', () => expect(previewsEnabled()).toBe(false));
    withUrl('   ', () => expect(previewsEnabled()).toBe(false));
  });

  it('is enabled by a configured decoder URL — the presence IS the gate', () => {
    withUrl('http://lurker-previews:8030', () => expect(previewsEnabled()).toBe(true));
    withUrl('http://127.0.0.1:8030', () => expect(previewsEnabled()).toBe(true));
  });
});

// `LURKER_LINK_PREVIEWS=on` shipped in 2.1.0 and 2.1.1; nothing reads it since the decoder
// split, so the warning is the only signal an upgrader gets.
describe('warnRetiredPreviewEnv', () => {
  const withEnv = (env: Record<string, string | undefined>, run: (lines: string[]) => void) => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const lines: string[] = [];
    try {
      warnRetiredPreviewEnv((m) => lines.push(m));
      run(lines);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it('says nothing when no retired variable is set', () => {
    withEnv(
      {
        LURKER_LINK_PREVIEWS: undefined,
        LURKER_PREVIEW_USER_AGENT: undefined,
        LURKER_PREVIEWS_URL: undefined,
      },
      (lines) => expect(lines).toEqual([]),
    );
  });

  it('names the replacement when the old flag is set and previews are OFF', () => {
    withEnv(
      {
        LURKER_LINK_PREVIEWS: 'on',
        LURKER_PREVIEW_USER_AGENT: undefined,
        LURKER_PREVIEWS_URL: undefined,
      },
      (lines) => {
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('LURKER_LINK_PREVIEWS');
        expect(lines[0]).toContain('LURKER_PREVIEWS_URL');
        expect(lines[0]).toContain('no longer read');
      },
    );
  });

  it('points LURKER_PREVIEW_USER_AGENT at the decoder, not at the new URL', () => {
    withEnv(
      {
        LURKER_LINK_PREVIEWS: undefined,
        LURKER_PREVIEW_USER_AGENT: 'MyBot/1.0',
        LURKER_PREVIEWS_URL: undefined,
      },
      (lines) => {
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('LURKER_PREVIEW_USER_AGENT');
        expect(lines[0]).toContain('decoder');
      },
    );
  });

  it('downgrades to one leftover-litter line once previews are ON', () => {
    withEnv(
      {
        LURKER_LINK_PREVIEWS: 'on',
        LURKER_PREVIEW_USER_AGENT: 'MyBot/1.0',
        LURKER_PREVIEWS_URL: 'http://lurker-previews:8030',
      },
      (lines) => {
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('can be removed');
        expect(lines[0]).toContain('LURKER_LINK_PREVIEWS');
        expect(lines[0]).toContain('LURKER_PREVIEW_USER_AGENT');
      },
    );
  });

  // A compose file spells unset as present-but-empty.
  it('treats an empty value as unset', () => {
    withEnv(
      {
        LURKER_LINK_PREVIEWS: '   ',
        LURKER_PREVIEW_USER_AGENT: undefined,
        LURKER_PREVIEWS_URL: undefined,
      },
      (lines) => expect(lines).toEqual([]),
    );
  });
});
