import ExcelJS from 'exceljs';
import { id } from '@nexus/db-kit';
import {
  body, params, query, validate as v, requireApp, requirePermission, badRequest, notFound, forbidden, conflict,
  nullable, peopleDirectory,
} from '@nexus/service-kit';
import { EVENTS } from '@nexus/contracts/events';
import { insertLead, scoreFor } from '../lib/leads.js';
import { activeFields, cleanCustom, ensureStages, statusForStage } from '../lib/lead-fields.js';
import { phoneKey } from '../lib/lead-intake.js';

export const OUTCOMES = {
  interested: 'Interested',
  call_back: 'Asked to call back',
  not_interested: 'Not interested',
  no_answer: 'No answer',
  busy: 'Busy',
  switched_off: 'Switched off / unreachable',
  wrong_number: 'Wrong number',
  connected: 'Spoke to them',
};
const FOLLOWUP_KINDS = ['call', 'whatsapp', 'email', 'meeting', 'visit', 'task'];
export const LEAD_SOURCES = ['manual', 'website', 'referral', 'campaign', 'event', 'cold_call', 'import', 'api', 'partner',
  'meta', 'google_sheet', 'survey', 'webhook', 'whatsapp', 'walk_in', 'phone_call'];
const TIMEZONES = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);
// Where a lead came from, as specific as is known: "Form · Site visit",
// "Meta · Diwali offer", "CSV · Expo list" — else its kind ("manual").
const FORM_KEY = 'COALESCE(l.source_detail, l.source)';
const SORTS = {
  recent: 'l.created_at DESC',
  followup: 'l.next_followup_at ASC NULLS LAST, l.created_at DESC',
  last_call: 'l.last_call_at DESC NULLS LAST',
  updated: 'l.updated_at DESC',
  name: 'l.first_name ASC, l.last_name ASC NULLS FIRST',
  score: 'l.score DESC, l.created_at DESC',
};

const leadFields = {
  full_name: v.text(160),
  first_name: v.text(80),
  last_name: nullable(v.text(80, 0)),
  phone: nullable({ type: 'string', maxLength: 32 }),
  email: nullable({ type: 'string', maxLength: 254 }),
  company_name: nullable(v.text(160, 0)),
  job_title: nullable(v.text(120, 0)),
  city: nullable(v.text(80, 0)),
  source: v.enum(LEAD_SOURCES),
  rating: nullable(v.enum(['hot', 'warm', 'cold'])),
  estimated_value: nullable(v.money),
  owner_user_id: nullable(v.id('usr')),
  // Teammates who see and work the lead alongside its owner.
  shared_with: { type: 'array', items: v.id('usr'), maxItems: 20, uniqueItems: true },
  stage_id: v.id('lstg'),
  tags: { type: 'array', items: v.text(40), maxItems: 20 },
  notes: nullable(v.longText),
  lost_reason: nullable(v.text(240, 0)),
  custom: { type: 'object', additionalProperties: true, maxProperties: 100 },
};
const followupBody = {
  due_at: v.datetime,
  kind: v.enum(FOLLOWUP_KINDS),
  note: nullable(v.text(2000, 0)),
  assigned_to: nullable(v.id('usr')),
};

/**
 * The Leads app: a calling team's view of the leads table.
 *
 * People see the leads they own or that are shared with them;
 * `leads.team.manage` (owners, admins) sees
 * everyone's. A follow-up is an activity with a due time, so the same history
 * carries over when a lead becomes a CRM customer.
 */
