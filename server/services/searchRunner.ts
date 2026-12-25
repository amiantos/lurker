// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Runs free-text reads of `messages` in a child process on a read-only
// connection, one at a time: better-sqlite3 is synchronous and a long search
// blocks the event loop (#1302).
//
// A process, not a worker thread: better-sqlite3 has no interrupt and
// worker.terminate() waits for the native call to return; SIGKILL does not.

import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATABASE_FILE } from '../db/index.js';
import {
  searchMessagesSql,
  searchRowsToEvents,
  type MessageEventWithNetwork,
  type SearchMessagesOptions,
} from '../db/messages.js';
import { envInt } from '../utils/envInt.js';

/** Counted from when the search was asked, waiting included: a long read
 *  holds back WAL checkpoints. Env: `LURKER_SEARCH_TIME_LIMIT_MS`. */
export const SEARCH_TIME_LIMIT_MS = 30_000;
/** One more displaces the owner's oldest waiting search. */
export const MAX_WAITING_PER_OWNER = 4;
export const MAX_WAITING = 64;
const SEARCH_IDLE_EXIT_MS = 5 * 60_000;
const SLOW_SEARCH_LOG_MS = 1000;
/** setTimeout's ceiling: past it a delay overflows and fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const CHILD_ENTRY = fileURLToPath(new URL('../searchProcess.ts', import.meta.url));

export type SearchErrorCode =
  | 'search_timeout'
  /** Its asker went away, or a newer search of the same owner displaced it. */
  | 'search_aborted'
  | 'search_busy'
  /** The statement threw, or the process died. */
  | 'search_failed';

export interface SearchError extends Error {
  code: SearchErrorCode;
}

function searchError(code: SearchErrorCode, message: string): SearchError {
  const err = new Error(message) as SearchError;
  err.code = code;
  return err;
}

export interface SearchRunOptions {
  signal?: AbortSignal;
  /** A user id; turns and the waiting bound are per owner. Absent, the search
   *  shares one ownerless turn. */
  owner?: number;
  /** For the log: which filters, never their values. */
  shape?: string;
}

interface Job {
  id: number;
  sql: string;
  params: Array<string | number>;
  shape: string;
  owner: number | null;
  resolve: (rows: unknown[]) => void;
  reject: (err: SearchError) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  askedAt: number;
  deadline: ReturnType<typeof setTimeout>;
  startedAt?: number;
  proc?: ChildProcess;
  /** Set when the child was killed for this job, so its exit is not read as a crash. */
  stopped?: 'search_timeout' | 'search_aborted';
}

let child: ChildProcess | null = null;
let running: Job | null = null;
let idle: ReturnType<typeof setTimeout> | null = null;
const queue: Job[] = [];
let nextId = 1;
/** Job id of each owner's last started search. */
const lastServed = new Map<number | null, number>();
let exitHooked = false;

function timeLimitMs(): number {
  const ms = envInt('LURKER_SEARCH_TIME_LIMIT_MS', SEARCH_TIME_LIMIT_MS) || SEARCH_TIME_LIMIT_MS;
  return Math.min(ms, MAX_TIMER_MS);
}

function settle(job: Job): void {
  clearTimeout(job.deadline);
  if (job.onAbort) job.signal?.removeEventListener('abort', job.onAbort);
}

// Whether `proc` keeps this process's event loop alive.
function hold(proc: ChildProcess, on: boolean): void {
  const channel = proc.channel as { ref?: () => void; unref?: () => void } | null | undefined;
  if (on) {
    proc.ref();
    channel?.ref?.();
  } else {
    proc.unref();
    channel?.unref?.();
  }
}

