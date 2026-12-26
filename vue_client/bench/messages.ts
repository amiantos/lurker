// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// A standalone benchmark of the message list (#1639): the real component over
// a seeded buffer, no server and no socket. It opens the buffer, feeds it
// lines, pages history in and scrolls it, and POSTs what each cost to /report
// (tools/bench-serve.py), printing the numbers on the page too.
//
// Query: ?rows=500&previews=1&label=safari&secs=4&only=a|b&profile=append.
// See README.md.

import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import '../src/assets/main.css';
import MessageList from '../src/components/messages/MessageList.vue';
import { useNetworksStore } from '../src/stores/networks.js';
import { useBuffersStore } from '../src/stores/buffers.js';
import { useSettingsStore } from '../src/stores/settings.js';
import { useConfigStore } from '../src/stores/config.js';
import { primePreviews, previewRevision } from '../src/composables/useLinkPreview.js';
import {
  breath,
  costOf,
  displayPeriod,
  dropRules,
  frame,
  frameStats,
  sleep,
  stats,
} from './lib.js';

const q = new URLSearchParams(location.search);
const num = (name: string, fallback: number, min: number) => {
  const n = Number(q.get(name) || fallback);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
};
// 500 is the most a buffer holds: past it the first line in trims the rest.
const ROWS = Math.min(500, num('rows', 500, 20));
const SECS = num('secs', 4, 1);
const PREVIEWS = q.get('previews') === '1';
const LABEL = q.get('label') ?? 'unlabelled';
const ONLY = (q.get('only') ?? '').split('|').filter(Boolean);
const out = document.getElementById('out')!;
const log = (line: string) => (out.textContent += `\n${line}`);

const report: Record<string, unknown> = {
  page: 'messages',
  label: LABEL,
  rows: ROWS,
  previews: PREVIEWS,
  ua: navigator.userAgent,
  errors: [] as string[],
};
window.addEventListener('error', (e) => (report.errors as string[]).push(String(e.message)));
window.addEventListener('unhandledrejection', (e) =>
  (report.errors as string[]).push(`rejection: ${String(e.reason)}`),
);

// A run with the window out of view is not a measurement: the browser slows
// the page and gives it no frames. Said in the report, not left to be guessed.
report.hidden = false;
let started = false;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' && started && !report.done) report.hidden = true;
});

