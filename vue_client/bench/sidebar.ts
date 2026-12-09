// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A standalone benchmark of the buffer list (#1619): the real component over
// seeded stores, no server and no socket, so the same page runs in any
// browser. It scrolls the list and feeds it unread traffic, records how long
// each frame took, and POSTs the numbers to /report on the origin it was
// served from (tools/bench-serve.py), printing them on the page too.
//
// Query: ?nets=6&rows=60&label=safari&variant=base|nohas&secs=4, and
// ?static=1, ?probe=switch[&only=raw], ?probe=scans, ?drop=a|b, ?inject=<css>: see README.md.

import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import '../src/assets/main.css';
import BufferList from '../src/components/BufferList.vue';
import { useNetworksStore } from '../src/stores/networks.js';
import { useBuffersStore } from '../src/stores/buffers.js';
import { usePinsStore } from '../src/stores/pins.js';
import { useFavoritesStore } from '../src/stores/favorites.js';
import { useCategoriesStore } from '../src/stores/categories.js';
import { flattenBufferOrder } from '../src/utils/bufferOrder.js';
import { sidebarSectionOrder } from '../src/utils/sidebarSections.js';

const q = new URLSearchParams(location.search);
const num = (name: string, fallback: number, min: number) => {
  const n = Number(q.get(name) || fallback);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
};
const NETS = num('nets', 6, 1);
const ROWS = num('rows', 60, 4);
const SECS = num('secs', 4, 1);
const LABEL = q.get('label') ?? 'unlabelled';
const VARIANT = q.get('variant') ?? 'base';
const out = document.getElementById('out')!;
const log = (line: string) => (out.textContent += `\n${line}`);

const report: Record<string, unknown> = {
  label: LABEL,
  variant: VARIANT,
  nets: NETS,
  rows: ROWS,
  ua: navigator.userAgent,
  errors: [] as string[],
};
window.addEventListener('error', (e) => (report.errors as string[]).push(String(e.message)));
window.addEventListener('unhandledrejection', (e) =>
  (report.errors as string[]).push(`rejection: ${String(e.reason)}`),
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise<number>((r) => requestAnimationFrame(r));
// A turn of the event loop with no frame and no timer: a window out of sight
// gets no frames, and its timers come as rarely as once a minute.
const breath = () =>
  new Promise<void>((r) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => r();
    channel.port2.postMessage(0);
  });

