// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { ownsNetwork } from '../db/networks.js';

// Transport-agnostic verbs shared by the MCP server and the WS hub. Each file
// under services/verbs/ registers itself on import.

export interface VerbContext {
  userId: number;
  scope: string;
  transport: string;
  /** Aborted when the caller stopped waiting (an HTTP request that closed). */
  signal?: AbortSignal;
}

/** JSON Schema, published verbatim through MCP tools/list. */
export interface VerbInputSchema {
  type: string;
  properties?: Record<string, unknown>;
  additionalProperties?: boolean;
  required?: string[];
  [key: string]: unknown;
}

type VerbHandler = (ctx: VerbContext, input: Record<string, unknown>) => unknown;

interface VerbEntry {
  name: string;
  description: string;
  scope: string;
  input: VerbInputSchema;
  handler: VerbHandler;
}

export interface VerbRegistration {
  name: string;
  description?: string;
  scope: string;
  input?: VerbInputSchema;
  handler: VerbHandler;
}

const verbs = new Map<string, VerbEntry>();

const VALID_SCOPES = new Set(['read', 'read-write']);

export function registerVerb({ name, description, scope, input, handler }: VerbRegistration): void {
  if (typeof name !== 'string' || !name) throw new Error('verb name required');
  if (verbs.has(name)) throw new Error(`duplicate verb: ${name}`);
  if (!VALID_SCOPES.has(scope)) throw new Error(`invalid scope for ${name}: ${scope}`);
  if (typeof handler !== 'function') throw new Error(`handler required for ${name}`);
  verbs.set(name, {
    name,
    description: description || '',
    scope,
    input: input || { type: 'object', properties: {}, additionalProperties: false },
    handler,
  });
}

export function getVerb(name: string): VerbEntry | null {
  return verbs.get(name) || null;
}

export function listVerbs(
  callerScope: string,
): Array<{ name: string; description: string; inputSchema: VerbInputSchema }> {
  const out: Array<{ name: string; description: string; inputSchema: VerbInputSchema }> = [];
  for (const verb of verbs.values()) {
    if (verb.scope === 'read-write' && callerScope !== 'read-write') continue;
    out.push({ name: verb.name, description: verb.description, inputSchema: verb.input });
  }
  return out;
}

interface CodeError extends Error {
  code: string;
}

function codeError(message: string, code: string): CodeError {
  const err = new Error(message) as CodeError;
  err.code = code;
  return err;
}

// The auth boundary for every verb: handlers trust ctx and never re-check
// scope or ownership of input.networkId.
export function callVerb(
  name: string,
  ctx: VerbContext,
  input: Record<string, unknown> | null | undefined,
): unknown {
  const verb = verbs.get(name);
  if (!verb) {
    throw codeError(`unknown verb: ${name}`, 'unknown_verb');
  }
  if (verb.scope === 'read-write' && ctx.scope !== 'read-write') {
    throw codeError(`scope insufficient: ${name} requires read-write`, 'forbidden');
  }
  // Without this, omitting networkId would skip the ownership check below.
  const required = Array.isArray(verb.input?.required) ? verb.input.required : null;
  if (required) {
    const payload = input || {};
    for (const field of required) {
      if (payload[field] == null) {
        throw codeError(`missing required field: ${field}`, 'invalid_input');
      }
    }
  }
  if (input && input.networkId != null) {
    const networkId = Number(input.networkId);
    if (!Number.isInteger(networkId) || networkId <= 0 || !ownsNetwork(ctx.userId, networkId)) {
      throw codeError('unknown network', 'unknown_network');
    }
  }
  return verb.handler(ctx, input || {});
}

export function resetForTests(): void {
  verbs.clear();
}
