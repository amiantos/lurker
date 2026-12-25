// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// push.lurker.chat's /status answer for this server's key (RELAY_PLAN.md §6.5).

export type RelayStatus =
  /** Pushes are accepted: comped, or paid through `paidThrough` (ISO). */
  | { state: 'active'; comped: boolean; paidThrough: string | null }
  /** Not accepted: an unknown key (`registered` false) or a lapsed one. */
  | { state: 'inactive'; registered: boolean }
  /** The relay rejected the signature (401). */
  | { state: 'unauthorized' }
  /** Any other 4xx. */
  | { state: 'refused'; httpStatus: number }
  /** No usable answer: network error, timeout, 5xx, or an unparseable body. */
  | { state: 'unreachable'; reason: string };
