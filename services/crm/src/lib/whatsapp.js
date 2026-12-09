import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError } from '@nexus/service-kit';

/**
 * WhatsApp through Meta's official Cloud API.
 *
 * Each workspace connects its own WhatsApp Business number: the phone number
 * id, the WhatsApp Business Account id, a permanent access token (a System
 * User token from Meta Business Settings) and the Meta app's secret, which
 * signs the webhook calls Meta makes when a lead writes back.
 *
 * Meta's rules shape the product: free text may only be sent within 24 hours
 * of the lead's last message; outside that window only an approved template
 * can open the conversation.
 */

const GRAPH_VERSION = process.env.META_GRAPH_VERSION ?? 'v23.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
export const WINDOW_MS = 24 * 3600_000;

/** Errors Meta returns, in words a sales team can act on. */
const EXPLAIN = {
  190: 'The WhatsApp access token has expired or was revoked. An admin needs to paste a new permanent token in Leads → WhatsApp & calls.',
  131047: 'It has been more than 24 hours since this person last wrote to you. Send an approved template instead.',
  131026: 'WhatsApp could not deliver to this number. It may not be on WhatsApp.',
  131030: 'This number is not on your test number\'s allowed list in Meta. Add it there, or connect your real business number.',
  131056: 'Too many messages to this person in a short time. Wait a little and try again.',
  130429: 'WhatsApp\'s sending limit was reached. Try again in a few minutes.',
  131048: 'Meta paused sending for spam reasons. Check your number\'s quality in WhatsApp Manager.',
  131049: 'Meta did not deliver this marketing message, to limit how many a person receives. Try later or use a utility template.',
  131042: 'Meta could not charge for this message. Add or fix the payment method in WhatsApp Manager.',
  131031: 'Meta has locked this WhatsApp Business account. Check WhatsApp Manager.',
  132000: 'The template needs a different number of values. Fill in every blank.',
  132001: 'This template does not exist in that language, or is not approved yet. Refresh templates.',
  132005: 'A filled-in value makes the template too long.',
  132007: 'The template breaks Meta\'s rules and cannot be sent.',
  132015: 'This template is paused by Meta for low quality.',
  132016: 'This template was disabled by Meta.',
  133010: 'This phone number is not registered with WhatsApp Cloud API yet. Finish registration in Meta.',
  100: null,
};

export function explainWaError(error, status) {
  const code = Number(error?.code);
  const known = EXPLAIN[code];
  if (known) return known;
  const detail = error?.error_data?.details ?? error?.error_user_msg ?? error?.message;
  return detail ? `WhatsApp: ${String(detail).slice(0, 300)}` : `WhatsApp answered ${status ?? 'with an error'}.`;
}

export class WaError extends ApiError {
  constructor(message, code = null) {
    super(400, 'whatsapp_error', message);
    this.waCode = code;
  }
}

/** One call to the Graph API with the workspace's token. */
export async function graphCall(path, token, { method = 'GET', body = null, query = null } = {}) {
  const url = new URL(path.startsWith('https://') ? path : `${GRAPH}/${path}`);
  if (url.hostname !== 'graph.facebook.com') throw new Error('unexpected Graph API host');
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!response) throw new WaError('WhatsApp (Meta) did not answer. Try again in a minute.');
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new WaError(explainWaError(data.error, response.status), Number(data.error?.code) || null);
  return data;
}

/** The number behind a phone number id: proves the id and token work together. */
export async function inspectNumber(phoneNumberId, token) {
  const n = await graphCall(encodeURIComponent(phoneNumberId), token, {
    query: { fields: 'id,display_phone_number,verified_name,quality_rating,code_verification_status' },
  });
  return { id: n.id, display_phone: n.display_phone_number ?? null, verified_name: n.verified_name ?? null, quality: n.quality_rating ?? null };
}

