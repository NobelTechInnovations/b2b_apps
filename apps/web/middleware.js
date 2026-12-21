import { NextResponse } from 'next/server';
import { tenantFromHost } from '@/lib/tenant';

/**
 * Hostinger (where the API runs) answers an empty 429 to any request that
 * carries a real browser's user agent but comes from a data centre, which is
 * exactly what every /api call forwarded by Vercel looks like. So the API is
 * called as a server, and the browser's own user agent travels in
 * `x-client-user-agent` (sign-in records it to name the device).
 * Server-side page loads already call the API with Node's own user agent.
 */
const SERVER_USER_AGENT = 'nexus-web/1.0';

function forwardApi(request) {
  const headers = new Headers(request.headers);
  const browser = request.headers.get('user-agent');
  if (browser) headers.set('x-client-user-agent', browser.slice(0, 500));
  else headers.delete('x-client-user-agent');
  headers.set('user-agent', SERVER_USER_AGENT);

  // Same destination as the rewrite in next.config, done here so the changed
  // headers are certainly the ones sent on.
  const gateway = process.env.API_URL?.replace(/\/$/, '');
  if (!gateway) return NextResponse.next({ request: { headers } });
  const { pathname, search } = request.nextUrl;
  return NextResponse.rewrite(new URL(`${gateway}${pathname}${search}`), { request: { headers } });
}

/**
 * Every request learns which company subdomain it arrived on, so server
 * components can put the signed-in user in the right workspace (or refuse).
 * The header is always overwritten here, so a client cannot supply its own.
 */
export function middleware(request) {
  const { pathname, search } = request.nextUrl;
  if (pathname === '/api' || pathname.startsWith('/api/')) return forwardApi(request);

  const host = request.headers.get('host');
  const tenant = tenantFromHost(host);

  // A company's own address opens its workspace, not the marketing site.
  if (tenant && (pathname === '/' || pathname === '/pricing' || pathname === '/apps-directory')) {
    return NextResponse.redirect(new URL('/dashboard', request.url));
  }

  const headers = new Headers(request.headers);
  headers.set('x-nexus-page', pathname + search);
  if (tenant) headers.set('x-nexus-tenant', tenant);
  else headers.delete('x-nexus-tenant');
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ['/((?!_next|favicon.ico).*)'] };