export async function leadsAppRoutes(app) {
  const { db, config } = app;
  const people = peopleDirectory({ tenancyUrl: config.tenancyUrl, serviceToken: config.serviceToken });
  const guard = (permission) => [app.loadContext, requireApp('leads'), requirePermission(permission)];
  const leadParams = { params: params({ id: v.id('led') }) };
  const followupParams = { params: params({ id: v.id('act') }) };
  const seesAll = (ctx) => ctx.can('leads.team.manage');

  function scope(ctx, values, alias = 'l') {
    if (seesAll(ctx)) return null;
    values.push(ctx.userId);
    return `(${alias}.owner_user_id = $${values.length} OR $${values.length} = ANY(${alias}.shared_with))`;
  }

  /** The lead's owner and the teammates it is shared with. */
  const worksOn = (lead, userId) => lead.owner_user_id === userId || (lead.shared_with ?? []).includes(userId);

  async function loadLead(store, ctx, leadId, { lock = false } = {}) {
    const row = await store.one(
      `SELECT * FROM leads WHERE org_id = $1 AND id = $2 AND archived_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [ctx.orgId, leadId],
    );
    // Someone else's lead is "not found", not "forbidden": its existence is not theirs to learn.
    if (!row || (!seesAll(ctx) && !worksOn(row, ctx.userId))) throw notFound('Lead');
    return row;
  }

  /** The people leads can go to: anyone in the workspace who can open Leads. */
  const team = (orgId) => people.withPermission(orgId, 'leads.leads.view');

  async function assertTeammate(orgId, userId) {
    if (!(await team(orgId)).some((p) => p.user_id === userId)) throw badRequest('Choose someone who has access to Leads.');
  }

  async function assertOwner(ctx, ownerId) {
    if (!ownerId || ownerId === ctx.userId) return;
    if (!ctx.can('leads.leads.assign')) throw forbidden('Only people who can assign leads can give one to someone else.');
    await assertTeammate(ctx.orgId, ownerId);
  }

  /**
   * Changing a lead's owner. Managers (`leads.leads.assign`) assign anyone's
   * lead to anyone, or leave it unassigned. Everyone else can hand their own
   * lead over to a teammate, after which it leaves their list.
   */
  async function assertHandover(ctx, lead, ownerId) {
    if (ctx.can('leads.leads.assign')) return assertOwner(ctx, ownerId);
    if (lead.owner_user_id !== ctx.userId) throw forbidden('You can only hand over leads that are yours.');
    if (!ownerId) throw badRequest('Choose who to hand it to.');
    return assertTeammate(ctx.orgId, ownerId);
  }

  async function handedOver(tx, ctx, lead, ownerId, known = null) {
    const names = known ?? await people.lookup([ownerId, ctx.userId]);
    const to = ownerId ? names.get(ownerId)?.name ?? 'a teammate' : null;
    const managed = ctx.can('leads.leads.assign');
    await log(tx, ctx, lead.id, !ownerId ? 'Unassigned' : managed ? `Assigned to ${to}` : `Handed over to ${to}`);
    // Their open follow-ups go with the lead.
    await tx.query(
      `UPDATE activities SET assigned_to = $3 WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2
          AND completed_at IS NULL AND assigned_to IS NOT DISTINCT FROM $4`,
      [ctx.orgId, lead.id, ownerId, lead.owner_user_id],
    );
    return managed ? null : `Handed over by ${names.get(ctx.userId)?.name ?? 'a teammate'}`;
  }

  /**
   * Who a lead is shared with. Managers share anyone's lead; the owner shares
   * their own. Everyone on the list must be able to open Leads.
   */
  async function assertSharing(ctx, lead, userIds) {
    if (!ctx.can('leads.leads.assign') && lead && lead.owner_user_id !== ctx.userId) {
      throw forbidden('Only the lead\'s owner or a manager can change who it is shared with.');
    }
    if (!userIds.length) return;
    const members = new Set((await team(ctx.orgId)).map((p) => p.user_id));
    if (userIds.some((u) => !members.has(u))) throw badRequest('Share only with people who have access to Leads.');
  }

  /**
   * Note who was added or removed, and tell the people it was just shared
   * with (a bulk change tells them once, for all its leads). Returns who was added.
   */
  async function shareChanged(tx, ctx, lead, before, after, names = null, { notify = true } = {}) {
    const added = after.filter((u) => !before.includes(u));
    const removed = before.filter((u) => !after.includes(u));
    if (!added.length && !removed.length) return added;
    const known = names ?? await people.lookup([...added, ...removed, ctx.userId]);
    const who = (list) => list.map((u) => known.get(u)?.name ?? 'a teammate').join(', ');
    if (added.length) await log(tx, ctx, lead.id, `Shared with ${who(added)}`);
    if (removed.length) await log(tx, ctx, lead.id, `No longer shared with ${who(removed)}`);
    if (notify) sharedNotice(tx, ctx, added, [lead], known);
    return added;
  }

  function sharedNotice(tx, ctx, userIds, leads, names) {
    const via = `Shared by ${names.get(ctx.userId)?.name ?? 'a teammate'}`;
    for (const userId of new Set(userIds)) {
      if (userId === ctx.userId || !leads.length) continue;
      tx.emit({
        type: EVENTS.LEAD_ASSIGNED, org_id: ctx.orgId, actor_id: ctx.userId,
        data: { owner_user_id: userId, count: leads.length, ...(leads.length === 1 ? { lead_id: leads[0].id, name: leadName(leads[0]) } : {}), via },
      });
    }
  }

  /** The share list without the owner (they see it anyway) and without repeats. */
  const shareList = (userIds, ownerId) => [...new Set(userIds ?? [])].filter((u) => u && u !== ownerId);

  async function stageById(store, orgId, stageId) {
    const stage = await store.one(`SELECT * FROM lead_stages WHERE org_id = $1 AND id = $2`, [orgId, stageId]);
    if (!stage) throw badRequest('That stage does not exist.');
    return stage;
  }

  async function log(tx, ctx, leadId, subject, extra = {}) {
    await tx.query(
      `INSERT INTO activities (id, org_id, kind, subject, body, related_type, related_id, completed_at, outcome,
                               duration_minutes, assigned_to, created_by)
       VALUES ($1,$2,$3,$4,$5,'lead',$6,now(),$7,$8,$9,$9)`,
      [id('act'), ctx.orgId, extra.kind ?? 'update', subject.slice(0, 300), extra.body ?? null, leadId,
        extra.outcome ?? null, extra.duration ?? null, ctx.userId],
    );
  }

  /** Keep the lead's "next follow-up" in step with its open follow-ups. */
  const syncNext = (tx, orgId, leadId) => tx.query(
    `UPDATE leads SET next_followup_at = (
       SELECT min(due_at) FROM activities
        WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND completed_at IS NULL AND due_at IS NOT NULL),
       updated_at = now()
      WHERE org_id = $1 AND id = $2`,
    [orgId, leadId],
  );

  /**
   * The lead was worked (a call, a message, a note, a new stage): the
   * follow-ups that were due by now are done, so they leave everyone's list.
   * A won or lost lead needs no more follow-ups at all.
   */
  async function closeDue(tx, orgId, leadId, { all = false } = {}) {
    await tx.query(
      `UPDATE activities SET completed_at = now(), outcome = COALESCE(outcome, 'done')
        WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND completed_at IS NULL AND due_at IS NOT NULL
          AND ($3 OR due_at <= now() + interval '1 hour')`,
      [orgId, leadId, all],
    );
    await syncNext(tx, orgId, leadId);
  }

  async function addFollowup(tx, ctx, lead, f) {
    const assignee = f.assigned_to ?? lead.owner_user_id ?? ctx.userId;
    if (assignee !== ctx.userId && !worksOn(lead, assignee)) await assertOwner(ctx, assignee);
    const row = await tx.one(
      `INSERT INTO activities (id, org_id, kind, subject, body, related_type, related_id, due_at, assigned_to, created_by)
       VALUES ($1,$2,$3,$4,$5,'lead',$6,$7,$8,$9) RETURNING *`,
      [id('act'), ctx.orgId, f.kind ?? 'call', `${kindLabel(f.kind ?? 'call')} ${leadName(lead)}`.slice(0, 300),
        f.note?.trim() || null, lead.id, f.due_at, assignee, ctx.userId],
    );
    await syncNext(tx, ctx.orgId, lead.id);
    return row;
  }

  async function changeStage(tx, ctx, lead, stageId) {
    if (!stageId || stageId === lead.stage_id) return;
    const [from, to] = await Promise.all([
      lead.stage_id ? tx.one(`SELECT name FROM lead_stages WHERE org_id = $1 AND id = $2`, [ctx.orgId, lead.stage_id]) : null,
      stageById(tx, ctx.orgId, stageId),
    ]);
    await tx.query(
      `UPDATE leads SET stage_id = $3, status = $4, updated_at = now() WHERE org_id = $1 AND id = $2`,
      [ctx.orgId, lead.id, to.id, statusForStage(to, lead.status)],
    );
    await log(tx, ctx, lead.id, `Moved to ${to.name}${from ? ` from ${from.name}` : ''}`);
    await closeDue(tx, ctx.orgId, lead.id, { all: to.kind !== 'open' });
  }

  async function hydrate(rows) {
    const names = await people.lookup(rows.flatMap((r) => [r.owner_user_id, ...(r.shared_with ?? [])]));
    const person = (userId) => names.get(userId) ?? { user_id: userId, name: 'Former member' };
    return rows.map((r) => ({
      ...shape(r), owner: r.owner_user_id ? person(r.owner_user_id) : null, shared: (r.shared_with ?? []).map(person),
    }));
  }

  const tzOf = (request) => (TIMEZONES.has(request.query?.tz) ? request.query.tz : 'Asia/Kolkata');

  // ═══════════════════════════════════════════════════════════ SETUP / META
  app.get('/leads/meta', { preHandler: guard('leads.leads.view') }, async (request) => {
    const { orgId } = request.ctx;
    const values = [orgId];
    const own = scope(request.ctx, values);
    const [stages, fields, members, forms, channels] = await Promise.all([
      ensureStages(db, orgId), activeFields(db, orgId), team(orgId),
      // Each form, sheet, Meta form or CSV the viewer's leads came from.
      db.rows(
        `SELECT ${FORM_KEY} AS value, min(l.source) AS source, bool_or(l.source_detail IS NOT NULL) AS named, count(*)::int AS count
           FROM leads l WHERE l.org_id = $1 AND l.archived_at IS NULL${own ? ` AND ${own}` : ''}
          GROUP BY 1 ORDER BY count DESC LIMIT 100`,
        values,
      ),
      db.rows(`SELECT kind, status, templates FROM lead_channels WHERE org_id = $1`, [orgId]),
    ]);
    const channel = (kind) => channels.find((c) => c.kind === kind && c.status !== 'paused');
    return {
      data: {
        stages, fields, team: members,
        // WhatsApp and Zoho Voice, when the workspace has connected them.
        channels: {
          whatsapp: channel('whatsapp')
            ? { templates: (channel('whatsapp').templates ?? []).filter((t) => t.status === 'APPROVED') }
            : null,
          zoho_voice: channel('zoho_voice') ? {} : null,
        },
        outcomes: Object.entries(OUTCOMES).map(([value, label]) => ({ value, label })),
        sources: LEAD_SOURCES,
        forms,
        sees_all: seesAll(request.ctx), me: request.ctx.userId,
      },
    };
  });

  // ═══════════════════════════════════════════════════════════════════ LIST
  const listQuery = {
    stage_id: v.id('lstg'),
    stage_kind: v.enum(['open', 'won', 'lost']),
    owner: { type: 'string', pattern: '^(me|unassigned|usr_[0-9a-hjkmnp-tv-z]{26})$' },
    source: v.enum(LEAD_SOURCES),
    source_id: v.id('lsrc'),
    form: v.text(160),
    followup: v.enum(['overdue', 'today', 'upcoming', 'none']),
    outcome: v.enum(Object.keys(OUTCOMES)),
    fresh: v.bool,
    rating: v.enum(['hot', 'warm', 'cold']),
    created: v.enum(['today', 'yesterday', 'week', 'month']),
    created_from: v.date,
    created_to: v.date,
    // Calls logged on the lead: in a period, or a date range, optionally by one person.
    called: v.enum(['today', 'yesterday', 'week', 'month', 'never']),
    called_from: v.date,
    called_to: v.date,
    called_by: { type: 'string', pattern: '^(me|usr_[0-9a-hjkmnp-tv-z]{26})$' },
    followup_done: v.enum(['today', 'yesterday', 'week', 'month']),
    // Not called for at least this many days (or never).
    idle_days: v.int(1, 365),
    tag: v.text(40),
    // A group's own leads: a city by name, or `none` for leads without one.
    city: v.text(80),
    view: v.enum(['recent', 'followup', 'last_call', 'updated', 'name', 'score']),
    tz: v.text(64),
  };
  const FROM = 'leads l LEFT JOIN lead_stages s ON s.id = l.stage_id';
  const TODAY = '(now() AT TIME ZONE $2)::date';

  /** WHERE clause for a lead list from its query string; shared by the list and its groups. */
  async function listFilter(request) {
    const { orgId, userId } = request.ctx;
    const qs = request.query;
    const stages = await ensureStages(db, orgId);
    // A lead with no stage yet (from an older importer) sits in the first open stage.
    const first = (stages.find((s) => s.kind === 'open') ?? stages[0])?.id ?? null;
    const values = [orgId, tzOf(request), first];
    // $2 (the viewer's time zone) and $3 are always referenced, so their types are known.
    const where = ['l.org_id = $1', 'l.archived_at IS NULL', '$2::text IS NOT NULL', '$3::text IS NOT DISTINCT FROM $3::text'];
    const own = scope(request.ctx, values);
    if (own) where.push(own);
    const add = (sql, value) => { values.push(value); where.push(sql.replaceAll('?', `$${values.length}`)); };

    if (qs.stage_id) add('COALESCE(l.stage_id, $3) = ?', qs.stage_id);
    if (qs.stage_kind) add(`COALESCE(s.kind, 'open') = ?`, qs.stage_kind);
    // A lead shared with someone is theirs too.
    if (qs.owner === 'me') add('(l.owner_user_id = ? OR ? = ANY(l.shared_with))', userId);
    else if (qs.owner === 'unassigned') where.push('l.owner_user_id IS NULL');
    else if (qs.owner) add('(l.owner_user_id = ? OR ? = ANY(l.shared_with))', qs.owner);
    if (qs.source) add('l.source = ?', qs.source);
    if (qs.source_id) add('l.source_id = ?', qs.source_id);
    if (qs.form) add(`${FORM_KEY} = ?`, qs.form);
    if (qs.outcome) add('l.last_call_outcome = ?', qs.outcome);
    if (qs.fresh) where.push('l.call_count = 0');
    if (qs.rating) add('l.rating = ?', qs.rating);
    if (qs.tag) add('? = ANY(l.tags)', qs.tag);
    if (qs.city === 'none') where.push(`NULLIF(trim(l.city), '') IS NULL`);
    else if (qs.city) add('lower(trim(l.city)) = lower(trim(?))', qs.city);
    if (qs.followup === 'overdue') where.push(`l.next_followup_at < now() AND (l.next_followup_at AT TIME ZONE $2)::date < ${TODAY}`);
    if (qs.followup === 'today') where.push(`(l.next_followup_at AT TIME ZONE $2)::date = ${TODAY}`);
    if (qs.followup === 'upcoming') where.push(`(l.next_followup_at AT TIME ZONE $2)::date > ${TODAY}`);
    if (qs.followup === 'none') where.push('l.next_followup_at IS NULL');
    // Whole days in the viewer's time zone: [start of a day, start of another).
    const dayStart = (offset) => `((${TODAY} + (${offset}))::timestamp AT TIME ZONE $2)`;
    const PERIOD = {
      today: [dayStart(0), dayStart(1)],
      yesterday: [dayStart(-1), dayStart(0)],
      week: [dayStart(-6), dayStart(1)],
      month: [`(date_trunc('month', now() AT TIME ZONE $2) AT TIME ZONE $2)`, dayStart(1)],
    };
    const dateRange = (fromValue, toValue) => {
      const parts = [];
      if (fromValue) { values.push(fromValue); parts.push(`($${values.length}::date::timestamp AT TIME ZONE $2)`); } else parts.push(`'-infinity'::timestamptz`);
      if (toValue) { values.push(toValue); parts.push(`(($${values.length}::date + 1)::timestamp AT TIME ZONE $2)`); } else parts.push(`'infinity'::timestamptz`);
      return parts;
    };
    if (qs.created === 'yesterday') where.push(`l.created_at >= ${PERIOD.yesterday[0]} AND l.created_at < ${PERIOD.yesterday[1]}`);
    if (qs.created_from || qs.created_to) {
      const [from, to] = dateRange(qs.created_from, qs.created_to);
      where.push(`l.created_at >= ${from} AND l.created_at < ${to}`);
    }
    if (qs.called === 'never') where.push('l.call_count = 0');
    else if (qs.called || qs.called_from || qs.called_to || qs.called_by) {
      const [from, to] = qs.called ? PERIOD[qs.called] : (qs.called_from || qs.called_to ? dateRange(qs.called_from, qs.called_to) : [`'-infinity'::timestamptz`, `'infinity'::timestamptz`]);
      let by = '';
      if (qs.called_by) { values.push(qs.called_by === 'me' ? userId : qs.called_by); by = ` AND a.created_by = $${values.length}`; }
      where.push(`EXISTS (SELECT 1 FROM activities a WHERE a.org_id = l.org_id AND a.related_type = 'lead' AND a.related_id = l.id
                    AND a.kind = 'call' AND a.due_at IS NULL AND a.completed_at >= ${from} AND a.completed_at < ${to}${by})`);
    }
    if (qs.followup_done) {
      const [from, to] = PERIOD[qs.followup_done];
      where.push(`EXISTS (SELECT 1 FROM activities a WHERE a.org_id = l.org_id AND a.related_type = 'lead' AND a.related_id = l.id
                    AND a.due_at IS NOT NULL AND a.canceled_at IS NULL AND a.completed_at >= ${from} AND a.completed_at < ${to})`);
    }
    if (qs.idle_days) { values.push(qs.idle_days); where.push(`(l.last_call_at IS NULL OR l.last_call_at < now() - ($${values.length}::int * interval '1 day'))`); }
    if (qs.created === 'today') where.push(`(l.created_at AT TIME ZONE $2)::date = ${TODAY}`);
    if (qs.created === 'week') where.push(`l.created_at > now() - interval '7 days'`);
    if (qs.created === 'month') where.push(`l.created_at > now() - interval '30 days'`);
    if (qs.q?.trim()) {
      const needle = qs.q.trim();
      const digits = needle.replace(/[^0-9]/g, '');
      values.push(`%${needle}%`);
      const n = values.length;
      const phone = digits.length >= 4 ? (values.push(`%${digits.slice(-10)}%`), ` OR l.phone_key LIKE $${values.length}`) : '';
      where.push(`(concat_ws(' ', l.first_name, l.last_name) ILIKE $${n} OR l.company_name ILIKE $${n} OR l.email ILIKE $${n}
                   OR l.city ILIKE $${n} OR l.custom::text ILIKE $${n}${phone})`);
    }
    return { values, clause: where.join(' AND '), stages, first };
  }

  // ═════════════════════════════════════════════════════════════════ EXPORT
  /**
   * The leads in the current view as one Excel file: a Leads sheet (every
   * field, plus calls, last result, next follow-up and the history in one
   * cell) and a Calls & follow-ups sheet with one row per entry.
   */
  app.get('/leads/leads/export.xlsx', { preHandler: guard('leads.leads.export'), schema: { querystring: query(listQuery) } }, async (request, reply) => {
    const { orgId } = request.ctx;
    const tz = tzOf(request);
    const { values, clause } = await listFilter(request);
    const leads = await db.rows(
      `SELECT l.*, s.name AS stage_name FROM ${FROM} WHERE ${clause}
        ORDER BY ${SORTS[request.query.view ?? 'recent']} LIMIT 20000`,
      values,
    );
    const ids = leads.map((l) => l.id);
    const [fields, timeline] = await Promise.all([
      activeFields(db, orgId),
      ids.length ? db.rows(
        `SELECT related_id, kind, subject, body, outcome, due_at, completed_at, canceled_at, created_by, assigned_to, created_at
           FROM activities WHERE org_id = $1 AND related_type = 'lead' AND related_id = ANY($2)
            AND (kind <> 'update' OR body IS NOT NULL)
          ORDER BY COALESCE(completed_at, due_at, created_at) DESC LIMIT 200000`,
        [orgId, ids],
      ) : [],
    ]);
    const names = await people.lookup([...leads.flatMap((l) => [l.owner_user_id, ...l.shared_with]), ...timeline.flatMap((a) => [a.created_by, a.assigned_to])]);
    const who = (userId) => (userId ? names.get(userId)?.name ?? 'Former member' : '');
    // Excel has no time zones: write each moment as the viewer's wall-clock time.
    const offsetOf = (date) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(date).map((p) => [p.type, p.value]));
      return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - date.getTime();
    };
    const local = (value) => { if (!value) return null; const d = new Date(value); return new Date(d.getTime() + offsetOf(d)); };
    const short = (value) => {
      const d = local(value);
      return d ? d.toISOString().slice(0, 16).replace('T', ' ') : '';
    };
    const byLead = new Map();
    for (const a of timeline) {
      if (!byLead.has(a.related_id)) byLead.set(a.related_id, []);
      byLead.get(a.related_id).push(a);
    }
    const status = (a) => (a.canceled_at ? 'Cancelled' : a.completed_at ? 'Done' : a.due_at && new Date(a.due_at) < new Date() ? 'Overdue' : 'Open');
    const result = (a) => (a.outcome ? OUTCOMES[a.outcome] ?? a.outcome : '');
    const KIND_NAME = { call: 'Call', whatsapp: 'WhatsApp', email: 'Email', meeting: 'Meeting', visit: 'Visit', note: 'Note', update: 'Update', task: 'Task' };
    // Every contact with the lead, oldest first: one set of columns each on the lead's own row.
    const contacts = (entries) => entries
      .filter((a) => a.completed_at && !a.canceled_at && (a.kind !== 'update' || a.body))
      .sort((x, y) => new Date(x.completed_at) - new Date(y.completed_at));
    const rounds = Math.min(30, Math.max(0, ...leads.map((l) => contacts(byLead.get(l.id) ?? []).length)));

    const book = new ExcelJS.Workbook();
    book.creator = 'Nexus';
    const sheet = book.addWorksheet('Leads', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: 'Lead ID', key: 'lead_id', width: 14 }, { header: 'Name', key: 'name', width: 24 }, { header: 'Phone', key: 'phone', width: 16 }, { header: 'Email', key: 'email', width: 26 },
      { header: 'Company', key: 'company', width: 20 }, { header: 'City', key: 'city', width: 14 }, { header: 'Stage', key: 'stage', width: 14 },
      { header: 'Owner', key: 'owner', width: 18 }, { header: 'Shared with', key: 'shared', width: 22 }, { header: 'Source', key: 'source', width: 14 }, { header: 'Form / source', key: 'form', width: 24 },
      { header: 'Tags', key: 'tags', width: 18 }, { header: 'Added on', key: 'added', width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } },
      { header: 'Calls', key: 'calls', width: 8 }, { header: 'Last call', key: 'last_call', width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } },
      { header: 'Last call result', key: 'last_result', width: 20 }, { header: 'Next follow-up', key: 'next', width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } },
      { header: 'Follow-ups done', key: 'done', width: 10 }, { header: 'Open follow-ups', key: 'open', width: 10 },
      ...fields.map((f) => ({ header: f.label, key: `custom_${f.key}`, width: Math.min(30, Math.max(12, f.label.length + 2)) })),
      { header: 'Notes', key: 'notes', width: 40 }, { header: 'Follow-up history', key: 'history', width: 70 },
      ...Array.from({ length: rounds }, (_, i) => [
        { header: `Follow-up ${i + 1} date`, key: `f${i}_date`, width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } },
        { header: `Follow-up ${i + 1} type`, key: `f${i}_type`, width: 10 },
        { header: `Follow-up ${i + 1} by`, key: `f${i}_by`, width: 16 },
        { header: `Follow-up ${i + 1} result`, key: `f${i}_result`, width: 16 },
        { header: `Follow-up ${i + 1} note`, key: `f${i}_note`, width: 40 },
      ]).flat(),
    ];
    for (const l of leads) {
      const entries = byLead.get(l.id) ?? [];
      const history = entries.slice(0, 50).map((a) => {
        const when = short(a.completed_at ?? a.due_at ?? a.created_at);
        const label = a.due_at && !a.completed_at ? `${status(a)} (due)` : a.subject;
        return [when, label, result(a) && a.kind === 'call' && !a.subject.includes(result(a)) ? result(a) : '', who(a.created_by), a.body?.replace(/\s+/g, ' ').slice(0, 300)]
          .filter(Boolean).join(' · ');
      }).join('\n');
      const followCols = Object.fromEntries(contacts(entries).slice(0, rounds).flatMap((a, i) => [
        [`f${i}_date`, local(a.completed_at)], [`f${i}_type`, a.due_at ? 'Follow-up' : KIND_NAME[a.kind] ?? a.kind],
        [`f${i}_by`, who(a.created_by)], [`f${i}_result`, result(a)],
        [`f${i}_note`, [a.kind === 'update' || a.subject.startsWith('Call ·') ? null : a.subject, a.body].filter(Boolean).join(' — ')],
      ]));
      sheet.addRow({
        lead_id: l.id, name: [l.first_name, l.last_name].filter(Boolean).join(' '), phone: l.phone ?? '', email: l.email ?? '', company: l.company_name ?? '',
        city: l.city ?? '', stage: l.stage_name ?? '', owner: who(l.owner_user_id), shared: l.shared_with.map(who).join(', '), source: l.source ?? '', form: l.source_detail ?? '',
        tags: (l.tags ?? []).join(', '), added: local(l.created_at), calls: l.call_count ?? 0, last_call: local(l.last_call_at),
        last_result: l.last_call_outcome ? OUTCOMES[l.last_call_outcome] ?? l.last_call_outcome : '', next: local(l.next_followup_at),
        done: entries.filter((a) => a.due_at && a.completed_at && !a.canceled_at).length,
        open: entries.filter((a) => a.due_at && !a.completed_at && !a.canceled_at).length,
        ...Object.fromEntries(fields.map((f) => {
          const v = l.custom?.[f.key];
          return [`custom_${f.key}`, Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v ?? ''];
        })),
        notes: l.notes ?? '', history, ...followCols,
      });
    }
    sheet.getRow(1).font = { bold: true };
    sheet.getColumn('history').alignment = { wrapText: true, vertical: 'top' };
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };

    const log = book.addWorksheet('Calls & follow-ups', { views: [{ state: 'frozen', ySplit: 1 }] });
    log.columns = [
      { header: 'Lead ID', key: 'lead_id', width: 14 }, { header: 'Lead', key: 'lead', width: 24 }, { header: 'Phone', key: 'phone', width: 16 },
      { header: 'Stage', key: 'stage', width: 14 }, { header: 'Owner', key: 'owner', width: 16 },
      { header: 'Date', key: 'date', width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } }, { header: 'Type', key: 'type', width: 12 },
      { header: 'What happened', key: 'subject', width: 30 }, { header: 'Result', key: 'result', width: 18 },
      { header: 'By', key: 'by', width: 18 }, { header: 'For', key: 'for', width: 18 },
      { header: 'Due', key: 'due', width: 17, style: { numFmt: 'dd mmm yyyy hh:mm' } }, { header: 'Status', key: 'status', width: 11 },
      { header: 'Note', key: 'note', width: 60 },
    ];
    const leadById = new Map(leads.map((l) => [l.id, l]));
    for (const a of timeline) {
      const l = leadById.get(a.related_id);
      log.addRow({
        lead_id: a.related_id, lead: [l?.first_name, l?.last_name].filter(Boolean).join(' '), phone: l?.phone ?? '',
        stage: l?.stage_name ?? '', owner: who(l?.owner_user_id), date: local(a.completed_at ?? a.created_at),
        type: a.due_at ? 'Follow-up' : (KIND_NAME[a.kind] ?? a.kind),
        subject: a.subject, result: result(a), by: who(a.created_by), for: who(a.assigned_to), due: local(a.due_at),
        status: a.due_at ? status(a) : 'Done', note: a.body ?? '',
      });
    }
    log.getRow(1).font = { bold: true };
    log.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: log.columns.length } };

    const file = Buffer.from(await book.xlsx.writeBuffer());
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    reply.header('content-disposition', `attachment; filename="leads-${day}.xlsx"`);
    reply.header('cache-control', 'no-store');
    return reply.send(file);
  });

  app.get('/leads/leads', { preHandler: guard('leads.leads.view'), schema: { querystring: query(listQuery) } }, async (request) => {
    const qs = request.query;
    const { values, clause } = await listFilter(request);
    const limit = qs.limit ?? 25;
    const offset = ((qs.page ?? 1) - 1) * limit;
    const countValues = [request.ctx.orgId, tzOf(request)];
    const countScope = scope(request.ctx, countValues);

    const [rows, total, counts] = await Promise.all([
      db.rows(
        `SELECT l.*, s.name AS stage_name, s.color AS stage_color, s.kind AS stage_kind FROM ${FROM}
          WHERE ${clause} ORDER BY ${SORTS[qs.view ?? 'recent']} LIMIT ${limit} OFFSET ${offset}`,
        values,
      ),
      db.one(`SELECT count(*)::int AS n FROM ${FROM} WHERE ${clause}`, values),
      db.one(
        `SELECT count(*)::int AS all,
                count(*) FILTER (WHERE COALESCE(s.kind, 'open') = 'open')::int AS open,
                count(*) FILTER (WHERE l.next_followup_at < now() AND (l.next_followup_at AT TIME ZONE $2)::date < ${TODAY})::int AS overdue,
                count(*) FILTER (WHERE (l.next_followup_at AT TIME ZONE $2)::date = ${TODAY})::int AS today,
                count(*) FILTER (WHERE l.call_count = 0 AND COALESCE(s.kind, 'open') = 'open')::int AS fresh,
                count(*) FILTER (WHERE (l.created_at AT TIME ZONE $2)::date = ${TODAY})::int AS new_today
           FROM ${FROM} WHERE l.org_id = $1 AND l.archived_at IS NULL${countScope ? ` AND ${countScope}` : ''}`,
        countValues,
      ),
    ]);
    return { data: await hydrate(rows), meta: { total: total.n, page: qs.page ?? 1, limit, pages: Math.ceil(total.n / limit) || 1, counts } };
  });

  /**
   * The same list, grouped: how many leads in each stage, with each person,
   * from each source, per last call result, city, tag or follow-up. Each
   * group's key is the filter that opens just that group.
   */
  const GROUPS = ['stage', 'owner', 'form', 'source', 'outcome', 'followup', 'city', 'tag'];
  app.get('/leads/groups', {
    preHandler: guard('leads.leads.view'),
    schema: { querystring: query({ ...listQuery, by: v.enum(GROUPS) }) },
  }, async (request) => {
    const by = request.query.by ?? 'stage';
    const { values, clause, stages } = await listFilter(request);
    const key = {
      stage: 'COALESCE(l.stage_id, $3)',
      owner: 'l.owner_user_id',
      source: 'l.source',
      form: FORM_KEY,
      outcome: 'l.last_call_outcome',
      city: `NULLIF(initcap(lower(trim(l.city))), '')`,
      followup: `CASE WHEN l.next_followup_at IS NULL THEN 'none'
                      WHEN (l.next_followup_at AT TIME ZONE $2)::date < ${TODAY} THEN 'overdue'
                      WHEN (l.next_followup_at AT TIME ZONE $2)::date = ${TODAY} THEN 'today' ELSE 'upcoming' END`,
    }[by];
    const rows = by === 'tag'
      ? await db.rows(
        `SELECT t.tag AS key, count(*)::int AS count FROM ${FROM} CROSS JOIN LATERAL unnest(l.tags) AS t(tag)
          WHERE ${clause} GROUP BY t.tag ORDER BY count DESC, t.tag LIMIT 60`,
        values,
      )
      : await db.rows(
        `SELECT ${key} AS key, count(*)::int AS count, min(l.source) AS source, bool_or(l.source_detail IS NOT NULL) AS named
           FROM ${FROM} WHERE ${clause} GROUP BY 1 ORDER BY count DESC LIMIT 60`,
        values,
      );

    const names = by === 'owner' ? await people.lookup(rows.map((r) => r.key)) : null;
    const FOLLOW = { overdue: 'Overdue', today: 'Today', upcoming: 'Upcoming', none: 'No follow-up booked' };
    const groups = rows.map((r) => {
      switch (by) {
        case 'stage': {
          const stage = stages.find((s) => s.id === r.key);
          return { key: r.key, label: stage?.name ?? 'No stage', color: stage?.color ?? 'slate', count: r.count, filter: { stage_id: r.key }, order: stage?.position ?? 99 };
        }
        case 'owner':
          return { key: r.key ?? 'unassigned', label: r.key ? names.get(r.key)?.name ?? 'Former member' : 'Unassigned', count: r.count, filter: { owner: r.key ?? 'unassigned' } };
        case 'source':
          return { key: r.key, label: r.key, count: r.count, filter: { source: r.key } };
        case 'form':
          // `source` names the kind when there is no form name to show.
          return { key: r.key, label: r.named ? r.key : null, source: r.source, count: r.count, filter: { form: r.key } };
        case 'outcome':
          return { key: r.key ?? 'none', label: r.key ? OUTCOMES[r.key] : 'Not called yet', count: r.count, filter: r.key ? { outcome: r.key } : { fresh: true } };
        case 'followup':
          return { key: r.key, label: FOLLOW[r.key], count: r.count, filter: { followup: r.key }, order: ['overdue', 'today', 'upcoming', 'none'].indexOf(r.key) };
        case 'city':
          return { key: r.key ?? 'none', label: r.key ?? 'No city', count: r.count, filter: { city: r.key ?? 'none' } };
        default:
          return { key: r.key, label: r.key, count: r.count, filter: { tag: r.key } };
      }
    });
    if (by === 'stage' || by === 'followup') groups.sort((a, b) => a.order - b.order);
    return { data: groups.map(({ order: _order, ...g }) => g), meta: { by } };
  });

  // ═══════════════════════════════════════════════════════════════════ READ
  app.get('/leads/leads/:id', { preHandler: guard('leads.leads.view'), schema: leadParams }, async (request) => {
    const lead = await loadLead(db, request.ctx, request.params.id);
    const [stage, timeline] = await Promise.all([
      lead.stage_id ? db.one(`SELECT id, name, color, kind FROM lead_stages WHERE id = $1`, [lead.stage_id]) : null,
      db.rows(
        `SELECT * FROM activities WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2
          ORDER BY COALESCE(completed_at, created_at) DESC LIMIT 200`,
        [request.ctx.orgId, lead.id],
      ),
    ]);
    const names = await people.lookup([lead.owner_user_id, ...lead.shared_with, ...timeline.flatMap((a) => [a.created_by, a.assigned_to])]);
    const person = (userId) => (userId ? names.get(userId) ?? { user_id: userId, name: 'Former member' } : null);
    const entries = timeline.map((a) => ({ ...a, by: person(a.created_by), for: person(a.assigned_to) }));
    return {
      data: {
        ...shape(lead), stage, owner: person(lead.owner_user_id), shared: lead.shared_with.map(person),
        followups: entries.filter((a) => a.due_at && !a.completed_at).sort((a, b) => new Date(a.due_at) - new Date(b.due_at)),
        timeline: entries.filter((a) => a.completed_at || !a.due_at),
      },
    };
  });

  // ═════════════════════════════════════════════════════════════════ CREATE
  app.post('/leads/leads', {
    preHandler: guard('leads.leads.create'),
    schema: { body: body({ ...leadFields, allow_duplicate: v.bool, followup: body(followupBody, ['due_at']) }) },
  }, async (request, reply) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    let first = b.first_name?.trim();
    let last = b.last_name?.trim() || null;
    if (!first && b.full_name?.trim()) {
      [first, ...last] = b.full_name.trim().split(/\s+/);
      last = last.join(' ') || null;
    }
    const phone = b.phone?.trim() || null;
    const email = b.email?.trim().toLowerCase() || null;
    if (!first && !phone) throw badRequest('Give the lead a name or a phone number.', [{ field: 'full_name', message: 'Enter a name or a phone number.' }]);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter a valid email address.', [{ field: 'email', message: 'Enter a valid email address.' }]);
    if (phone && phone.replace(/[^0-9]/g, '').length < 6) throw badRequest('Enter a valid phone number.', [{ field: 'phone', message: 'Enter a valid phone number.' }]);

    const owner = b.owner_user_id === undefined ? userId : b.owner_user_id;
    await assertOwner(request.ctx, owner);
    const shared = shareList(b.shared_with, owner);
    // Sharing someone else's new lead takes the right to assign it.
    await assertSharing(request.ctx, owner === userId ? null : { owner_user_id: owner }, shared);
    const fields = await activeFields(db, orgId);
    const { values: custom } = cleanCustom(fields, b.custom ?? {});
    const stages = await ensureStages(db, orgId);
    if (b.stage_id && !stages.some((s) => s.id === b.stage_id)) throw badRequest('That stage does not exist.');

    if (!b.allow_duplicate && (email || phone)) {
      const twin = await db.one(
        `SELECT id, first_name, last_name, owner_user_id, shared_with FROM leads
          WHERE org_id = $1 AND archived_at IS NULL AND (lower(email) = $2 OR phone_key = $3) LIMIT 1`,
        [orgId, email, phoneKey(phone)],
      );
      if (twin) {
        const visible = seesAll(request.ctx) || worksOn(twin, userId);
        throw conflict('A lead with this phone or email already exists.', {
          code: 'duplicate_lead', lead_id: visible ? twin.id : null, name: visible ? leadName(twin) : null,
        });
      }
    }

    const lead = await db.transaction(async (tx) => {
      const created = await insertLead(tx, {
        orgId, actorId: userId,
        fields: {
          first_name: (first ?? phone).slice(0, 80), last_name: last, email, phone,
          company_name: b.company_name?.trim() || null, job_title: b.job_title?.trim() || null, city: b.city?.trim() || null,
          source: b.source ?? 'manual', rating: b.rating ?? null, estimated_value: b.estimated_value ?? null,
          owner_user_id: owner, tags: b.tags ?? [], notes: b.notes?.trim() || null, custom, stage_id: b.stage_id ?? null,
        },
      });
      if (shared.length) {
        await tx.query(`UPDATE leads SET shared_with = $3 WHERE org_id = $1 AND id = $2`, [orgId, created.id, shared]);
        await shareChanged(tx, request.ctx, created, [], shared);
      }
      if (b.followup) await addFollowup(tx, request.ctx, created, b.followup);
      return created;
    });
    return reply.status(201).send({ data: (await hydrate([await loadLead(db, request.ctx, lead.id)]))[0] });
  });

  // ═════════════════════════════════════════════════════════════════ UPDATE
  app.patch('/leads/leads/:id', {
    preHandler: guard('leads.leads.edit'),
    schema: { ...leadParams, body: body(leadFields) },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    await db.transaction(async (tx) => {
      const lead = await loadLead(tx, request.ctx, request.params.id, { lock: true });
      const sets = [];
      const values = [orgId, lead.id];
      const set = (column, value) => { values.push(value); sets.push(`${column} = $${values.length}`); };

      if (b.full_name !== undefined && b.first_name === undefined) {
        const [first, ...rest] = b.full_name.trim().split(/\s+/);
        if (!first) throw badRequest('A lead needs a name.');
        set('first_name', first.slice(0, 80));
        set('last_name', rest.join(' ') || null);
      }
      if (b.first_name !== undefined) {
        if (!b.first_name.trim()) throw badRequest('A lead needs a name.');
        set('first_name', b.first_name.trim());
      }
      if (b.last_name !== undefined && b.full_name === undefined) set('last_name', b.last_name?.trim() || null);
      if (b.email !== undefined) {
        const email = b.email?.trim().toLowerCase() || null;
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('Enter a valid email address.', [{ field: 'email', message: 'Enter a valid email address.' }]);
        set('email', email);
      }
      if (b.phone !== undefined) {
        const phone = b.phone?.trim() || null;
        if (phone && phone.replace(/[^0-9]/g, '').length < 6) throw badRequest('Enter a valid phone number.', [{ field: 'phone', message: 'Enter a valid phone number.' }]);
        set('phone', phone);
      }
      for (const column of ['company_name', 'job_title', 'city', 'notes', 'lost_reason']) {
        if (b[column] !== undefined) set(column, b[column]?.trim() || null);
      }
      for (const column of ['source', 'rating', 'estimated_value', 'tags']) {
        if (b[column] !== undefined) set(column, b[column]);
      }
      if (b.custom !== undefined) {
        const fields = await activeFields(tx, orgId);
        const { values: custom } = cleanCustom(fields, b.custom, { partial: true });
        const merged = { ...lead.custom, ...custom };
        for (const [key, value] of Object.entries(merged)) if (value === null) delete merged[key];
        set('custom', JSON.stringify(merged));
      }
      const owner = b.owner_user_id === undefined ? lead.owner_user_id : b.owner_user_id;
      if (b.shared_with !== undefined || owner !== lead.owner_user_id) {
        const after = shareList(b.shared_with ?? lead.shared_with, owner);
        const sameList = after.length === lead.shared_with.length && after.every((u) => lead.shared_with.includes(u));
        if (!sameList) {
          // Only the people being added need checking; a new owner simply leaves the list.
          if (b.shared_with !== undefined) await assertSharing(request.ctx, lead, after.filter((u) => !lead.shared_with.includes(u)));
          set('shared_with', after);
          await shareChanged(tx, request.ctx, lead, lead.shared_with.filter((u) => u !== owner), after);
        }
      }
      if (b.owner_user_id !== undefined && b.owner_user_id !== lead.owner_user_id) {
        await assertHandover(request.ctx, lead, b.owner_user_id);
        set('owner_user_id', b.owner_user_id);
        const via = await handedOver(tx, request.ctx, lead, b.owner_user_id);
        if (b.owner_user_id && b.owner_user_id !== userId) {
          tx.emit({ type: EVENTS.LEAD_ASSIGNED, org_id: orgId, actor_id: userId, data: { owner_user_id: b.owner_user_id, count: 1, lead_id: lead.id, name: leadName(lead), via } });
        }
      }
      if (sets.length) {
        const next = { ...lead, ...b };
        set('score', scoreFor(next));
        await tx.query(`UPDATE leads SET ${sets.join(', ')}, updated_at = now() WHERE org_id = $1 AND id = $2`, values);
      }
      if (b.stage_id) await changeStage(tx, request.ctx, lead, b.stage_id);
    });
    // Handed over: it is the teammate's now, so say so rather than show it.
    if (!seesAll(request.ctx) && b.owner_user_id !== undefined && b.owner_user_id !== userId && !(b.shared_with ?? []).includes(userId)) {
      return { data: { id: request.params.id, owner_user_id: b.owner_user_id, handed_over: true } };
    }
    return { data: (await hydrate([await loadLead(db, request.ctx, request.params.id)]))[0] };
  });

  // ═══════════════════════════════════════════════════════════════ ARCHIVE
  app.delete('/leads/leads/:id', { preHandler: guard('leads.leads.delete'), schema: leadParams }, async (request) => {
    await loadLead(db, request.ctx, request.params.id);
    await db.query(`UPDATE leads SET archived_at = now() WHERE org_id = $1 AND id = $2`, [request.ctx.orgId, request.params.id]);
    // Its reminders stop with it.
    await db.query(
      `UPDATE activities SET completed_at = now(), canceled_at = now() WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND completed_at IS NULL`,
      [request.ctx.orgId, request.params.id],
    );
    return { data: { archived: true } };
  });

  // ═══════════════════════════════════════════════════════════════════ BULK
  app.post('/leads/leads/bulk', {
    preHandler: guard('leads.leads.edit'),
    schema: {
      body: body({
        ids: { type: 'array', items: v.id('led'), minItems: 1, maxItems: 500 },
        action: v.enum(['assign', 'share', 'stage', 'tag', 'delete']),
        owner_user_id: nullable(v.id('usr')),
        // assign: who else works them (replaces the list when given); share: who to add.
        shared_with: { type: 'array', items: v.id('usr'), maxItems: 20, uniqueItems: true },
        stage_id: v.id('lstg'),
        tag: v.text(40),
      }, ['ids', 'action']),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    if (b.action === 'delete' && !request.ctx.can('leads.leads.delete')) throw forbidden('You cannot delete leads.');
    // Managers assign anyone's leads; everyone else hands over their own (the scope below keeps it to theirs).
    if (b.action === 'assign') {
      if (request.ctx.can('leads.leads.assign')) await assertOwner(request.ctx, b.owner_user_id ?? null);
      else if (!b.owner_user_id) throw badRequest('Choose who to hand them to.');
      else await assertTeammate(orgId, b.owner_user_id);
    }
    if (b.action === 'share' && !b.shared_with?.length) throw badRequest('Choose who to share them with.');
    if (b.shared_with?.length) await assertSharing(request.ctx, null, b.shared_with);
    const stage = b.action === 'stage' ? await stageById(db, orgId, b.stage_id ?? '') : null;
    if (b.action === 'tag' && !b.tag?.trim()) throw badRequest('Name the tag.');

    const changed = await db.transaction(async (tx) => {
      const values = [orgId, b.ids];
      // Handing over or sharing is for a lead's owner; a teammate it is shared with cannot pass it on.
      const passing = (b.action === 'assign' || b.action === 'share') && !request.ctx.can('leads.leads.assign');
      const own = passing ? (values.push(request.ctx.userId), `l.owner_user_id = $${values.length}`) : scope(request.ctx, values);
      const leads = await tx.rows(
        `SELECT * FROM leads l WHERE l.org_id = $1 AND l.id = ANY($2) AND l.archived_at IS NULL${own ? ` AND ${own}` : ''} FOR UPDATE`,
        values,
      );
      const ids = leads.map((l) => l.id);
      if (!ids.length) return 0;
      if (b.action === 'assign') {
        const owner = b.owner_user_id ?? null;
        let via = null;
        const names = await people.lookup([owner, userId, ...(b.shared_with ?? []), ...leads.flatMap((l) => l.shared_with)]);
        const moved = [];
        const addedTo = new Map();
        for (const lead of leads) {
          if (lead.owner_user_id !== owner) {
            via = await handedOver(tx, request.ctx, lead, owner, names);
            moved.push(lead);
          }
          const after = shareList(b.shared_with ?? lead.shared_with, owner);
          const added = await shareChanged(tx, request.ctx, lead, lead.shared_with.filter((u) => u !== owner), after, names, { notify: false });
          for (const u of added) addedTo.set(u, [...(addedTo.get(u) ?? []), lead]);
          await tx.query(`UPDATE leads SET shared_with = $3 WHERE org_id = $1 AND id = $2`, [orgId, lead.id, after]);
        }
        await tx.query(`UPDATE leads SET owner_user_id = $3, updated_at = now() WHERE org_id = $1 AND id = ANY($2)`, [orgId, ids, owner]);
        if (owner && owner !== userId && moved.length) {
          tx.emit({ type: EVENTS.LEAD_ASSIGNED, org_id: orgId, actor_id: userId, data: { owner_user_id: owner, count: moved.length, ...(moved.length === 1 ? { lead_id: moved[0].id, name: leadName(moved[0]) } : {}), via } });
        }
        for (const [u, list] of addedTo) sharedNotice(tx, request.ctx, [u], list, names);
      } else if (b.action === 'share') {
        const names = await people.lookup([userId, ...b.shared_with]);
        const addedTo = new Map();
        for (const lead of leads) {
          const after = shareList([...lead.shared_with, ...b.shared_with], lead.owner_user_id);
          const added = await shareChanged(tx, request.ctx, lead, lead.shared_with, after, names, { notify: false });
          for (const u of added) addedTo.set(u, [...(addedTo.get(u) ?? []), lead]);
          await tx.query(`UPDATE leads SET shared_with = $3, updated_at = now() WHERE org_id = $1 AND id = $2`, [orgId, lead.id, after]);
        }
        for (const [u, list] of addedTo) sharedNotice(tx, request.ctx, [u], list, names);
      } else if (b.action === 'stage') {
        for (const lead of leads) await changeStage(tx, request.ctx, lead, stage.id);
      } else if (b.action === 'tag') {
        await tx.query(
          `UPDATE leads SET tags = array_append(tags, $3), updated_at = now() WHERE org_id = $1 AND id = ANY($2) AND NOT ($3 = ANY(tags))`,
          [orgId, ids, b.tag.trim()],
        );
      } else {
        await tx.query(`UPDATE leads SET archived_at = now() WHERE org_id = $1 AND id = ANY($2)`, [orgId, ids]);
        await tx.query(
          `UPDATE activities SET completed_at = now(), canceled_at = now() WHERE org_id = $1 AND related_type = 'lead' AND related_id = ANY($2) AND completed_at IS NULL`,
          [orgId, ids],
        );
      }
      return ids.length;
    });
    return { data: { changed } };
  });

  // ═════════════════════════════════════════════════════════════════ CALLS
  /**
   * "Call update": what happened, a note, maybe a new stage, and when to
   * try next — one tap after hanging up. Follow-ups that were due by now
   * count as done, since this call was them.
   */
  app.post('/leads/leads/:id/calls', {
    preHandler: guard('leads.calls.log'),
    schema: {
      ...leadParams,
      body: body({
        outcome: v.enum(Object.keys(OUTCOMES)),
        note: nullable(v.text(5000, 0)),
        duration_minutes: nullable(v.int(0, 600)),
        stage_id: v.id('lstg'),
        followup: body(followupBody, ['due_at']),
      }, ['outcome']),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const b = request.body;
    await db.transaction(async (tx) => {
      const lead = await loadLead(tx, request.ctx, request.params.id, { lock: true });
      await closeDue(tx, orgId, lead.id);
      // The same call Zoho Voice already put on the timeline: the update is
      // added to it, so the call is counted once.
      const dialled = await tx.one(
        `SELECT id FROM activities
          WHERE org_id = $1 AND related_type = 'lead' AND related_id = $2 AND kind = 'call' AND ext_ref LIKE 'zv:%'
            AND details->>'direction' = 'out' AND COALESCE(details->>'logged', 'false') <> 'true'
            AND (created_by = $3 OR created_by IS NULL) AND completed_at > now() - interval '30 minutes'
          ORDER BY completed_at DESC LIMIT 1 FOR UPDATE`,
        [orgId, lead.id, userId],
      );
      if (dialled) {
        await tx.query(
          `UPDATE activities SET subject = $3, body = $4, outcome = $5, created_by = $6, assigned_to = COALESCE(assigned_to, $6),
                  duration_minutes = COALESCE($7, duration_minutes), details = details || '{"logged": true}', updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, dialled.id, `Call · ${OUTCOMES[b.outcome]}`, b.note?.trim() || null, b.outcome, userId, b.duration_minutes ?? null],
        );
      } else {
        await log(tx, request.ctx, lead.id, `Call · ${OUTCOMES[b.outcome]}`, {
          kind: 'call', body: b.note?.trim() || null, outcome: b.outcome, duration: b.duration_minutes ?? null,
        });
      }
      await tx.query(
        `UPDATE leads SET call_count = call_count + $5, last_call_at = now(), last_call_outcome = $3, last_contacted_at = now(),
                status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END,
                owner_user_id = COALESCE(owner_user_id, $4), updated_at = now()
          WHERE org_id = $1 AND id = $2`,
        [orgId, lead.id, b.outcome, userId, dialled ? 0 : 1],
      );
      if (b.stage_id) await changeStage(tx, request.ctx, { ...lead, status: lead.status === 'new' ? 'contacted' : lead.status }, b.stage_id);
      if (b.followup) await addFollowup(tx, request.ctx, { ...lead, owner_user_id: lead.owner_user_id ?? userId }, b.followup);
      await syncNext(tx, orgId, lead.id);
    });
    return { data: (await hydrate([await loadLead(db, request.ctx, request.params.id)]))[0] };
  });

  app.post('/leads/leads/:id/notes', {
    preHandler: guard('leads.leads.edit'),
    schema: { ...leadParams, body: body({ body: v.text(5000, 1), kind: v.enum(['note', 'whatsapp', 'email', 'meeting', 'visit']) }, ['body']) },
  }, async (request, reply) => {
    await db.transaction(async (tx) => {
      const lead = await loadLead(tx, request.ctx, request.params.id, { lock: true });
      const kind = request.body.kind ?? 'note';
      const subject = { note: 'Note', whatsapp: 'WhatsApp message', email: 'Email', meeting: 'Meeting', visit: 'Visit' }[kind];
      await log(tx, request.ctx, lead.id, subject, { kind, body: request.body.body.trim() });
      await closeDue(tx, request.ctx.orgId, lead.id);
      if (kind !== 'note') await tx.query(`UPDATE leads SET last_contacted_at = now(), status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END WHERE org_id = $1 AND id = $2`, [request.ctx.orgId, lead.id]);
      await tx.query(`UPDATE leads SET updated_at = now() WHERE org_id = $1 AND id = $2`, [request.ctx.orgId, lead.id]);
    });
    return reply.status(201).send({ data: { logged: true } });
  });

  // ═════════════════════════════════════════════════════════════ FOLLOW-UPS
  app.post('/leads/leads/:id/followups', {
    preHandler: guard('leads.followups.create'),
    schema: { ...leadParams, body: body(followupBody, ['due_at']) },
  }, async (request, reply) => {
    const row = await db.transaction(async (tx) => {
      const lead = await loadLead(tx, request.ctx, request.params.id, { lock: true });
      return addFollowup(tx, request.ctx, lead, request.body);
    });
    return reply.status(201).send({ data: row });
  });

  app.get('/leads/followups', {
    preHandler: guard('leads.followups.view'),
    schema: {
      querystring: query({
        bucket: v.enum(['overdue', 'today', 'upcoming', 'done']),
        owner: { type: 'string', pattern: '^(me|all|usr_[0-9a-hjkmnp-tv-z]{26})$' },
        tz: v.text(64),
      }),
    },
  }, async (request) => {
    const { orgId, userId } = request.ctx;
    const qs = request.query;
    const values = [orgId, tzOf(request)];
    // A won or lost lead is finished: its leftover follow-ups are not work.
    const where = [`a.org_id = $1`, `$2::text IS NOT NULL`, `a.related_type = 'lead'`, `a.due_at IS NOT NULL`, `l.archived_at IS NULL`, `COALESCE(s.kind, 'open') = 'open'`];
    const owner = seesAll(request.ctx) ? (qs.owner ?? 'me') : 'me';
    // Someone's follow-ups: the ones assigned to them, and every one on a lead they own or share.
    const theirs = (n) => `(a.assigned_to = $${n} OR l.owner_user_id = $${n} OR $${n} = ANY(l.shared_with))`;
    if (owner === 'me') { values.push(userId); where.push(theirs(values.length)); }
    else if (owner !== 'all') { values.push(owner); where.push(theirs(values.length)); }
    const today = `(now() AT TIME ZONE $2)::date`;
    const day = `(a.due_at AT TIME ZONE $2)::date`;
    const buckets = {
      overdue: `a.completed_at IS NULL AND ${day} < ${today}`,
      today: `a.completed_at IS NULL AND ${day} = ${today}`,
      upcoming: `a.completed_at IS NULL AND ${day} > ${today}`,
      done: `a.completed_at IS NOT NULL AND a.canceled_at IS NULL AND a.completed_at > now() - interval '7 days'`,
    };
    const bucket = qs.bucket ?? 'today';
    const base = where.join(' AND ');
    const from = 'activities a JOIN leads l ON l.org_id = a.org_id AND l.id = a.related_id LEFT JOIN lead_stages s ON s.id = l.stage_id';
    const limit = qs.limit ?? 50;
    const [rows, counts] = await Promise.all([
      db.rows(
        `SELECT a.*, l.first_name, l.last_name, l.phone, l.email, l.company_name, l.city, l.owner_user_id, l.last_call_outcome,
                l.call_count, s.name AS stage_name, s.color AS stage_color
           FROM ${from} WHERE ${base} AND ${buckets[bucket]}
          ORDER BY ${bucket === 'done' ? 'a.completed_at DESC' : 'a.due_at ASC'} LIMIT ${limit} OFFSET ${((qs.page ?? 1) - 1) * limit}`,
        values,
      ),
      db.one(
        `SELECT count(*) FILTER (WHERE ${buckets.overdue})::int AS overdue,
                count(*) FILTER (WHERE ${buckets.today})::int AS today,
                count(*) FILTER (WHERE ${buckets.upcoming})::int AS upcoming,
                count(*) FILTER (WHERE ${buckets.done})::int AS done
           FROM ${from} WHERE ${base}`,
        values,
      ),
    ]);
    const names = await people.lookup(rows.map((r) => r.assigned_to));
    return {
      data: rows.map((r) => ({ ...r, lead_name: leadName(r), assignee: r.assigned_to ? names.get(r.assigned_to) ?? null : null })),
      meta: { counts, bucket, owner },
    };
  });

  async function loadFollowup(tx, ctx, followupId) {
    const row = await tx.one(
      `SELECT a.*, l.owner_user_id, l.shared_with FROM activities a JOIN leads l ON l.org_id = a.org_id AND l.id = a.related_id
        WHERE a.org_id = $1 AND a.id = $2 AND a.related_type = 'lead' AND a.due_at IS NOT NULL FOR UPDATE OF a`,
      [ctx.orgId, followupId],
    );
    if (!row || (!seesAll(ctx) && row.assigned_to !== ctx.userId && !worksOn(row, ctx.userId))) throw notFound('Follow-up');
    return row;
  }

  app.patch('/leads/followups/:id', {
    preHandler: guard('leads.followups.edit'),
    schema: { ...followupParams, body: body({ due_at: v.datetime, kind: v.enum(FOLLOWUP_KINDS), note: nullable(v.text(2000, 0)) }) },
  }, async (request) => {
    const row = await db.transaction(async (tx) => {
      const f = await loadFollowup(tx, request.ctx, request.params.id);
      if (f.completed_at) throw badRequest('This follow-up is already closed.');
      const updated = await tx.one(
        `UPDATE activities SET due_at = COALESCE($3, due_at), kind = COALESCE($4, kind), body = CASE WHEN $6 THEN $5 ELSE body END,
                reminded_at = CASE WHEN $3::timestamptz IS NULL THEN reminded_at ELSE NULL END, updated_at = now()
          WHERE org_id = $1 AND id = $2 RETURNING *`,
        [request.ctx.orgId, f.id, request.body.due_at ?? null, request.body.kind ?? null, request.body.note?.trim() || null, request.body.note !== undefined],
      );
      await syncNext(tx, request.ctx.orgId, f.related_id);
      return updated;
    });
    return { data: row };
  });

  const close = (path, canceled) => app.post(`/leads/followups/:id/${path}`, {
    preHandler: guard('leads.followups.edit'),
    schema: { ...followupParams, body: body({ note: nullable(v.text(2000, 0)) }) },
  }, async (request) => {
    const row = await db.transaction(async (tx) => {
      const f = await loadFollowup(tx, request.ctx, request.params.id);
      if (f.completed_at) throw badRequest('This follow-up is already closed.');
      const note = request.body?.note?.trim();
      const updated = await tx.one(
        `UPDATE activities SET completed_at = now(), canceled_at = ${canceled ? 'now()' : 'NULL'}, outcome = $3,
                body = CASE WHEN $4::text IS NULL THEN body ELSE concat_ws(E'\\n\\n', body, $4::text) END, updated_at = now()
          WHERE org_id = $1 AND id = $2 RETURNING *`,
        [request.ctx.orgId, f.id, canceled ? 'canceled' : 'done', note || null],
      );
      if (!canceled) await tx.query(`UPDATE leads SET last_contacted_at = now() WHERE org_id = $1 AND id = $2`, [request.ctx.orgId, f.related_id]);
      await syncNext(tx, request.ctx.orgId, f.related_id);
      return updated;
    });
    return { data: row };
  });
  close('done', false);
  close('cancel', true);

  // ═══════════════════════════════════════════════════════════════ WIDGETS
  app.get('/leads/widgets', { preHandler: guard('leads.leads.view') }, async (request) => {
    const { orgId, userId } = request.ctx;
    const values = [orgId];
    const own = scope(request.ctx, values);
    values.push(userId);
    const me = values.length;
    const row = await db.one(
      `SELECT
         (SELECT count(*)::int FROM activities a JOIN leads l ON l.org_id = a.org_id AND l.id = a.related_id
                 LEFT JOIN lead_stages s ON s.id = l.stage_id
           WHERE a.org_id = $1 AND a.related_type = 'lead' AND a.completed_at IS NULL AND a.due_at IS NOT NULL
             AND l.archived_at IS NULL AND COALESCE(s.kind, 'open') = 'open'
             AND (a.assigned_to = $${me} OR l.owner_user_id = $${me} OR $${me} = ANY(l.shared_with))
             AND (a.due_at AT TIME ZONE 'Asia/Kolkata')::date <= (now() AT TIME ZONE 'Asia/Kolkata')::date) AS due,
         (SELECT count(*)::int FROM leads l WHERE l.org_id = $1 AND l.archived_at IS NULL${own ? ` AND ${own}` : ''}
             AND (l.created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date) AS fresh`,
      values,
    );
    return { data: { 'leads.followups_today': row.due, 'leads.new_today': row.fresh } };
  });

  // ═══════════════════════════════════════════════════════════════ REMINDERS
  // A follow-up due within ten minutes reminds the person it is assigned to
  // and the lead's owner, once. One that was missed (the server was down, or
  // it was booked in the past) still reminds them at once, up to a week late.
  const timer = setInterval(async () => {
    try {
      const due = await db.rows(
        `UPDATE activities a SET reminded_at = now()
          WHERE a.id IN (
            SELECT id FROM activities
             WHERE completed_at IS NULL AND reminded_at IS NULL AND due_at IS NOT NULL AND related_type = 'lead'
               AND due_at <= now() + interval '10 minutes' AND due_at > now() - interval '7 days'
             ORDER BY due_at LIMIT 200 FOR UPDATE SKIP LOCKED)
          RETURNING a.id, a.org_id, a.kind, a.body, a.due_at, a.assigned_to, a.related_id`,
      );
      if (!due.length) return;
      const leads = await db.rows(`SELECT id, first_name, last_name, phone, company_name, owner_user_id, shared_with FROM leads WHERE id = ANY($1)`, [due.map((d) => d.related_id)]);
      const byId = new Map(leads.map((l) => [l.id, l]));
      for (const f of due) {
        const lead = byId.get(f.related_id);
        const people = [...new Set([f.assigned_to, lead?.owner_user_id, ...(lead?.shared_with ?? [])].filter(Boolean))];
        if (!lead || !people.length) continue;
        await db.transaction(async (tx) => {
          tx.emit({
            type: EVENTS.LEAD_FOLLOWUP_DUE, org_id: f.org_id, actor_id: null,
            data: {
              followup_id: f.id, lead_id: lead.id, name: leadName(lead), phone: lead.phone, company_name: lead.company_name,
              kind: f.kind, note: f.body, due_at: f.due_at, assigned_to: f.assigned_to ?? lead.owner_user_id, user_ids: people,
              overdue: new Date(f.due_at).getTime() < Date.now() - 60_000,
            },
          });
        });
      }
    } catch (error) {
      app.log.error({ err: error }, 'lead follow-up reminders failed');
    }
  }, 60_000);
  timer.unref?.();
  app.addHook('onClose', async () => clearInterval(timer));
}

export const leadName = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || l.phone || 'Lead';
const kindLabel = (kind) => ({ call: 'Call', whatsapp: 'WhatsApp', email: 'Email', meeting: 'Meet', visit: 'Visit', task: 'Follow up with' }[kind] ?? 'Follow up with');

function shape(lead) {
  const { phone_key: _phoneKey, ...rest } = lead;
  return { ...rest, name: leadName(lead) };
}