// Time spent inside reads of computed style, which is where the list forces
// layout after it draws (its nick column measurement): the part of a change's
// script time that is the browser laying the rows out.
let styleMs = 0;
// Only inside a timed window: the list looks again a frame later, off the clock.
let onClock = false;
const realComputedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = (el: Element, pseudo?: string | null) =>
  new Proxy(realComputedStyle(el, pseudo), {
    get(target, key) {
      const t0 = performance.now();
      const value = Reflect.get(target, key);
      if (onClock) styleMs += performance.now() - t0;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
// The list measures its columns from its cells' boxes, which lays the rows out
// just as a style read does.
const realRect = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function (this: Element) {
  const t0 = performance.now();
  const rect = realRect.call(this);
  if (onClock) styleMs += performance.now() - t0;
  return rect;
};

// ---- the server's side of previews ----------------------------------------

// Pictures made here, so nothing leaves the page: each a real JPEG the browser
// has to decode.
async function pictures(count: number): Promise<Blob[]> {
  const blobs: Blob[] = [];
  for (let i = 0; i < count; i++) {
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    const ctx = canvas.getContext('2d')!;
    const fill = ctx.createLinearGradient(0, 0, 1200, 800);
    fill.addColorStop(0, `hsl(${i * 47} 70% 45%)`);
    fill.addColorStop(1, `hsl(${i * 47 + 120} 70% 30%)`);
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, 1200, 800);
    for (let dot = 0; dot < 400; dot++) {
      ctx.fillStyle = `hsl(${(dot * 13 + i * 31) % 360} 80% 60% / 0.5)`;
      ctx.fillRect((dot * 97 + i * 53) % 1200, (dot * 61) % 800, 30, 30);
    }
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    blobs.push(blob!);
  }
  return blobs;
}

let pics: Blob[] = [];
// A URL of its own for each preview: a browser decodes a picture once per URL,
// and a channel's links are not all the same picture.
const picUrls = new Map<string, string>();
const picFor = (url: string, n: number) => {
  let made = picUrls.get(url);
  if (!made) picUrls.set(url, (made = URL.createObjectURL(pics[n % pics.length])));
  return made;
};
// Held answers, when a scenario wants to say when a preview lands.
let hold = false;
let held: (() => void)[] = [];
const release = () => {
  const waiting = held;
  held = [];
  for (const go of waiting) go();
};

function previewFor(url: string) {
  const n = Number(/(\d+)/.exec(url.split('/').pop() ?? '')?.[1] ?? 0);
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  if (url.endsWith('.jpg')) {
    return {
      url,
      status: 'ok',
      kind: 'image',
      src: picFor(url, n),
      thumbWidth: 1200,
      thumbHeight: 800,
      mime: 'image/jpeg',
      expiresAt,
    };
  }
  return {
    url,
    status: 'ok',
    kind: 'page',
    title: `A story with a headline of the usual length, number ${n}`,
    description:
      'The description a site gives of its page: a sentence or two of summary, long enough to wrap onto a second line in the card.',
    siteName: 'news.example',
    thumb: picFor(url, n),
    thumbWidth: 1200,
    thumbHeight: 800,
    expiresAt,
  };
}

// Nothing here has a server: the preview resolver is answered from the page,
// and every other API call gets an empty 200 (a 401 would send the page to a
// login screen).
const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes('/api/')) return realFetch(input, init);
  if (!url.includes('/api/link-preview/resolve')) return new Response('{}', { status: 200 });
  const { urls } = JSON.parse(String(init?.body ?? '{}')) as { urls: string[] };
  // The answer is made before it is held: making it is the server's work.
  const answer = new Response(JSON.stringify({ previews: urls.map(previewFor) }), { status: 200 });
  if (hold) await new Promise<void>((r) => held.push(r));
  return answer;
};

// ---- seed -----------------------------------------------------------------

const pinia = createPinia();
setActivePinia(pinia);
const networks = useNetworksStore();
const buffers = useBuffersStore();
const settings = useSettingsStore();

// The same lines every run: a small seeded generator, not Math.random.
let state = 20261208;
const next = (n: number) => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};

const NICKS = Array.from({ length: 40 }, (_, i) => `${['ada', 'brook', 'cy', 'dee'][i % 4]}${i}`);
const WORDS =
  'the of and to a in is it you that he was for on are with as his they be at one have this from or had by not but what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part'.split(
    ' ',
  );
const sentence = (words: number) =>
  Array.from({ length: words }, () => WORDS[next(WORDS.length)]).join(' ');

let nextId = 1;
let clock = Date.UTC(2026, 11, 1, 9, 0, 0);
let urlSeq = 0;
const toggles = { inlineMedia: PREVIEWS, linkPreviews: PREVIEWS };

