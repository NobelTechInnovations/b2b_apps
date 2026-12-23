import { EVENTS } from '@nexus/contracts/events';

/**
 * Which events become notifications, for whom, saying what.
 *
 * Each rule returns a list of `{ users, title, body, link }`. `users` is
 * either a list of user ids or `{ permission }`, which is resolved to
 * everybody in the workspace holding that permission — so "someone needs
 * approving" reaches exactly the people who can approve, and nobody else.
 *
 * The person who caused an event is never notified about it. That is enforced
 * once, by the consumer, rather than remembered in every rule here.
 *
 * Every notification is also emailed to the same people, straight away. A rule
 * may shape that email with `email: (actorName) => ({ subject, heading, lines,
 * button })`, or turn it off with `email: false`. News about a new lead carries
 * `digest: { leadId, name, via, count }` instead: it waits for the person's
 * next summary email (lead-digest.js) rather than being an email of its own.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-09-22` → `22 Sep`. Rules speak in human dates, not ISO. */
export function shortDate(value) {
  const iso = typeof value === 'string' ? value.slice(0, 10) : null;
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return '';
  const [, month, day] = iso.split('-').map(Number);
  return `${day} ${MONTHS[month - 1]}`;
}

const FOLLOWUP_VERB = { call: 'Call', whatsapp: 'WhatsApp', email: 'Email', meeting: 'Meeting with', visit: 'Visit', task: 'Follow up with' };

/** `at 3:30 pm`, in India time — the follow-up reminder's moment. */
function clockTime(value) {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return '';
  return `at ${at.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' })}`;
}

const span = (from, to) =>
  (!to || from === to ? shortDate(from) : `${shortDate(from)} – ${shortDate(to)}`);

