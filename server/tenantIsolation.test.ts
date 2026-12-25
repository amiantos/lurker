// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Co-tenants on the hosted service are adversaries. Each case seeds data owned
// by tenant A and asserts tenant B cannot read or mutate it. Positive controls
// show A can reach it, so a blanket 404 cannot pass the suite.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Express } from 'express';
import {
  setupTestDb,
  createTestApp,
  createAuthedAgent,
  type LurkerTestAgent,
} from './test-utils/testApp.js';

// Runs at module top level so DATABASE_PATH is set before any dynamic import
// touches db/index.js.
const ctx = setupTestDb('tenant-isolation');

const SECRET_TOKEN = 'isolationcanary'; // one FTS token, only in A's messages
const SECRET_TARGET = '#secret';

let app: Express;
let agentA: LurkerTestAgent;
let agentB: LurkerTestAgent;

let userAId: number;
let userBId: number;
let netAId: number;
let netBId: number;
let msgIdA: number;
let matchedMsgIdA: number;
let uploadIdA: number;
let ruleIdA: number;
let tokenIdA: number;
let exportJobIdA: number;

const PUSH_ENDPOINT_A = 'https://push.test/endpoint-A';

// Imported after setupTestDb.
let callVerb: typeof import('./services/verbRegistry.js').callVerb;
let searchMessages: typeof import('./db/messages.js').searchMessages;
let getNetwork: typeof import('./db/networks.js').getNetwork;
let addBookmark: typeof import('./db/bookmarks.js').addBookmark;
let listBookmarksForUser: typeof import('./db/bookmarks.js').listBookmarksForUser;
let listDraftsForUser: typeof import('./db/drafts.js').listForUser;
let listPushForUser: typeof import('./db/pushSubscriptions.js').listAllForUser;

// Asserts unconditionally, so a call that does not throw fails.
function expectVerbError(fn: () => unknown, code: string): void {
  let thrown: { code?: string } | undefined;
  try {
    fn();
  } catch (err) {
    thrown = err as { code?: string };
  }
  expect(thrown?.code).toBe(code);
}

function verbCtx(userId: number, scope: 'read' | 'read-write' = 'read') {
  return { userId, scope, transport: 'test' };
}

// The route takes a sendBeacon-style text/plain body. An application/json body
// would be consumed by express.json before the handler's JSON.parse.
function flushDrafts(agent: LurkerTestAgent, drafts: unknown[]) {
  return agent
    .post('/api/drafts/flush')
    .set('Content-Type', 'text/plain')
    .send(JSON.stringify({ drafts }));
}