type Kind = 'any' | 'text' | 'image' | 'page';
interface Line {
  id: number;
  networkId: number;
  target: string;
  nick: string;
  userhost: string;
  time: string;
  type: string;
  text?: string;
}
function line(target: string, kind: Kind = 'any'): Line {
  const nick = NICKS[next(NICKS.length)];
  clock += 1000 + next(90_000);
  const base = {
    id: nextId++,
    networkId: 1,
    target,
    nick,
    userhost: `${nick}!~${nick}@host.example`,
    time: new Date(clock).toISOString(),
  };
  const roll = kind === 'any' ? next(100) : -1;
  if (kind === 'image' || (roll >= 0 && roll < 4)) {
    return { ...base, type: 'message', text: `look https://img.example/pic-${urlSeq++}.jpg` };
  }
  if (kind === 'page' || (roll >= 4 && roll < 8)) {
    return {
      ...base,
      type: 'message',
      text: `${sentence(4)} https://news.example/story-${urlSeq++} ${sentence(3)}`,
    };
  }
  if (roll >= 8 && roll < 14) return { ...base, type: 'join' };
  if (roll >= 14 && roll < 18) return { ...base, type: 'quit', text: 'Ping timeout: 240 seconds' };
  if (roll >= 18 && roll < 20) return { ...base, type: 'part', text: '' };
  if (roll >= 20 && roll < 23) return { ...base, type: 'action', text: sentence(5) };
  if (roll >= 23 && roll < 31) {
    return { ...base, type: 'message', text: `${NICKS[next(NICKS.length)]}: ${sentence(8)}` };
  }
  // Most lines are short; one in ten wraps.
  return {
    ...base,
    type: 'message',
    text: sentence(next(10) === 0 ? 40 + next(30) : 3 + next(14)),
  };
}

const texts = (events: { text?: string }[]) => events.map((e) => e.text);

function fill(target: string, id: number, rows: number) {
  const buf = buffers.ensure(1, target, id)!;
  const events = Array.from({ length: rows }, () => line(target));
  buf.messages = events as never;
  buf.members = NICKS.map((nick) => ({ nick, modes: [], away: false })) as never;
  buf.joined = true;
  buf.hasMoreOlder = false;
  buf.lastReadId = events[events.length - 1].id;
  primePreviews(texts(events), toggles);
  return buf;
}

async function seed(): Promise<void> {
  pics = PREVIEWS ? await pictures(8) : [];
  useConfigStore().features.linkPreviews = PREVIEWS;
  settings.values['chat.inline_media.enabled'] = PREVIEWS;
  settings.values['chat.link_previews.enabled'] = PREVIEWS;
  // ?layout=modern, ?avatars=1: the other ways the list draws its rows.
  if (q.get('layout')) settings.values['look.message.layout'] = q.get('layout')!;
  if (q.get('avatars')) settings.values['look.message.avatars'] = true;
  // ?set=key:value|key:value: any other setting, a number or true/false
  // read as one.
  for (const pair of (q.get('set') ?? '').split('|').filter(Boolean)) {
    const at = pair.indexOf(':');
    if (at < 1) throw new Error(`set: no value in "${pair}"`);
    const raw = pair.slice(at + 1);
    settings.values[pair.slice(0, at)] =
      raw === 'true'
        ? true
        : raw === 'false'
          ? false
          : raw !== '' && !Number.isNaN(Number(raw))
            ? Number(raw)
            : raw;
  }
  report.layout = String(settings.effective('look.message.layout'));
  settings.loaded = true;
  networks.networks = [{ id: 1, name: 'bench', collapsed: false }] as never;
  networks.states = {
    1: { networkId: 1, nick: 'me', state: 'connected', peerPresence: {} },
  } as never;
  fill('#one', 1, ROWS);
  fill('#two', 2, ROWS);
  networks.activeKey = '1::#one';
}

// ---- run ------------------------------------------------------------------

let scroller: HTMLElement;
const readLayout = () => {
  void scroller.scrollHeight;
  scroller.lastElementChild?.getBoundingClientRect();
};
const toBottom = () => (scroller.scrollTop = scroller.scrollHeight);

// Every preview asked for so far has its answer, and the rows have drawn it.
async function settled(): Promise<void> {
  if (!PREVIEWS) return;
  let seen = -1;
  while (seen !== previewRevision.value) {
    seen = previewRevision.value;
    await sleep(120);
  }
  await nextTick();
}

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