export const RULES = {
  // ── attendance ────────────────────────────────────────────────────────
  [EVENTS.ATTENDANCE_REQUESTED]: (d) => [{
    kind: 'attendance.request',
    app: 'hr',
    users: { permission: 'hr.attendance.approve' },
    title: `${d.employee_name} asked to correct attendance for ${shortDate(d.on_date)}`,
    body: d.reason ?? null,
    link: '/hr/attendance',
  }],

  [EVENTS.ATTENDANCE_DECIDED]: (d) => {
    const approved = d.decision === 'approved';
    const title = `Attendance for ${shortDate(d.on_date)} was ${approved ? 'approved' : 'rejected'}`;
    const out = [];
    // The employee, in their portal…
    if (d.employee_user_id) {
      out.push({
        kind: 'attendance.decided', app: 'hr', users: [d.employee_user_id],
        title, body: d.note ?? null, link: '/portal/attendance',
      });
    }
    // …and the HR clerk who raised it on their behalf, if that was someone else.
    if (d.requested_by && d.requested_by !== d.employee_user_id) {
      out.push({
        kind: 'attendance.decided', app: 'hr', users: [d.requested_by],
        title: `${d.employee_name}: ${title.toLowerCase()}`, body: d.note ?? null, link: '/hr/attendance',
      });
    }
    return out;
  },

  // ── leave ─────────────────────────────────────────────────────────────
  [EVENTS.LEAVE_REQUESTED]: (d) => [{
    kind: 'leave.request',
    app: 'hr',
    users: { permission: 'hr.leave.approve' },
    title: `${d.employee_name} requested ${d.leave_type ?? 'leave'}`,
    body: `${span(d.start_date, d.end_date)} · ${Number(d.days)} day${Number(d.days) === 1 ? '' : 's'}`,
    link: '/hr/leave',
  }],

  [EVENTS.LEAVE_APPROVED]: (d) => leaveDecided(d, true),
  [EVENTS.LEAVE_REJECTED]: (d) => leaveDecided(d, false),

  // ── documents and reviews ─────────────────────────────────────────────
  [EVENTS.DOCUMENT_ISSUED]: (d) => (d.employee_user_id ? [{
    kind: 'document.issued',
    app: 'hr',
    users: [d.employee_user_id],
    title: d.requires_acknowledgement
      ? `Please read and acknowledge: ${d.title}`
      : `New document: ${d.title}`,
    body: d.reference ?? null,
    link: '/portal/documents',
  }] : []),

  [EVENTS.REVIEW_OPENED]: (d) => [{
    kind: 'review.opened',
    app: 'hr',
    users: d.user_ids ?? [],
    title: `Your self-review for ${d.cycle_name} is open`,
    body: d.due ? `Due by ${shortDate(d.due)}` : null,
    link: '/portal/performance',
  }],

  [EVENTS.REVIEW_SHARED]: (d) => [{
    kind: 'review.shared',
    app: 'hr',
    users: d.user_ids ?? [],
    title: `Your ${d.cycle_name} review is ready to read`,
    body: null,
    link: '/portal/performance',
  }],

  // ── tasks ─────────────────────────────────────────────────────────────
  [EVENTS.TASK_ASSIGNED]: (d) => (d.assignee_id ? [{
    kind: 'task.assigned',
    app: 'tasks',
    users: [d.assignee_id],
    title: `Assigned to you: ${d.title}`,
    body: d.due_date ? `Due ${shortDate(d.due_date)}` : null,
    link: `/tasks?task=${d.task_id}`,
    email: (actor) => ({
      subject: `${actor ? `${actor} assigned you` : 'New task'}: ${d.title}`,
      heading: 'A task was assigned to you',
      lines: [
        `“${d.title}”`,
        [d.board_name && `Board: ${d.board_name}`, d.due_date && `Due: ${shortDate(d.due_date)}`,
          (d.priority === 'high' || d.priority === 'urgent') && `Priority: ${d.priority}`].filter(Boolean).join(' · '),
        d.description,
        actor && `Assigned by ${actor}.`,
      ],
      button: 'Open the task',
    }),
  }] : []),

  [EVENTS.TASK_DUE]: (d) => (d.user_id ? [{
    kind: 'task.due',
    app: 'tasks',
    users: [d.user_id],
    title: `${d.due_date && d.due_date < new Date().toISOString().slice(0, 10) ? 'Overdue' : 'Due today'}: ${d.title}`,
    body: [d.board_name && `Board: ${d.board_name}`, d.due_date && `Due ${shortDate(d.due_date)}`].filter(Boolean).join(' · ') || null,
    link: `/tasks?task=${d.task_id}`,
    email: () => ({
      subject: `Reminder: ${d.title} is ${d.due_date && d.due_date < new Date().toISOString().slice(0, 10) ? `overdue (was due ${shortDate(d.due_date)})` : 'due today'}`,
      heading: 'Task reminder',
      lines: [
        `“${d.title}”`,
        [d.board_name && `Board: ${d.board_name}`, d.due_date && `Due: ${shortDate(d.due_date)}`,
          (d.priority === 'high' || d.priority === 'urgent') && `Priority: ${d.priority}`].filter(Boolean).join(' · '),
        d.description,
      ],
      button: 'Open the task',
    }),
  }] : []),

  [EVENTS.BOARD_MEMBER_ADDED]: (d) => (d.user_id ? [{
    kind: 'board.member_added',
    app: 'tasks',
    users: [d.user_id],
    title: `You were added to the board “${d.name}”`,
    body: d.role === 'viewer' ? 'You can view its tasks.' : 'You can add and update its tasks.',
    link: `/tasks/board?project=${d.project_id}`,
  }] : []),

  // ── helpdesk ──────────────────────────────────────────────────────────
  // An unassigned ticket goes to whoever hands tickets out; an assigned one
  // straight to its owner.
  [EVENTS.TICKET_CREATED]: (d) => (d.assignee_id ? [] : [{
    kind: 'ticket.created', app: 'helpdesk', users: { permission: 'helpdesk.tickets.assign' },
    title: `New ticket #${d.number}: ${d.subject}`, body: d.priority === 'urgent' ? 'Urgent' : null,
    link: `/helpdesk/tickets?ticket=${d.ticket_id}`,
  }]),
  [EVENTS.TICKET_ASSIGNED]: (d) => (d.assignee_id ? [{
    kind: 'ticket.assigned', app: 'helpdesk', users: [d.assignee_id],
    title: `Ticket #${d.number} assigned to you`, body: d.subject,
    link: `/helpdesk/tickets?ticket=${d.ticket_id}`,
  }] : []),
  [EVENTS.TICKET_REPLIED]: (d) => (d.assignee_id ? [{
    kind: 'ticket.replied', app: 'helpdesk', users: [d.assignee_id],
    title: `${d.kind === 'note' ? 'Note' : 'Reply'} on ticket #${d.number}`, body: d.subject,
    link: `/helpdesk/tickets?ticket=${d.ticket_id}`,
  }] : []),
  [EVENTS.TICKET_RESOLVED]: (d) => (d.created_by ? [{
    kind: 'ticket.resolved', app: 'helpdesk', users: [d.created_by],
    title: `Resolved: #${d.number} ${d.subject}`, body: null,
    link: `/helpdesk/tickets?ticket=${d.ticket_id}`,
  }] : []),

  // ── recruitment ───────────────────────────────────────────────────────
  [EVENTS.CANDIDATE_APPLIED]: (d) => [{
    kind: 'candidate.applied', app: 'recruitment',
    users: d.hiring_manager_id ? [d.hiring_manager_id] : { permission: 'recruitment.candidates.advance' },
    title: `New applicant for ${d.job_title}: ${d.name}`,
    body: d.source === 'careers_page' ? 'Applied through the careers page' : null,
    link: `/recruitment?candidate=${d.candidate_id}`,
  }],
  [EVENTS.INTERVIEW_SCHEDULED]: (d) => [{
    kind: 'interview.scheduled', app: 'recruitment', users: [d.interviewer_id],
    title: `Interview with ${d.name} (${d.job_title})`, body: shortDate(d.scheduled_at),
    link: `/recruitment/interviews`,
  }],
  [EVENTS.CANDIDATE_STAGE_CHANGED]: (d) => (d.owner_id ? [{
    kind: 'candidate.stage', app: 'recruitment', users: [d.owner_id],
    title: `${d.name} moved to ${d.to}`, body: d.job_title,
    link: `/recruitment?candidate=${d.candidate_id}`,
  }] : []),

  // ── expenses ──────────────────────────────────────────────────────────
  [EVENTS.EXPENSE_SUBMITTED]: (d) => [{
    kind: 'expense.submitted', app: 'expenses', users: { permission: 'expenses.claims.approve' },
    title: `Expense claim ${d.number} to approve: ₹${d.total}`, body: d.title,
    link: `/expenses/approvals?claim=${d.claim_id}`,
  }],
  [EVENTS.EXPENSE_APPROVED]: (d) => [{
    kind: 'expense.decided', app: 'expenses', users: [d.user_id],
    title: `Your claim ${d.number} was approved`, body: `₹${d.total} · ${d.title}`,
    link: `/expenses?claim=${d.claim_id}`,
  }],
  [EVENTS.EXPENSE_REJECTED]: (d) => [{
    kind: 'expense.decided', app: 'expenses', users: [d.user_id],
    title: `Your claim ${d.number} was rejected`, body: d.note ?? d.title,
    link: `/expenses?claim=${d.claim_id}`,
  }],
  [EVENTS.EXPENSE_REIMBURSED]: (d) => [{
    kind: 'expense.reimbursed', app: 'expenses', users: [d.user_id],
    title: `₹${d.total} reimbursed for ${d.number}`, body: d.title,
    link: `/expenses?claim=${d.claim_id}`,
  }],

  // ── access ────────────────────────────────────────────────────────────
  [EVENTS.ACCESS_REQUESTED]: (d) => [{
    kind: 'access.requested', app: 'core', users: { permission: 'core.roles.manage' },
    title: `${d.name ?? 'Someone'} asked for ${d.ability ? `“${d.ability}”${d.app_name ? ` in ${d.app_name}` : ''}` : d.app_name ? `access to ${d.app_name}` : 'access'}`,
    body: d.note ?? null,
    link: '/settings/members?requests=1',
  }],
  [EVENTS.ACCESS_DECIDED]: (d) => [{
    kind: 'access.decided', app: 'core', users: [d.user_id],
    title: `${d.approved ? 'Approved' : 'Declined'}: ${d.ability ?? (d.app_name ? `access to ${d.app_name}` : 'your access request')}`,
    body: d.note ?? (d.approved ? 'It is ready to use now.' : null),
    link: '/dashboard',
  }],

  // ── leads ─────────────────────────────────────────────────────────────
  [EVENTS.LEAD_ASSIGNED]: (d) => (d.owner_user_id ? [{
    kind: 'leads.assigned', app: 'leads', users: [d.owner_user_id],
    title: d.via?.startsWith('Handed over')
      ? (d.count > 1 ? `${d.count} leads were handed over to you` : `${d.name ?? 'A lead'} was handed over to you`)
      : (d.count > 1 ? `${d.count} new leads were assigned to you` : `New lead assigned to you: ${d.name ?? 'a lead'}`),
    body: d.via ? (d.via.startsWith('Handed over') ? d.via : `From ${d.via}`) : null,
    link: d.count > 1 || !d.lead_id ? '/leads?owner=me&fresh=1' : `/leads?open=${d.lead_id}`,
    digest: { leadId: d.lead_id, name: d.name, via: d.via, count: d.count },
  }] : []),
  // The person it is assigned to and the lead's owner.
  [EVENTS.LEAD_FOLLOWUP_DUE]: (d) => ((d.user_ids ?? [d.assigned_to]).filter(Boolean).length ? [{
    kind: 'leads.followup_due', app: 'leads', users: (d.user_ids ?? [d.assigned_to]).filter(Boolean),
    title: `${d.overdue ? 'Missed: ' : ''}${FOLLOWUP_VERB[d.kind] ?? 'Follow up with'} ${d.name} ${clockTime(d.due_at)}`.trim(),
    body: [d.phone, d.company_name, d.note].filter(Boolean).join(' · ') || null,
    link: `/leads?open=${d.lead_id}`,
  }] : []),
  [EVENTS.LEADS_IMPORTED]: (d) => (d.created_by ? [{
    kind: 'leads.imported', app: 'leads', users: [d.created_by],
    title: `${d.created} leads imported`, body: [d.via, d.duplicates ? `${d.duplicates} duplicates skipped` : null].filter(Boolean).join(' · ') || null,
    link: '/leads',
  }] : []),
  [EVENTS.LEAD_SOURCE_FAILED]: (d) => [{
    kind: 'leads.source_failed', app: 'leads', users: { permission: 'leads.settings.manage' },
    title: `${d.name} stopped bringing in leads`, body: d.error ?? null,
    link: '/leads/sources',
  }],
  // A lead wrote on WhatsApp: their people hear once per unread conversation.
  // In the app only; an email for every chat message would be noise.
  [EVENTS.LEAD_WHATSAPP_RECEIVED]: (d) => [{
    kind: 'leads.whatsapp', app: 'leads',
    users: (d.user_ids ?? []).length ? d.user_ids : { permission: 'leads.team.manage' },
    title: `WhatsApp from ${d.name ?? 'a lead'}`, body: d.preview ?? null,
    link: `/leads/whatsapp?lead=${d.lead_id}`,
    email: false,
  }],
  [EVENTS.LEAD_CHANNEL_FAILED]: (d) => [{
    kind: 'leads.channel_failed', app: 'leads', users: { permission: 'leads.settings.manage' },
    title: `${d.name} needs to be connected again`, body: d.error ?? null,
    link: '/leads/channels',
  }],

  // ── forms ─────────────────────────────────────────────────────────────
  [EVENTS.FORM_SUBMITTED]: (d) => [{
    kind: 'form.submitted', app: 'surveys', users: [...new Set([d.created_by, d.lead_owner_id].filter(Boolean))],
    title: `New response to ${d.form_name}`, body: d.contact_name ? `From ${d.contact_name}${d.lead_id ? ' · added to CRM leads' : ''}` : null,
    link: `/surveys?form=${d.form_id}`,
    // A response that became a lead is a new lead; any other is emailed at once.
    ...(d.lead_id ? { digest: { leadId: d.lead_id, name: d.contact_name, via: d.form_name } } : {}),
  }],

  // ── operations ────────────────────────────────────────────────────────
  [EVENTS.STOCK_LOW]: (d) => [{
    kind: 'erp.stock_low', app: 'erp', users: { permission: 'erp.purchase.create' },
    title: `Low stock: ${d.name}`, body: `${Number(d.on_hand).toLocaleString('en-IN')} left (reorder at ${Number(d.reorder_level).toLocaleString('en-IN')})`,
    link: `/erp/products?open=${d.product_id}`,
  }],
  [EVENTS.PURCHASE_RECEIVED]: (d) => [{
    kind: 'erp.received', app: 'erp', users: { permission: 'erp.purchase.approve' },
    title: `${d.complete ? 'Received' : 'Part received'}: ${d.number} from ${d.vendor_name}`, body: `₹${d.value}`,
    link: `/erp/purchase?order=${d.po_id}`,
  }],
  [EVENTS.QUALITY_CHECK_FAILED]: (d) => [{
    kind: 'quality.failed', app: 'quality', users: { permission: 'quality.ncr.close' },
    title: `${d.number} failed: ${d.product_name ?? 'product'}`, body: d.failed?.join(', ') ?? null,
    link: `/quality?check=${d.check_id}`,
  }],
  [EVENTS.NCR_RAISED]: (d) => [{
    kind: 'quality.ncr', app: 'quality', users: d.owner_id ? [d.owner_id] : { permission: 'quality.ncr.close' },
    title: `${d.severity === 'critical' ? 'Critical ' : ''}non-conformance ${d.number}`, body: d.title,
    link: `/quality/ncr?open=${d.ncr_id}`,
  }],
  [EVENTS.MAINTENANCE_REQUESTED]: (d) => [{
    kind: 'maintenance.request', app: 'maintenance', users: d.assignee_id ? [d.assignee_id] : { permission: 'maintenance.requests.close' },
    title: `${d.priority === 'urgent' ? 'Urgent: ' : ''}${d.equipment_name} — ${d.title}`, body: d.number,
    link: `/maintenance/requests?open=${d.request_id}`,
  }],
  [EVENTS.STORE_ORDER_PLACED]: (d) => [{
    kind: 'ecommerce.order', app: 'ecommerce', users: { permission: 'ecommerce.orders.edit' },
    title: `New online order ${d.number}: ₹${d.total}`, body: d.customer_name,
    link: `/ecommerce/orders?order=${d.order_id}`,
  }],

  // ── sales & marketing ─────────────────────────────────────────────────
  [EVENTS.QUOTE_APPROVAL_REQUESTED]: (d) => [{
    kind: 'quotes.approval', app: 'quotes', users: { permission: 'quotes.quotations.approve' },
    title: `Approve quote ${d.number}: ${d.max_discount}% discount`, body: `${d.customer_name} · ₹${d.total}`,
    link: `/quotes?open=${d.quotation_id}`,
  }],
  [EVENTS.QUOTE_ACCEPTED]: (d) => (d.owner_user_id ? [{
    kind: 'quotes.accepted', app: 'quotes', users: [d.owner_user_id],
    title: `${d.customer_name} accepted quote ${d.number}`, body: `₹${d.total} · signed by ${d.accepted_by}`,
    link: `/quotes?open=${d.quotation_id}`,
  }] : []),
  [EVENTS.QUOTE_DECLINED]: (d) => (d.owner_user_id ? [{
    kind: 'quotes.declined', app: 'quotes', users: [d.owner_user_id],
    title: `${d.customer_name} declined quote ${d.number}`, body: d.reason ?? null,
    link: `/quotes?open=${d.quotation_id}`,
  }] : []),
  [EVENTS.PARTNER_DEAL_REGISTERED]: (d) => [{
    kind: 'partners.deal', app: 'partners', users: { permission: 'partners.deals.approve' },
    title: `${d.partner_name} registered ${d.customer_company}`, body: `${d.number} · ₹${d.expected_value}`,
    link: `/partners/deals?open=${d.partner_deal_id}`,
  }],
  [EVENTS.SOCIAL_POST_DUE]: (d) => [{
    kind: 'social.due', app: 'social', users: [...new Set([d.created_by, d.approved_by].filter(Boolean))],
    title: 'A scheduled post is due — publish it now', body: d.preview,
    link: `/social?open=${d.post_id}`,
  }],

  [EVENTS.TASK_COMPLETED]: (d) => (d.created_by ? [{
    kind: 'task.completed',
    app: 'tasks',
    users: [d.created_by],
    title: `Done: ${d.title}`,
    body: null,
    link: `/tasks?task=${d.task_id}`,
  }] : []),
};

function leaveDecided(d, approved) {
  const title = `Your ${d.leave_type ?? 'leave'} for ${span(d.start_date, d.end_date)} was ${approved ? 'approved' : 'rejected'}`;
  const users = [...new Set([d.employee_user_id, d.requested_by].filter(Boolean))];
  return users.length ? [{
    kind: 'leave.decided', app: 'hr', users, title, body: d.note ?? null, link: '/portal/leave',
  }] : [];
}