beforeAll(async () => {
  const { createUser } = await import('./db/users.js');
  const networksDb = await import('./db/networks.js');
  const { insertMessage, searchMessages: search } = await import('./db/messages.js');
  const { insertUpload } = await import('./db/uploadHistory.js');
  const { createToken } = await import('./db/apiTokens.js');
  const bookmarks = await import('./db/bookmarks.js');
  const drafts = await import('./db/drafts.js');
  const push = await import('./db/pushSubscriptions.js');
  const { createExportJob } = await import('./db/dataExports.js');
  const { default: highlightRulesService } =
    await import('./services/rules/highlightRulesService.js');
  // Side-effecting import registers every verb into the shared registry.
  await import('./services/verbs/index.js');
  const registry = await import('./services/verbRegistry.js');

  callVerb = registry.callVerb;
  searchMessages = search;
  getNetwork = networksDb.getNetwork;
  addBookmark = bookmarks.addBookmark;
  listBookmarksForUser = bookmarks.listBookmarksForUser;
  listDraftsForUser = drafts.listForUser;
  listPushForUser = push.listAllForUser;

  userAId = createUser('tenant-a').id;
  userBId = createUser('tenant-b').id;

  netAId = networksDb.createNetwork(userAId, { name: 'netA', host: 'irc.a.test', nick: 'a' })!.id;
  netBId = networksDb.createNetwork(userBId, { name: 'netB', host: 'irc.b.test', nick: 'b' })!.id;

  msgIdA = Number(
    insertMessage({
      networkId: netAId,
      target: SECRET_TARGET,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'someone',
      text: SECRET_TOKEN,
    }).id,
  );

  // Same target name as A's buffer: isolation must key on network ownership, not
  // on the buffer name.
  insertMessage({
    networkId: netBId,
    target: SECRET_TARGET,
    time: new Date().toISOString(),
    type: 'message',
    nick: 'b-side',
    text: 'b-own-message',
  });

  uploadIdA = insertUpload(userAId, {
    provider: 'test',
    url: 'https://example.test/a.png',
    filename: 'a.png',
    mime: 'image/png',
    byte_size: 10,
    width: 1,
    height: 1,
    thumbnail: Buffer.from('thumb-a'),
  });

  const created = highlightRulesService.create(userAId, { pattern: 'a-rule', kind: 'plain' });
  ruleIdA = (created as { ok: true; rule: { id: number } }).rule.id;

  tokenIdA = createToken({ userId: userAId, name: 'A token', scope: 'read-write' }).id;

  addBookmark(userAId, msgIdA);

  // matchedRuleId makes searchMessages({matched:true}) include it.
  matchedMsgIdA = Number(
    insertMessage({
      networkId: netAId,
      target: SECRET_TARGET,
      time: new Date().toISOString(),
      type: 'message',
      nick: 'someone',
      text: `${SECRET_TOKEN}-highlight`,
      matchedRuleId: ruleIdA,
    }).id,
  );

  drafts.upsertDraft(userAId, netAId, SECRET_TARGET, 'A-draft');

  push.upsertSubscription(userAId, {
    transport: 'webpush',
    endpoint: PUSH_ENDPOINT_A,
    p256dh: 'pA',
    auth: 'aA',
  });

  exportJobIdA = createExportJob(userAId, false).id;

  const networksRouter = (await import('./routes/networks.js')).default;
  const uploadsRouter = (await import('./routes/uploads.js')).default;
  const highlightRulesRouter = (await import('./routes/highlightRules.js')).default;
  const apiTokensRouter = (await import('./routes/apiTokens.js')).default;
  const bookmarksRouter = (await import('./routes/bookmarks.js')).default;
  const highlightsRouter = (await import('./routes/highlights.js')).default;
  const pushRouter = (await import('./routes/push.js')).default;
  const draftsRouter = (await import('./routes/drafts.js')).default;
  const { exportsRouter } = await import('./routes/exports.js');

  app = createTestApp({
    '/api/networks': networksRouter,
    '/api/uploads': uploadsRouter,
    '/api/highlight-rules': highlightRulesRouter,
    '/api/api-tokens': apiTokensRouter,
    '/api/bookmarks': bookmarksRouter,
    '/api/highlights': highlightsRouter,
    '/api/push': pushRouter,
    '/api/drafts': draftsRouter,
    '/api/exports': exportsRouter,
  });
  agentA = await createAuthedAgent(app, userAId);
  agentB = await createAuthedAgent(app, userBId);
});

afterAll(() => ctx.cleanup());

