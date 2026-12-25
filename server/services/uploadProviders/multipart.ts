// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { randomBytes } from 'crypto';
import https from 'https';
import http from 'http';
import type { IncomingHttpHeaders } from 'http';
import { Readable } from 'node:stream';
import { sizeOf, streamOf, type UploadSource } from './source.js';

// Multipart posting on node's http/https, not fetch: fetch sends FormData chunked,
// which catbox's PHP backend stalls on, and undici buffers the whole request body
// in memory (no backpressure).

const CRLF = '\r\n';

/** Case-insensitive, so node can't emit a header this module computes twice. */
function omitHeaders(headers: Record<string, string>, drop: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!drop.includes(k.toLowerCase())) out[k] = v;
  }
  return out;
}

export type MultipartPart =
  | { name: string; value: string; filename?: undefined; contentType?: undefined }
  | { name: string; filename: string; contentType?: string; value: Buffer | string };

export type StreamPart =
  | { name: string; value: string; filename?: undefined; contentType?: undefined }
  | { name: string; filename: string; contentType?: string; source: UploadSource };

export interface MultipartResult {
  body: Buffer;
  contentType: string;
}

export interface PostBufferResult {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  // Called after each chunk the socket has taken, with the running count and the
  // exact total (#545). Fires often on a big file; the caller throttles.
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

export function isOk(resp: PostBufferResult): boolean {
  return resp.status >= 200 && resp.status < 300;
}

export function jsonBody(resp: PostBufferResult): unknown {
  try {
    return JSON.parse(resp.text);
  } catch {
    return null;
  }
}

// RFC 7578: backslashes and quotes in filenames need escaping. A CR or LF would
// end the header, so they're percent-encoded, as browsers do.
function encodeFilename(name: string): string {
  return name
    .replace(/["\\]/g, (c) => `\\${c}`)
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function partHeader(boundary: string, part: MultipartPart | StreamPart): Buffer {
  if (part.filename !== undefined) {
    return Buffer.from(
      `--${boundary}${CRLF}` +
        `Content-Disposition: form-data; name="${part.name}"; filename="${encodeFilename(part.filename)}"${CRLF}` +
        `Content-Type: ${part.contentType || 'application/octet-stream'}${CRLF}${CRLF}`,
    );
  }
  return Buffer.from(
    `--${boundary}${CRLF}Content-Disposition: form-data; name="${part.name}"${CRLF}${CRLF}` +
      String((part as { value: string }).value),
  );
}

/** For small bodies only; uploads go through postMultipart. */
export function buildMultipart(parts: MultipartPart[]): MultipartResult {
  const boundary = `----LurkerBoundary${randomBytes(16).toString('hex')}`;
  const chunks: Buffer[] = [];

  for (const part of parts) {
    chunks.push(partHeader(boundary, part));
    if (part.filename !== undefined) {
      chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value));
    }
    chunks.push(Buffer.from(CRLF));
  }
  chunks.push(Buffer.from(`--${boundary}--${CRLF}`));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// contentLength must be exact. makeBody is called once and its chunks are piped
// into the request, so a file part is read at the rate the socket drains.
function sendStreamed(
  method: 'POST' | 'PUT',
  urlString: string,
  contentLength: number,
  makeBody: () => AsyncIterable<Buffer>,
  { headers = {}, timeoutMs = 60_000, onProgress }: RequestOptions = {},
): Promise<PostBufferResult> {
  // Counted after `yield` resumes: resumption means the consumer accepted the chunk.
  const countedBody: () => AsyncIterable<Buffer> = onProgress
    ? async function* () {
        let sent = 0;
        for await (const chunk of makeBody()) {
          yield chunk;
          sent += chunk.length;
          onProgress(sent, contentLength);
        }
      }
    : makeBody;

  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(urlString);
    } catch (err) {
      return reject(err);
    }
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;

    // Private keep-alive agent. With `Connection: close` (keepAlive: false) a provider
    // that rejects early (413, 401) destroys the socket after answering; node then
    // takes EPIPE and drops the buffered response. maxFreeSockets: 0 pools nothing.
    const agent = new lib.Agent({ keepAlive: true, maxFreeSockets: 0 });

    let settled = false;
    const done = (r: PostBufferResult): void => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const fail = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const req = lib.request(
      {
        method,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        // A caller-supplied Content-Length or Connection would corrupt the framing.
        headers: {
          ...omitHeaders(headers, ['content-length', 'connection']),
          'Content-Length': String(contentLength),
        },
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        const finish = (): void =>
          done({
            status: res.statusCode || 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        res.on('end', finish);
        // A peer that answers early and hangs up may never deliver 'end'.
        res.on('close', finish);
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(
        Object.assign(new Error(`request timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }),
      );
    });

    // Not stream.pipeline, which rejects on a write error: a provider that rejects early
    // answers and hangs up mid-write, so the write fails with EPIPE/ECONNRESET. The
    // write error is only remembered; 'close' settles, after any response has parsed.
    let writeError: Error | null = null;
    const body = Readable.from(countedBody());
    body.on('error', (err: Error) => {
      writeError = err;
      req.destroy();
    });
    req.on('error', (err: Error) => {
      writeError = err;
      body.destroy();
    });
    req.on('close', () => {
      agent.destroy();
      if (settled) return;
      fail(hangupError(writeError));
    });
    body.pipe(req);
  });
}

function hangupError(cause: Error | null): Error {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (code === 'EPIPE' || code === 'ECONNRESET') {
    return Object.assign(
      new Error(
        'the provider closed the connection while the file was still uploading — ' +
          'it most likely rejected the file (too large, or a bad credential)',
      ),
      { code, cause },
    );
  }
  return cause ?? new Error('connection closed before a response');
}

/** For small payloads only. */
export function postBuffer(
  urlString: string,
  body: Buffer,
  opts: RequestOptions = {},
): Promise<PostBufferResult> {
  return sendStreamed(
    'POST',
    urlString,
    body.length,
    async function* () {
      yield body;
    },
    opts,
  );
}

export function postMultipart(
  urlString: string,
  parts: StreamPart[],
  opts: RequestOptions = {},
): Promise<PostBufferResult> {
  const boundary = `----LurkerBoundary${randomBytes(16).toString('hex')}`;
  const closing = Buffer.from(`--${boundary}--${CRLF}`);
  const crlf = Buffer.from(CRLF);

  let contentLength = closing.length;
  const heads = parts.map((part) => {
    const head = partHeader(boundary, part);
    const bodyLen = 'source' in part ? sizeOf(part.source) : 0;
    contentLength += head.length + bodyLen + crlf.length;
    return head;
  });

  async function* body(): AsyncIterable<Buffer> {
    for (let i = 0; i < parts.length; i++) {
      yield heads[i];
      const part = parts[i];
      if ('source' in part) {
        for await (const chunk of streamOf(part.source)) yield chunk as Buffer;
      }
      yield crlf;
    }
    yield closing;
  }

  return sendStreamed('POST', urlString, contentLength, body, {
    ...opts,
    // A caller-supplied Content-Type would carry the wrong boundary.
    headers: {
      ...omitHeaders(opts.headers ?? {}, ['content-type']),
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
  });
}

export function putSource(
  urlString: string,
  source: UploadSource,
  opts: RequestOptions = {},
): Promise<PostBufferResult> {
  return sendStreamed(
    'PUT',
    urlString,
    sizeOf(source),
    async function* () {
      for await (const chunk of streamOf(source)) yield chunk as Buffer;
    },
    opts,
  );
}