async function run(): Promise<void> {
  // A browser may load the page before it shows it: wait to be seen.
  while (document.visibilityState !== 'visible') await sleep(50);
  started = true;
  await seed();
  const host = document.getElementById('chat')!;
  if (q.get('width')) host.style.width = `${num('width', 900, 200)}px`;
  // Opening a full buffer from nothing, style and layout included. Five times
  // over, the last one kept mounted.
  const mounts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const app = createApp(MessageList);
    app.use(pinia);
    app.use(
      createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:p(.*)*', component: { render: () => null } }],
      }),
    );
    await settled();
    const start = performance.now();
    app.mount(host);
    // The list goes to the bottom a tick after it mounts: that is on the clock.
    await nextTick();
    await nextTick();
    void host.offsetHeight;
    mounts.push(performance.now() - start);
    if (i < 4) app.unmount();
  }
  report.mountMs = mounts.map((ms) => Math.round(ms * 10) / 10);
  log(`mount ${JSON.stringify(report.mountMs)}`);
  await sleep(300);
  await settled();
  scroller = document.querySelector('.message-list') as HTMLElement;
  report.domRows = scroller.querySelectorAll('[data-msg-id]').length;
  report.domNodes = scroller.querySelectorAll('*').length;
  report.images = scroller.querySelectorAll('img').length;
  log(`rows ${report.domRows}, nodes ${report.domNodes}, images ${report.images}`);

  // On the report from the start: a failure late in the run keeps what ran.
  const scenarios: Record<string, unknown> = {};
  report.scenarios = scenarios;
  const finish = async () => {
    report.done = true;
    log('\nDONE');
    try {
      await fetch('/report', { method: 'POST', body: JSON.stringify(report) });
      log('reported');
    } catch (err) {
      log(`report failed: ${String(err)}`);
    }
  };
  // ?static=1: the buffer drawn and nothing run, for a screenshot to compare
  // one build of the list against another. ?top=<px> scrolls it there first.
  if (q.get('static')) {
    if (q.get('top')) scroller.scrollTop = Number(q.get('top'));
    await sleep(200);
    // No numbers on the page: two builds' screenshots are compared as files.
    out.textContent = 'STATIC';
    return;
  }

  // ?drop=a|b and ?inject=<css>, as on the sidebar page: to find the rule a
  // cost comes from.
  const drop = (q.get('drop') ?? '').split('|').filter(Boolean);
  if (drop.length) {
    report.drop = drop;
    report.droppedRules = dropRules(drop);
  }
  const inject = q.get('inject');
  if (inject) {
    report.inject = inject;
    document.head.appendChild(document.createElement('style')).textContent = inject;
  }
  if (drop.length || inject) await sleep(300);

  // ?probe=layout: a row put in by hand and the list laid out, with no Vue in
  // it. What the browser alone charges for one more row.
  if (q.get('probe') === 'layout') {
    const last = [...scroller.querySelectorAll(':scope > .line')].at(-1) as HTMLElement | undefined;
    if (!last) throw new Error('probe=layout: no row to copy');
    const style = getComputedStyle(scroller);
    const lay = () => {
      void style.gridTemplateColumns;
      void scroller.scrollHeight;
    };
    const samples: number[] = [];
    for (let batch = 0; batch < 15; batch++) {
      let total = 0;
      for (let i = 0; i < 10; i++) {
        const row = last.cloneNode(true) as HTMLElement;
        lay();
        const t0 = performance.now();
        scroller.appendChild(row);
        lay();
        total += performance.now() - t0;
        row.remove();
      }
      samples.push(total / 10);
      await breath();
    }
    scenarios['raw-append:layout(ms)'] = stats(samples);
    log(`raw-append ${JSON.stringify(stats(samples))}`);
    return finish();
  }

  const wanted = (name: string) => !ONLY.length || ONLY.includes(name);
  const cost = async (
    name: string,
    change: (i: number) => void | Promise<void>,
    shape?: { batches?: number; per?: number },
  ) => {
    if (!wanted(name)) return;
    log(`running ${name}…`);
    styleMs = 0;
    const c = await costOf(
      (i) => {
        onClock = true;
        return change(i);
      },
      () => {
        onClock = false;
        readLayout();
      },
      shape,
    );
    // Of the script time: a mean alone, since it is summed over the run.
    const ops = (shape?.batches ?? 15) * (shape?.per ?? 20);
    scenarios[`${name}:of-which-layout(ms)`] = stats([styleMs / ops]);
    log(`  of which layout ${(styleMs / ops).toFixed(2)}`);
    scenarios[`${name}:script(ms)`] = stats(c.render);
    scenarios[`${name}:layout(ms)`] = stats(c.layout);
    log(`  script ${JSON.stringify(stats(c.render))}`);
    log(`  layout ${JSON.stringify(stats(c.layout))}`);
    await settled();
  };
  const push = (kind: Kind = 'text') => {
    const event = line('#one', kind);
    primePreviews([event.text], toggles);
    buffers.pushMessage(event as never);
  };

  // Going from one full buffer to another: the list stays, its rows change.
  await cost('switch', (i) => void buffers.activate(1, i % 2 ? '#one' : '#two'), {
    batches: 20,
    per: 1,
  });
  buffers.activate(1, '#one');
  await nextTick();
  toBottom();
  await sleep(100);

  // One line of plain text into a full buffer, the reader at the bottom.
  await cost('append', () => push());
  // The pointer going from one row to the next: the hover bar leaves one and
  // is drawn on the other.
  {
    const lines = [...scroller.querySelectorAll(':scope > .line[data-msg-id]')].slice(-40);
    if (!lines.length) throw new Error('hover-row: no rows');
    lines[0].dispatchEvent(
      new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }),
    );
    await nextTick();
    // No bar is no hover in this browser (or the setting off): nothing to time.
    if (!lines[0].querySelector('.row-actions')) throw new Error('hover-row: no bar was drawn');
    await cost('hover-row', (i) => {
      lines[i % lines.length].dispatchEvent(
        new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }),
      );
    });
    scroller.dispatchEvent(new PointerEvent('pointerleave'));
  }
  // The same with the reader scrolled up into history.
  scroller.scrollTop = scroller.scrollHeight / 2;
  await sleep(150);
  // 200 lines, not 300: each one in pushes one out at the top, and the reader
  // must still be in the history at the end.
  await cost('append-scrolled-up', () => push(), { batches: 10 });
  toBottom();
  await sleep(150);
  // Twenty lines in one turn, as a busy channel or a netsplit sends them.
  await cost(
    'burst-20',
    () => {
      for (let i = 0; i < 20; i++) push('any');
    },
    { batches: 20, per: 1 },
  );
  toBottom();
  await sleep(150);

  // A line carrying a link, then its preview landing on the row already drawn.
  if (PREVIEWS && wanted('preview-lands')) {
    log('running preview-lands…');
    const script: number[] = [];
    const layout: number[] = [];
    hold = true;
    styleMs = 0;
    let landing = 0;
    for (let i = 0; i < 20; i++) {
      push(i % 2 ? 'image' : 'page');
      await nextTick();
      readLayout();
      while (!held.length) await sleep(10);
      const before = previewRevision.value;
      const style0 = styleMs;
      onClock = true;
      const t0 = performance.now();
      release();
      while (previewRevision.value === before) await breath();
      await nextTick();
      const t1 = performance.now();
      onClock = false;
      readLayout();
      script.push(t1 - t0);
      layout.push(performance.now() - t1);
      landing += styleMs - style0;
    }
    hold = false;
    scenarios['preview-lands:of-which-layout(ms)'] = stats([landing / 20]);
    scenarios['preview-lands:script(ms)'] = stats(script);
    scenarios['preview-lands:layout(ms)'] = stats(layout);
    log(`  script ${JSON.stringify(stats(script))}`);
    log(`  layout ${JSON.stringify(stats(layout))}`);
  }

  // A page of 50 older lines arriving above what is held.
  if (wanted('prepend-50')) {
    const hist = fill('#hist', 3, ROWS);
    buffers.activate(1, '#hist');
    await nextTick();
    await settled();
    let older = Date.parse(String(hist.messages[0].time));
    log('running prepend-50…');
    const script: number[] = [];
    const layout: number[] = [];
    styleMs = 0;
    for (let i = 0; i < 16; i++) {
      // Off the clock: back to a full buffer with the reader at its top, and
      // the page's lines made.
      if (i) hist.messages = hist.messages.slice(-ROWS);
      await nextTick();
      scroller.scrollTop = 0;
      readLayout();
      await sleep(30);
      const keep = clock;
      older -= 50 * 60_000;
      clock = older;
      const page = Array.from({ length: 50 }, () => line('#hist'));
      clock = keep;
      onClock = true;
      const t0 = performance.now();
      primePreviews(texts(page), toggles);
      buffers.prependHistory(1, '#hist', page as never, true, undefined);
      // The list puts the reader back on their row a tick after it draws.
      await nextTick();
      await nextTick();
      const t1 = performance.now();
      onClock = false;
      readLayout();
      script.push(t1 - t0);
      layout.push(performance.now() - t1);
      await breath();
    }
    const paging = styleMs;
    scenarios['prepend-50:of-which-layout(ms)'] = stats([paging / 16]);
    scenarios['prepend-50:script(ms)'] = stats(script);
    scenarios['prepend-50:layout(ms)'] = stats(layout);
    log(`  script ${JSON.stringify(stats(script))}`);
    await settled();
    buffers.activate(1, '#one');
    await nextTick();
    toBottom();
    await sleep(150);
  }

  // Frames: these need the window in view.
  // The display's period, read before the first frame scenario.
  let period = 0;
  const step = async (name: string, fn: () => Promise<number[]>) => {
    if (!wanted(name)) return;
    if (document.visibilityState !== 'visible') {
      log(`skipped ${name}: window not in view`);
      return;
    }
    log(`running ${name}…`);
    period ||= report.period = await displayPeriod();
    scenarios[name] = frameStats(await fn(), period);
    log(`  ${JSON.stringify(scenarios[name])}`);
    await sleep(300);
  };
  const scrollStep = (elapsed: number) => {
    const span = scroller.scrollHeight - scroller.clientHeight;
    scroller.scrollTop = span * (0.5 + 0.5 * Math.sin(elapsed / 700));
  };
  const traffic = () => {
    const timer = setInterval(() => push('any'), 100);
    return () => clearInterval(timer);
  };
  await step('idle', () => frames(() => {}));
  await step('scroll', () => frames(scrollStep));
  toBottom();
  await sleep(150);
  await step('traffic', async () => {
    const stop = traffic();
    const d = await frames(() => {});
    stop();
    return d;
  });
  await step('scroll-traffic', async () => {
    const stop = traffic();
    const d = await frames(scrollStep);
    stop();
    return d;
  });

  // Where the time goes, where the browser can say (Chrome's self-profiling
  // API): self time by function over a run of one scenario.
  const Profiler = (window as unknown as { Profiler?: new (o: object) => { stop(): Promise<any> } })
    .Profiler;
  const what = q.get('profile');
  if (Profiler && what) {
    toBottom();
    await sleep(150);
    const profiler = new Profiler({ sampleInterval: 1, maxBufferSize: 200000 });
    for (let i = 0; i < (what === 'switch' ? 30 : 300); i++) {
      if (what === 'switch') buffers.activate(1, i % 2 ? '#one' : '#two');
      else push(what === 'append-any' ? 'any' : 'text');
      await nextTick();
      readLayout();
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
      [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50);
    report.profile = {
      what,
      samples: trace.samples.length,
      self: topOf(self),
      total: topOf(total),
    };
  }

  await finish();
}

run().catch(async (err) => {
  (report.errors as string[]).push(`run: ${String(err?.stack || err)}`);
  log(String(err?.stack || err));
  await fetch('/report', { method: 'POST', body: JSON.stringify(report) }).catch(() => {});
});