describe('HTTP routes — tenant B cannot reach tenant A', () => {
  it('networks: list returns only B; A’s network is absent', async () => {
    const res = await agentB.get('/api/networks');
    expect(res.status).toBe(200);
    const ids = res.body.networks.map((n: { id: number }) => n.id);
    expect(ids).toContain(netBId);
    expect(ids).not.toContain(netAId);
  });

  it('networks: patch/delete/connect on A’s network 404 for B', async () => {
    expect((await agentB.patch(`/api/networks/${netAId}`).send({ name: 'pwned' })).status).toBe(
      404,
    );
    expect((await agentB.delete(`/api/networks/${netAId}`)).status).toBe(404);
    expect((await agentB.post(`/api/networks/${netAId}/connect`)).status).toBe(404);
  });

  it('uploads: B cannot read A’s thumbnail or delete A’s upload', async () => {
    expect((await agentB.get(`/api/uploads/${uploadIdA}/thumb`)).status).toBe(404);
    expect((await agentB.delete(`/api/uploads/${uploadIdA}`)).status).toBe(404);
    const list = await agentB.get('/api/uploads');
    expect(list.body.items.map((u: { id: number }) => u.id)).not.toContain(uploadIdA);
  });

  it('highlight rules: B cannot patch/delete A’s rule', async () => {
    expect(
      (await agentB.patch(`/api/highlight-rules/${ruleIdA}`).send({ enabled: false })).status,
    ).toBe(404);
    expect((await agentB.delete(`/api/highlight-rules/${ruleIdA}`)).status).toBe(404);
  });

  it('api tokens: B cannot revoke A’s token, nor see it listed', async () => {
    expect((await agentB.delete(`/api/api-tokens/${tokenIdA}`)).status).toBe(404);
    const list = await agentB.get('/api/api-tokens');
    expect(list.body.items.map((t: { id: number }) => t.id)).not.toContain(tokenIdA);
  });

  it('bookmarks: B’s list is empty (A’s bookmark is invisible)', async () => {
    const res = await agentB.get('/api/bookmarks');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('highlights: B’s feed never surfaces A’s matched message', async () => {
    const res = await agentB.get('/api/highlights');
    expect(res.status).toBe(200);
    expect(res.body.items.map((m: { id: number }) => m.id)).not.toContain(matchedMsgIdA);
  });

  it('exports: B cannot download A’s export job by id (job-id IDOR)', async () => {
    expect((await agentB.get(`/api/exports/${exportJobIdA}/download`)).status).toBe(404);
  });

  it('push: B cannot delete A’s subscription, nor hijack A’s endpoint', async () => {
    // Unsubscribe is keyed on (user_id, endpoint). Asserting 200 keeps the check
    // below from passing on a wrong route or a 4xx.
    const del = await agentB.delete('/api/push/subscriptions').send({ endpoint: PUSH_ENDPOINT_A });
    expect(del.status).toBe(200);
    expect(listPushForUser(userAId).some((s) => s.endpoint === PUSH_ENDPOINT_A)).toBe(true);

    const res = await agentB
      .post('/api/push/subscriptions')
      .send({ endpoint: PUSH_ENDPOINT_A, keys: { p256dh: 'pB', auth: 'aB' } });
    expect(res.status).toBe(409);
    expect(listPushForUser(userBId).some((s) => s.endpoint === PUSH_ENDPOINT_A)).toBe(false);
  });

  it('drafts: B flushing into A’s network is a silent no-op (cannot clobber A’s draft)', async () => {
    // Positive control: the flush path works, so the no-op below is the ownsNetwork check.
    await flushDrafts(agentB, [{ networkId: netBId, target: SECRET_TARGET, body: 'B-own-draft' }]);
    expect(
      listDraftsForUser(userBId).some((d) => d.networkId === netBId && d.body === 'B-own-draft'),
    ).toBe(true);

    await flushDrafts(agentB, [{ networkId: netAId, target: SECRET_TARGET, body: 'B-was-here' }]);
    expect(listDraftsForUser(userBId).some((d) => d.networkId === netAId)).toBe(false);
    const aDraft = listDraftsForUser(userAId).find(
      (d) => d.networkId === netAId && d.target === SECRET_TARGET,
    );
    expect(aDraft?.body).toBe('A-draft');
  });
});

describe('HTTP routes — owner A can reach own data (positive controls)', () => {
  it('A sees A’s network, reads A’s thumbnail, and sees A’s bookmark', async () => {
    const nets = await agentA.get('/api/networks');
    expect(nets.body.networks.map((n: { id: number }) => n.id)).toContain(netAId);

    const thumb = await agentA.get(`/api/uploads/${uploadIdA}/thumb`);
    expect(thumb.status).toBe(200);

    const bm = await agentA.get('/api/bookmarks');
    expect(bm.body.items.map((m: { id: number }) => m.id)).toContain(msgIdA);
  });

  it('A sees A’s highlight feed and reaches A’s export row (409, not 404)', async () => {
    const hl = await agentA.get('/api/highlights');
    expect(hl.body.items.map((m: { id: number }) => m.id)).toContain(matchedMsgIdA);

    // The seeded job is pending. 409 rather than 404 proves A reaches the row.
    const dl = await agentA.get(`/api/exports/${exportJobIdA}/download`);
    expect(dl.status).toBe(409);
  });
});

describe('Verb layer (WebSocket + MCP core) — tenant B is denied', () => {
  it('network-keyed verbs throw unknown_network for B against A’s network', () => {
    expectVerbError(
      () =>
        callVerb('recent_messages', verbCtx(userBId), { networkId: netAId, target: SECRET_TARGET }),
      'unknown_network',
    );
    expectVerbError(
      () =>
        callVerb('send_message', verbCtx(userBId, 'read-write'), {
          networkId: netAId,
          target: SECRET_TARGET,
          text: 'hi',
        }),
      'unknown_network',
    );
    expectVerbError(
      () => callVerb('get_nick_note', verbCtx(userBId), { networkId: netAId, nick: 'someone' }),
      'unknown_network',
    );
  });

  it('write verbs send_action / set_nick_note throw unknown_network for B', () => {
    expectVerbError(
      () =>
        callVerb('send_action', verbCtx(userBId, 'read-write'), {
          networkId: netAId,
          target: SECRET_TARGET,
          text: '/me waves',
        }),
      'unknown_network',
    );
    expectVerbError(
      () =>
        callVerb('set_nick_note', verbCtx(userBId, 'read-write'), {
          networkId: netAId,
          nick: 'someone',
          note: 'pwned',
        }),
      'unknown_network',
    );
  });

  // A's own network isolates the scope check from the ownership check.
  it('read-only ctx cannot invoke write verbs (forbidden, even on own network)', () => {
    expectVerbError(
      () =>
        callVerb('send_message', verbCtx(userAId, 'read'), {
          networkId: netAId,
          target: SECRET_TARGET,
          text: 'hi',
        }),
      'forbidden',
    );
    expectVerbError(
      () =>
        callVerb('set_nick_note', verbCtx(userAId, 'read'), {
          networkId: netAId,
          nick: 'someone',
          note: 'x',
        }),
      'forbidden',
    );
  });

  it('global search/list verbs never surface A’s data to B', async () => {
    const search = (await callVerb('search_messages', verbCtx(userBId), {
      query: SECRET_TOKEN,
    })) as {
      messages: unknown[];
    };
    expect(search.messages).toHaveLength(0);

    const buffers = callVerb('list_buffers', verbCtx(userBId), {}) as Array<{
      networkId: number;
      target: string;
    }>;
    // B has its own '#secret' buffer, so the `some` check keeps this from
    // passing on an empty list.
    expect(buffers.every((b) => b.networkId !== netAId)).toBe(true);
    expect(buffers.some((b) => b.networkId === netBId && b.target === SECRET_TARGET)).toBe(true);

    const networks = callVerb('list_networks', verbCtx(userBId), {}) as Array<{ id: number }>;
    expect(networks.map((n) => n.id)).not.toContain(netAId);
  });
});

describe('Verb layer — owner A can (positive controls)', () => {
  it('A reads A’s buffer, finds A’s message in search, sees A’s network', async () => {
    const recent = callVerb('recent_messages', verbCtx(userAId), {
      networkId: netAId,
      target: SECRET_TARGET,
    }) as { messages: Array<{ id: number }> };
    expect(recent.messages.map((m) => m.id)).toContain(msgIdA);

    const search = (await callVerb('search_messages', verbCtx(userAId), {
      query: SECRET_TOKEN,
    })) as {
      messages: Array<{ id: number }>;
    };
    expect(search.messages.map((m) => m.id)).toContain(msgIdA);

    const networks = callVerb('list_networks', verbCtx(userAId), {}) as Array<{ id: number }>;
    expect(networks.map((n) => n.id)).toContain(netAId);
  });
});

describe('DB isolation primitives', () => {
  it('getNetwork is user-scoped', () => {
    expect(getNetwork(netAId, userBId)).toBeUndefined();
    expect(getNetwork(netAId, userAId)).toBeDefined();
  });

  const savedIds = (userId: number) =>
    listBookmarksForUser(userId, { limit: 200 }).map((r) => r.id);

  it('addBookmark cannot cross tenants (the messageId IDOR is closed)', () => {
    expect(addBookmark(userBId, msgIdA)).toBe(false);
    expect(savedIds(userBId)).toHaveLength(0);
    expect(savedIds(userAId)).toContain(msgIdA);
  });

  it('searchMessages is user-scoped at the SQL layer', () => {
    expect(searchMessages(userBId, { query: SECRET_TOKEN })).toHaveLength(0);
    expect(searchMessages(userAId, { query: SECRET_TOKEN }).length).toBeGreaterThan(0);
  });
});
