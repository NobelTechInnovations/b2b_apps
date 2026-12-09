import { id } from '@nexus/db-kit';
import { EVENTS } from '@nexus/contracts/events';
import { intakeLeads, phoneKey } from './lead-intake.js';
import { openSecret, sealSecret } from './lead-sources.js';
import { fetchTemplates, WaError } from './whatsapp.js';
import { agentFor, agentKey, fetchCallsSince, readLog, ZohoError } from './zoho-voice.js';

/**
 * A workspace's WhatsApp number and Zoho Voice account, and what arrives
 * through them: messages from leads, and calls made or missed.
 */

export const CALL_RESULT = {
  connected: 'Spoke to them', no_answer: 'No answer', busy: 'Busy',
  switched_off: 'Switched off / unreachable', wrong_number: 'Wrong number',
};

const personName = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || l.phone || 'Lead';

// ── stored connections ──────────────────────────────────────────────────────
export const loadChannel = (store, orgId, kind) => store.one(`SELECT * FROM lead_channels WHERE org_id = $1 AND kind = $2`, [orgId, kind]);

export function openSecrets(channel, serviceToken) {
  const plain = channel?.secret ? openSecret(channel.secret, serviceToken) : null;
  if (!plain) return null;
  try { return JSON.parse(plain); } catch { return null; }
}
export const sealSecrets = (values, serviceToken) => sealSecret(JSON.stringify(values), serviceToken);

/** The newest lead with this number (last ten digits), if any. */
export const leadByPhone = (store, orgId, key) => store.one(
  `SELECT * FROM leads WHERE org_id = $1 AND phone_key = $2 AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1`,
  [orgId, key],
);

async function syncNext(tx, orgId, leadId) {
  await tx.query(
    `UPDATE leads SET next_followup_at = (
       SELECT min(due_at) FROM activities
        WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND completed_at IS NULL AND due_at IS NOT NULL)
      WHERE org_id = $1 AND id = $2`,
    [orgId, leadId],
  );
}

/** The lead was worked at `at`: follow-ups due by an hour after it are done. */
export async function closeDueBy(tx, orgId, leadId, at) {
  await tx.query(
    `UPDATE activities SET completed_at = now(), outcome = COALESCE(outcome, 'done')
      WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND completed_at IS NULL AND due_at IS NOT NULL
        AND due_at <= $3::timestamptz + interval '1 hour'`,
    [orgId, leadId, at],
  );
  await syncNext(tx, orgId, leadId);
}

/** A new lead from someone who wrote or rang in, given out as the channel says. */
async function newLeadFrom(db, channel, { name, phone, source, detail, extKey, ownerId = null }) {
  const config = channel.config ?? {};
  const team = ownerId ? [] : config.assign_to ?? [];
  const result = await intakeLeads(db, {
    orgId: channel.org_id, rows: [{ name: name ?? '', phone }],
    origin: { leadSource: source, detail, extKey: () => extKey },
    ownerId, assignTo: team, assignCursor: config.assign_cursor ?? 0, shareAll: config.assign_mode === 'share', onDuplicate: 'skip',
  });
  if (result.created && team.length) {
    await db.query(
      `UPDATE lead_channels SET config = jsonb_set(config, '{assign_cursor}', to_jsonb($3::int)) WHERE org_id = $1 AND kind = $2`,
      [channel.org_id, channel.kind, result.assignCursor],
    );
  }
  return result.created;
}

// ═══════════════════════════════════════════════════════════════ WHATSAPP
/**
 * A message a lead sent. It joins the lead with that number (or a new lead,
 * if the workspace wants one), and the lead's people hear about it once per
 * unread conversation, not once per message.
 */
