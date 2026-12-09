import { ApiError } from '@nexus/service-kit';

/**
 * Zoho Voice, connected through a Zoho "Self Client".
 *
 * The workspace makes a Self Client in Zoho's API console, generates a code
 * with the scopes below and pastes the client id, secret and code here. The
 * code is traded once for a refresh token, which never expires; access tokens
 * (one hour) are made from it as needed.
 *
 * Zoho Voice has no public API to start a call or to push call events, so the
 * calls themselves are read from its call log every few minutes and put on
 * the right lead's timeline: who called, how long, answered or not.
 */

export const ZOHO_SCOPES = 'ZohoVoice.call.READ,ZohoVoice.agents.READ';

export const ZOHO_DCS = {
  in: { label: 'India (zoho.in)', accounts: 'https://accounts.zoho.in', voice: 'https://voice.zoho.in', console: 'https://api-console.zoho.in' },
  com: { label: 'United States (zoho.com)', accounts: 'https://accounts.zoho.com', voice: 'https://voice.zoho.com', console: 'https://api-console.zoho.com' },
  eu: { label: 'Europe (zoho.eu)', accounts: 'https://accounts.zoho.eu', voice: 'https://voice.zoho.eu', console: 'https://api-console.zoho.eu' },
  au: { label: 'Australia (zoho.com.au)', accounts: 'https://accounts.zoho.com.au', voice: 'https://voice.zoho.com.au', console: 'https://api-console.zoho.com.au' },
  jp: { label: 'Japan (zoho.jp)', accounts: 'https://accounts.zoho.jp', voice: 'https://voice.zoho.jp', console: 'https://api-console.zoho.jp' },
  ca: { label: 'Canada (zohocloud.ca)', accounts: 'https://accounts.zohocloud.ca', voice: 'https://voice.zohocloud.ca', console: 'https://api-console.zohocloud.ca' },
  sa: { label: 'Saudi Arabia (zoho.sa)', accounts: 'https://accounts.zoho.sa', voice: 'https://voice.zoho.sa', console: 'https://api-console.zoho.sa' },
};

/** Only Zoho's own servers may be called with a workspace's token. */
export const ZOHO_HOST = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(zoho\.(com|in|eu|jp|sa|com\.au|com\.cn)|zohocloud\.ca|zohoapis\.(com|in|eu|jp|sa|ca|com\.au|com\.cn))$/;

export const voiceHost = (config) => (config.api_host && ZOHO_HOST.test(config.api_host) ? config.api_host : ZOHO_DCS[config.dc]?.voice ?? ZOHO_DCS.in.voice);

export class ZohoError extends ApiError {
  constructor(message, { auth = false } = {}) {
    super(400, 'zoho_error', message);
    this.auth = auth;
  }
}

const OAUTH_ERRORS = {
  invalid_code: 'That code has expired or was already used. In Zoho, generate a new code (choose 10 minutes) and paste it straight away.',
  invalid_client: 'Zoho does not recognise this Client ID and Secret. Check them, and that the Self Client was made in the region chosen here.',
  invalid_client_secret: 'The Client Secret is wrong. Copy it again from the Self Client in Zoho.',
  invalid_redirect_uri: 'Use a Self Client in Zoho, not a web-based client.',
  access_denied: 'Zoho refused access. Generate the code again with the scopes shown here.',
};

async function oauth(dc, params) {
  const host = ZOHO_DCS[dc]?.accounts;
  if (!host) throw new ZohoError('Choose your Zoho region.');
  const url = new URL(`${host}/oauth/v2/token`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!response) throw new ZohoError('Zoho did not answer. Try again in a minute.');
  const data = await response.json().catch(() => ({}));
  if (data.error || !response.ok) {
    throw new ZohoError(OAUTH_ERRORS[data.error] ?? `Zoho: ${data.error ?? `answered ${response.status}`}`, { auth: true });
  }
  return data;
}

