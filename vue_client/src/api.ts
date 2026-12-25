// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

/** Thrown by `api()` / `apiSend()` on a non-2xx response. */
export interface ApiError extends Error {
  status?: number;
  data?: unknown;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * Browsers have no default fetch timeout, so without a signal a half-open
   * socket leaves the promise pending for the life of the tab. Racing a timer
   * instead leaves the request running.
   */
  signal?: AbortSignal;
}

// One-shot guard so an unrecoverable 401 can't loop the page reload.
const AUTH_RECOVERY_FLAG = 'lurker:authRecoveryAttempted';

// Routes that render without a session (mirrors router.ts). A 401 here means
// not signed in yet, not a stale session; bouncing would eject the visitor.
function isPublicPath(pathname: string): boolean {
  return (
    pathname === '/login' || pathname.startsWith('/invite/') || pathname.startsWith('/recover/')
  );
}

// A 401 from an authed call means the session is dead. Auth and control-plane
// endpoints 401 by design before sign-in, as do background fetches on a public
// page. One bounce per tab, so an unrecoverable 401 cannot reload forever.
export function shouldBounceToLogin(
  url: string,
  status: number,
  alreadyTried: boolean,
  pathname: string,
): boolean {
  if (status !== 401 || alreadyTried) return false;
  if (url.startsWith('/api/auth/') || url.startsWith('/_cp/')) return false;
  if (isPublicPath(pathname)) return false;
  return true;
}

function bounceToLoginOnAuthFailure(url: string, status: number): void {
  let alreadyTried = false;
  try {
    alreadyTried = sessionStorage.getItem(AUTH_RECOVERY_FLAG) === '1';
  } catch {
    return; // No sessionStorage: the one-shot guard can't hold, so don't bounce.
  }
  if (!shouldBounceToLogin(url, status, alreadyTried, window.location.pathname)) return;
  try {
    sessionStorage.setItem(AUTH_RECOVERY_FLAG, '1');
  } catch {
    /* ignore */
  }
  window.location.assign('/');
}

// Re-arms the bounce for a later session loss. Only the auth store may call
// this, on proof that a session exists (fetchMe, adoptSession). Clearing on any
// 2xx lets a public 200 re-arm it and loops the reload on a logged-out `/`.
export function clearAuthRecoveryGuard(): void {
  try {
    sessionStorage.removeItem(AUTH_RECOVERY_FLAG);
  } catch {
    /* ignore */
  }
}

export async function api<T = any>(
  url: string,
  { method = 'GET', body, headers, signal }: ApiRequestOptions = {},
): Promise<T> {
  const res = await fetch(url, {
    method,
    signal,
    credentials: 'include',
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: any = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    bounceToLoginOnAuthFailure(url, res.status);
    const message = (data && data.error) || res.statusText || 'request failed';
    const err = new Error(message) as ApiError;
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data as T;
}

export interface MultipartOptions {
  onProgress?: (percent: number) => void;
}

// XHR, not fetch: fetch exposes no upload progress in any browser.
export function apiMultipart<T = any>(
  url: string,
  formData: FormData,
  { onProgress }: MultipartOptions = {},
): Promise<T> {
  return apiSend<T>('POST', url, formData, {
    onProgress: (loaded, total) => {
      if (onProgress && total > 0) onProgress(Math.min(100, Math.round((loaded / total) * 100)));
    },
  });
}

export interface SendOptions {
  headers?: Record<string, string>;
  /** Bytes of the body sent so far, of `total`. */
  onProgress?: (loaded: number, total: number) => void;
  /** Abort after this long with no bytes sent and no answer. A half-open
   *  connection never errors by itself. */
  stallMs?: number;
}

// Each chunk of a chunked upload is sent through this (#650).
export function apiSend<T = any>(
  method: string,
  url: string,
  body: FormData | Blob,
  { headers, onProgress, stallMs }: SendOptions = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.withCredentials = true;
    xhr.responseType = 'text';
    for (const [name, value] of Object.entries(headers ?? {})) xhr.setRequestHeader(name, value);
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (!stallMs) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, stallMs);
    };
    xhr.addEventListener('loadend', () => clearTimeout(stallTimer));
    xhr.upload.addEventListener('progress', (e) => {
      armStall();
      if (!onProgress || !e.lengthComputable) return;
      onProgress(e.loaded, e.total);
    });
    xhr.addEventListener('load', () => {
      const text = xhr.responseText || '';
      let data: any = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T);
      } else {
        bounceToLoginOnAuthFailure(url, xhr.status);
        const message = (data && data.error) || xhr.statusText || 'upload failed';
        const err = new Error(message) as ApiError;
        err.status = xhr.status;
        err.data = data;
        reject(err);
      }
    });
    xhr.addEventListener('error', () => reject(new Error('network error')));
    xhr.addEventListener('abort', () =>
      reject(new Error(stalled ? 'network stalled' : 'upload aborted')),
    );
    xhr.send(body);
    armStall();
  });
}
