// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// In-client notifications: a toast and an optional sound, gated on the server's
// `notify` flag. The raw signals (matched, dm, notifyAlways) only pick the kind.

import { useToastsStore, type ToastKind } from '../stores/toasts.js';
import { useSettingsStore } from '../stores/settings.js';
import { useNetworksStore } from '../stores/networks.js';
import { viewedBuffer } from './useViewedBuffer.js';
import { keyFor } from '../stores/buffers.js';
import { pushReachesThisBrowser } from './usePush.js';
import { claimHiddenSound } from './useTabSiblings.js';
import { META_SEPARATOR } from '../utils/metaLine.js';
import { stripFormatting } from '../../../shared/textMatch.js';

export interface NotifyEvent {
  self?: boolean;
  // Server verdict: the matched/dm/notifyAlways union with the ignore/mute veto
  // applied. A NOHIGHLIGHT rule is display-only and does not clear it.
  notify?: boolean;
  dm?: boolean;
  matched?: boolean;
  notifyAlways?: boolean;
  // Server-stamped: only the connection knows the nick worn when the kick landed (#968).
  selfKicked?: boolean;
  nick?: string;
  networkId?: number;
  userhost?: string;
  target?: string;
  text?: string;
  type?: string;
  id?: number;
}

// Preload-only templates, one per sound choice; each play clones one (see playSound).
const audioTemplates = new Map<string, HTMLAudioElement>();

function getTemplate(choice: string): HTMLAudioElement {
  let el = audioTemplates.get(choice);
  if (!el) {
    el = new Audio(`/sounds/${choice}.mp3`);
    el.preload = 'auto';
    audioTemplates.set(choice, el);
  }
  return el;
}

// Priority kicked > DM > matched > always-notify: a DM that also matches a
// highlight rule notifies once, as a DM.
function pickKindKey(event: NotifyEvent): ToastKind | null {
  if (event.selfKicked) return 'kicked';
  if (event.dm) return 'dm';
  if (event.matched) return 'highlight';
  if (event.notifyAlways) return 'always_notify';
  return null;
}

// Keyed per network + buffer + nick + kind. Repeats from one source inside the
// window are dropped, not queued.
const NOTIFY_THROTTLE_MS = 3000;
const lastNotifyAt = new Map<string, number>();

// A sound-only notification is keyed apart so it does not cost the toast that follows.
function throttled(event: NotifyEvent, kind: ToastKind, soundOnly: boolean): boolean {
  const key = `${event.networkId}::${event.target ?? ''}::${event.nick ?? '?'}::${kind}${soundOnly ? '::sound' : ''}`;
  const now = Date.now();
  const prev = lastNotifyAt.get(key);
  if (prev !== undefined && now - prev < NOTIFY_THROTTLE_MS) return true;
  lastNotifyAt.set(key, now);
  return false;
}

// Page Visibility, not usePresence: a visible but idle tab must still toast.
// The viewed buffer is viewedBuffer() (MessageList), not networks.activeKey,
// which lingers on routes where no message list is mounted.
function tabVisible(): boolean {
  return typeof document !== 'undefined' && !document.hidden;
}

/**
 * A hidden tab sounds only with `notifications.background_tab.sound` on, where
 * no push reaches this browser (unknown counts as reached), in one tab only,
 * and in none while a sibling tab is in front (useTabSiblings).
 */
export async function soundsWhileHidden(key: string): Promise<boolean> {
  if (!useSettingsStore().effective('notifications.background_tab.sound')) return false;
  if ((await pushReachesThisBrowser()) !== false) return false;
  return claimHiddenSound(key);
}

function viewing(event: NotifyEvent): boolean {
  const key = keyFor(event.networkId ?? null, event.target ?? '');
  return key != null && viewedBuffer() === key;
}

export function notifyForEvent(event: NotifyEvent | null | undefined): void {
  if (!event || event.self) return;
  // The server's verdict already includes the ignore/mute veto (#359).
  if (!event.notify) return;
  const kindKey = pickKindKey(event);
  if (!kindKey) return;

  if (typeof document === 'undefined') return;
  // A hidden tab is the push path's job; where no push reaches this browser the
  // sound is the only alert.
  const hidden = !tabVisible();

  const settings = useSettingsStore();
  if (!settings.effective(`notifications.${kindKey}.enabled`)) return;

  // Returns before the throttle so a silent event cannot cost the next one its sound.
  if (hidden && !settings.effective('notifications.background_tab.sound')) return;
  const inView = !hidden && viewing(event);
  const sound =
    !!settings.effective(`notifications.${kindKey}.sound.enabled`) &&
    (!inView || !!settings.effective('notifications.viewed_buffer.sound'));
  const soundOnly = inView || hidden;
  if (soundOnly && !sound) return;

  if (throttled(event, kindKey, soundOnly)) return;

  const play = () =>
    playSound(
      (settings.effective(`notifications.${kindKey}.sound.choice`) as string) || 'ping',
      settings.effective(`notifications.${kindKey}.sound.volume`),
    );
  if (hidden) {
    const key = `${event.networkId}:${event.target ?? ''}:${event.id ?? ''}:${kindKey}`;
    void soundsWhileHidden(key).then((ok) => ok && play());
    return;
  }
  if (sound) play();
  if (soundOnly) return;

  const networks = useNetworksStore();
  const toasts = useToastsStore();

  const netName = (networks.networkById(event.networkId!) as any)?.name || `net:${event.networkId}`;
  const where =
    event.target && !event.target.startsWith(':server:')
      ? `${netName} ${META_SEPARATOR} ${event.target}`
      : netName;
  // A kick leads with the outcome (#968): `.title` is nowrap + ellipsis, so the
  // push wording, which opens with the kicker's nick, would clip the channel.
  const isKick = kindKey === 'kicked';
  // Either half may be missing: a server kick has no nick, and a reason is optional.
  const reason = stripFormatting(event.text || '');
  const kickBody = [event.nick, reason].filter(Boolean).join(': ');
  toasts.push({
    kind: kindKey,
    title: isKick ? `Kicked from ${where}` : `${event.nick || '?'} in ${where}`,
    // The toast renders body as plain text, so formatting codes are stripped (#606).
    body: isKick ? kickBody : reason,
    networkId: event.networkId,
    target: event.target,
    messageId: event.id,
  });
}

export function playSound(choice: string, volume: unknown): void {
  // A shared element drops rapid plays: setting currentTime mid-play aborts the
  // pending play(). A clone reuses the cached bytes with its own state.
  const el = getTemplate(choice || 'ping').cloneNode() as HTMLAudioElement;
  el.volume = Math.max(0, Math.min(1, (Number(volume) || 0) / 100));
  const p = el.play();
  if (p && typeof p.catch === 'function')
    p.catch(() => {
      /* autoplay blocked */
    });
}