/** The one-time code from the Self Client → a refresh token that lasts. */
export async function exchangeCode({ dc, clientId, clientSecret, code }) {
  const data = await oauth(dc, { grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, code });
  if (!data.refresh_token) {
    throw new ZohoError('Zoho gave no refresh token. Generate a fresh code in the Self Client and paste it again.', { auth: true });
  }
  return { refreshToken: data.refresh_token, accessToken: data.access_token, expiresIn: Number(data.expires_in) || 3600 };
}

// Access tokens are kept in memory until five minutes before they expire:
// Zoho allows only a few new ones per refresh token every ten minutes.
const tokens = new Map();

export function rememberToken(orgId, accessToken, expiresIn) {
  if (accessToken) tokens.set(orgId, { token: accessToken, until: Date.now() + (expiresIn - 300) * 1000 });
}
export const forgetToken = (orgId) => tokens.delete(orgId);

async function accessToken(orgId, config, secrets) {
  const held = tokens.get(orgId);
  if (held && held.until > Date.now()) return held.token;
  const data = await oauth(config.dc, {
    grant_type: 'refresh_token', client_id: config.client_id, client_secret: secrets.client_secret, refresh_token: secrets.refresh_token,
  }).catch((error) => {
    if (error.auth) throw new ZohoError('Zoho Voice access was removed or expired. An admin needs to connect it again.', { auth: true });
    throw error;
  });
  rememberToken(orgId, data.access_token, Number(data.expires_in) || 3600);
  return data.access_token;
}

