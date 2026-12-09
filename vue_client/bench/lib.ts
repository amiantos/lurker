// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What the bench pages share: pauses, timing and the numbers kept of a run.

import { nextTick } from 'vue';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
// A turn of the event loop with no frame and no timer: a window out of sight
// gets no frames, and its timers come as rarely as once a minute.
export const breath = () =>
  new Promise<void>((r) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => r();
    channel.port2.postMessage(0);
  });
export const rand = (n: number) => Math.floor(Math.random() * n);

export function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    n: s.length,
    mean: round(s.reduce((a, b) => a + b, 0) / (s.length || 1)),
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    p99: round(at(0.99)),
    max: round(s[s.length - 1] ?? 0),
    over25: s.filter((x) => x > 25).length,
    over50: s.filter((x) => x > 50).length,
  };
}

// What one store change costs on the main thread: Vue's render and patch
// (to nextTick), then style and layout (`read` forces them). Each sample is
// the mean of `per` changes, in ms per change. Safari and Firefox round
// performance.now() to a millisecond, so a change that takes less needs a
// batch of 20; the p95 and max are then of batches, and one slow change in
// twenty does not show as a tail.
export async function costOf(
  change: (i: number) => void | Promise<void>,
  read: () => void,
  {
    batches = 15,
    per = 20,
    pause = breath,
  }: { batches?: number; per?: number; pause?: () => Promise<unknown> } = {},
): Promise<{ render: number[]; layout: number[] }> {
  const render: number[] = [];
  const layout: number[] = [];
  for (let batch = 0; batch < batches; batch++) {
    let r = 0;
    let l = 0;
    for (let i = 0; i < per; i++) {
      const t0 = performance.now();
      await change(batch * per + i);
      await nextTick();
      const t1 = performance.now();
      read();
      const t2 = performance.now();
      r += t1 - t0;
      l += t2 - t1;
    }
    render.push(r / per);
    layout.push(l / per);
    await pause();
  }
  return { render, layout };
}

// Drop every style rule whose selector holds one of `needles`, to see what
// those rules cost.
export function dropRules(needles: string[]): number {
  let dropped = 0;
  // Into @media and the like too: the build wraps every :hover rule in one.
  const sweep = (owner: { cssRules: CSSRuleList; deleteRule(i: number): void }) => {
    for (let i = owner.cssRules.length - 1; i >= 0; i--) {
      const rule = owner.cssRules[i];
      if (
        rule instanceof CSSStyleRule &&
        needles.some((needle) => rule.selectorText.includes(needle))
      ) {
        owner.deleteRule(i);
        dropped++;
      } else if (rule instanceof CSSGroupingRule) {
        sweep(rule);
      }
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      sweep(sheet);
    } catch {
      // A sheet from another origin can't be read.
    }
  }
  return dropped;
}
