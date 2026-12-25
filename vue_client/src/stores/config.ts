// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Deployment config read once at boot from the public /api/config endpoint.
// The edition defaults to standalone so a fetch failure does not hide features.

import { defineStore } from 'pinia';
import { api } from '../api.js';

export type Edition = 'standalone' | 'node';

/** Instance feature flags from /api/config. Absent means off. */
export interface Features {
  linkPreviews: boolean;
  bouncer: boolean;
  dcc: boolean;
  /** Whether the server reads `markup` on a send (#1610): every server from
   *  2.9.0 does. Not an operator switch. */
  markup: boolean;
}

// Shared in-flight fetch so concurrent callers make one request.
// Module-scoped so it stays non-reactive.
let inflight: Promise<Edition> | null = null;

export const useConfigStore = defineStore('config', {
  state: () => ({
    edition: 'standalone' as Edition,
    // Off by default, unlike `edition`: a fetch failure must not show a feature the server may lack.
    features: { linkPreviews: false, bouncer: false, dcc: false, markup: false } as Features,
    /** The instance's Jitsi Meet server for /jitsi, when an admin named one.
     *  From the `snapshot` frame, not /api/config: it is for signed-in users. */
    jitsiUrl: null as string | null,
    checked: false,
  }),
  getters: {
    // A hosted cell, not a self-hosted box.
    isNode: (s): boolean => s.edition === 'node',
    linkPreviews: (s): boolean => s.features.linkPreviews === true,
    bouncer: (s): boolean => s.features.bouncer === true,
  },
  actions: {
    async fetch(): Promise<Edition> {
      if (this.checked) return this.edition;
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const data = await api<{ edition?: string; features?: Partial<Features> }>('/api/config');
          this.edition = data.edition === 'node' ? 'node' : 'standalone';
          this.features = {
            linkPreviews: data.features?.linkPreviews === true,
            bouncer: data.features?.bouncer === true,
            dcc: data.features?.dcc === true,
            markup: data.features?.markup === true,
          };
          // Latched only on success: while false, the router guard retries on every navigation.
          this.checked = true;
        } catch (_err) {
          this.edition = 'standalone';
        } finally {
          inflight = null;
        }
        return this.edition;
      })();
      return inflight;
    },
  },
});