/** The business account's message templates (every status; the UI offers approved ones). */
export async function fetchTemplates(wabaId, token) {
  const out = [];
  let next = `${encodeURIComponent(wabaId)}/message_templates`;
  let query = { fields: 'name,status,language,category,components,parameter_format', limit: 200 };
  for (let page = 0; page < 5 && next; page += 1) {
    const data = await graphCall(next, token, { query });
    for (const t of data.data ?? []) out.push(slimTemplate(t));
    next = data.paging?.next ?? null;
    query = null;
  }
  return out;
}

function slimTemplate(t) {
  const part = (type) => (t.components ?? []).find((c) => c.type === type);
  const header = part('HEADER');
  const body = part('BODY');
  const footer = part('FOOTER');
  const buttons = part('BUTTONS')?.buttons ?? [];
  const named = t.parameter_format === 'NAMED';
  return {
    name: t.name,
    language: t.language,
    status: t.status,
    category: t.category,
    named,
    header: header ? { format: header.format, text: header.text ?? null, params: slots(header.text, named) } : null,
    body: body?.text ?? '',
    params: slots(body?.text, named),
    footer: footer?.text ?? null,
    // Only a link button with a {{1}} in its address needs a value.
    buttons: buttons.map((b, index) => ({ index, type: b.type, text: b.text, dynamic: b.type === 'URL' && /\{\{\s*1\s*\}\}/.test(b.url ?? '') })),
  };
}

