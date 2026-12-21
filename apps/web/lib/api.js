'use client';

import { API_BASE as API_URL } from './api-base';

export class ApiError extends Error {
  constructor({ status, code, message, details, requestId }) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }

  /** Field-keyed messages, for wiring validation errors back into a form. */
  get fieldErrors() {
    if (!Array.isArray(this.details)) return {};
    return Object.fromEntries(
      this.details.filter((d) => d?.field).map((d) => [d.field, d.message]),
    );
  }
}

let refreshing = null;

export async function refreshSession() {
  // Collapse concurrent 401s into a single refresh.
  const renew = () => fetch(`${API_URL}/api/auth/refresh`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
    .then((response) => response.ok);
  refreshing ??= (typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request('nexus-session-refresh', renew)
    : renew())
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });

  return refreshing;
}

/*
 * "Too many requests" (429) means the request was turned away before the API
 * did anything with it — by our gateway, or by the host's CDN in front of it,
 * which counts everyone arriving through the same proxy as one visitor. Safe
 * to send again, so wait and retry a few times. While one request waits, the
 * others wait too, instead of adding to the pile that tripped the limit.
 */
const RATE_RETRIES = 3;
let calmUntil = 0;
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});
function waitFor(response, attempt) {
  const header = Number(response.headers.get('retry-after'));
  const base = Number.isFinite(header) && header > 0 ? header * 1000 : 1000 * 2 ** attempt;
  return Math.min(base, 10_000) + Math.random() * 400;
}

/*
 * Fewer requests, so a page load is not a burst. Identical reads sent while one
 * is on its way share its answer, and an identical read within two seconds is
 * answered from it. Any write (save, edit, delete) forgets them all, so a page
 * never shows data from before its own change.
 */
const FRESH_MS = 2_000;
const reads = new Map();
const forgetReads = () => reads.clear();

export function api(path, options = {}) {
  const { method = 'GET', body, query, signal, headers } = options;
  if (method !== 'GET' || signal || headers || body !== undefined) {
    if (method !== 'GET') forgetReads();
    return send(path, options);
  }
  const key = `${path}?${JSON.stringify(query ?? {})}:${options.redirectOnUnauthorized !== false}:${options.retries ?? RATE_RETRIES}`;
  const hit = reads.get(key);
  if (hit && (hit.pending || Date.now() - hit.at < FRESH_MS)) return hit.promise.then(copy);
  const entry = { pending: true, at: 0, promise: null };
  entry.promise = send(path, options).then(
    (payload) => { Object.assign(entry, { pending: false, at: Date.now() }); return payload; },
    (error) => { reads.delete(key); throw error; },
  );
  reads.set(key, entry);
  if (reads.size > 200) reads.delete(reads.keys().next().value);
  return entry.promise.then(copy);
}
// Each caller gets its own copy, so one screen changing its data cannot change another's.
const copy = (payload) => (payload && typeof payload === 'object' ? structuredClone(payload) : payload);

async function send(
  path,
  // `retries`: how many times a 429 is waited out. Background checks pass 0: they try again on their own schedule.
  { method = 'GET', body, query, signal, retry = true, headers, redirectOnUnauthorized = true, attempt = 0, retries = RATE_RETRIES } = {},
) {
  // Relative (same-origin /api) unless NEXT_PUBLIC_API_URL points elsewhere.
  const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
  const url = new URL(`${API_URL}/api${path.startsWith('/') ? path : `/${path}`}`, base);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }
  }

  if (calmUntil > Date.now()) await sleep(calmUntil - Date.now(), signal);
  const response = await fetch(url, {
    method,
    credentials: 'include',
    signal,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 429) {
    const wait = waitFor(response, attempt);
    calmUntil = Math.max(calmUntil, Date.now() + wait);
    if (attempt < retries) {
      await sleep(wait, signal);
      return send(path, { method, body, query, signal, retry, headers, redirectOnUnauthorized, attempt: attempt + 1, retries });
    }
  }

  // The access token is short-lived by design; renew it and carry on silently.
  if (response.status === 401 && retry && !path.startsWith('/auth/')) {
    if (await refreshSession()) {
      return send(path, { method, body, query, signal, retry: false, headers, redirectOnUnauthorized });
    }

    /*
     * Usually a dead session means "go and sign in". Not always: the join
     * page calls an authenticated endpoint precisely to find out whether the
     * invited person has an account yet, and a 401 there is the answer, not
     * an error. Bouncing it to /login would strand every new invitee.
     */
    if (
      redirectOnUnauthorized &&
      typeof window !== 'undefined' &&
      !window.location.pathname.startsWith('/login')
    ) {
      window.location.href = `/login?next=${encodeURIComponent(window.location.pathname)}`;
    }
  }

  if (response.status === 204) return null;

  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

  if (!response.ok) {
    throw new ApiError({
      status: response.status,
      code: payload?.error?.code ?? 'request_failed',
      message: payload?.error?.message ?? (response.status === 429 ? 'The server is busy. Please try again in a minute.' : 'Something went wrong.'),
      details: payload?.error?.details,
      requestId: payload?.error?.request_id,
    });
  }

  return payload;
}

api.get = (path, options) => api(path, { ...options, method: 'GET' });
api.post = (path, body, options) => api(path, { ...options, method: 'POST', body });
api.patch = (path, body, options) => api(path, { ...options, method: 'PATCH', body });
api.put = (path, body, options) => api(path, { ...options, method: 'PUT', body });
api.del = (path, options) => api(path, { ...options, method: 'DELETE' });
