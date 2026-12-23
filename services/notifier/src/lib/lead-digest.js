/**
 * One email for many new leads.
 *
 * Leads arrive one by one, all day; an email for each buried people's inboxes.
 * They wait in `lead_digest_items` instead, and three hours after the first
 * one a person gets a single "You have received N new leads". No new leads
 * means no email. The state is in the database, so a restart loses nothing.
 */
const EVERY_HOURS = 3;
/** An email that did not go out is tried again after this long. */
const RETRY_MINUTES = 15;
const KEEP_DAYS = 7;
const LISTED = 10;
const DAY_MS = 24 * 3_600_000;

const leads = (n) => `${n.toLocaleString('en-IN')} new lead${n === 1 ? '' : 's'}`;

/** What the email says about the leads waiting for one person. */
export function digestContent(items) {
  // The same lead can reach a person twice (assigned, then shared).
  const seen = new Set();
  const distinct = items.filter((item) => !item.lead_id || (!seen.has(item.lead_id) && seen.add(item.lead_id)));
  const total = distinct.reduce((sum, item) => sum + item.count, 0);
  const shown = distinct.slice(0, LISTED);
  const rest = total - shown.reduce((sum, item) => sum + item.count, 0);
  const title = `You have received ${leads(total)}`;
  return {
    subject: title,
    heading: title,
    lines: [
      ...shown.map((item) => [item.count > 1 ? `${item.count.toLocaleString('en-IN')} leads` : item.name ?? 'A lead', item.via].filter(Boolean).join(' · ')),
      rest > 0 && `and ${rest.toLocaleString('en-IN')} more`,
    ].filter(Boolean),
    button: 'See your new leads',
  };
}

export function createLeadDigest({ db, identity, sender, appUrl = '', logger }) {
  /** Keep a lead for this person's next summary. */
  async function add(event, userId, lead) {
    // An event that sat undelivered for a day is history, not news.
    if (event.occurred_at && Date.now() - new Date(event.occurred_at).getTime() > DAY_MS) return;
    await db.query(
      `INSERT INTO lead_digest_items (event_id, org_id, user_id, lead_id, name, via, count)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (event_id, user_id) DO NOTHING`,
      [event.id, event.org_id, userId, lead.leadId ?? null, lead.name?.slice(0, 160) || null, lead.via?.slice(0, 160) || null, Math.max(1, Number(lead.count) || 1)],
    );
  }

  /** Take what is due, so that no other server sends it too. */
  const claim = () => db.transaction(async (tx) => {
    const { mine } = await tx.one(`SELECT pg_try_advisory_xact_lock(hashtext('lead-digest')) AS mine`);
    if (!mine) return [];
    await tx.query(
      `UPDATE lead_digest_items i SET digest_id = due.digest_id
         FROM (SELECT org_id, user_id, 'leads:' || user_id || ':' || (array_agg(event_id ORDER BY queued_at, event_id))[1] AS digest_id
                 FROM lead_digest_items
                WHERE sent_at IS NULL AND digest_id IS NULL
                GROUP BY org_id, user_id
               HAVING min(queued_at) <= now() - make_interval(hours => $1)
                LIMIT 100) due
        WHERE i.org_id = due.org_id AND i.user_id = due.user_id AND i.sent_at IS NULL AND i.digest_id IS NULL`,
      [EVERY_HOURS],
    );
    return tx.rows(
      `UPDATE lead_digest_items SET claimed_at = now()
        WHERE sent_at IS NULL AND digest_id IS NOT NULL
          AND (claimed_at IS NULL OR claimed_at <= now() - make_interval(mins => $1))
        RETURNING *`,
      [RETRY_MINUTES],
    );
  });

  /** Send every summary that is due. Returns how many went out. */
  async function sendDue() {
    const digests = Map.groupBy(await claim(), (item) => item.digest_id);
    if (!digests.size) return 0;
    let link = null;
    try { link = new URL('/leads?fresh=1', appUrl).toString(); } catch { /* no APP_URL: send without a button */ }

    // If the people directory is down this throws, and the claim runs out: tried again later.
    const people = await identity.users([...new Set([...digests.values()].map(([item]) => item.user_id))]);
    let sent = 0;
    for (const [digestId, items] of digests) {
      items.sort((a, b) => a.queued_at - b.queued_at);
      const [{ user_id: userId, org_id: orgId }] = items;
      const to = people.get(userId)?.email;
      try {
        // `eventId` is the same on every try, so one summary is one email.
        if (to) await sender.send({ eventId: digestId, to, template: 'notification', orgId, data: { ...digestContent(items), link } });
        await db.query(`UPDATE lead_digest_items SET sent_at = now() WHERE digest_id = $1`, [digestId]);
        if (to) sent += 1;
      } catch (error) {
        logger.warn({ err: error, org: orgId }, 'lead summary email will be retried');
      }
    }
    await db.query(`DELETE FROM lead_digest_items WHERE sent_at < now() - make_interval(days => $1)`, [KEEP_DAYS]);
    return sent;
  }

  /**
   * Look for due summaries every few minutes while the service runs, and once
   * soon after it starts: a host that restarts often must not keep putting
   * the first look off.
   */
  function start(app, { everyMs = 5 * 60_000, firstMs = 60_000 } = {}) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        await sendDue();
      } catch (error) {
        logger.error({ err: error }, 'lead summary tick failed');
      } finally {
        running = false;
      }
    };
    const first = setTimeout(tick, firstMs);
    const timer = setInterval(tick, everyMs);
    first.unref?.();
    timer.unref?.();
    app.addHook('onClose', async () => { clearTimeout(first); clearInterval(timer); });
  }

  return { add, sendDue, start };
}
