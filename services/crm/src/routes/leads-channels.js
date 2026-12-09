import { randomBytes } from 'node:crypto';
import { id } from '@nexus/db-kit';
import {
  body, params, query, validate as v, requireApp, requirePermission, badRequest, notFound, peopleDirectory,
} from '@nexus/service-kit';
import {
  applyStatus, channelFailed, closeDueBy, loadChannel, openSecrets, receiveMessage, refreshTemplates,
  sealSecrets, startChannelSync, syncZohoCalls,
} from '../lib/lead-channels.js';
import {
  WINDOW_MS, WaError, buildTemplate, downloadMedia, fetchTemplates, inspectNumber, personalise, readWebhook, sendMessage,
  signatureValid, waNumber,
} from '../lib/whatsapp.js';
import {
  ZOHO_DCS, ZOHO_HOST, ZOHO_SCOPES, agentKey, exchangeCode, forgetToken, listAgents, rememberToken, voiceCall, voiceHost,
} from '../lib/zoho-voice.js';

const digits = { type: 'string', pattern: '^[0-9]{5,25}$' };
const people = { type: 'array', items: v.id('usr'), maxItems: 50, uniqueItems: true };
const textList = (max) => ({ type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: max });
const templateInput = body({
  name: { type: 'string', pattern: '^[a-z0-9_]{1,512}$' },
  language: { type: 'string', pattern: '^[A-Za-z_]{2,15}$' },
  body: textList(30),
  header: textList(5),
  header_media: { anyOf: [{ type: 'string', pattern: '^https://\\S{3,1000}$' }, { type: 'null' }] },
  buttons: textList(5),
}, ['name', 'language']);

const token = () => randomBytes(24).toString('base64url');
const nameOf = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || l.phone || 'Lead';

/**
 * WhatsApp and Zoho Voice for the Leads app.
 *
 *  - Settings (owners and admins): connect the workspace's own WhatsApp
 *    Business number and Zoho Voice account.
 *  - Working leads: a WhatsApp chat on every lead, a shared inbox, templates
 *    to many leads at once, and Zoho Voice calls on each lead's timeline.
 *  - Meta's webhook: messages leads send, and delivery ticks.
 */