/** One Zoho Voice API call. A refused token is renewed once. */
export async function voiceCall(orgId, config, secrets, path, query = {}, { raw = false } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await accessToken(orgId, config, secrets);
    const url = new URL(`${voiceHost(config)}/rest/json/zv/${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const response = await fetch(url, {
      headers: { authorization: `Zoho-oauthtoken ${token}`, accept: raw ? '*/*' : 'application/json' },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!response) throw new ZohoError(`Could not reach Zoho Voice at ${voiceHost(config)}. Check the region, then try again.`);
    if (response.status === 401 && attempt === 0) { forgetToken(orgId); continue; }
    if (raw) {
      if (!response.ok) throw new ZohoError('Zoho Voice did not send the recording.');
      return response;
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.status === 'ERROR' || /^error$/i.test(String(data.status))) {
      const message = data.message ?? data.error?.message ?? `answered ${response.status}`;
      const scope = /scope|permission|unauthori[sz]ed|oauth/i.test(message);
      throw new ZohoError(scope
        ? `Zoho Voice: ${message}. Generate the code again with these scopes: ${ZOHO_SCOPES}`
        : `Zoho Voice: ${message}`, { auth: response.status === 401 });
    }
    return data;
  }
  throw new ZohoError('Zoho Voice refused the access token. Connect it again.', { auth: true });
}

/** Everyone with a Zoho Voice login, to match with Nexus people by email. */
export async function listAgents(orgId, config, secrets) {
  const users = [];
  for (let from = 0; from < 1000; from += 50) {
    const data = await voiceCall(orgId, config, secrets, 'api/users', { from, offset: 50 });
    const page = data.users ?? [];
    for (const u of page) {
      users.push({
        userid: u.userid != null ? String(u.userid) : null,
        agent_id: u.agentId != null ? String(u.agentId) : null,
        agent_number: u.agentNumber != null ? String(u.agentNumber) : null,
        extension: u.extension != null ? String(u.extension) : null,
        name: u.name ?? null,
        email: (u.emailid ?? u.email ?? '').toLowerCase() || null,
      });
    }
    if (page.length < 50) break;
  }
  return users.filter((u) => u.userid || u.agent_id);
}

export const agentKey = (u) => u.userid ?? u.agent_id;

/** "00:54", "01:02:03" or 54 → seconds. */
export function durationSeconds(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) return Number(value);
  const parts = String(value).split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

const when = (value) => {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return new Date(n < 1e12 ? n * 1000 : n);
  const d = value ? new Date(value) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/**
 * One Zoho Voice call log → what matters on a lead: which way, which number,
 * answered or not, how long, and the result in the Leads app's own words.
 */
export function readLog(log) {
  const type = String(log.call_type ?? '').toLowerCase();
  const direction = type === 'outgoing' ? 'out' : 'in';
  const number = String((direction === 'out' ? log.destination_number : log.caller_id_number) ?? '').trim() || null;
  const startedAt = when(log.start_time);
  const answeredAt = when(log.answer_time);
  const endedAt = when(log.end_time) ?? startedAt;
  const seconds = durationSeconds(log.duration);
  const cause = [log.hangup_cause, log.hangup_cause_displayname, log.sip_hangup_disposition].filter(Boolean).join(' ').toUpperCase();
  const answered = type !== 'missed' && (Boolean(answeredAt) || (seconds > 0 && /NORMAL_CLEARING|NORMAL CLEARING|^$/.test(cause)));
  let outcome = 'no_answer';
  if (answered) outcome = 'connected';
  else if (/BUSY|REJECT|DECLINE/.test(cause)) outcome = 'busy';
  else if (/UNALLOCATED|INVALID|NO_ROUTE|NUMBER_CHANGED|INCOMPATIBLE/.test(cause)) outcome = 'wrong_number';
  else if (/ABSENT|UNREACH|OUT_OF_ORDER|SWITCH|NOT_REACHABLE|UNAVAILABLE/.test(cause)) outcome = 'switched_off';
  // Zoho names a recording file somewhere on the log when the call was recorded.
  const recording = Object.entries(log).find(([key, value]) => /record|voicemail_file/i.test(key) && typeof value === 'string' && /\.(wav|mp3|ogg|m4a)$/i.test(value))?.[1] ?? null;
  return {
    id: log.logid != null ? String(log.logid) : null,
    type, direction, number, startedAt, endedAt, answered, seconds: answered ? seconds : 0, outcome, recording,
    contactName: (direction === 'out' ? log.destination_name : log.caller_id_name) || null,
    agentHints: [log.agent_number, log.bridged_agent?.agent, log.agent_name, log.agent_email, log.agent_id]
      .filter((v) => v !== null && v !== undefined && v !== '').map((v) => String(v).toLowerCase()),
    test: log.is_test_call === true || log.is_test_call === 'true',
  };
}

/** Which Zoho Voice person a log belongs to, from the hints the log carries. */
export function agentFor(call, users) {
  if (!call.agentHints.length) return null;
  const hints = new Set(call.agentHints);
  return users.find((u) => [u.agent_number, u.extension, u.name, u.email, u.agent_id, u.userid]
    .filter(Boolean).some((v) => hints.has(String(v).toLowerCase()))) ?? null;
}

/**
 * Call logs newer than `since` (epoch ms), oldest first. Zoho lists them a
 * page at a time; the newest page is read first, and reading stops once a
 * page reaches back past `since`.
 */
export async function fetchCallsSince(orgId, config, secrets, since, { size = 100, maxPages = 10 } = {}) {
  const startOf = (log) => when(log.start_time)?.getTime() ?? 0;
  const first = await voiceCall(orgId, config, secrets, 'logs', { from: 0, size });
  let logs = [...(first.logs ?? [])];
  const total = Number(first.meta?.total) || logs.length;
  const newestFirst = logs.length < 2 || startOf(logs[0]) >= startOf(logs[logs.length - 1]);

  if (newestFirst) {
    for (let page = 1; page < maxPages && logs.length < total; page += 1) {
      if (Math.min(...logs.slice(-size).map(startOf)) < since) break;
      const more = (await voiceCall(orgId, config, secrets, 'logs', { from: page * size, size })).logs ?? [];
      if (!more.length) break;
      logs.push(...more);
    }
  } else if (total > logs.length) {
    // Oldest first: read back from the end instead.
    logs = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const from = Math.max(0, total - page * size);
      const chunk = (await voiceCall(orgId, config, secrets, 'logs', { from, size: Math.min(size, total - (page - 1) * size) })).logs ?? [];
      logs.unshift(...chunk);
      if (!chunk.length || from === 0 || Math.min(...chunk.map(startOf)) < since) break;
    }
  }
  return logs.filter((log) => startOf(log) >= since).sort((a, b) => startOf(a) - startOf(b));
}
