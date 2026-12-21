import { cache } from 'react';
import { cookies } from 'next/headers';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

/**
 * Server Component fetch. Forwards the caller's cookies so the gateway sees the
 * same session the browser has, and never caches authenticated responses.
 */
export async function serverApi(path, options = {}) {
  // The layout and the page often ask for the same thing: one call per page render.
  if ((options.method ?? 'GET') === 'GET' && options.body === undefined) return readOnce(path, JSON.stringify(options.query ?? {}));
  return call(path, options);
}

const readOnce = cache((path, query) => call(path, { query: JSON.parse(query) }));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(path, { method = 'GET', body, query } = {}, attempt = 0) {
  const jar = await cookies();
  const url = new URL(`${API_URL}/api${path.startsWith('/') ? path : `/${path}`}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
  }

  try {
    const response = await fetch(url, {
      method,
      cache: 'no-store',
      headers: {
        'content-type': 'application/json',
        cookie: jar.getAll().map((c) => `${c.name}=${c.value}`).join('; '),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });

    // Turned away before the API saw it (our gateway or the host's CDN): wait a moment and try again.
    if (response.status === 429 && attempt < 2) {
      await pause(400 * (attempt + 1));
      return call(path, { method, body, query }, attempt + 1);
    }

    const text = await response.text();
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

    if (!response.ok) {
      return { data: null, error: payload?.error ?? { code: 'request_failed' }, status: response.status };
    }
    return { data: payload?.data ?? null, meta: payload?.meta, error: null, status: response.status };
  } catch (error) {
    // A service being down should degrade the page, not crash the render.
    return {
      data: null,
      error: { code: 'unreachable', message: error.message },
      status: 503,
    };
  }
}
