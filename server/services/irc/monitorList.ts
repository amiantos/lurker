// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// One connection's MONITOR list, shared by Lurker's own nicks and every
// attached bouncer client's. Merges them and sends the network only the
// difference, as soju's updateMonitor does (upstream.go). Keeps the last answer
// per nick, since the network needn't answer again for a nick already listed.

export interface MonitorHolder {
  /** Oldest first. */
  monitorTargets(): Iterable<string>;
  /** Nicks that didn't fit under the network's limit, so aren't watched. */
  onMonitorDropped(nicks: string[], limit: number): void;
}

export interface MonitorSync {
  added: string[];
  /** Lurker's own nicks that didn't fit under the limit. */
  skipped: string[];
  /** The limit this sync kept to: the network's, or lower once it refused a nick. */
  limit: number;
}

// Bytes of targets on one line: room for the command, CRLF and one more long
// nick under the 512-byte line limit.
const MAX_TARGET_BYTES = 400;

export function packTargets(nicks: string[], maxBytes = MAX_TARGET_BYTES): string[] {
  const lists: string[] = [];
  let current = '';
  for (const nick of nicks) {
    const next = current ? `${current},${nick}` : nick;
    if (current && Buffer.byteLength(next) > maxBytes) {
      lists.push(current);
      current = nick;
    } else {
      current = next;
    }
  }
  if (current) lists.push(current);
  return lists;
}

export class MonitorList {
  // Keyed by folded nick. `online` is null until the network answers. `slot`
  // is how many nicks were listed when this one was added.
  private readonly listed = new Map<
    string,
    { nick: string; online: boolean | null; slot: number }
  >();
  private readonly holders = new Set<MonitorHolder>();
  // How many nicks the network takes. ISUPPORT can overstate it: a connect
  // command's MONITOR + shares the list, and a server can cap a list it
  // advertises as unlimited.
  private cap = Infinity;
  private statusQueued = false;
  private readonly send: (line: string) => void;

  constructor(send: (line: string) => void) {
    this.send = send;
  }

  addHolder(holder: MonitorHolder): void {
    this.holders.add(holder);
  }

  removeHolder(holder: MonitorHolder): boolean {
    return this.holders.delete(holder);
  }

  /** Null if listed but unanswered, undefined if not listed. */
  status(nick: string): boolean | null | undefined {
    return this.listed.get(fold(nick))?.online;
  }

  /** 730 is online, 731 offline. */
  noteStatus(nicks: string[], online: boolean): void {
    for (const nick of nicks) {
      const entry = this.listed.get(fold(nick));
      if (entry) entry.online = online;
    }
  }

  /**
   * 734: the network's list was full at the refused nick's slot, so that
   * becomes the cap. Without a cap every sync would resend the refused nicks
   * and draw another 734. The slot and not the current size, which a removal
   * since the add would leave too low.
   */
  noteRefused(nicks: string[]): void {
    let slot = Infinity;
    for (const nick of nicks) {
      const entry = this.listed.get(fold(nick));
      if (!entry) continue;
      slot = Math.min(slot, entry.slot);
      this.listed.delete(fold(nick));
    }
    if (slot !== Infinity) this.cap = slot;
  }

  /** One MONITOR S per turn; a client may send a MONITOR + per nick. */
  requestStatus(): void {
    if (this.statusQueued) return;
    this.statusQueued = true;
    queueMicrotask(() => {
      this.statusQueued = false;
      if (this.listed.size > 0) this.send('MONITOR S');
    });
  }

  /** The network's list goes with the socket. */
  reset(): void {
    this.listed.clear();
    this.cap = Infinity;
  }

  /**
   * Removes unwanted nicks first to make room, then adds new ones, Lurker's
   * first, up to `limit` or the lower cap a 734 showed.
   */
  sync(own: Iterable<string>, limit: number): MonitorSync {
    const wanted = new Map<string, string>();
    const ownKeys = new Set<string>();
    for (const nick of own) {
      if (!nick) continue;
      const key = fold(nick);
      if (!wanted.has(key)) wanted.set(key, nick);
      ownKeys.add(key);
    }
    const wantedBy = new Map<string, Array<[MonitorHolder, string]>>();
    for (const holder of this.holders) {
      for (const nick of holder.monitorTargets()) {
        if (!nick) continue;
        const key = fold(nick);
        if (!wanted.has(key)) wanted.set(key, nick);
        const askers = wantedBy.get(key);
        if (askers) askers.push([holder, nick]);
        else wantedBy.set(key, [[holder, nick]]);
      }
    }

    const removed: string[] = [];
    for (const [key, entry] of this.listed) {
      if (wanted.has(key)) continue;
      this.listed.delete(key);
      removed.push(entry.nick);
    }

    const room = Math.min(limit, this.cap);
    const added: string[] = [];
    const skipped: string[] = [];
    const dropped = new Map<MonitorHolder, string[]>();
    for (const [key, nick] of wanted) {
      if (this.listed.has(key)) continue;
      if (this.listed.size >= room) {
        if (ownKeys.has(key)) skipped.push(nick);
        for (const [holder, asSent] of wantedBy.get(key) ?? []) {
          const nicks = dropped.get(holder);
          if (nicks) nicks.push(asSent);
          else dropped.set(holder, [asSent]);
        }
        continue;
      }
      this.listed.set(key, { nick, online: null, slot: this.listed.size });
      added.push(nick);
    }

    for (const targets of packTargets(removed)) this.send(`MONITOR - ${targets}`);
    for (const targets of packTargets(added)) this.send(`MONITOR + ${targets}`);
    // A network need not answer an add with the nick's state, so ask (#302).
    if (added.length > 0) this.requestStatus();
    for (const [holder, nicks] of dropped) holder.onMonitorDropped(nicks, room);
    return { added, skipped, limit: room };
  }
}

// toLowerCase, not the network's casemapping, to match trackedPeers.
function fold(nick: string): string {
  return nick.toLowerCase();
}
