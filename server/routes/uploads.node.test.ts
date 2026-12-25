// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { LurkerTestAgent } from '../test-utils/testApp.js';
import type { Express } from 'express';
import sharp from 'sharp';
import { setupTestDb, createTestApp, createAuthedAgent } from '../test-utils/testApp.js';
import type { User } from '../db/users.js';

// Edition caches on first getEdition(), so the env is set before the route loads.
process.env.LURKER_EDITION = 'node';
process.env.LURKER_NODE_UPLOAD_URL = 'https://dropper.test';
process.env.LURKER_NODE_UPLOAD_API_KEY = 'operator-key-123';
// Tighter than both the registry defaults and the tenant settings seeded below.
process.env.LURKER_NODE_UPLOAD_MAX_MB = '1';
process.env.LURKER_NODE_UPLOAD_MAX_DIM = '512';
process.env.LURKER_NODE_UPLOAD_QUALITY = '40';

const ctx = setupTestDb('routes-uploads-node');

// configSchema mirrors dropper (url + api_key required) so the resolver's
// locked-but-unconfigured 503 check has fields to test.
const stub = {
  driver: 'dropper',
  label: 'Hosted uploader',
  capabilities: {
    storesRemotely: true,
    supportsDelete: false,
    mintsKeys: false,
    acceptsContentClasses: ['image', 'text'] as ('image' | 'text' | 'binary')[],
  },
  configSchema: [
    { key: 'url', label: 'URL', type: 'string' as const, required: true, description: '' },
    { key: 'api_key', label: 'Key', type: 'secret' as const, required: true, description: '' },
  ],
  capturedSecrets: null as Record<string, string> | null,
  thumbShouldThrow: false,
  // The kind of each upload call: undefined for the full image, 'thumb' for the thumbnail.
  lastKinds: [] as (string | undefined)[],
  lastThumbMeta: null as { filename: string; mime: string } | null,
  // Whether each upload call got a progress callback (#545). A thumb that inherited
  // it would reset the bar after the file landed.
  lastHadProgress: [] as boolean[],
  async upload(
    _buffer: Buffer,
    meta: {
      filename: string;
      mime: string;
      kind?: string;
      onProgress?: (s: number, t: number) => void;
    },
    config?: Record<string, string>,
  ) {
    stub.capturedSecrets = config ?? null;
    stub.lastKinds.push(meta.kind);
    stub.lastHadProgress.push(typeof meta.onProgress === 'function');
    if (meta.kind === 'thumb') stub.lastThumbMeta = { filename: meta.filename, mime: meta.mime };
    if (meta.kind === 'thumb') {
      if (stub.thumbShouldThrow) {
        throw Object.assign(new Error('thumb store down'), { code: 'PROVIDER_ERROR' });
      }
      return { url: `https://stub.example/thumbs/${meta.filename}` };
    }
    return { url: `https://stub.example/${meta.filename}` };
  },
};

vi.mock('../services/uploadProviders/index.js', () => ({
  driverIds: ['x0', 'catbox', 'hoarder'],
  getDriver: () => stub,
  splitConfigBySchema: (_driver: unknown, values: Record<string, string>) => ({
    config: values,
    secrets: {},
  }),
}));

const pipelineCapture = {
  opts: null as { maxDim: number; quality: number; format?: string; rasterOnly?: boolean } | null,
};
vi.mock('../services/media/imagePipeline.js', () => ({
  optimize: async (
    _buf: Buffer,
    opts: { maxDim: number; quality: number; format?: string; rasterOnly?: boolean },
  ) => {
    pipelineCapture.opts = opts;
    return {
      buffer: Buffer.from('x'),
      mime: 'image/webp',
      ext: 'webp',
      byteSize: 1,
      width: 10,
      height: 10,
    };
  },
  // Real WebP bytes: the hosted dropper 415s a mime that mismatches the magic bytes,
  // and thumbnailFormat() is not mocked, so the route sniffs these. sharp is imported
  // inside the factory because vi.mock is hoisted above the imports.
  thumbnail: async () => {
    const { default: sharpFn } = await import('sharp');
    return sharpFn({
      create: { width: 8, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .webp()
      .toBuffer();
  },
}));

let app: Express;
let agent: LurkerTestAgent;
let user: User;
let smallPng: Buffer;

beforeAll(async () => {
  const { createUser } = await import('../db/users.js');
  const { setUserSetting } = await import('../db/settings.js');
  const router = (await import('./uploads.js')).default;

  user = createUser('upload-node-alice');
  // Tenant choices node edition must ignore.
  setUserSetting(user.id, 'uploads.provider', 'catbox');
  setUserSetting(user.id, 'uploads.image.max_upload_mb', 200);
  setUserSetting(user.id, 'uploads.image.max_dimension', 8192);
  setUserSetting(user.id, 'uploads.image.quality', 100);

  app = createTestApp({ '/api/uploads': router });
  agent = await createAuthedAgent(app, user.id);

  smallPng = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 255, g: 0, b: 0 } },
  })
    .png()
    .toBuffer();
});

