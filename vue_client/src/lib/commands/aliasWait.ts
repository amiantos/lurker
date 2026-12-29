// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// `/wait <seconds>` between an alias's commands (#1731). One run waits at a
// time, for the whole tab: the composer that started it can be unmounted (a
// phone on its buffer list) and the run goes on.

export interface WaitingAlias {
  name: string;
  networkId: number | null;
  /** The buffer's name when the run began. It can be renamed during the wait. */
  target: string;
  /** Its id, which a rename keeps. None for the system buffer. */
  bufferId?: number;
  /** Commands still to run. */
  left: number;
}

let waiting: (WaitingAlias & { timer: ReturnType<typeof setTimeout> }) | null = null;

// setTimeout takes a signed 32-bit count of milliseconds and fires at once past it.
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** The seconds of a `/wait` argument, or null when it is not a count of them. */
export function waitSeconds(arg: string | undefined): number | null {
  if (!arg || !/^(?:\d+\.?\d*|\.\d+)$/.test(arg)) return null;
  const seconds = Number(arg);
  return Number.isFinite(seconds) ? seconds : null;
}

/** Runs `resume` after `seconds`, unless stopAliasWait gets there first. */
export function holdAlias(run: WaitingAlias, seconds: number, resume: () => void): void {
  stopAliasWait();
  const arm = (ms: number): void => {
    const step = Math.min(ms, LONGEST_TIMER_MS);
    const timer = setTimeout(() => {
      if (ms > step) {
        arm(ms - step);
        return;
      }
      waiting = null;
      resume();
    }, step);
    waiting = { ...run, timer };
  };
  arm(seconds * 1000);
}

/** Drops the run that is waiting, and says which it was. */
export function stopAliasWait(): WaitingAlias | null {
  if (!waiting) return null;
  const { timer, ...run } = waiting;
  clearTimeout(timer);
  waiting = null;
  return run;
}