export async function leadsChannelRoutes(app) {
  const { db, config } = app;
  const directory = peopleDirectory({ tenancyUrl: config.tenancyUrl, serviceToken: config.serviceToken });
  const guard = (permission) => [app.loadContext, requireApp('leads'), requirePermission(permission)];
  const team = (orgId) => directory.withPermission(orgId, 'leads.leads.view');
  const base = () => config.appUrl.replace(/\/$/, '');
  const seesAll = (ctx) => ctx.can('leads.team.manage');
  const worksOn = (lead, userId) => lead.owner_user_id === userId || (lead.shared_with ?? []).includes(userId);

  async function visibleLead(store, ctx, leadId, { lock = false } = {}) {
    const row = await store.one(
      `SELECT * FROM leads WHERE org_id = $1 AND id = $2 AND archived_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [ctx.orgId, leadId],
    );
    if (!row || (!seesAll(ctx) && !worksOn(row, ctx.userId))) throw notFound('Lead');
    return row;
  }

  async function assertTeam(orgId, userIds) {
    if (!userIds?.length) return;
    const members = new Set((await team(orgId)).map((p) => p.user_id));
    if (userIds.some((u) => !members.has(u))) throw badRequest('Choose people who have access to Leads.');
  }

  // ═════════════════════════════════════════════════════════════ SETTINGS
  function whatsappView(row) {
    if (!row) return null;
    const c = row.config ?? {};
    return {
      status: row.status, phone_number_id: c.phone_number_id, waba_id: c.waba_id, display_phone: c.display_phone ?? null,
      verified_name: c.verified_name ?? null, quality: c.quality ?? null,
      new_leads: c.new_leads !== false, assign_to: c.assign_to ?? [], assign_mode: c.assign_mode ?? 'split',
      webhook_url: `${base()}/api/lead-hooks/whatsapp/${row.token}`, verify_token: row.verify_token,
      templates: row.templates ?? [], templates_synced_at: row.templates_synced_at,
      last_event_at: row.last_event_at, last_error: row.last_error, connected_at: row.created_at, updated_at: row.updated_at,
    };
  }

  function zohoView(row) {
    if (!row) return null;
    const c = row.config ?? {};
    const agents = c.agents ?? {};
    return {
      status: row.status, dc: c.dc, client_id: c.client_id, api_host: voiceHost(c),
      unknown_callers: Boolean(c.unknown_callers), assign_to: c.assign_to ?? [],
      users: (c.users ?? []).map((u) => ({ key: agentKey(u), name: u.name, email: u.email, extension: u.extension, user_id: agents[agentKey(u)] ?? null })),
      last_synced_at: row.last_synced_at, last_event_at: row.last_event_at, last_error: row.last_error,
      connected_at: row.created_at, updated_at: row.updated_at,
    };
  }

  app.get('/leads/channels', { preHandler: guard('leads.settings.manage') }, async (request) => {
    const { orgId } = request.ctx;
    const [whatsapp, zoho, members] = await Promise.all([
      loadChannel(db, orgId, 'whatsapp'), loadChannel(db, orgId, 'zoho_voice'), team(orgId),
    ]);
    return {
      data: { whatsapp: whatsappView(whatsapp), zoho_voice: zohoView(zoho) },
      meta: {
        team: members.map((m) => ({ user_id: m.user_id, name: m.name, email: m.email })),
        zoho: { scopes: ZOHO_SCOPES, regions: Object.entries(ZOHO_DCS).map(([key, d]) => ({ key, label: d.label, console: d.console, voice: d.voice })) },
      },
    };
  });

  // ── WhatsApp ──────────────────────────────────────────────────────────────
  app.put('/leads/channels/whatsapp', {
    preHandler: guard('leads.settings.manage'),
    schema: {
      body: body({
        phone_number_id: digits,
        waba_id: digits,
        access_token: { type: 'string', minLength: 20, maxLength: 1000, pattern: '^\\S+$' },
        app_secret: { type: 'string', pattern: '^[A-Za-z0-9]{16,64}$' },
        new_leads: v.bool,
        assign_to: people,
        assign_mode: v.enum(['split', 'share']),
      }, ['phone_number_id', 'waba_id']),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    const existing = await loadChannel(db, orgId, 'whatsapp');
    const held = openSecrets(existing, config.serviceToken) ?? {};
    const secrets = { access_token: b.access_token ?? held.access_token, app_secret: b.app_secret ?? held.app_secret };
    if (!secrets.access_token) throw badRequest('Paste the permanent access token from Meta.');
    if (!secrets.app_secret) throw badRequest('Paste the Meta app secret. It is how Nexus knows replies really come from WhatsApp.');
    await assertTeam(orgId, b.assign_to);

    // Prove the number and the business account before saving anything.
    const number = await inspectNumber(b.phone_number_id, secrets.access_token);
    const templates = await fetchTemplates(b.waba_id, secrets.access_token);
    const next = {
      ...(existing?.config ?? {}),
      phone_number_id: b.phone_number_id, waba_id: b.waba_id,
      display_phone: number.display_phone, verified_name: number.verified_name, quality: number.quality,
      new_leads: b.new_leads ?? existing?.config?.new_leads ?? true,
      assign_to: b.assign_to ?? existing?.config?.assign_to ?? [],
      assign_mode: b.assign_mode ?? existing?.config?.assign_mode ?? 'split',
    };
    const row = await db.one(
      `INSERT INTO lead_channels (org_id, kind, status, config, secret, token, verify_token, templates, templates_synced_at, created_by, updated_by)
       VALUES ($1, 'whatsapp', 'active', $2, $3, $4, $5, $6, now(), $7, $7)
       ON CONFLICT (org_id, kind) DO UPDATE SET status = 'active', config = EXCLUDED.config, secret = EXCLUDED.secret,
              templates = EXCLUDED.templates, templates_synced_at = now(), last_error = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [orgId, JSON.stringify(next), sealSecrets(secrets, config.serviceToken), token(), token(), JSON.stringify(templates), userId],
    );
    return { data: whatsappView(row) };
  });

  app.post('/leads/channels/whatsapp/templates', { preHandler: guard('leads.settings.manage') }, async (request) => {
    const channel = await loadChannel(db, request.ctx.orgId, 'whatsapp');
    if (!channel) throw notFound('WhatsApp connection');
    await refreshTemplates(db, channel, config.serviceToken);
    return { data: whatsappView(await loadChannel(db, request.ctx.orgId, 'whatsapp')) };
  });

  // ── Zoho Voice ────────────────────────────────────────────────────────────
  /** Zoho Voice people matched to Nexus people by email; choices made by hand are kept. */
  function matchAgents(users, members, kept = {}) {
    const byEmail = new Map(members.filter((m) => m.email).map((m) => [m.email.toLowerCase(), m.user_id]));
    const valid = new Set(members.map((m) => m.user_id));
    const agents = {};
    for (const u of users) {
      const key = agentKey(u);
      if (key in kept) agents[key] = kept[key] && valid.has(kept[key]) ? kept[key] : null;
      else agents[key] = (u.email && byEmail.get(u.email)) ?? null;
    }
    return agents;
  }

  app.put('/leads/channels/zoho_voice', {
    preHandler: guard('leads.settings.manage'),
    schema: {
      body: body({
        dc: v.enum(Object.keys(ZOHO_DCS)),
        client_id: { type: 'string', pattern: '^[A-Za-z0-9._-]{10,120}$' },
        client_secret: { type: 'string', pattern: '^[A-Za-z0-9._-]{10,120}$' },
        code: { type: 'string', pattern: '^[A-Za-z0-9._-]{10,400}$' },
        api_host: { anyOf: [{ type: 'string', pattern: ZOHO_HOST.source }, { type: 'null' }] },
        unknown_callers: v.bool,
        assign_to: people,
      }, ['dc', 'client_id']),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    const existing = await loadChannel(db, orgId, 'zoho_voice');
    const held = openSecrets(existing, config.serviceToken) ?? {};
    const sameClient = existing?.config?.client_id === b.client_id && existing?.config?.dc === b.dc;
    const clientSecret = b.client_secret ?? (sameClient ? held.client_secret : null);
    if (!clientSecret) throw badRequest('Paste the Client Secret from your Zoho Self Client.');
    await assertTeam(orgId, b.assign_to);

    let refreshToken = sameClient ? held.refresh_token : null;
    if (b.code) {
      const granted = await exchangeCode({ dc: b.dc, clientId: b.client_id, clientSecret, code: b.code });
      refreshToken = granted.refreshToken;
      forgetToken(orgId);
      rememberToken(orgId, granted.accessToken, granted.expiresIn);
    }
    if (!refreshToken) throw badRequest('Paste a fresh code from your Zoho Self Client to connect.');

    const next = {
      ...(existing?.config ?? {}),
      dc: b.dc, client_id: b.client_id, api_host: b.api_host === undefined ? existing?.config?.api_host ?? null : b.api_host,
      unknown_callers: b.unknown_callers ?? existing?.config?.unknown_callers ?? false,
      assign_to: b.assign_to ?? existing?.config?.assign_to ?? [],
    };
    const secrets = { client_secret: clientSecret, refresh_token: refreshToken };
    // Reading the people list proves the connection works before it is saved.
    const users = await listAgents(orgId, next, secrets);
    next.users = users;
    next.agents = matchAgents(users, await team(orgId), existing?.config?.agents ?? {});

    const row = await db.one(
      `INSERT INTO lead_channels (org_id, kind, status, config, secret, created_by, updated_by)
       VALUES ($1, 'zoho_voice', 'active', $2, $3, $4, $4)
       ON CONFLICT (org_id, kind) DO UPDATE SET status = 'active', config = EXCLUDED.config, secret = EXCLUDED.secret,
              last_error = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [orgId, JSON.stringify(next), sealSecrets(secrets, config.serviceToken), userId],
    );
    return { data: zohoView(row) };
  });

  app.put('/leads/channels/zoho_voice/agents', {
    preHandler: guard('leads.settings.manage'),
    schema: {
      body: body({
        agents: { type: 'object', maxProperties: 500, additionalProperties: { anyOf: [v.id('usr'), { type: 'null' }] } },
      }, ['agents']),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const channel = await loadChannel(db, orgId, 'zoho_voice');
    if (!channel) throw notFound('Zoho Voice connection');
    const known = new Set((channel.config.users ?? []).map(agentKey));
    const chosen = Object.entries(request.body.agents).filter(([key]) => known.has(key));
    await assertTeam(orgId, chosen.map(([, u]) => u).filter(Boolean));
    const agents = { ...(channel.config.agents ?? {}), ...Object.fromEntries(chosen) };
    const row = await db.one(
      `UPDATE lead_channels SET config = jsonb_set(config, '{agents}', $3::jsonb), updated_by = $4, updated_at = now()
        WHERE org_id = $1 AND kind = $2 RETURNING *`,
      [orgId, 'zoho_voice', JSON.stringify(agents), userId],
    );
    return { data: zohoView(row) };
  });

  app.post('/leads/channels/zoho_voice/agents/refresh', { preHandler: guard('leads.settings.manage') }, async (request) => {
    const { orgId } = request.ctx;
    const channel = await loadChannel(db, orgId, 'zoho_voice');
    if (!channel) throw notFound('Zoho Voice connection');
    const secrets = openSecrets(channel, config.serviceToken);
    if (!secrets) throw badRequest('Connect Zoho Voice again: its saved keys can no longer be read.');
    const users = await listAgents(orgId, channel.config, secrets);
    const agents = matchAgents(users, await team(orgId), channel.config.agents ?? {});
    const row = await db.one(
      `UPDATE lead_channels SET config = config || $3::jsonb, updated_at = now() WHERE org_id = $1 AND kind = $2 RETURNING *`,
      [orgId, 'zoho_voice', JSON.stringify({ users, agents })],
    );
    return { data: zohoView(row) };
  });

  app.post('/leads/channels/zoho_voice/sync', { preHandler: guard('leads.settings.manage') }, async (request) => {
    const { orgId } = request.ctx;
    const channel = await db.one(
      `UPDATE lead_channels SET syncing_at = now()
        WHERE org_id = $1 AND kind = 'zoho_voice' AND (syncing_at IS NULL OR syncing_at < now() - interval '10 minutes')
        RETURNING *`,
      [orgId],
    );
    if (!channel) {
      if (!(await loadChannel(db, orgId, 'zoho_voice'))) throw notFound('Zoho Voice connection');
      throw badRequest('Calls are being read right now. Try again in a minute.');
    }
    try {
      return { data: await syncZohoCalls(db, channel, { serviceToken: config.serviceToken }) };
    } catch (error) {
      await channelFailed(db, channel, error);
      throw error;
    }
  });

  // ── both ──────────────────────────────────────────────────────────────────
  const kindParams = { params: params({ kind: v.enum(['whatsapp', 'zoho_voice']) }) };

  app.patch('/leads/channels/:kind', {
    preHandler: guard('leads.settings.manage'),
    schema: {
      ...kindParams,
      body: body({ status: v.enum(['active', 'paused']), new_leads: v.bool, unknown_callers: v.bool, assign_to: people, assign_mode: v.enum(['split', 'share']) }),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const { kind } = request.params;
    const b = request.body;
    await assertTeam(orgId, b.assign_to);
    const patch = Object.fromEntries(Object.entries({
      new_leads: kind === 'whatsapp' ? b.new_leads : undefined,
      unknown_callers: kind === 'zoho_voice' ? b.unknown_callers : undefined,
      assign_to: b.assign_to, assign_mode: b.assign_mode,
    }).filter(([, value]) => value !== undefined));
    const row = await db.one(
      `UPDATE lead_channels SET status = COALESCE($3, status), config = config || $4::jsonb, updated_by = $5, updated_at = now()
        WHERE org_id = $1 AND kind = $2 RETURNING *`,
      [orgId, kind, b.status ?? null, JSON.stringify(patch), userId],
    );
    if (!row) throw notFound(kind === 'whatsapp' ? 'WhatsApp connection' : 'Zoho Voice connection');
    return { data: kind === 'whatsapp' ? whatsappView(row) : zohoView(row) };
  });

  app.delete('/leads/channels/:kind', { preHandler: guard('leads.settings.manage'), schema: kindParams }, async (request) => {
    const { orgId } = request.ctx;
    const gone = await db.one(`DELETE FROM lead_channels WHERE org_id = $1 AND kind = $2 RETURNING kind`, [orgId, request.params.kind]);
    if (!gone) throw notFound('Connection');
    if (gone.kind === 'zoho_voice') forgetToken(orgId);
    // Messages and calls already on leads stay there.
    return { data: { disconnected: true } };
  });

  // ═════════════════════════════════════════════════════ WHATSAPP ON LEADS
  async function whatsappChannel(orgId) {
    const channel = await loadChannel(db, orgId, 'whatsapp');
    if (!channel) throw badRequest('WhatsApp is not connected yet. An admin can connect it in Leads → WhatsApp & calls.');
    if (channel.status === 'paused') throw badRequest('WhatsApp is paused for this workspace.');
    const secrets = openSecrets(channel, config.serviceToken);
    if (!secrets?.access_token) throw badRequest('WhatsApp needs to be connected again by an admin.');
    return { channel, secrets };
  }

  const approved = (channel) => (channel?.templates ?? []).filter((t) => t.status === 'APPROVED');
  const windowOpen = (lead) => Boolean(lead.wa_last_in_at) && Date.now() - new Date(lead.wa_last_in_at).getTime() < WINDOW_MS;

  /** The message Meta wants and the text kept on the thread, for one lead. */
  function compose(channel, lead, input) {
    if (input.text !== undefined) {
      if (!windowOpen(lead)) {
        throw badRequest(lead.wa_last_in_at
          ? 'More than 24 hours have passed since this person last wrote. Send an approved template to restart the chat.'
          : 'This person has not written to you on WhatsApp yet. Start with an approved template.');
      }
      const text = input.text.trim();
      return { message: { type: 'text', text: { body: text, preview_url: /https?:\/\//i.test(text) } }, preview: text, type: 'text', template: null };
    }
    const t = approved(channel).find((x) => x.name === input.template.name && x.language === input.template.language);
    if (!t) throw badRequest('That template is not approved or no longer exists. Refresh the templates and try again.');
    const fill = (list) => (list ?? []).map((value) => personalise(value, lead));
    const built = buildTemplate(t, {
      body: fill(input.template.body), header: fill(input.template.header), buttons: fill(input.template.buttons),
      header_media: input.template.header_media ?? null,
    });
    return { message: { type: 'template', template: built.payload }, preview: built.preview, type: 'template', template: t.name };
  }

  async function deliver(ctx, channel, secrets, lead, input) {
    const to = waNumber(lead.phone);
    if (!to) throw badRequest(`${nameOf(lead)} has no phone number WhatsApp can use.`);
    const composed = compose(channel, lead, input);
    let waId;
    try {
      waId = await sendMessage(channel, secrets.access_token, to, composed.message);
    } catch (error) {
      if (error instanceof WaError && error.waCode === 190) await channelFailed(db, channel, Object.assign(error, { auth: true }));
      throw error;
    }
    return db.transaction(async (tx) => {
      const message = await tx.one(
        `INSERT INTO lead_messages (id, org_id, lead_id, direction, wa_id, phone, type, body, template_name, status, sent_by)
         VALUES ($1,$2,$3,'out',$4,$5,$6,$7,$8,'sent',$9) RETURNING *`,
        [id('lmsg'), ctx.orgId, lead.id, waId, to, composed.type, composed.preview.slice(0, 4096), composed.template, ctx.userId],
      );
      await tx.query(
        `UPDATE leads SET wa_last_at = now(), last_contacted_at = now(), wa_unread = 0,
                status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END,
                owner_user_id = COALESCE(owner_user_id, $3), updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [ctx.orgId, lead.id, ctx.userId],
      );
      // One timeline entry per person per half hour of chatting, not one per message.
      const window = Math.floor(Date.now() / 1_800_000);
      await tx.query(
        `INSERT INTO activities (id, org_id, kind, subject, body, related_type, related_id, completed_at, assigned_to, created_by, ext_ref, details)
         VALUES ($1,$2,'whatsapp',$3,$4,'lead',$5,now(),$6,$6,$7,$8)
         ON CONFLICT (org_id, ext_ref) WHERE ext_ref IS NOT NULL DO UPDATE
            SET subject = 'WhatsApp chat', body = EXCLUDED.body, completed_at = now(), updated_at = now(),
                details = jsonb_set(COALESCE(activities.details, '{}'), '{count}', to_jsonb(COALESCE((activities.details->>'count')::int, 1) + 1))`,
        [id('act'), ctx.orgId, composed.template ? `WhatsApp · ${composed.template}` : 'WhatsApp message', composed.preview.slice(0, 2000),
          lead.id, ctx.userId, `wa:${lead.id}:${ctx.userId}:${window}`, JSON.stringify({ via: 'whatsapp', count: 1 })],
      );
      await closeDueBy(tx, ctx.orgId, lead.id, new Date());
      return message;
    });
  }

  const leadParams = { params: params({ id: v.id('led') }) };
  const shapeMessage = (m) => ({
    id: m.id, direction: m.direction, type: m.type, body: m.body, template_name: m.template_name, media: m.media,
    status: m.status, error: m.error, sent_by: m.sent_by, created_at: m.created_at,
  });

  app.get('/leads/leads/:id/whatsapp', { preHandler: guard('leads.leads.view'), schema: leadParams }, async (request) => {
    const { ctx } = request;
    const lead = await visibleLead(db, ctx, request.params.id);
    const [channel, messages] = await Promise.all([
      loadChannel(db, ctx.orgId, 'whatsapp'),
      db.rows(
        `SELECT * FROM (SELECT * FROM lead_messages WHERE org_id = $1 AND lead_id = $2 ORDER BY created_at DESC LIMIT 200) recent
          ORDER BY created_at`,
        [ctx.orgId, lead.id],
      ),
    ]);
    if (lead.wa_unread) await db.query(`UPDATE leads SET wa_unread = 0 WHERE org_id = $1 AND id = $2`, [ctx.orgId, lead.id]);
    const senders = await directory.lookup([...new Set(messages.map((m) => m.sent_by).filter(Boolean))]);
    return {
      data: {
        connected: Boolean(channel && channel.status !== 'paused'),
        number: waNumber(lead.phone),
        window_open: windowOpen(lead),
        window_ends_at: lead.wa_last_in_at ? new Date(new Date(lead.wa_last_in_at).getTime() + WINDOW_MS).toISOString() : null,
        templates: approved(channel),
        messages: messages.map((m) => ({ ...shapeMessage(m), by: m.sent_by ? senders.get(m.sent_by)?.name ?? 'Former member' : null })),
      },
    };
  });

  app.post('/leads/leads/:id/whatsapp', {
    preHandler: guard('leads.leads.edit'),
    schema: { ...leadParams, body: body({ text: v.text(4096), template: templateInput }) },
  }, async (request, reply) => {
    const { ctx } = request;
    if ((request.body.text === undefined) === (request.body.template === undefined)) throw badRequest('Send either a message or a template.');
    const { channel, secrets } = await whatsappChannel(ctx.orgId);
    const lead = await visibleLead(db, ctx, request.params.id);
    const message = await deliver(ctx, channel, secrets, lead, request.body);
    return reply.status(201).send({ data: shapeMessage(message) });
  });

  /** One approved template to many leads; each lead's own name and details filled in. */
  app.post('/leads/whatsapp/bulk', {
    preHandler: guard('leads.leads.edit'),
    schema: { body: body({ ids: { type: 'array', items: v.id('led'), minItems: 1, maxItems: 100, uniqueItems: true }, template: templateInput }, ['ids', 'template']) },
  }, async (request) => {
    const { ctx } = request;
    const { channel, secrets } = await whatsappChannel(ctx.orgId);
    const leads = await db.rows(`SELECT * FROM leads WHERE org_id = $1 AND id = ANY($2) AND archived_at IS NULL`, [ctx.orgId, request.body.ids]);
    const mine = leads.filter((l) => seesAll(ctx) || worksOn(l, ctx.userId));
    const result = { sent: 0, failed: 0, skipped: request.body.ids.length - mine.length, errors: [] };
    const queue = [...mine];
    const worker = async () => {
      for (let lead = queue.shift(); lead; lead = queue.shift()) {
        if (!waNumber(lead.phone)) { result.skipped += 1; continue; }
        try {
          await deliver(ctx, channel, secrets, lead, { template: request.body.template });
          result.sent += 1;
        } catch (error) {
          result.failed += 1;
          if (result.errors.length < 20) result.errors.push({ lead_id: lead.id, name: nameOf(lead), message: error.expose ? error.message : 'Could not send.' });
          // A broken token or template fails every lead the same way: stop early.
          if (error instanceof WaError && [190, 132001, 132015, 132016, 131031, 131042].includes(error.waCode)) queue.length = 0;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return { data: result };
  });

  /** Conversations, newest first: the team's WhatsApp inbox. */
  app.get('/leads/whatsapp/inbox', {
    preHandler: guard('leads.leads.view'),
    schema: { querystring: query({ filter: v.enum(['all', 'unread', 'mine']) }) },
  }, async (request) => {
    const { ctx } = request;
    const { filter = 'all', q, page = 1, limit = 25 } = request.query;
    const values = [ctx.orgId];
    const where = [`l.org_id = $1`, `l.archived_at IS NULL`, `l.wa_last_at IS NOT NULL`];
    if (!seesAll(ctx)) {
      values.push(ctx.userId);
      where.push(`(l.owner_user_id = $${values.length} OR $${values.length} = ANY(l.shared_with))`);
    }
    if (filter === 'unread') where.push('l.wa_unread > 0');
    if (filter === 'mine') { values.push(ctx.userId); where.push(`l.owner_user_id = $${values.length}`); }
    if (q?.trim()) {
      values.push(`%${q.trim().replace(/[%_\\]/g, '\\$&')}%`);
      const n = values.length;
      where.push(`(l.first_name ILIKE $${n} OR l.last_name ILIKE $${n} OR l.phone ILIKE $${n} OR l.company_name ILIKE $${n})`);
    }
    values.push(limit, (page - 1) * limit);
    const [rows, count, channel] = await Promise.all([
      db.rows(
        `SELECT l.id, l.first_name, l.last_name, l.phone, l.city, l.company_name, l.owner_user_id, l.stage_id, l.wa_last_at, l.wa_last_in_at, l.wa_unread,
                m.body AS last_body, m.direction AS last_direction, m.type AS last_type, m.status AS last_status, m.media AS last_media
           FROM leads l
           LEFT JOIN LATERAL (
             SELECT body, direction, type, status, media FROM lead_messages
              WHERE org_id = l.org_id AND lead_id = l.id ORDER BY created_at DESC LIMIT 1) m ON true
          WHERE ${where.join(' AND ')}
          ORDER BY l.wa_last_at DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
        values,
      ),
      db.one(`SELECT count(*)::int AS total, count(*) FILTER (WHERE l.wa_unread > 0)::int AS unread FROM leads l WHERE ${where.join(' AND ')}`, values.slice(0, -2)),
      loadChannel(db, ctx.orgId, 'whatsapp'),
    ]);
    const owners = await directory.lookup([...new Set(rows.map((r) => r.owner_user_id).filter(Boolean))]);
    return {
      data: rows.map((r) => ({
        ...r, name: nameOf(r), owner: r.owner_user_id ? owners.get(r.owner_user_id) ?? { name: 'Former member' } : null,
        window_open: windowOpen(r),
      })),
      meta: {
        total: count.total, unread: count.unread, page, limit,
        connected: Boolean(channel && channel.status !== 'paused'), display_phone: channel?.config?.display_phone ?? null,
      },
    };
  });

  /** A photo, voice note or document a lead sent, fetched from Meta when opened. */
  app.get('/leads/whatsapp/media/:id', {
    preHandler: guard('leads.leads.view'),
    schema: { params: params({ id: v.id('lmsg') }) },
  }, async (request, reply) => {
    const { ctx } = request;
    const message = await db.one(`SELECT * FROM lead_messages WHERE org_id = $1 AND id = $2`, [ctx.orgId, request.params.id]);
    if (!message?.media?.id) throw notFound('File');
    await visibleLead(db, ctx, message.lead_id);
    const { secrets } = await whatsappChannel(ctx.orgId);
    const file = await downloadMedia(message.media.id, secrets.access_token);
    const filename = String(message.media.filename ?? `whatsapp-${message.type}`).replace(/[^A-Za-z0-9._ -]/g, '_');
    return reply
      .header('content-type', file.type)
      .header('content-disposition', `inline; filename="${filename}"`)
      .header('cache-control', 'private, max-age=3600')
      .send(file.data);
  });

  // ═══════════════════════════════════════════════════ ZOHO VOICE RECORDINGS
  app.get('/leads/calls/:id/recording', {
    preHandler: guard('leads.leads.view'),
    schema: { params: params({ id: v.id('act') }) },
  }, async (request, reply) => {
    const { ctx } = request;
    const call = await db.one(
      `SELECT * FROM activities WHERE org_id = $1 AND id = $2 AND related_type = 'lead' AND kind = 'call'`,
      [ctx.orgId, request.params.id],
    );
    const file = call?.details?.recording;
    if (!file) throw notFound('Recording');
    await visibleLead(db, ctx, call.related_id);
    const channel = await loadChannel(db, ctx.orgId, 'zoho_voice');
    const secrets = openSecrets(channel, config.serviceToken);
    if (!channel || !secrets) throw badRequest('Zoho Voice is not connected, so the recording cannot be fetched.');
    const response = await voiceCall(ctx.orgId, channel.config, secrets, 'logs/voicerecording', { recording_filename: file, mode: 'Play' }, { raw: true });
    return reply
      .header('content-type', response.headers.get('content-type') ?? 'audio/wav')
      .header('cache-control', 'private, max-age=3600')
      .send(Buffer.from(await response.arrayBuffer()));
  });

  // ═════════════════════════════════════════════════════════ META WEBHOOK
  // Each workspace's Meta app calls its own link; the app secret signs each call.
  await app.register(async (hooks) => {
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, raw, done) => {
      request.rawBody = raw;
      try {
        done(null, raw.length ? JSON.parse(raw.toString('utf8')) : {});
      } catch (error) {
        error.statusCode = 400;
        done(error, undefined);
      }
    });
    const tokenParams = { params: { type: 'object', properties: { token: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,64}$' } }, required: ['token'] } };
    const channelFor = (t) => db.one(`SELECT * FROM lead_channels WHERE token = $1 AND kind = 'whatsapp'`, [t]);

    hooks.get('/lead-hooks/whatsapp/:token', { schema: tokenParams }, async (request, reply) => {
      const channel = await channelFor(request.params.token);
      const q = request.query ?? {};
      if (!channel || q['hub.mode'] !== 'subscribe' || !channel.verify_token || q['hub.verify_token'] !== channel.verify_token) {
        return reply.status(403).send({ error: { code: 'forbidden', message: 'Verification failed.' } });
      }
      return reply.type('text/plain').send(String(q['hub.challenge'] ?? ''));
    });

    hooks.post('/lead-hooks/whatsapp/:token', { schema: tokenParams }, async (request, reply) => {
      const channel = await channelFor(request.params.token);
      if (!channel) return reply.status(404).send({ error: { code: 'not_found', message: 'Unknown link.' } });
      const secrets = openSecrets(channel, config.serviceToken);
      if (!signatureValid(request.rawBody, request.headers['x-hub-signature-256'], secrets?.app_secret)) {
        return reply.status(401).send({ error: { code: 'invalid_signature', message: 'Bad signature.' } });
      }
      const { messages, statuses } = readWebhook(request.body);
      const ours = (item) => !item.numberId || item.numberId === String(channel.config.phone_number_id);
      let received = 0;
      try {
        if (channel.status !== 'paused') {
          for (const msg of messages.filter(ours)) if (await receiveMessage(db, channel, msg)) received += 1;
        }
        for (const status of statuses.filter(ours)) await applyStatus(db, channel.org_id, status);
        await db.query(`UPDATE lead_channels SET last_event_at = now() WHERE org_id = $1 AND kind = 'whatsapp'`, [channel.org_id]);
      } catch (error) {
        // Meta retries anything but a 200 for days; a bad message must not jam the rest.
        request.log.error({ err: error }, 'whatsapp webhook failed');
      }
      return reply.status(200).send({ received });
    });
  });

  startChannelSync(app);
}