function start(): ChildProcess {
  // 'exit' covers the exits this process makes itself; the child watches for
  // the parent's SIGKILL (searchProcess.ts).
  if (!exitHooked) {
    exitHooked = true;
    process.on('exit', () => {
      (running?.proc ?? child)?.kill('SIGKILL');
      child?.kill('SIGKILL');
    });
  }
  const proc = fork(CHILD_ENTRY, [DATABASE_FILE, String(process.pid)], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  // An idle child must not keep this process alive; it is held only while a search runs.
  hold(proc, false);
  proc.on('message', (reply: { id: number; rows?: unknown[]; error?: string }) => {
    const job = running;
    if (!job || reply.id !== job.id) return;
    finish();
    const took = Date.now() - job.startedAt!;
    if (took >= SLOW_SEARCH_LOG_MS) console.warn(`[search] took ${took}ms (${job.shape})`);
    if (reply.rows) job.resolve(reply.rows);
    else job.reject(searchError('search_failed', reply.error || 'search failed'));
    pump();
  });
  const gone = (why: string) => {
    if (child === proc) child = null;
    const job = running;
    // The running job may belong to the next process.
    if (!job || job.proc !== proc) return;
    finish();
    const took = Date.now() - job.startedAt!;
    if (job.stopped === 'search_timeout') {
      console.warn(`[search] stopped after ${took}ms, past the time limit (${job.shape})`);
      job.reject(searchError('search_timeout', 'search took too long'));
    } else if (job.stopped === 'search_aborted') {
      if (took >= SLOW_SEARCH_LOG_MS)
        console.warn(`[search] abandoned by its asker after ${took}ms (${job.shape})`);
      job.reject(searchError('search_aborted', 'search abandoned'));
    } else {
      console.warn(`[search] the search process ${why} mid-search (${job.shape})`);
      job.reject(searchError('search_failed', 'search failed'));
    }
    pump();
  };
  proc.on('exit', (code, signal) => gone(`exited (${signal ?? code})`));
  proc.on('error', (err) => gone(`failed (${err.message})`));
  return proc;
}

function finish(): void {
  if (running) {
    settle(running);
    if (running.proc) hold(running.proc, false);
  }
  running = null;
}

function stop(job: Job, why: 'search_timeout' | 'search_aborted'): void {
  if (running !== job || job.stopped) return;
  job.stopped = why;
  // Nothing more is sent to a dying process. The job stays the running one
  // until the process exits or, the kill having lost a race, answers.
  if (child === job.proc) child = null;
  job.proc?.kill('SIGKILL');
}

function dropWaiting(job: Job, code: SearchErrorCode, message: string): boolean {
  const at = queue.indexOf(job);
  if (at === -1) return false;
  queue.splice(at, 1);
  settle(job);
  job.reject(searchError(code, message));
  return true;
}

// The waiting job whose owner was served longest ago; among one owner's, the oldest.
function takeNext(): Job | undefined {
  let pick = -1;
  let pickServed = Infinity;
  for (let i = 0; i < queue.length; i++) {
    const served = lastServed.get(queue[i].owner) ?? 0;
    if (served < pickServed) {
      pick = i;
      pickServed = served;
    }
  }
  return pick === -1 ? undefined : queue.splice(pick, 1)[0];
}

function pump(): void {
  if (running) return;
  const job = takeNext();
  if (!job) {
    lastServed.clear();
    idle ??= setTimeout(() => {
      idle = null;
      if (running || queue.length) return;
      child?.kill('SIGKILL');
      child = null;
    }, SEARCH_IDLE_EXIT_MS);
    idle.unref();
    return;
  }
  if (idle) clearTimeout(idle);
  idle = null;
  running = job;
  lastServed.set(job.owner, job.id);
  job.startedAt = Date.now();
  try {
    child ??= start();
    job.proc = child;
    hold(child, true);
    child.send({ id: job.id, sql: job.sql, params: job.params });
  } catch (err) {
    finish();
    child = null;
    job.reject(searchError('search_failed', err instanceof Error ? err.message : 'search failed'));
    pump();
  }
}

/**
 * Rejects with a SearchError. An aborted `signal` drops a waiting search and
 * kills a running one.
 */
export function runSearchQuery(
  sql: string,
  params: Array<string | number>,
  opts: SearchRunOptions = {},
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const { signal } = opts;
    if (signal?.aborted) {
      reject(searchError('search_aborted', 'search abandoned'));
      return;
    }
    const owner = opts.owner ?? null;
    const mine = queue.filter((q) => q.owner === owner);
    if (mine.length >= MAX_WAITING_PER_OWNER)
      dropWaiting(mine[0], 'search_aborted', 'search displaced by a newer one');
    if (queue.length >= MAX_WAITING) {
      reject(searchError('search_busy', 'too many searches are waiting'));
      return;
    }
    const job: Job = {
      id: nextId++,
      sql,
      params,
      shape: opts.shape ?? 'query',
      owner,
      resolve,
      reject,
      signal,
      askedAt: Date.now(),
      deadline: setTimeout(() => {
        if (dropWaiting(job, 'search_timeout', 'search took too long')) {
          console.warn(
            `[search] gave up waiting for a turn after ${timeLimitMs()}ms (${job.shape})`,
          );
        } else {
          stop(job, 'search_timeout');
        }
      }, timeLimitMs()),
    };
    if (signal) {
      job.onAbort = () => {
        if (!dropWaiting(job, 'search_aborted', 'search abandoned')) stop(job, 'search_aborted');
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
    }
    queue.push(job);
    pump();
  });
}

// Filter names only, never their values: a hosted log must not collect what users search for.
function shapeOf(opts: SearchMessagesOptions): string {
  const parts: string[] = [];
  if (typeof opts.query === 'string' && opts.query.trim()) parts.push('text');
  if (opts.target) parts.push('in:');
  if (opts.networkId) parts.push('on:');
  if (opts.nick || opts.nicks?.length) parts.push('from:');
  if (opts.matched) parts.push('highlights');
  if (opts.before) parts.push('older page');
  return parts.join(' + ') || 'query';
}

/** db/messages.ts's searchMessages, with the statement run off the event loop. */
export async function searchMessagesOffLoop(
  userId: number,
  opts: SearchMessagesOptions = {},
  signal?: AbortSignal,
): Promise<MessageEventWithNetwork[]> {
  // Built here: the network and buffer lookups are the access boundary, which stays in the server.
  const built = searchMessagesSql(userId, opts);
  if (!built) return [];
  const rows = await runSearchQuery(built.sql, built.params, {
    signal,
    owner: userId,
    shape: shapeOf(opts),
  });
  return searchRowsToEvents(rows);
}

/** Null for an error that is not the runner's, or an abort nobody is left to hear. */
export function searchErrorResponse(err: unknown): { status: number; error: string } | null {
  switch ((err as { code?: string } | null)?.code) {
    case 'search_timeout':
      return { status: 503, error: 'search took too long' };
    case 'search_busy':
      return { status: 503, error: 'search is busy, try again' };
    default:
      return null;
  }
}

export function stopSearchRunner(): void {
  for (const job of queue.splice(0)) {
    settle(job);
    job.reject(searchError('search_aborted', 'search stopped'));
  }
  if (idle) clearTimeout(idle);
  idle = null;
  // Marked aborted so the exit is not logged as a crash.
  if (running) stop(running, 'search_aborted');
  child?.kill('SIGKILL');
  child = null;
}