/** The blanks in a template text: `['1', '2']`, or `['name', 'date']` for named ones. */
export function slots(text, named = false) {
  const found = [...String(text ?? '').matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
  const unique = [...new Set(found)];
  return named ? unique : unique.filter((s) => /^\d+$/.test(s)).sort((a, b) => Number(a) - Number(b));
}

/** "Hi {{1}}" + ['Ravi'] → "Hi Ravi": what the lead will read, kept on the thread. */
export function fillTemplate(text, names, values) {
  let out = String(text ?? '');
  names.forEach((name, i) => { out = out.replace(new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`, 'g'), values[i] ?? ''); });
  return out;
}

/**
 * `{first_name}`, `{name}`, `{city}`… in a value become the lead's own, so one
 * template can go to many leads.
 */
export function personalise(value, lead) {
  const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ');
  const pick = {
    first_name: lead.first_name || 'there',
    last_name: lead.last_name || '',
    name: name || 'there',
    phone: lead.phone || '',
    email: lead.email || '',
    city: lead.city || '',
    company: lead.company_name || '',
  };
  const filled = String(value ?? '').replace(/\{(first_name|last_name|name|phone|email|city|company)\}/g, (_, key) => pick[key]);
  return filled.trim() || '-';
}

/**
 * The `template` message Meta wants, from a saved template and the values a
 * person typed (already personalised). Returns the payload and the text the
 * lead will see.
 */
export function buildTemplate(template, { body = [], header = [], header_media = null, buttons = [] }) {
  const components = [];
  const param = (name, text) => (template.named ? { type: 'text', parameter_name: name, text } : { type: 'text', text });
  if (template.header) {
    const format = template.header.format;
    if (format === 'TEXT' && template.header.params.length) {
      components.push({ type: 'header', parameters: template.header.params.map((name, i) => param(name, header[i] ?? '-')) });
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
      if (!header_media || !/^https:\/\/\S+$/.test(header_media)) {
        throw new WaError(`This template starts with a ${format.toLowerCase()}. Paste a public https link to it.`);
      }
      const kind = format.toLowerCase();
      components.push({ type: 'header', parameters: [{ type: kind, [kind]: { link: header_media } }] });
    }
  }
  if (template.params.length) {
    components.push({ type: 'body', parameters: template.params.map((name, i) => param(name, body[i] ?? '-')) });
  }
  template.buttons.filter((b) => b.dynamic).forEach((b, i) => {
    components.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: buttons[i] ?? '-' }] });
  });
  const preview = [
    template.header?.format === 'TEXT' ? fillTemplate(template.header.text, template.header.params, header) : null,
    fillTemplate(template.body, template.params, body),
    template.footer,
  ].filter(Boolean).join('\n\n');
  return {
    payload: { name: template.name, language: { code: template.language }, ...(components.length ? { components } : {}) },
    preview,
  };
}

/** +91 98765 43210, 098765 43210 and 9876543210 → 919876543210. A bare 10 digits is Indian. */
export function waNumber(phone) {
  let digits = String(phone ?? '').replace(/[^0-9]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export async function sendMessage(channel, token, to, message) {
  const data = await graphCall(`${encodeURIComponent(channel.config.phone_number_id)}/messages`, token, {
    method: 'POST',
    body: { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...message },
  });
  return data.messages?.[0]?.id ?? null;
}

/** Meta signs each webhook call with the app secret; anything else is refused. */
export function signatureValid(rawBody, header, appSecret) {
  const signature = String(header ?? '');
  if (!appSecret || !rawBody || !signature.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`);
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** A webhook call → the messages that arrived and the status changes of ours. */
export function readWebhook(payload) {
  const out = { messages: [], statuses: [] };
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue;
      const value = change.value ?? {};
      const numberId = value.metadata?.phone_number_id ? String(value.metadata.phone_number_id) : null;
      const names = new Map((value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? null]));
      for (const m of value.messages ?? []) {
        if (!m?.id || !m.from) continue;
        out.messages.push({
          numberId, id: String(m.id), from: String(m.from), name: names.get(m.from) ?? null,
          at: Number(m.timestamp) ? new Date(Number(m.timestamp) * 1000) : new Date(),
          ...describe(m),
        });
      }
      for (const s of value.statuses ?? []) {
        if (!s?.id || !s.status) continue;
        const error = s.errors?.[0];
        out.statuses.push({ numberId, id: String(s.id), status: s.status, error: error ? explainWaError(error) : null });
      }
    }
  }
  return out;
}

const MEDIA = ['image', 'video', 'audio', 'document', 'sticker'];
const MEDIA_LABEL = { image: 'Photo', video: 'Video', audio: 'Voice note', document: 'Document', sticker: 'Sticker' };

function describe(m) {
  const type = String(m.type ?? 'unknown');
  if (type === 'text') return { type, body: String(m.text?.body ?? '') };
  if (MEDIA.includes(type)) {
    const media = m[type] ?? {};
    return {
      type,
      body: media.caption ?? null,
      media: { id: media.id ?? null, mime_type: media.mime_type ?? null, filename: media.filename ?? null, label: MEDIA_LABEL[type] },
    };
  }
  if (type === 'location') {
    const l = m.location ?? {};
    const where = [l.name, l.address].filter(Boolean).join(', ');
    return { type, body: `📍 ${where ? `${where} ` : ''}https://maps.google.com/?q=${l.latitude},${l.longitude}` };
  }
  if (type === 'button') return { type, body: String(m.button?.text ?? m.button?.payload ?? '') };
  if (type === 'interactive') {
    const reply = m.interactive?.button_reply ?? m.interactive?.list_reply ?? {};
    return { type, body: String(reply.title ?? reply.id ?? 'Replied') };
  }
  if (type === 'reaction') return { type, body: `Reacted ${m.reaction?.emoji ?? ''}`.trim() };
  if (type === 'contacts') {
    const names = (m.contacts ?? []).map((c) => c.name?.formatted_name).filter(Boolean).join(', ');
    return { type, body: `Shared a contact${names ? `: ${names}` : ''}` };
  }
  return { type: 'unsupported', body: 'Sent a message Nexus cannot show. Open WhatsApp on the phone to see it.' };
}

/** A photo or document a lead sent: Meta gives a short-lived address that needs the token. */
export async function downloadMedia(mediaId, token) {
  const info = await graphCall(encodeURIComponent(mediaId), token);
  const url = new URL(info.url);
  if (url.protocol !== 'https:') throw new WaError('Meta gave an unexpected file address.');
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  if (!response?.ok) throw new WaError('Could not fetch the file from WhatsApp. It may have expired (Meta keeps them for 30 days).');
  return { type: info.mime_type ?? response.headers.get('content-type') ?? 'application/octet-stream', data: Buffer.from(await response.arrayBuffer()) };
}