afterAll(() => {
  ctx.cleanup();
  delete process.env.LURKER_EDITION;
  delete process.env.LURKER_NODE_UPLOAD_URL;
  delete process.env.LURKER_NODE_UPLOAD_API_KEY;
  delete process.env.LURKER_NODE_UPLOAD_MAX_MB;
  delete process.env.LURKER_NODE_UPLOAD_MAX_DIM;
  delete process.env.LURKER_NODE_UPLOAD_QUALITY;
});

describe('POST /api/uploads (node edition)', () => {
  it('forces the in-house provider regardless of the tenant setting', async () => {
    const res = await agent
      .post('/api/uploads')
      .attach('image', smallPng, { filename: 'photo.png', contentType: 'image/png' });
    expect(res.status).toBe(200);

    const list = await agent.get('/api/uploads');
    const row = list.body.items.find((r: { id: number }) => r.id === res.body.id);
    expect(row.provider).toBe('dropper');
  });

  it('offers delete on a fresh upload only once the cell can reach the control plane (control-plane #55)', async () => {
    const upload = () =>
      agent
        .post('/api/uploads')
        .attach('image', smallPng, { filename: 'd.png', contentType: 'image/png' });
    expect((await upload()).body.can_delete).toBe(false);
    vi.stubEnv('LURKER_ORCHESTRATOR_URL', 'http://127.0.0.1:9');
    vi.stubEnv('LURKER_NODE_NAME', 'cell-test');
    vi.stubEnv('LURKER_NODE_SECRET', 'fleet-secret');
    try {
      expect((await upload()).body.can_delete).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('hands the provider operator env credentials, not per-user settings', async () => {
    stub.capturedSecrets = null;
    await agent
      .post('/api/uploads')
      .attach('image', smallPng, { filename: 'creds.png', contentType: 'image/png' });
    expect(stub.capturedSecrets).toEqual({
      url: 'https://dropper.test',
      api_key: 'operator-key-123',
    });
  });

  it('503s with a clear message (no per-user key names) when the operator env is unset', async () => {
    // The hosted config is baked into the instance row at boot, not read from env per
    // request, so the row is reconciled from a cleared env.
    const { default: db } = await import('../db/index.js');
    const { reconcileHostedUploaderFromEnv } = await import('../db/uploaderConfigSeed.js');
    const savedUrl = process.env.LURKER_NODE_UPLOAD_URL;
    const savedKey = process.env.LURKER_NODE_UPLOAD_API_KEY;
    delete process.env.LURKER_NODE_UPLOAD_URL;
    delete process.env.LURKER_NODE_UPLOAD_API_KEY;
    reconcileHostedUploaderFromEnv(db);
    try {
      const res = await agent
        .post('/api/uploads')
        .attach('image', smallPng, { filename: 'noconfig.png', contentType: 'image/png' });
      expect(res.status).toBe(503);
      expect(res.body.error).not.toMatch(/uploads\.hoarder/);
    } finally {
      process.env.LURKER_NODE_UPLOAD_URL = savedUrl;
      process.env.LURKER_NODE_UPLOAD_API_KEY = savedKey;
      reconcileHostedUploaderFromEnv(db);
    }
  });

  it('caps upload size by the operator env, ignoring the higher tenant setting', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    const res = await agent
      .post('/api/uploads')
      .attach('image', big, { filename: 'big.png', contentType: 'image/png' });
    expect(res.status).toBe(413);
  });

  it('uses operator env dimension + quality for the pipeline, ignoring tenant settings', async () => {
    pipelineCapture.opts = null;
    const res = await agent
      .post('/api/uploads')
      .attach('image', smallPng, { filename: 'dims.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    // rasterOnly is on in node edition. format is the exception: it is a compatibility
    // preference, not a cost lever, and stays the tenant's (#560).
    expect(pipelineCapture.opts).toEqual({
      maxDim: 512,
      quality: 40,
      format: 'webp',
      rasterOnly: true,
    });
  });

  // #872: a client reading the settings registry would have shrunk to the tenant's 8192.
  it("advertises the operator's image dimension, not the tenant setting", async () => {
    const res = await agent.get('/api/uploads');
    expect(res.status).toBe(200);
    expect(res.body.maxStaticImageDimension).toBe(512);
  });

  it('honors a tenant who forces jpeg, even in node edition', async () => {
    // Imported here, not at module scope: db/settings.js must load against the test DB
    // that beforeAll installs.
    const { setUserSetting } = await import('../db/settings.js');
    setUserSetting(user.id, 'uploads.image.format', 'jpeg');
    try {
      pipelineCapture.opts = null;
      const res = await agent
        .post('/api/uploads')
        .attach('image', smallPng, { filename: 'compat.png', contentType: 'image/png' });
      expect(res.status).toBe(200);
      expect(pipelineCapture.opts).toMatchObject({ format: 'jpeg' });
    } finally {
      setUserSetting(user.id, 'uploads.image.format', 'webp');
    }
  });

  // Only testable in node edition: hostsThumbnails sends the thumb through the driver
  // as a second upload, where standalone keeps it as an inline BLOB.
  it('gives the progress callback to the file, never to the thumbnail (#545)', async () => {
    stub.thumbShouldThrow = false;
    stub.lastKinds = [];
    stub.lastHadProgress = [];
    const res = await agent
      .post('/api/uploads')
      .field('progressToken', 'tok-node')
      .attach('image', smallPng, { filename: 'prog.png', contentType: 'image/png' });
    expect(res.status).toBe(200);

    expect(stub.lastKinds).toEqual([undefined, 'thumb']);
    expect(stub.lastHadProgress).toEqual([true, false]);
  });

  it('stores the thumbnail as a remote thumbs/ object, not an inline BLOB', async () => {
    stub.thumbShouldThrow = false;
    stub.lastKinds = [];
    stub.lastThumbMeta = null;
    const res = await agent
      .post('/api/uploads')
      .attach('image', smallPng, { filename: 'thumbed.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    // Advertised in the POST response so the client never round-trips through the cell.
    expect(res.body.thumbnail_url).toMatch(/^https:\/\/stub\.example\/thumbs\//);
    expect(stub.lastKinds).toContain('thumb');
    // The real dropper 415s a WebP claimed as image/jpeg, and the route swallows that
    // into a silent inline-BLOB fallback, so nothing else would catch a wrong claim.
    expect(stub.lastThumbMeta).toEqual({ filename: 'thumb.webp', mime: 'image/webp' });

    const list = await agent.get('/api/uploads');
    const row = list.body.items.find((r: { id: number }) => r.id === res.body.id);
    expect(row.thumbnail_url).toMatch(/^https:\/\/stub\.example\/thumbs\//);
    // No inline BLOB was stored, so the local thumb route has nothing to serve.
    const thumbRes = await agent.get(`/api/uploads/${res.body.id}/thumb`);
    expect(thumbRes.status).toBe(404);
  });

  it('falls back to an inline BLOB when the remote thumb upload fails', async () => {
    stub.thumbShouldThrow = true;
    stub.lastKinds = [];
    const res = await agent
      .post('/api/uploads')
      .attach('image', smallPng, { filename: 'fallback.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(res.body.thumbnail_url).toBeUndefined();
    stub.thumbShouldThrow = false;

    const list = await agent.get('/api/uploads');
    const row = list.body.items.find((r: { id: number }) => r.id === res.body.id);
    expect(row.thumbnail_url).toBe(`/api/uploads/${res.body.id}/thumb`);
    const thumbRes = await agent.get(`/api/uploads/${res.body.id}/thumb`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers['content-type']).toBe('image/webp');
  });
});
