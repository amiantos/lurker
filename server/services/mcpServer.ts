// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import type { Request, Response } from 'express';
import express from 'express';
import { callVerb, listVerbs } from './verbRegistry.js';

// Stateless MCP over HTTP: one JSON-RPC 2.0 POST per call, no SSE, no
// Mcp-Session-Id. JSON-RPC errors are for protocol problems only; a verb's
// failure is returned as a normal tool result.

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'lurker', version: '0.1.0' };

const router = express.Router();

interface JsonRpcErrorBody {
  code: number;
  message: string;
  data?: string;
}

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: string,
): { jsonrpc: '2.0'; id: unknown; error: JsonRpcErrorBody } {
  const error: JsonRpcErrorBody = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

interface ToolCallResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
}

function toolResult(payload: unknown, isError: boolean): ToolCallResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError };
}

router.post('/', (req: Request, res: Response) => {
  // An OAuth access token (#891) has the access of a password sign-in: read-write.
  const granted = req.apiToken?.scope ?? (req.oauthToken ? 'read-write' : null);
  if (!granted) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  // A paused account is read-only. /mcp does not go through requireAuth, which
  // enforces that for REST.
  const apiToken = { scope: req.user?.is_paused ? 'read' : granted };
  const body = req.body as Record<string, unknown>;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.json(jsonRpcError(null, -32600, 'Invalid Request'));
    return;
  }
  const id = body.id ?? null;
  const isNotification = !('id' in body);

  if (body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    if (isNotification) {
      res.status(204).end();
      return;
    }
    res.json(jsonRpcError(id, -32600, 'Invalid Request'));
    return;
  }

  try {
    let result: unknown;
    switch (body.method) {
      case 'initialize': {
        // The client's requested protocolVersion is ignored; a mismatch is the client's to negotiate.
        result = {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        };
        break;
      }
      case 'notifications/initialized': {
        res.status(204).end();
        return;
      }
      case 'tools/list': {
        result = { tools: listVerbs(apiToken.scope) };
        break;
      }
      case 'tools/call': {
        const params = (body.params as Record<string, unknown>) || {};
        const name = params.name;
        const args = (params.arguments as Record<string, unknown>) || {};
        if (typeof name !== 'string' || !name) {
          res.json(jsonRpcError(id, -32602, 'Missing tool name'));
          return;
        }
        const userId = req.user!.id;
        // Aborts abandonable work (a search) when the caller hangs up.
        const gone = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) gone.abort();
        });
        void (async () => {
          let toolCallResult: ToolCallResult;
          try {
            const payload = await callVerb(
              name,
              { userId, scope: apiToken.scope, transport: 'mcp', signal: gone.signal },
              args,
            );
            toolCallResult = toolResult(payload, false);
          } catch (err) {
            const e = err as Error & { code?: string };
            toolCallResult = toolResult({ error: e.code || 'error', message: e.message }, true);
          }
          // The outer try does not cover this async body, and processGuards
          // treats an unhandled rejection as fatal.
          try {
            if (isNotification) res.status(204).end();
            else res.json({ jsonrpc: '2.0', id, result: toolCallResult });
          } catch (err) {
            if (!res.headersSent) {
              res.json(jsonRpcError(id, -32603, 'Internal error', (err as Error).message));
            }
          }
        })();
        return;
      }
      default: {
        if (isNotification) {
          res.status(204).end();
          return;
        }
        res.json(jsonRpcError(id, -32601, `Method not found: ${body.method as string}`));
        return;
      }
    }
    if (isNotification) {
      res.status(204).end();
      return;
    }
    res.json({ jsonrpc: '2.0', id, result });
  } catch (err) {
    if (isNotification) {
      res.status(204).end();
      return;
    }
    res.json(jsonRpcError(id, -32603, 'Internal error', (err as Error).message));
  }
});

export default router;