export async function receiveMessage(db, channel, msg) {
  const orgId = channel.org_id;
  const key = phoneKey(msg.from);
  if (!key) return null;
  if (await db.one(`SELECT id FROM lead_messages WHERE org_id = $1 AND wa_id = $2`, [orgId, msg.id])) return null;

  let lead = await leadByPhone(db, orgId, key);
  if (!lead) {
    if (channel.config?.new_leads === false) return null;
    await newLeadFrom(db, channel, { name: msg.name, phone: `+${msg.from}`, source: 'whatsapp', detail: 'WhatsApp', extKey: `wa:${msg.from}` });
    lead = await leadByPhone(db, orgId, key);
    if (!lead) return null;
  }

  return db.transaction(async (tx) => {
    const row = await tx.one(`SELECT * FROM leads WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, lead.id]);
    const saved = await tx.one(
      `INSERT INTO lead_messages (id, org_id, lead_id, direction, wa_id, phone, type, body, media, status, created_at)
       VALUES ($1,$2,$3,'in',$4,$5,$6,$7,$8,'received',$9)
       ON CONFLICT (org_id, wa_id) WHERE wa_id IS NOT NULL DO NOTHING RETURNING id`,
      [id('lmsg'), orgId, row.id, msg.id, msg.from, msg.type, msg.body?.slice(0, 4096) ?? null, msg.media ? JSON.stringify(msg.media) : null, msg.at],
    );
    if (!saved) return null;
    await tx.query(
      `UPDATE leads SET wa_last_in_at = GREATEST(wa_last_in_at, $3), wa_last_at = GREATEST(wa_last_at, $3),
              wa_unread = wa_unread + 1, updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [orgId, row.id, msg.at],
    );
    if (!row.wa_unread) {
      tx.emit({
        type: EVENTS.LEAD_WHATSAPP_RECEIVED, org_id: orgId, actor_id: null,
        data: {
          lead_id: row.id, name: personName(row), preview: (msg.body ?? msg.media?.label ?? 'New message').slice(0, 140),
          user_ids: [...new Set([row.owner_user_id, ...(row.shared_with ?? [])].filter(Boolean))],
        },
      });
    }
    return { lead_id: row.id, message_id: saved.id };
  });
}

const STATUSES = ['sent', 'delivered', 'read', 'failed'];

/** Sent → delivered → read, never backwards (Meta's calls can arrive out of order). */
export async function applyStatus(db, orgId, status) {
  if (!STATUSES.includes(status.status)) return;
  await db.query(
    `UPDATE lead_messages SET status = $3, error = COALESCE($4, error), updated_at = now()
      WHERE org_id = $1 AND wa_id = $2 AND direction = 'out' AND status <> 'failed'
        AND ($3 = 'failed' OR (CASE status WHEN 'sending' THEN 0 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END)
                            < (CASE $3 WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 ELSE 0 END))`,
    [orgId, status.id, status.status, status.status === 'failed' ? status.error ?? 'WhatsApp could not deliver this message.' : null],
  );
}

export async function refreshTemplates(db, channel, serviceToken) {
  const secrets = openSecrets(channel, serviceToken);
  if (!secrets?.access_token) throw new WaError('Connect WhatsApp again: its saved token can no longer be read.');
  const templates = await fetchTemplates(channel.config.waba_id, secrets.access_token);
  await db.query(
    `UPDATE lead_channels SET templates = $3, templates_synced_at = now(), updated_at = now() WHERE org_id = $1 AND kind = $2`,
    [channel.org_id, 'whatsapp', JSON.stringify(templates)],
  );
  return templates;
}

// ═════════════════════════════════════════════════════════════ ZOHO VOICE
/**
 * One call from Zoho Voice onto its lead's timeline.
 *
 *  - A call update someone already logged by hand for this call gets Zoho's
 *    duration added, rather than counting the call twice.
 *  - A call the team made counts as a call (and closes due follow-ups); an
 *    answered incoming call counts as contact; a missed one books a call-back.
 *  - Someone ringing in from an unknown number becomes a lead, if the
 *    workspace chose that.
 */
