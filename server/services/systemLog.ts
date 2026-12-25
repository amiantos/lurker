// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { EventEmitter } from 'events';
import * as systemMessages from '../db/systemMessages.js';

// Server side of the system buffer (#355): lifecycle events and global notices,
// persisted in system_messages and fanned out to wsHub. A line with a null
// userId is visible to every user; any other is private to that account.

export interface LogLine {
  id: number;
  ts: string;
  level: string;
  scope: string;
  // 'server' (lifecycle), 'client' (echoed command output), 'admin' or
  // 'control-plane'.
  source: string;
  text: string;
  userId: number | null;
  fields: Record<string, unknown> | null;
}

export interface LogParams {
  level?: string;
  scope?: string;
  source?: string;
  text?: unknown;
  userId?: number | null;
  fields?: Record<string, unknown> | null;
}

const emitter = new EventEmitter();

export function log({
  level,
  scope,
  source,
  text,
  userId = null,
  fields,
}: LogParams = {}): LogLine {
  const line = systemMessages.insert({
    userId: userId == null ? null : Number(userId),
    ts: new Date().toISOString(),
    level: level || 'info',
    scope: scope || 'lurker',
    source: source || 'server',
    text: String(text == null ? '' : text),
    fields: fields && typeof fields === 'object' ? fields : null,
  });
  emitter.emit('line', line);
  return line;
}

// Global lines plus this user's own, oldest first.
export function getRecent(userId: number): LogLine[] {
  return systemMessages.recent(userId);
}

// Keeps a recycled user id from inheriting history (the users FK also cascades).
export function dropUser(userId: number): void {
  systemMessages.dropUser(userId);
}

export function on(event: string, handler: (...args: unknown[]) => void): void {
  emitter.on(event, handler);
}
export function off(event: string, handler: (...args: unknown[]) => void): void {
  emitter.off(event, handler);
}

export default { log, getRecent, dropUser, on, off };