function stats(xs: number[]) {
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

// ---- seed -----------------------------------------------------------------

const pinia = createPinia();
setActivePinia(pinia);
const networks = useNetworksStore();
const buffers = useBuffersStore();
let nextId = 1;
const keys: string[] = [];
const ids = new Map<string, number>();

function seed(): void {
  const nets = [];
  const states: Record<number, unknown> = {};
  const pins: Record<number, string[]> = {};
  for (let n = 1; n <= NETS; n++) {
    nets.push({ id: n, name: `network-${n}`, collapsed: false, hide_muted: false });
    states[n] = { networkId: n, state: 'connected', nick: 'me', channels: [] };
    const targets = [`:server:${n}`];
    for (let i = 0; i < ROWS; i++) {
      targets.push(i % 4 === 3 ? `nick${n}x${i}` : `#chan-${n}-${String(i).padStart(3, '0')}`);
    }
    for (const target of targets) {
      const key = `${n}::${target}`;
      const id = nextId++;
      ids.set(key, id);
      buffers.buffers[key] = {
        id,
        networkId: n,
        target,
        kind: target.startsWith(':') ? 'server' : target.startsWith('#') ? 'channel' : 'query',
        members: [],
        messages: [],
        unread: 0,
        highlighted: 0,
        joined: true,
      } as never;
      if (!target.startsWith(':')) keys.push(key);
    }
    pins[n] = targets.slice(1, 4);
  }
  networks.networks = nets as never;
  networks.states = states as never;
  usePinsStore().byNetwork = pins;
  // Row `i` of network `n`, wrapped to the size of the list asked for: a
  // small one still gets its favorites and categories.
  const entry = (n: number, i: number) => {
    const net = ((n - 1) % NETS) + 1;
    const rows = Object.values(buffers.buffers).filter((b) => b.networkId === net);
    const target = rows[1 + (i % (rows.length - 1))].target;
    return { networkId: net, target, bufferId: ids.get(`${net}::${target}`)! };
  };
  // One home each: a row picked twice is filed once.
  const taken = new Set<number>();
  const fresh = (entries: ReturnType<typeof entry>[]) =>
    entries.filter((e) => !taken.has(e.bufferId) && !!taken.add(e.bufferId));
  useFavoritesStore().apply(fresh([entry(1, 10), entry(1, 12), entry(2, 8), entry(2, 9)]));
  useCategoriesStore().apply([
    {
      id: 1,
      name: 'Work',
      collapsed: false,
      buffers: fresh([entry(1, 20), entry(2, 21), entry(3, 22)]),
    },
    { id: 2, name: 'Play', collapsed: false, buffers: fresh([entry(1, 30), entry(3, 31)]) },
  ]);
  networks.activeKey = keys[Math.min(5, keys.length - 1)];
  buffers.activate = ((networkId: number, target: string) => {
    networks.activeKey = `${networkId}::${target}`;
  }) as never;
}

// ---- variants -------------------------------------------------------------

// Drop every style rule whose selector holds one of `needles`, to see what
// those rules cost.
function dropRules(needles: string[]): number {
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

// ---- scenarios ------------------------------------------------------------

let scroller: HTMLElement;
const rand = (n: number) => Math.floor(Math.random() * n);

function traffic(): () => void {
  const fill = setInterval(() => {
    const buf = buffers.buffers[keys[rand(keys.length)]];
    buf.unread += 1;
    if (rand(10) === 0) buf.highlighted += 1;
  }, 30);
  const read = setInterval(() => {
    for (let i = 0; i < 8; i++) {
      const buf = buffers.buffers[keys[rand(keys.length)]];
      buf.unread = 0;
      buf.highlighted = 0;
    }
  }, 500);
  return () => {
    clearInterval(fill);
    clearInterval(read);
  };
}

// Frame-to-frame times over `SECS` seconds, with `each` run every frame.
async function frames(each: (t: number) => void): Promise<number[]> {
  const deltas: number[] = [];
  const start = await frame();
  let last = start;
  for (;;) {
    const now = await frame();
    deltas.push(now - last);
    last = now;
    if (now - start > SECS * 1000) return deltas;
    each(now - start);
  }
}

// Ping-pong over the scroll range at 1500px/s.
function scrollStep(elapsed: number): void {
  const range = scroller.scrollHeight - scroller.clientHeight;
  if (range <= 0) return;
  const pos = ((elapsed / 1000) * 1500) % (range * 2);
  scroller.scrollTop = pos < range ? pos : range * 2 - pos;
}

function clearUnread(): void {
  for (const key of keys) {
    buffers.buffers[key].unread = 0;
    buffers.buffers[key].highlighted = 0;
  }
}

// One row changes; how long until style and layout are current again, read
// the way the list's own edge measurement reads it.
async function layoutProbe(): Promise<number[]> {
  const costs: number[] = [];
  for (let i = 0; i < 150; i++) {
    const buf = buffers.buffers[keys[rand(keys.length)]];
    buf.unread = buf.unread ? 0 : 1;
    await nextTick();
    const t0 = performance.now();
    for (const el of scroller.querySelectorAll('.unread, .highlighted')) el.getBoundingClientRect();
    costs.push(performance.now() - t0);
    if (i % 10 === 9) await frame();
  }
  return costs;
}

// The same, for the DOM mutation alone with Vue left out: a class flipped on
// a row straight in the DOM, then a forced layout.
async function rawStyleProbe(): Promise<number[]> {
  const rows = [...scroller.querySelectorAll('.channels li')];
  const costs: number[] = [];
  for (let i = 0; i < 150; i++) {
    const el = rows[rand(rows.length)];
    // A class the sidebar's styles select on, so the invalidation is a real one.
    el.classList.toggle('unread');
    const t0 = performance.now();
    void scroller.scrollHeight;
    el.getBoundingClientRect();
    costs.push(performance.now() - t0);
    if (i % 10 === 9) await frame();
  }
  return costs;
}

// What one store change costs on the main thread: Vue's render and patch
// (to nextTick), then style and layout (a forced read). Batches of 20, since
// Safari and Firefox round performance.now() to a millisecond: each sample is
// a batch's mean in ms per op, so the p95 and max here are of batches, and one
// slow op in twenty does not show as a tail.
async function costOf(
  change: (i: number) => void,
): Promise<{ render: number[]; layout: number[] }> {
  const render: number[] = [];
  const layout: number[] = [];
  for (let batch = 0; batch < 15; batch++) {
    let r = 0;
    let l = 0;
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      change(batch * 20 + i);
      await nextTick();
      const t1 = performance.now();
      void scroller.scrollHeight;
      scroller.firstElementChild?.getBoundingClientRect();
      const t2 = performance.now();
      r += t1 - t0;
      l += t2 - t1;
    }
    render.push(r / 20);
    layout.push(l / 20);
    await frame();
  }
  return { render, layout };
}

async function run(): Promise<void> {
  seed();
  // Mounting the list, style and layout included: what a phone pays each time
  // it comes back to the list. Five times over, the last one kept mounted.
  const host = document.getElementById('sidebar')!;
  const mounts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const app = createApp(BufferList);
    app.use(pinia);
    app.use(
      createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:p(.*)*', component: { render: () => null } }],
      }),
    );
    const start = performance.now();
    app.mount(host);
    void host.offsetHeight;
    mounts.push(performance.now() - start);
    if (i < 4) app.unmount();
  }
  report.mountMs = mounts.map((ms) => Math.round(ms * 10) / 10);
  await sleep(300);
  scroller = document.querySelector('.buffer-list') as HTMLElement;
  report.domRows = scroller.querySelectorAll('.channels li').length;
  report.domNodes = document.querySelectorAll('*').length;
  // ?drop=a|b drops every rule whose selector holds one of them, to find the
  // rule a cost comes from. variant=nohas is drop=:has( by its old name.
  const drop = (q.get('drop') ?? '').split('|').filter(Boolean);
  if (VARIANT === 'nohas') drop.push(':has(');
  if (drop.length) {
    report.drop = drop;
    report.droppedRules = dropRules(drop);
  }
  // ?inject=<css> adds a stylesheet after the app's, to try a rule out.
  const inject = q.get('inject');
  if (inject) {
    report.inject = inject;
    document.head.appendChild(document.createElement('style')).textContent = inject;
  }
  await sleep(700);

  // ?static=1: a fixed spread of row states and nothing else, for a
  // screenshot to compare one build of the list against another.
  if (q.get('static')) {
    keys.forEach((key, i) => {
      const buf = buffers.buffers[key];
      if (i % 5 === 1) buf.unread = i;
      if (i % 7 === 2) buf.highlighted = 1 + (i % 3);
      if (i % 11 === 3) buf.joined = false;
    });
    const last = networks.networks[networks.networks.length - 1];
    networks.states[last.id] = { state: 'disconnected' } as never;
    networks.networks[Math.floor(NETS / 2)].collapsed = true;
    useCategoriesStore().sectionCollapsed.friends = true;
    await nextTick();
    log('STATIC');
    return;
  }

  const scenarios: Record<string, unknown> = {};
  const finish = async () => {
    report.scenarios = scenarios;
    log('\nDONE');
    try {
      await fetch('/report', { method: 'POST', body: JSON.stringify(report) });
      log('reported');
    } catch (err) {
      log(`report failed: ${String(err)}`);
    }
  };
  const step = async (name: string, fn: () => Promise<number[]>) => {
    log(`running ${name}…`);
    scenarios[name] = stats(await fn());
    log(`  ${JSON.stringify(scenarios[name])}`);
    await sleep(300);
  };

  // ?probe=switch: where a change of buffer spends its time. The class change
  // by hand, then through the store, to rows in view and to any row.
  if (q.get('probe') === 'switch') {
    const lis = [...scroller.querySelectorAll('.channels li')];
    const probe = async (name: string, change: (i: number) => void) => {
      log(`running ${name}…`);
      const c = await costOf(change);
      scenarios[`${name}:script(ms)`] = stats(c.render);
      scenarios[`${name}:layout(ms)`] = stats(c.layout);
      log(`  script ${JSON.stringify(stats(c.render))}`);
      log(`  layout ${JSON.stringify(stats(c.layout))}`);
      await sleep(200);
    };
    const near = keys.slice(1, 12);
    let last: Element | null = scroller.querySelector('.channels li.active');
    const rawTo = (el: Element) => {
      last?.classList.remove('active');
      el.classList.add('active');
      last = el;
    };
    // The class alone, by hand: no Vue, no scroll.
    await probe('raw-far', () => rawTo(lis[rand(lis.length)]));
    const nearLis = lis.slice(1, 11);
    await probe('raw-near', (i) => rawTo(nearLis[i % nearLis.length]));
    last?.classList.remove('active');
    if (q.get('only') === 'raw') {
      return finish();
    }
    // Through the store: the row's re-render and its class change. The list
    // also scrolls the row into view, after this is timed, so the scroll is
    // not in these numbers; `switching` in the full run has its frames.
    await probe('store-near', (i) => (networks.activeKey = near[i % near.length]));
    await probe('store-far', () => (networks.activeKey = keys[rand(keys.length)]));
    return finish();
  }

  // ?probe=scans: the other walks over every buffer, outside the list, in
  // microseconds per call. Called bare: a caller inside a computed also pays
  // Vue for tracking each buffer it reads.
  if (q.get('probe') === 'scans') {
    const time = async (name: string, op: (i: number) => unknown) => {
      // Enough calls for a batch to span 20ms, where the clock has only
      // millisecond steps. Sizing it warms the call up too.
      let calls = 1;
      for (;;) {
        const t0 = performance.now();
        for (let i = 0; i < calls; i++) op(i);
        if (performance.now() - t0 >= 20 || calls >= 1 << 20) break;
        calls *= 2;
      }
      const samples: number[] = [];
      for (let batch = 0; batch < 15; batch++) {
        const t0 = performance.now();
        for (let i = 0; i < calls; i++) op(i);
        samples.push(((performance.now() - t0) * 1000) / calls);
        await breath();
      }
      scenarios[`${name}(us)`] = stats(samples);
      log(`${name} x${calls} ${JSON.stringify(scenarios[`${name}(us)`])}`);
    };
    const pins = usePinsStore();
    const anyBuf = () => buffers.buffers[keys[rand(keys.length)]];
    // The app badge and the highlight chip: one highlight lands, the total is read.
    await time('totalHighlights', () => {
      anyBuf().highlighted += 1;
      return buffers.totalHighlights;
    });
    // A channel's highlight: a DM's leaves this total as it was, unread.
    const channels = keys.filter((key) => key.includes('::#'));
    await time('channelHighlights', (i) => {
      buffers.buffers[channels[i % channels.length]].highlighted += 1;
      return buffers.channelHighlights;
    });
    // A step of keyboard navigation, and the quick switcher's list.
    await time('flattenBufferOrder', () =>
      flattenBufferOrder({
        networks: networks.networks,
        buffers,
        pins,
        favorites: sidebarSectionOrder(),
      }),
    );
    // Threads, the page title and the route resolve a buffer by its id.
    await time('byId', () => buffers.byId(1 + rand(nextId - 1)));
    // A name in the server's spelling, then in another case: the second
    // falls back to a walk. The names are picked before the clock starts.
    const names = keys.map((key) => {
      const { networkId, target } = buffers.buffers[key];
      return { networkId, target, upper: target.toUpperCase() };
    });
    await time('findByTarget-exact', (i) => {
      const n = names[i % names.length];
      return buffers.findByTarget(n.networkId, n.target);
    });
    await time('findByTarget-folded', (i) => {
      const n = names[i % names.length];
      return buffers.findByTarget(n.networkId, n.upper);
    });
    return finish();
  }

  await step('idle', () => frames(() => {}));
  await step('scroll', () => frames(scrollStep));
  await step('traffic', async () => {
    const stop = traffic();
    const d = await frames(() => {});
    stop();
    return d;
  });
  await step('scroll+traffic', async () => {
    const stop = traffic();
    const d = await frames(scrollStep);
    stop();
    return d;
  });
  await step('switching', async () => {
    const timer = setInterval(() => (networks.activeKey = keys[rand(keys.length)]), 100);
    const d = await frames(() => {});
    clearInterval(timer);
    return d;
  });
  clearUnread();
  await sleep(200);
  await step('layoutProbe(ms)', layoutProbe);
  // With a third of the list unread: the edge measurement reads every one.
  keys.forEach((key, i) => (buffers.buffers[key].unread = i % 3 === 0 ? 2 : 0));
  await sleep(200);
  await step('layoutProbe-busy(ms)', layoutProbe);
  await step('scroll-busy', () => frames(scrollStep));
  await step('rawStyleProbe(ms)', rawStyleProbe);

  clearUnread();
  await sleep(200);
  const cost = async (name: string, change: (i: number) => void) => {
    log(`running cost:${name}…`);
    const c = await costOf(change);
    scenarios[`cost:${name}:render(ms)`] = stats(c.render);
    scenarios[`cost:${name}:layout(ms)`] = stats(c.layout);
    log(`  render ${JSON.stringify(stats(c.render))}`);
    log(`  layout ${JSON.stringify(stats(c.layout))}`);
    await sleep(200);
  };
  await cost('unread', () => {
    const buf = buffers.buffers[keys[rand(keys.length)]];
    buf.unread = buf.unread ? 0 : 1;
  });
  // A row already unread gets another line: its class does not change.
  const busy = buffers.buffers[keys[Math.min(3, keys.length - 1)]];
  busy.unread = 1;
  await nextTick();
  await cost('unread-count', () => (busy.unread += 1));
  // The active key alone: what the list pays to move its selection. A real
  // visit also clears the buffer's unread, which is the `unread` cost above.
  await cost('switch', () => (networks.activeKey = keys[rand(keys.length)]));
  await cost('noop', () => {});

  // Where the time goes, where the browser can say (Chrome's self-profiling
  // API): self time by function over a run of unread changes.
  const Profiler = (window as unknown as { Profiler?: new (o: object) => { stop(): Promise<any> } })
    .Profiler;
  if (Profiler && q.get('profile')) {
    const what = q.get('profile');
    const profiler = new Profiler({ sampleInterval: 1, maxBufferSize: 100000 });
    for (let i = 0; i < 400; i++) {
      if (what === 'switch') networks.activeKey = keys[rand(keys.length)];
      else {
        const buf = buffers.buffers[keys[rand(keys.length)]];
        buf.unread = buf.unread ? 0 : 1;
      }
      await nextTick();
    }
    const trace = await profiler.stop();
    const self = new Map<string, number>();
    const total = new Map<string, number>();
    for (const sample of trace.samples) {
      let id = sample.stackId;
      let top = true;
      const seen = new Set<string>();
      while (id != null) {
        const node = trace.stacks[id];
        const f = trace.frames[node.frameId];
        const name = `${f.name || '(anon)'}:${f.line ?? ''}`;
        if (top) self.set(name, (self.get(name) ?? 0) + 1);
        if (!seen.has(name)) total.set(name, (total.get(name) ?? 0) + 1);
        seen.add(name);
        top = false;
        id = node.parentId;
      }
    }
    const topOf = (m: Map<string, number>) =>
      [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
    report.profile = { samples: trace.samples.length, self: topOf(self), total: topOf(total) };
  }

  await finish();
}

run().catch(async (err) => {
  (report.errors as string[]).push(`run: ${String(err?.stack || err)}`);
  log(String(err?.stack || err));
  await fetch('/report', { method: 'POST', body: JSON.stringify(report) }).catch(() => {});
});