export async function recordCall(db, channel, call, { userId = null, agentName = null, now = Date.now() } = {}) {
  const orgId = channel.org_id;
  const ext = `zv:${call.id}`;
  if (await db.one(`SELECT id FROM activities WHERE org_id = $1 AND ext_ref = $2`, [orgId, ext])) return 'seen';
  const key = phoneKey(call.number);
  if (!key) return 'unmatched';

  let lead = await leadByPhone(db, orgId, key);
  let created = false;
  if (!lead) {
    if (call.direction !== 'in' || !channel.config?.unknown_callers) return 'unmatched';
    created = Boolean(await newLeadFrom(db, channel, {
      name: call.contactName, phone: call.number, source: 'phone_call', detail: 'Phone call', extKey: `zvc:${key}`, ownerId: userId,
    }));
    lead = await leadByPhone(db, orgId, key);
    if (!lead) return 'unmatched';
  }

  const startedAt = call.startedAt ?? new Date(now);
  const endedAt = call.endedAt ?? startedAt;
  const minutes = call.seconds ? Math.max(1, Math.round(call.seconds / 60)) : null;
  const details = {
    via: 'zoho_voice', direction: call.direction, type: call.type, seconds: call.seconds, answered: call.answered,
    number: call.number, recording: call.recording, agent: agentName,
  };

  return db.transaction(async (tx) => {
    const row = await tx.one(`SELECT * FROM leads WHERE org_id = $1 AND id = $2 FOR UPDATE`, [orgId, lead.id]);

    if (call.direction === 'out') {
      const manual = await tx.one(
        `SELECT id FROM activities
          WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND kind = 'call' AND due_at IS NULL AND ext_ref IS NULL
            AND ($3::text IS NULL OR created_by = $3)
            AND completed_at BETWEEN $4::timestamptz - interval '5 minutes' AND $5::timestamptz + interval '30 minutes'
          ORDER BY completed_at LIMIT 1 FOR UPDATE`,
        [orgId, row.id, userId, startedAt, endedAt],
      );
      if (manual) {
        await tx.query(
          `UPDATE activities SET ext_ref = $3, details = $4, duration_minutes = COALESCE(duration_minutes, $5), updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, manual.id, ext, JSON.stringify({ ...details, logged: true }), minutes],
        );
        return 'merged';
      }
    }

    const subject = call.direction === 'out'
      ? `Call · ${CALL_RESULT[call.outcome]}`
      : call.answered ? 'Incoming call · Spoke to them' : `Missed call from ${personName(row)}`;
    const inserted = await tx.one(
      `INSERT INTO activities (id, org_id, kind, subject, related_type, related_id, completed_at, outcome, duration_minutes,
                               assigned_to, created_by, created_at, ext_ref, details)
       VALUES ($1,$2,'call',$3,'lead',$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (org_id, ext_ref) WHERE ext_ref IS NOT NULL DO NOTHING RETURNING id`,
      [id('act'), orgId, subject, row.id, endedAt, call.direction === 'out' || call.answered ? call.outcome : null, minutes,
        userId ?? row.owner_user_id, userId, startedAt, ext, JSON.stringify(details)],
    );
    if (!inserted) return 'seen';

    const recent = endedAt.getTime() > now - 2 * 3600_000;
    if (call.direction === 'out') {
      await tx.query(
        `UPDATE leads SET call_count = call_count + 1, last_call_at = GREATEST(last_call_at, $3),
                last_call_outcome = CASE WHEN last_call_at IS NULL OR $3 >= last_call_at THEN $4 ELSE last_call_outcome END,
                last_contacted_at = GREATEST(last_contacted_at, $3),
                status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END,
                owner_user_id = COALESCE(owner_user_id, $5), updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgId, row.id, startedAt, call.outcome, userId],
      );
      if (recent) await closeDueBy(tx, orgId, row.id, endedAt);
    } else if (call.answered) {
      await tx.query(
        `UPDATE leads SET last_contacted_at = GREATEST(last_contacted_at, $3),
                status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END, updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgId, row.id, startedAt],
      );
      if (recent) await closeDueBy(tx, orgId, row.id, endedAt);
    } else {
      // Missed: a call-back, unless they were reached since or one is already booked.
      const since = [row.last_call_at, row.last_contacted_at].filter(Boolean).some((t) => new Date(t) > endedAt);
      const booked = await tx.one(
        `SELECT id FROM activities WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2
            AND completed_at IS NULL AND due_at IS NOT NULL AND due_at <= now() + interval '1 day' LIMIT 1`,
        [orgId, row.id],
      );
      if (!since && !booked && endedAt.getTime() > now - 12 * 3600_000) {
        await tx.query(
          `INSERT INTO activities (id, org_id, kind, subject, body, related_type, related_id, due_at, assigned_to)
           VALUES ($1,$2,'call',$3,$4,'lead',$5,now(),$6)`,
          [id('act'), orgId, `Call back ${personName(row)}`.slice(0, 300), 'They called and nobody answered (Zoho Voice).', row.id, userId ?? row.owner_user_id],
        );
        await syncNext(tx, orgId, row.id);
      }
      await tx.query(`UPDATE leads SET updated_at = now() WHERE org_id = $1 AND id = $2`, [orgId, row.id]);
    }
    return created ? 'created' : 'logged';
  });
}

/** Read Zoho Voice's call log since the last time and file each call. */
export async function syncZohoCalls(db, channel, { serviceToken, now = Date.now() }) {
  const secrets = openSecrets(channel, serviceToken);
  if (!secrets?.refresh_token) throw new ZohoError('Connect Zoho Voice again: its saved keys can no longer be read.', { auth: true });
  const lastStart = Number(channel.sync_cursor?.last_start) || 0;
  // A little overlap catches calls Zoho lists late; repeats are skipped.
  const since = lastStart ? lastStart - 15 * 60_000 : now - 2 * 86400_000;
  const logs = await fetchCallsSince(channel.org_id, channel.config, secrets, since);

  const users = channel.config.users ?? [];
  const agents = channel.config.agents ?? {};
  const result = { read: logs.length, logged: 0, merged: 0, created: 0, unmatched: 0, seen: 0 };
  let newest = lastStart;
  for (const log of logs) {
    const call = readLog(log);
    if (call.startedAt) newest = Math.max(newest, call.startedAt.getTime());
    if (!call.id || !call.number || call.test) continue;
    const agent = agentFor(call, users);
    const outcome = await recordCall(db, channel, call, {
      userId: agent ? agents[agentKey(agent)] ?? null : null, agentName: agent?.name ?? null, now,
    });
    result[outcome] += 1;
  }
  await db.query(
    `UPDATE lead_channels SET sync_cursor = $3, last_synced_at = now(), syncing_at = NULL, last_error = NULL,
            last_event_at = CASE WHEN $4 THEN now() ELSE last_event_at END,
            status = CASE WHEN status = 'error' THEN 'active' ELSE status END, updated_at = now()
      WHERE org_id = $1 AND kind = $2`,
    [channel.org_id, 'zoho_voice', JSON.stringify({ last_start: newest || since }), result.logged + result.merged + result.created > 0],
  );
  return result;
}

/**
 * Background: Zoho Voice calls every few minutes, and WhatsApp templates
 * (which Meta approves over hours) a few times a day.
 */
export function startChannelSync(app, { everyMs = 60_000, callMinutes = 3 } = {}) {
  const { db, config } = app;
  const tick = async () => {
    try {
      const due = await db.rows(
        `UPDATE lead_channels SET syncing_at = now()
          WHERE (org_id, kind) IN (
            SELECT org_id, kind FROM lead_channels
             WHERE kind = 'zoho_voice' AND status <> 'paused'
               AND (syncing_at IS NULL OR syncing_at < now() - interval '10 minutes')
               AND (last_synced_at IS NULL OR last_synced_at < now() - make_interval(mins => $1))
             ORDER BY last_synced_at NULLS FIRST LIMIT 10
             FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        [callMinutes],
      );
      for (const channel of due) {
        try {
          await syncZohoCalls(db, channel, { serviceToken: config.serviceToken });
        } catch (error) {
          await channelFailed(db, channel, error);
          app.log.warn({ err: error, org: channel.org_id }, 'zoho voice sync failed');
        }
      }
      const stale = await db.rows(
        `SELECT * FROM lead_channels WHERE kind = 'whatsapp' AND status = 'active'
            AND (templates_synced_at IS NULL OR templates_synced_at < now() - interval '6 hours') LIMIT 5`,
      );
      for (const channel of stale) {
        await refreshTemplates(db, channel, config.serviceToken).catch(async (error) => {
          await db.query(`UPDATE lead_channels SET templates_synced_at = now(), last_error = $3 WHERE org_id = $1 AND kind = $2`,
            [channel.org_id, 'whatsapp', error.expose ? error.message : 'Could not refresh templates.']);
        });
      }
    } catch (error) {
      app.log.error({ err: error }, 'lead channel sync tick failed');
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  app.addHook('onClose', async () => clearInterval(timer));
}

/** A broken connection: noted on it, and the admins told once (not every few minutes). */
export async function channelFailed(db, channel, error) {
  const message = error.expose ? error.message : 'Could not reach the service. It will be retried.';
  const broken = Boolean(error.auth);
  await db.query(
    `UPDATE lead_channels SET last_error = $3, syncing_at = NULL, last_synced_at = now(),
            status = CASE WHEN $4 THEN 'error' ELSE status END, updated_at = now()
      WHERE org_id = $1 AND kind = $2`,
    [channel.org_id, channel.kind, message, broken],
  );
  if (broken && channel.status !== 'error') {
    await db.transaction(async (tx) => {
      tx.emit({
        type: EVENTS.LEAD_CHANNEL_FAILED, org_id: channel.org_id, actor_id: null,
        data: { kind: channel.kind, name: channel.kind === 'whatsapp' ? 'WhatsApp' : 'Zoho Voice', error: message },
      });
    });
  }
}
