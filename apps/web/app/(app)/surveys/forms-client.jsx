'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Plus, ClipboardList, ArrowLeft, ArrowUp, ArrowDown, Trash2, Copy, Download, Globe, RefreshCw, Save, ExternalLink, Code2,
  MessageCircle, Mail, MoreHorizontal, Pause, Play, Square, Pencil, CopyPlus, Monitor, Smartphone, ImagePlus, X, Heading, AlignLeft,
  LayoutTemplate, PanelTop, Columns2,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { date, relativeTime } from '@/lib/format';
import { Can, useWorkspace } from '@/lib/workspace';
import { titleCase } from '@/lib/people';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Input, Field, Select, Textarea, Checkbox } from '@/components/ui/input';
import { Modal, ConfirmModal } from '@/components/ui/modal';
import { Menu, MenuItem, MenuDivider } from '@/components/ui/menu';
import { Pagination } from '@/components/data/list-shell';
import { Table, THead, TBody, TH, TR, TD, TableSkeleton } from '@/components/ui/table';
import { Badge, Card, CardHeader, CardBody, EmptyState, PageHeader, Alert } from '@/components/ui/primitives';
import { FormPage, DEFAULT_ACCENT } from '@/components/forms/form-page';

const FIELD_TYPES = [
  ['short_text', 'Short text'], ['long_text', 'Paragraph answer'], ['email', 'Email'], ['phone', 'Phone'], ['number', 'Number'],
  ['date', 'Date'], ['select', 'Dropdown'], ['multi_select', 'Checkboxes (many)'], ['checkbox', 'Single checkbox'],
];
const CONTENT = new Set(['heading', 'paragraph']);
const MAPS_TO = [
  ['full_name', 'Lead name'], ['first_name', 'First name'], ['last_name', 'Last name'], ['email', 'Email'],
  ['phone', 'Phone'], ['company_name', 'Company'], ['job_title', 'Job title'], ['city', 'City'], ['notes', 'Notes'],
];
// What a form is doing right now, as people see it on the page.
const STATE = {
  draft: { label: 'Draft', tone: 'neutral' },
  open: { label: 'Live', tone: 'positive' },
  paused: { label: 'Paused', tone: 'caution' },
  closed: { label: 'Stopped', tone: 'critical' },
};
const stateOf = (f) => (f.status === 'draft' ? 'draft' : f.state ?? (f.status === 'published' ? 'open' : f.status));
const ACCENTS = ['#4f46e5', '#2563eb', '#0891b2', '#059669', '#65a30d', '#d97706', '#dc2626', '#db2777', '#7c3aed', '#111827'];
const LAYOUTS = [
  ['card', 'Simple', 'The form on its own, with your logo.', LayoutTemplate],
  ['banner', 'Banner', 'A cover image across the top.', PanelTop],
  ['landing', 'Landing page', 'Your content and highlights beside the form.', Columns2],
];
const BACKGROUNDS = [['plain', 'Plain'], ['tint', 'Soft colour'], ['gradient', 'Gradient'], ['dark', 'Dark']];
const TEMPLATES = {
  enquiry: { name: 'Enquiry form', create_lead: true },
  landing: {
    name: 'Landing page',
    create_lead: true,
    design: {
      layout: 'landing', background: 'gradient', accent: DEFAULT_ACCENT, headline: 'Start your journey with us',
      highlights: ['Free first consultation', 'Experienced, friendly team', 'Answers within 24 hours'],
      content: '## Why choose us\nTell visitors what makes you different: your experience, your results, what they get.',
      form_title: 'Get a free call back', button_label: 'Request a call back',
    },
    thank_you: { body: 'Our team will call you within one working day.', show_contact: true },
  },
  feedback: {
    name: 'Customer feedback',
    create_lead: false,
    fields: [
      { key: 'full_name', label: 'Your name', type: 'short_text', required: false, maps_to: null },
      { key: 'rating', label: 'How likely are you to recommend us?', type: 'select', required: true, options: ['10', '9', '8', '7', '6', '5', '4', '3', '2', '1', '0'], maps_to: null },
      { key: 'liked', label: 'What did we do well?', type: 'long_text', required: false, maps_to: null },
      { key: 'improve', label: 'What should we do better?', type: 'long_text', required: false, maps_to: null },
    ],
  },
  blank: { name: 'Untitled form', create_lead: false, fields: [] },
};

const slugKey = (label, taken) => {
  const base = (label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1') || 'field').slice(0, 36);
  let key = /^[a-z]/.test(base) ? base : `f_${base}`;
  for (let n = 2; taken.has(key); n += 1) key = `${base.slice(0, 34)}_${n}`;
  return key;
};
const assetUrl = (form, kind) => (form.design?.[`${kind}_v`] ? `/api/public-forms/${form.public_token}/assets/${kind}?v=${form.design[`${kind}_v`]}` : null);
const liveLink = (form) => `${typeof window !== 'undefined' ? window.location.origin : ''}/f/${form.public_token}`;

export default function FormsClient() {
  const params = useSearchParams();
  const router = useRouter();
  const openId = params.get('form');

  if (openId) return <FormEditor formId={openId} onBack={() => router.push('/surveys')} onOpen={(id) => router.push(`/surveys?form=${id}`)} />;
  return <FormsList onOpen={(id) => router.push(`/surveys?form=${id}`)} />;
}

/** Pause, resume, stop, reopen, duplicate and delete: the same actions from the list and the editor. */
function useFormActions({ onChanged, onDuplicated, onDeleted }) {
  const toast = useToast();
  const [deleting, setDeleting] = useState(null);

  async function setStatus(form, status) {
    const message = { published: form.status === 'draft' ? 'Published — the page is live' : 'Live again — taking responses', paused: 'Paused — the page says you are taking a break', closed: 'Stopped — no new responses' }[status];
    try {
      const response = await api.patch(`/surveys/forms/${form.id}`, { status });
      toast.success(message);
      onChanged?.(response.data);
    } catch (err) {
      toast.error('Could not change it', { description: err instanceof ApiError ? err.message : undefined });
    }
  }
  async function duplicate(form) {
    try {
      const response = await api.post(`/surveys/forms/${form.id}/duplicate`);
      toast.success('Copy made', { description: 'It starts as a draft with its own link.' });
      onDuplicated?.(response.data);
    } catch (err) {
      toast.error('Could not copy it', { description: err instanceof ApiError ? err.message : undefined });
    }
  }
  async function remove() {
    const form = deleting;
    try {
      await api.del(`/surveys/forms/${form.id}`);
      toast.success('Form deleted');
      setDeleting(null);
      onDeleted?.(form);
    } catch (err) {
      toast.error('Could not delete', { description: err instanceof ApiError ? err.message : undefined });
    }
  }
  const confirm = (
    <ConfirmModal
      open={Boolean(deleting)}
      onClose={() => setDeleting(null)}
      onConfirm={remove}
      danger
      title={`Delete “${deleting?.name ?? ''}”?`}
      description="Its page stops working and its responses are deleted. Leads it already created stay. To keep the responses, Stop the form instead."
      confirmLabel="Delete"
    />
  );
  return { setStatus, duplicate, askDelete: setDeleting, confirm };
}

/** The status actions that fit where a form is now. */
function StatusItems({ form, act }) {
  const s = stateOf(form);
  return (
    <>
      {s === 'draft' && <MenuItem icon={Globe} onClick={() => act.setStatus(form, 'published')}>Publish</MenuItem>}
      {s === 'open' && <MenuItem icon={Pause} onClick={() => act.setStatus(form, 'paused')}>Pause</MenuItem>}
      {s === 'paused' && <MenuItem icon={Play} onClick={() => act.setStatus(form, 'published')}>Resume</MenuItem>}
      {(s === 'open' || s === 'paused') && <MenuItem icon={Square} onClick={() => act.setStatus(form, 'closed')}>Stop</MenuItem>}
      {s === 'closed' && <MenuItem icon={Play} onClick={() => act.setStatus(form, 'published')}>Reopen</MenuItem>}
    </>
  );
}

/* ── list ─────────────────────────────────────────────────────────────────── */

function FormsList({ onOpen }) {
  const toast = useToast();
  const { can } = useWorkspace();
  const [forms, setForms] = useState(null);
  const [error, setError] = useState(null);
  const [choosing, setChoosing] = useState(false);
  const [filter, setFilter] = useState('');

  const load = useCallback(() => {
    api.get('/surveys/forms').then((r) => setForms(r.data))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load forms.'));
  }, []);
  useEffect(() => { load(); }, [load]);

  const act = useFormActions({ onChanged: load, onDuplicated: (f) => onOpen(f.id), onDeleted: load });

  async function create(template) {
    try {
      const response = await api.post('/surveys/forms', TEMPLATES[template]);
      onOpen(response.data.id);
    } catch (err) {
      toast.error('Could not create the form', { description: err instanceof ApiError ? err.message : undefined });
    }
  }
  const copyLink = async (f) => {
    try { await navigator.clipboard.writeText(liveLink(f)); toast.success('Link copied'); } catch { toast.error('Copy failed'); }
  };

  const shown = (forms ?? []).filter((f) => !filter || stateOf(f) === filter);
  const counts = (forms ?? []).reduce((all, f) => ({ ...all, [stateOf(f)]: (all[stateOf(f)] ?? 0) + 1 }), {});

  return (
    <div className="space-y-5">
      <PageHeader
        title="Surveys & Forms"
        description="Enquiry forms and landing pages that drop straight into Leads, and surveys that collect answers you can export."
        actions={<Can permission="surveys.forms.create"><Button variant="primary" icon={Plus} onClick={() => setChoosing(true)}>New form</Button></Can>}
      />
      {error && <Alert tone="critical">{error}</Alert>}
      {forms?.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {[['', `All (${forms.length})`], ...Object.entries(STATE).filter(([k]) => counts[k]).map(([k, s]) => [k, `${s.label} (${counts[k]})`])].map(([k, label]) => (
            <button key={k || 'all'} type="button" onClick={() => setFilter(k)}
              className={cn('rounded-full border px-3 py-1 text-xs font-medium', filter === k ? 'border-[var(--color-brand-500)] bg-[var(--color-brand-50)] text-[var(--color-brand-700)]' : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]')}>
              {label}
            </button>
          ))}
        </div>
      )}
      {!forms ? <TableSkeleton rows={4} columns={4} /> : forms.length === 0 ? (
        <Card>
          <EmptyState
            icon={ClipboardList}
            title="No forms yet"
            description="Make an enquiry form or a full landing page for your ads, website or WhatsApp. Every response becomes a lead with an owner."
            action={can('surveys.forms.create') && <Button variant="primary" icon={Plus} onClick={() => setChoosing(true)}>Create a form</Button>}
          />
        </Card>
      ) : (
        <Table>
          <THead>
            <tr><TH>Form</TH><TH>Status</TH><TH>Creates leads</TH><TH align="right">Responses</TH><TH>Last response</TH><TH /></tr>
          </THead>
          <TBody>
            {shown.map((f) => {
              const s = STATE[stateOf(f)];
              return (
                <TR key={f.id} onClick={() => onOpen(f.id)}>
                  <TD>
                    <div className="flex items-center gap-3">
                      <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-raised)]">
                        {f.logo_url ? <img src={f.logo_url} alt="" className="size-full object-contain p-1" /> : <span className="size-3 rounded-full" style={{ background: f.accent || DEFAULT_ACCENT }} />}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate font-medium">{f.name}</p>
                        <p className="text-xs text-[var(--text-tertiary)]">
                          {f.layout === 'landing' ? 'Landing page · ' : ''}{f.field_count} questions · updated {relativeTime(f.updated_at)}
                          {f.max_responses ? ` · limit ${f.max_responses}` : ''}{f.closes_at ? ` · closes ${date(f.closes_at)}` : ''}
                        </p>
                      </div>
                    </div>
                  </TD>
                  <TD><Badge size="sm" tone={s.tone} dot>{s.label}</Badge></TD>
                  <TD>{f.create_lead ? <Badge size="sm" tone="brand">Creates leads</Badge> : <span className="text-[var(--text-tertiary)]">—</span>}</TD>
                  <TD align="right" numeric>{f.response_count}</TD>
                  <TD className="text-[var(--text-secondary)]">{f.last_response_at ? relativeTime(f.last_response_at) : '—'}</TD>
                  <TD align="right">
                    <div onClick={(e) => e.stopPropagation()}>
                      <Menu align="end" width={200} trigger={<Button variant="ghost" size="icon-sm" icon={MoreHorizontal} aria-label={`Actions for ${f.name}`} />}>
                        <MenuItem icon={Pencil} onClick={() => onOpen(f.id)}>Edit</MenuItem>
                        {f.status !== 'draft' && <MenuItem icon={ExternalLink} onClick={() => window.open(liveLink(f), '_blank', 'noopener')}>Open page</MenuItem>}
                        {f.status !== 'draft' && <MenuItem icon={Copy} onClick={() => copyLink(f)}>Copy link</MenuItem>}
                        {can('surveys.forms.edit') && <><MenuDivider /><StatusItems form={f} act={act} /></>}
                        {can('surveys.forms.create') && <MenuItem icon={CopyPlus} onClick={() => act.duplicate(f)}>Duplicate</MenuItem>}
                        {can('surveys.forms.delete') && <><MenuDivider /><MenuItem icon={Trash2} danger onClick={() => act.askDelete(f)}>Delete</MenuItem></>}
                      </Menu>
                    </div>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
      {act.confirm}

      <Modal open={choosing} onClose={() => setChoosing(false)} title="Start from" size="lg">
        <div className="grid gap-3 sm:grid-cols-2">
          {[
            ['landing', 'Landing page', 'Headline, highlights and content beside an enquiry form. Use it for ads and campaigns.'],
            ['enquiry', 'Enquiry → lead', 'Name, email, phone and a message. Each response becomes a lead.'],
            ['feedback', 'Customer feedback', 'A recommend score and two open questions.'],
            ['blank', 'Blank form', 'Build it question by question.'],
          ].map(([key, title, text]) => (
            <button
              key={key}
              onClick={() => { setChoosing(false); create(key); }}
              className="rounded-[var(--radius-lg)] border border-[var(--border-default)] p-4 text-left transition hover:border-[var(--color-brand-400)] hover:bg-[var(--surface-hover)]"
            >
              <p className="font-medium">{title}</p>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">{text}</p>
            </button>
          ))}
        </div>
      </Modal>
    </div>
  );
}

/* ── editor ───────────────────────────────────────────────────────────────── */

function FormEditor({ formId, onBack, onOpen }) {
  const toast = useToast();
  const { can, hasApp } = useWorkspace();
  const [form, setForm] = useState(null);
  const [draft, setDraft] = useState(null);
  const [tab, setTab] = useState('questions');
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [leadFields, setLeadFields] = useState([]);
  const [device, setDevice] = useState('desktop');
  // Leads land in the Leads app or CRM — the same records either way.
  const leadsOn = hasApp('leads') || hasApp('crm');

  useEffect(() => {
    if (hasApp('leads')) api.get('/leads/fields').then((r) => setLeadFields(r.data)).catch(() => {});
  }, [hasApp]);

  const load = useCallback(async () => {
    try {
      const response = await api.get(`/surveys/forms/${formId}`);
      setForm(response.data);
      setDraft(response.data);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not open that form.');
    }
  }, [formId]);
  useEffect(() => { load(); }, [load]);

  const act = useFormActions({
    // A status change keeps unsaved edits in the editor.
    onChanged: (row) => { setForm(row); setDraft((d) => ({ ...d, status: row.status, state: row.state })); },
    onDuplicated: (row) => onOpen(row.id),
    onDeleted: onBack,
  });

  const editable = can('surveys.forms.edit');
  const dirty = form && draft && JSON.stringify(pick(form)) !== JSON.stringify(pick(draft));

  async function save(extra = {}, message = 'Saved') {
    setSaving(true);
    setError(null);
    try {
      const response = await api.patch(`/surveys/forms/${formId}`, { ...pick(draft), ...extra });
      setForm(response.data);
      setDraft(response.data);
      toast.success(message);
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
      return false;
    } finally {
      setSaving(false);
    }
  }

  /** A new logo or cover: saved at once; other unsaved edits stay as they are. */
  function imageChanged(row) {
    setForm((f) => ({ ...f, design: { ...f.design, logo_v: row.design.logo_v, cover_v: row.design.cover_v } }));
    setDraft((d) => ({ ...d, design: { ...d.design, logo_v: row.design.logo_v, cover_v: row.design.cover_v } }));
  }

  if (error && !form) return <Alert tone="critical">{error}</Alert>;
  if (!draft) return <TableSkeleton rows={4} columns={2} />;

  const setD = (patch) => setDraft((d) => ({ ...d, ...patch }));
  const setDesign = (patch) => setDraft((d) => ({ ...d, design: { ...d.design, ...patch } }));
  const setThanks = (patch) => setDraft((d) => ({ ...d, thank_you: { ...d.thank_you, ...patch } }));
  const s = STATE[stateOf(form)];
  const previewForm = {
    ...draft, state: 'open', open: true,
    fields: draft.fields.map((f) => ({ ...f, options: (f.options ?? []).filter(Boolean) })),
    design: { ...draft.design, logo_url: assetUrl(draft, 'logo'), cover_url: assetUrl(draft, 'cover') },
    thank_you: { heading: draft.thank_you_message, ...draft.thank_you },
  };
  const tabs = [['questions', 'Questions'], ['design', 'Design'], ['thanks', 'Thank-you page'], ['settings', 'Settings'], ['responses', `Responses (${form.response_count})`], ['share', 'Share']];
  const withPreview = ['questions', 'design', 'thanks'].includes(tab);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={onBack}>Forms</Button>
        <h1 className="min-w-0 flex-1 truncate text-xl font-semibold tracking-[-0.02em]">{form.name}</h1>
        <Badge tone={s.tone} dot>{s.label}</Badge>
        {form.status !== 'draft' && <a href={liveLink(form)} target="_blank" rel="noreferrer"><Button variant="ghost" size="sm" icon={ExternalLink}>View page</Button></a>}
        {editable && dirty && <Button variant="primary" icon={Save} loading={saving} onClick={() => save()}>Save changes</Button>}
        {editable && form.status === 'draft' && (
          <Button variant={dirty ? 'secondary' : 'primary'} icon={Globe} loading={saving} onClick={() => save({ status: 'published' }, 'Published — the page is live')}>Publish</Button>
        )}
        {editable && stateOf(form) === 'open' && <Button variant="secondary" icon={Pause} onClick={() => act.setStatus(form, 'paused')}>Pause</Button>}
        {editable && stateOf(form) === 'paused' && <Button variant="secondary" icon={Play} onClick={() => act.setStatus(form, 'published')}>Resume</Button>}
        {editable && form.status === 'closed' && <Button variant="secondary" icon={Play} onClick={() => act.setStatus(form, 'published')}>Reopen</Button>}
        <Menu align="end" width={200} trigger={<Button variant="ghost" size="icon-sm" icon={MoreHorizontal} aria-label="More actions" />}>
          {editable && (stateOf(form) === 'open' || stateOf(form) === 'paused') && <MenuItem icon={Square} onClick={() => act.setStatus(form, 'closed')}>Stop taking responses</MenuItem>}
          {can('surveys.forms.create') && <MenuItem icon={CopyPlus} onClick={() => act.duplicate(form)}>Duplicate</MenuItem>}
          {can('surveys.forms.delete') && <><MenuDivider /><MenuItem icon={Trash2} danger onClick={() => act.askDelete(form)}>Delete form</MenuItem></>}
        </Menu>
      </div>

      {error && <Alert tone="critical">{error}</Alert>}
      {stateOf(form) === 'closed' && form.status === 'published' && (
        <Alert tone="caution">The page stopped taking responses on its own: {form.max_responses && form.response_count >= form.max_responses ? `it reached its limit of ${form.max_responses}` : 'its closing date has passed'}. Change that under Settings to reopen it.</Alert>
      )}

      <div className="flex gap-1 overflow-x-auto border-b border-[var(--border-subtle)] text-sm">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={cn('-mb-px shrink-0 border-b-2 px-3 py-2 font-medium', tab === key ? 'border-[var(--color-brand-600)] text-[var(--text-primary)]' : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]')}
          >
            {label}
          </button>
        ))}
      </div>

      {withPreview ? (
        <div className="grid gap-6 2xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-4">
            {tab === 'questions' && <Questions draft={draft} setDraft={setDraft} editable={editable} leadFields={leadFields} setD={setD} />}
            {tab === 'design' && <DesignPanel draft={draft} form={form} editable={editable} setDesign={setDesign} onImage={imageChanged} />}
            {tab === 'thanks' && <ThanksPanel draft={draft} editable={editable} setD={setD} setThanks={setThanks} />}
          </div>
          <Preview form={previewForm} device={device} setDevice={setDevice} view={tab === 'thanks' ? 'thanks' : 'form'} />
        </div>
      ) : null}
      {tab === 'settings' && <SettingsPanel draft={draft} editable={editable} leadsOn={leadsOn} setD={setD} />}
      {tab === 'responses' && <Responses form={form} />}
      {tab === 'share' && <Share form={form} editable={editable} onRotate={() => setRotating(true)} />}

      {act.confirm}
      <ConfirmModal
        open={rotating}
        onClose={() => setRotating(false)}
        onConfirm={async () => { setRotating(false); await save({ rotate_link: true }, 'New link created — the old one no longer works'); }}
        title="Replace the link?"
        description="Anyone using the old link or embed will see “not found”. Use this if spam found your form."
        confirmLabel="Replace link"
      />
    </div>
  );
}

// The fields the editor can change — what "unsaved changes" compares.
function pick(f) {
  const { logo_v: _logo, cover_v: _cover, ...design } = f.design ?? {};
  return {
    name: f.name, description: f.description ?? '', thank_you_message: f.thank_you_message,
    create_lead: f.create_lead, lead_source: f.lead_source,
    design, thank_you: f.thank_you ?? {},
    paused_message: f.paused_message ?? null, closes_at: f.closes_at ? new Date(f.closes_at).toISOString() : null, max_responses: f.max_responses ?? null,
    fields: f.fields.map((x) => ({
      key: x.key, label: x.label, type: x.type, required: CONTENT.has(x.type) ? false : Boolean(x.required), maps_to: CONTENT.has(x.type) ? null : x.maps_to ?? null,
      ...(['select', 'multi_select'].includes(x.type) ? { options: (x.options ?? []).filter(Boolean) } : {}),
      ...(x.help ? { help: x.help } : {}),
    })),
  };
}

/* ── preview ──────────────────────────────────────────────────────────────── */

function Preview({ form, device, setDevice, view }) {
  return (
    <div className="min-w-0 xl:sticky xl:top-4 xl:h-fit">
      <div className="mb-2 flex items-center gap-2">
        <p className="flex-1 text-xs font-medium uppercase tracking-wide text-[var(--text-tertiary)]">{view === 'thanks' ? 'Thank-you page preview' : 'Preview'}</p>
        <div className="flex rounded-[var(--radius-md)] border border-[var(--border-default)] p-0.5">
          {[['desktop', Monitor, 'Computer'], ['mobile', Smartphone, 'Phone']].map(([key, Icon, label]) => (
            <button key={key} type="button" onClick={() => setDevice(key)} aria-label={label} title={label}
              className={cn('rounded px-2 py-1', device === key ? 'bg-[var(--surface-hover)] text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]')}>
              <Icon className="size-4" />
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--surface-sunken)] shadow-sm">
        <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] px-3 py-2">
          <span className="size-2.5 rounded-full bg-[var(--border-strong,#d1d5db)]" /><span className="size-2.5 rounded-full bg-[var(--border-strong,#d1d5db)]" /><span className="size-2.5 rounded-full bg-[var(--border-strong,#d1d5db)]" />
          <span className="ml-2 truncate text-2xs text-[var(--text-tertiary)]">/f/{form.public_token}</span>
        </div>
        <div className="max-h-[78vh] overflow-y-auto">
          <div className={cn('mx-auto transition-[max-width]', device === 'mobile' ? 'max-w-[390px] border-x border-[var(--border-subtle)]' : 'max-w-none')}>
            <FormPage key={view} form={form} preview view={view} />
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── questions ────────────────────────────────────────────────────────────── */

function Questions({ draft, setDraft, editable, leadFields, setD }) {
  const setField = (index, patch) => setDraft((d) => ({ ...d, fields: d.fields.map((f, i) => (i === index ? { ...f, ...patch } : f)) }));
  const move = (index, delta) => setDraft((d) => {
    const fields = [...d.fields];
    const [item] = fields.splice(index, 1);
    fields.splice(index + delta, 0, item);
    return { ...d, fields };
  });
  const add = (type) => setDraft((d) => {
    const taken = new Set(d.fields.map((f) => f.key));
    const label = type === 'heading' ? 'Section title' : type === 'paragraph' ? 'Text block' : 'New question';
    const field = { key: slugKey(type === 'short_text' ? label : `${type}_block`, taken), label, type, required: false, maps_to: null, options: [] };
    if (type === 'paragraph') field.help = 'Write something people should know before they answer.';
    return { ...d, fields: [...d.fields, field] };
  });
  const copy = (index) => setDraft((d) => {
    const taken = new Set(d.fields.map((f) => f.key));
    const original = d.fields[index];
    const fields = [...d.fields];
    fields.splice(index + 1, 0, { ...original, key: slugKey(`${original.key}_copy`, taken), maps_to: null });
    return { ...d, fields };
  });

  return (
    <>
      <Card>
        <CardBody className="space-y-4 pt-5">
          <Field label="Form name" hint="Shown at the top of the page and in your forms list.">
            {(p) => <Input {...p} value={draft.name} disabled={!editable} onChange={(e) => setD({ name: e.target.value })} />}
          </Field>
          <Field label="Intro text" hint="Shown under the title.">
            {(p) => <Textarea {...p} rows={2} value={draft.description} disabled={!editable} onChange={(e) => setD({ description: e.target.value })} />}
          </Field>
        </CardBody>
      </Card>

      {draft.fields.map((f, index) => {
        const content = CONTENT.has(f.type);
        return (
          <Card key={f.key} className={cn('p-4', content && 'border-dashed')}>
            <div className="flex items-start gap-3">
              <span className="mt-2 w-5 text-center text-xs tabular text-[var(--text-tertiary)]">{content ? (f.type === 'heading' ? <Heading className="size-3.5" /> : <AlignLeft className="size-3.5" />) : index + 1 - draft.fields.slice(0, index).filter((x) => CONTENT.has(x.type)).length}</span>
              <div className="min-w-0 flex-1 space-y-3">
                {f.type === 'heading' && (
                  <>
                    <Input value={f.label} disabled={!editable} onChange={(e) => setField(index, { label: e.target.value })} aria-label="Section title" className="font-semibold" />
                    <Input value={f.help ?? ''} disabled={!editable} onChange={(e) => setField(index, { help: e.target.value })} placeholder="A line under the title (optional)" aria-label="Section subtitle" />
                  </>
                )}
                {f.type === 'paragraph' && (
                  <Textarea rows={3} value={f.help ?? ''} disabled={!editable} onChange={(e) => setField(index, { help: e.target.value })} placeholder="Text shown between the questions" aria-label="Text" />
                )}
                {!content && (
                  <>
                    <div className="grid gap-3 sm:grid-cols-[1fr_11rem]">
                      <Input value={f.label} disabled={!editable} onChange={(e) => setField(index, { label: e.target.value })} aria-label="Question" />
                      <Select value={f.type} disabled={!editable} onChange={(e) => setField(index, { type: e.target.value })} aria-label="Answer type">
                        {FIELD_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </Select>
                    </div>
                    {['select', 'multi_select'].includes(f.type) && (
                      <Textarea
                        rows={3}
                        disabled={!editable}
                        value={(f.options ?? []).join('\n')}
                        onChange={(e) => setField(index, { options: e.target.value.split('\n').map((o) => o.trimStart()).filter((o, i, all) => o || i === all.length - 1) })}
                        placeholder="One option per line"
                        aria-label="Options"
                      />
                    )}
                    <Input value={f.help ?? ''} disabled={!editable} onChange={(e) => setField(index, { help: e.target.value })} placeholder="Help text under the question (optional)" aria-label="Help text" />
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                      <Checkbox label="Required" checked={Boolean(f.required)} disabled={!editable} onChange={(e) => setField(index, { required: e.target.checked })} />
                      {draft.create_lead && (
                        <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                          Fills the lead’s
                          <Select value={f.maps_to ?? ''} disabled={!editable} onChange={(e) => setField(index, { maps_to: e.target.value || null })} className="w-auto">
                            <option value="">— nothing —</option>
                            {MAPS_TO.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                            {leadFields.length > 0 && (
                              <optgroup label="Your lead fields">
                                {leadFields.map((lf) => <option key={lf.key} value={`custom.${lf.key}`}>{lf.label}</option>)}
                              </optgroup>
                            )}
                          </Select>
                        </label>
                      )}
                    </div>
                  </>
                )}
              </div>
              {editable && (
                <div className="flex flex-col gap-0.5">
                  <Button size="icon-sm" variant="ghost" icon={ArrowUp} disabled={index === 0} onClick={() => move(index, -1)} aria-label="Move up" />
                  <Button size="icon-sm" variant="ghost" icon={ArrowDown} disabled={index === draft.fields.length - 1} onClick={() => move(index, 1)} aria-label="Move down" />
                  <Button size="icon-sm" variant="ghost" icon={CopyPlus} disabled={draft.fields.length >= 40} onClick={() => copy(index)} aria-label="Duplicate" />
                  <Button size="icon-sm" variant="ghost" icon={Trash2} onClick={() => setDraft((d) => ({ ...d, fields: d.fields.filter((_, i) => i !== index) }))} aria-label="Remove" />
                </div>
              )}
            </div>
          </Card>
        );
      })}
      {editable && (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" icon={Plus} onClick={() => add('short_text')} disabled={draft.fields.length >= 40}>Add question</Button>
          <Button variant="ghost" icon={Heading} onClick={() => add('heading')} disabled={draft.fields.length >= 40}>Section title</Button>
          <Button variant="ghost" icon={AlignLeft} onClick={() => add('paragraph')} disabled={draft.fields.length >= 40}>Text block</Button>
        </div>
      )}
    </>
  );
}

/* ── design ───────────────────────────────────────────────────────────────── */

function DesignPanel({ draft, form, editable, setDesign, onImage }) {
  const d = draft.design ?? {};
  const contact = d.contact ?? {};
  const setContact = (patch) => setDesign({ contact: { ...contact, ...patch } });
  return (
    <>
      <Card>
        <CardHeader title="Layout" />
        <CardBody className="space-y-5">
          <div className="grid gap-2 sm:grid-cols-3">
            {LAYOUTS.map(([key, label, text, Icon]) => (
              <button key={key} type="button" disabled={!editable} onClick={() => setDesign({ layout: key })}
                className={cn('rounded-[var(--radius-lg)] border p-3 text-left transition', (d.layout ?? 'card') === key ? 'border-[var(--color-brand-500)] bg-[var(--color-brand-50)]' : 'border-[var(--border-default)] hover:bg-[var(--surface-hover)]')}>
                <Icon className="mb-1.5 size-5 text-[var(--color-brand-600)]" />
                <p className="text-sm font-medium">{label}</p>
                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">{text}</p>
              </button>
            ))}
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Brand colour</p>
            <div className="flex flex-wrap items-center gap-2">
              {ACCENTS.map((c) => (
                <button key={c} type="button" disabled={!editable} onClick={() => setDesign({ accent: c })} aria-label={`Colour ${c}`}
                  className={cn('size-7 rounded-full ring-offset-2 ring-offset-[var(--surface-raised)]', (d.accent ?? DEFAULT_ACCENT).toLowerCase() === c && 'ring-2 ring-[var(--text-primary)]')} style={{ background: c }} />
              ))}
              <label className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                <input type="color" disabled={!editable} value={d.accent ?? DEFAULT_ACCENT} onChange={(e) => setDesign({ accent: e.target.value })} className="size-7 cursor-pointer rounded border-0 bg-transparent p-0" aria-label="Pick any colour" />
                Your own
              </label>
            </div>
          </div>
          <div>
            <p className="mb-2 text-sm font-medium">Background</p>
            <div className="flex flex-wrap gap-1.5">
              {BACKGROUNDS.map(([key, label]) => (
                <Button key={key} size="sm" variant={(d.background ?? 'plain') === key ? 'primary' : 'secondary'} disabled={!editable} onClick={() => setDesign({ background: key })}>{label}</Button>
              ))}
            </div>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Logo and image" description="PNG, JPG or WebP. Saved as soon as you choose it." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <ImagePicker form={form} kind="logo" label="Logo" hint="Shown at the top of the page." editable={editable} onChange={onImage} />
          <ImagePicker form={form} kind="cover" label="Cover image" hint={(d.layout ?? 'card') === 'card' ? 'Shown with the Banner or Landing page layout.' : 'A wide photo works best (1600 × 900).'} editable={editable} onChange={onImage} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Page content" description={(d.layout ?? 'card') === 'landing' ? 'Shown beside the form.' : 'Shown under the form. Choose the Landing page layout to put it beside the form.'} />
        <CardBody className="space-y-4">
          <Field label="Headline" hint="Leave empty to use the form name.">
            {(p) => <Input {...p} value={d.headline ?? ''} disabled={!editable} onChange={(e) => setDesign({ headline: e.target.value })} placeholder={draft.name} />}
          </Field>
          {(d.layout ?? 'card') === 'landing' && (
            <>
              <Field label="Highlights" hint="One per line, up to 8. Shown with a tick.">
                {(p) => (
                  <Textarea {...p} rows={4} value={(d.highlights ?? []).join('\n')} disabled={!editable}
                    onChange={(e) => setDesign({ highlights: e.target.value.split('\n').slice(0, 8).map((h) => h.slice(0, 160)) })}
                    onBlur={(e) => setDesign({ highlights: e.target.value.split('\n').map((h) => h.trim()).filter(Boolean).slice(0, 8) })}
                    placeholder={'Free consultation\nVisa experts since 2010'} />
                )}
              </Field>
              <Field label="Title above the form">
                {(p) => <Input {...p} value={d.form_title ?? ''} disabled={!editable} onChange={(e) => setDesign({ form_title: e.target.value })} placeholder="Enquire now" />}
              </Field>
            </>
          )}
          <Field label="More about you" hint="# Heading · - list item · **bold** · [link](https://…)">
            {(p) => <Textarea {...p} rows={6} value={d.content ?? ''} disabled={!editable} onChange={(e) => setDesign({ content: e.target.value })} placeholder={'## What we offer\n- Admissions guidance\n- Visa support\n\nTalk to us today.'} />}
          </Field>
          <Field label="Submit button text">
            {(p) => <Input {...p} value={d.button_label ?? ''} disabled={!editable} onChange={(e) => setDesign({ button_label: e.target.value })} placeholder="Submit" className="max-w-xs" />}
          </Field>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Contact details" description="Shown on the page as tap-to-call, WhatsApp and email links." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="Phone">{(p) => <Input {...p} value={contact.phone ?? ''} disabled={!editable} onChange={(e) => setContact({ phone: e.target.value })} placeholder="+91 98765 43210" />}</Field>
          <Field label="WhatsApp">{(p) => <Input {...p} value={contact.whatsapp ?? ''} disabled={!editable} onChange={(e) => setContact({ whatsapp: e.target.value })} placeholder="+91 98765 43210" />}</Field>
          <Field label="Email">{(p) => <Input {...p} type="email" value={contact.email ?? ''} disabled={!editable} onChange={(e) => setContact({ email: e.target.value })} placeholder="hello@company.com" />}</Field>
          <Field label="Website">
            {(p) => (
              <Input {...p} value={contact.website ?? ''} disabled={!editable} onChange={(e) => setContact({ website: e.target.value.trim() })}
                onBlur={(e) => { const v = e.target.value.trim(); if (v && !/^https?:\/\//i.test(v)) setContact({ website: `https://${v}` }); }}
                placeholder="https://company.com" />
            )}
          </Field>
          <Field label="Address" className="sm:col-span-2">{(p) => <Input {...p} value={contact.address ?? ''} disabled={!editable} onChange={(e) => setContact({ address: e.target.value })} placeholder="Office, street, city" />}</Field>
        </CardBody>
      </Card>
    </>
  );
}

/** Shrink an image in the browser before upload: logos to 600px, covers to 1920px. */
async function shrink(file, kind) {
  const bitmap = await createImageBitmap(file);
  const max = kind === 'logo' ? 600 : 1920;
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  // Logos keep their transparency; photos are smaller as JPEG.
  return canvas.toDataURL(kind === 'logo' ? 'image/png' : 'image/jpeg', 0.86);
}

function ImagePicker({ form, kind, label, hint, editable, onChange }) {
  const toast = useToast();
  const input = useRef(null);
  const [busy, setBusy] = useState(false);
  const url = assetUrl(form, kind);

  async function choose(file) {
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.type)) { toast.error('Use a PNG, JPG or WebP image.'); return; }
    setBusy(true);
    try {
      const data = await shrink(file, kind);
      const response = await api.put(`/surveys/forms/${form.id}/assets/${kind}`, { data_base64: data });
      onChange(response.data);
      toast.success(`${label} saved`);
    } catch (err) {
      toast.error(`Could not upload the ${label.toLowerCase()}`, { description: err instanceof ApiError ? err.message : undefined });
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  }
  async function remove() {
    try {
      const response = await api.del(`/surveys/forms/${form.id}/assets/${kind}`);
      onChange(response.data);
    } catch (err) {
      toast.error('Could not remove it', { description: err instanceof ApiError ? err.message : undefined });
    }
  }

  return (
    <div>
      <p className="mb-1 text-sm font-medium">{label}</p>
      <div className={cn('relative grid place-items-center overflow-hidden rounded-[var(--radius-md)] border border-dashed border-[var(--border-default)] bg-[var(--surface-sunken)]', kind === 'logo' ? 'h-24' : 'h-24')}>
        {url ? <img src={url} alt="" className={cn('max-h-full', kind === 'logo' ? 'object-contain p-3' : 'size-full object-cover')} /> : <ImagePlus className="size-6 text-[var(--text-tertiary)]" />}
        {url && editable && (
          <button type="button" onClick={remove} aria-label={`Remove ${label.toLowerCase()}`} className="absolute right-1.5 top-1.5 rounded-full bg-black/60 p-1 text-white hover:bg-black/80"><X className="size-3.5" /></button>
        )}
      </div>
      <p className="mt-1 text-xs text-[var(--text-tertiary)]">{hint}</p>
      {editable && (
        <>
          <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => choose(e.target.files?.[0])} />
          <Button size="sm" variant="secondary" icon={ImagePlus} loading={busy} className="mt-2" onClick={() => input.current?.click()}>{url ? 'Replace' : 'Upload'}</Button>
        </>
      )}
    </div>
  );
}

/* ── thank-you page ───────────────────────────────────────────────────────── */

function ThanksPanel({ draft, editable, setD, setThanks }) {
  const t = draft.thank_you ?? {};
  return (
    <Card>
      <CardHeader title="After someone submits" description="The page people see once their answers are in. Use it to say what happens next." />
      <CardBody className="space-y-4">
        <Field label="Heading">
          {(p) => <Input {...p} value={draft.thank_you_message} disabled={!editable} onChange={(e) => setD({ thank_you_message: e.target.value })} />}
        </Field>
        <Field label="Message" hint="# Heading · - list item · **bold** · [link](https://…)">
          {(p) => <Textarea {...p} rows={6} value={t.body ?? ''} disabled={!editable} onChange={(e) => setThanks({ body: e.target.value })} placeholder={'Our counsellor will call you within 24 hours.\n\n**Meanwhile:**\n- Keep your documents ready\n- Follow us on Instagram'} />}
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Button text (optional)">
            {(p) => <Input {...p} value={t.button_label ?? ''} disabled={!editable} onChange={(e) => setThanks({ button_label: e.target.value })} placeholder="Chat with us on WhatsApp" />}
          </Field>
          <Field label="Button link" hint="https://…, mailto: or tel:">
            {(p) => <Input {...p} value={t.button_url ?? ''} disabled={!editable} onChange={(e) => setThanks({ button_url: e.target.value.trim() })} placeholder="https://wa.me/919876543210" />}
          </Field>
          <Field label="Then go to (optional)" hint="Send people on to your website automatically.">
            {(p) => (
              <Input {...p} value={t.redirect_url ?? ''} disabled={!editable} onChange={(e) => setThanks({ redirect_url: e.target.value.trim() })}
                onBlur={(e) => { const v = e.target.value.trim(); if (v && !/^https?:\/\//i.test(v)) setThanks({ redirect_url: `https://${v}` }); }}
                placeholder="https://company.com" />
            )}
          </Field>
          <Field label="After (seconds)">
            {(p) => <Input {...p} type="number" min={0} max={60} value={t.redirect_seconds ?? 5} disabled={!editable || !t.redirect_url} onChange={(e) => setThanks({ redirect_seconds: Math.max(0, Math.min(60, Number(e.target.value) || 0)) })} className="max-w-[8rem]" />}
          </Field>
        </div>
        <Checkbox label="Show your contact details" description="The phone, WhatsApp and email from Design." checked={Boolean(t.show_contact)} disabled={!editable} onChange={(e) => setThanks({ show_contact: e.target.checked })} />
      </CardBody>
    </Card>
  );
}

/* ── settings ─────────────────────────────────────────────────────────────── */

const toLocalInput = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

function SettingsPanel({ draft, editable, leadsOn, setD }) {
  return (
    <div className="max-w-2xl space-y-4">
      <Card>
        <CardHeader title="Leads" />
        <CardBody className="space-y-4">
          <Checkbox
            label="Create a lead from each response"
            description={leadsOn ? 'It appears in Leads with every answer. The same email or phone again adds to the existing lead instead of making a duplicate.' : 'Turn on the Leads or CRM app to use this.'}
            checked={Boolean(draft.create_lead)}
            disabled={!editable || !leadsOn}
            onChange={(e) => setD({ create_lead: e.target.checked })}
          />
          {draft.create_lead && (
            <Field label="Lead source">
              {(p) => (
                <Select {...p} value={draft.lead_source} disabled={!editable} onChange={(e) => setD({ lead_source: e.target.value })} className="max-w-xs">
                  {['website', 'campaign', 'event', 'referral', 'partner'].map((s) => <option key={s} value={s}>{titleCase(s)}</option>)}
                </Select>
              )}
            </Field>
          )}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="When to stop taking responses" description="The page stays up and says it is closed." />
        <CardBody className="grid gap-4 sm:grid-cols-2">
          <Field label="Close on" hint="Leave empty to keep it open.">
            {(p) => <Input {...p} type="datetime-local" value={toLocalInput(draft.closes_at)} disabled={!editable} onChange={(e) => setD({ closes_at: e.target.value ? new Date(e.target.value).toISOString() : null })} />}
          </Field>
          <Field label="After this many responses" hint="Leave empty for no limit.">
            {(p) => <Input {...p} type="number" min={1} value={draft.max_responses ?? ''} disabled={!editable} onChange={(e) => setD({ max_responses: e.target.value ? Math.max(1, Number(e.target.value)) : null })} />}
          </Field>
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="When paused" description="Pause from the top of the page when you need a break, such as a holiday or a full batch." />
        <CardBody>
          <Field label="Message on the page">
            {(p) => <Textarea {...p} rows={2} value={draft.paused_message ?? ''} disabled={!editable} onChange={(e) => setD({ paused_message: e.target.value })} placeholder="Admissions for this batch are full. New seats open on 1 January — call us to join the waiting list." />}
          </Field>
        </CardBody>
      </Card>
    </div>
  );
}

/* ── responses and sharing ────────────────────────────────────────────────── */

function Responses({ form }) {
  const { can, hasApp } = useWorkspace();
  const [rows, setRows] = useState(null);
  const [meta, setMeta] = useState(null);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [error, setError] = useState(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      api.get(`/surveys/forms/${form.id}/responses`, { query: { page, limit: 25, q: search || undefined } })
        .then((r) => { setRows(r.data); setMeta(r.meta); })
        .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load responses.'));
    }, search ? 280 : 0);
    return () => clearTimeout(timer);
  }, [form.id, page, search]);

  const columns = form.fields.filter((f) => !CONTENT.has(f.type)).slice(0, 5);
  const show = (v) => (Array.isArray(v) ? v.join(', ') : v === true ? 'Yes' : v === false ? 'No' : v ?? '—');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search answers…" className="w-full max-w-xs" />
        <div className="flex-1" />
        {can('surveys.responses.export') && (
          <a href={`/api/surveys/forms/${form.id}/responses.csv`}><Button variant="secondary" icon={Download}>Export CSV</Button></a>
        )}
      </div>
      {error && <Alert tone="critical">{error}</Alert>}
      {!rows ? <TableSkeleton rows={5} columns={4} /> : rows.length === 0 ? (
        <Card><EmptyState icon={ClipboardList} title="No responses yet" description={stateOf(form) === 'open' ? 'Share the link and they will appear here.' : 'Publish the form to start collecting responses.'} /></Card>
      ) : (
        <>
          <Table>
            <THead>
              <tr>
                <TH>Submitted</TH>
                {columns.map((c) => <TH key={c.key}>{c.label}</TH>)}
                {form.create_lead && <TH>Lead</TH>}
              </tr>
            </THead>
            <TBody>
              {rows.map((r) => (
                <TR key={r.id}>
                  <TD className="whitespace-nowrap text-[var(--text-secondary)]">{date(r.submitted_at, 'datetime')}</TD>
                  {columns.map((c) => <TD key={c.key}><span className="line-clamp-2 max-w-xs">{show(r.answers[c.key])}</span></TD>)}
                  {form.create_lead && (
                    <TD>{r.lead_id ? <a className="text-[var(--color-brand-600)] hover:underline" href={hasApp('leads') ? `/leads?open=${r.lead_id}` : `/crm/leads?open=${r.lead_id}`}>Open lead</a> : '—'}</TD>
                  )}
                </TR>
              ))}
            </TBody>
          </Table>
          <Pagination meta={meta} onPage={setPage} />
        </>
      )}
    </div>
  );
}

function Share({ form, editable, onRotate }) {
  const toast = useToast();
  const link = liveLink(form);
  const embed = `<iframe src="${link}" title="${form.name.replace(/"/g, '&quot;')}" style="width:100%;min-height:720px;border:0" loading="lazy"></iframe>`;

  const copy = async (text, what) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${what} copied`);
    } catch {
      toast.error('Copy failed');
    }
  };

  return (
    <div className="max-w-2xl space-y-4">
      {stateOf(form) !== 'open' && (
        <Alert tone="caution">
          {stateOf(form) === 'draft' ? 'This form is a draft. Publish it before sharing — until then the link shows “not found”.'
            : stateOf(form) === 'paused' ? 'This form is paused: the page shows your pause message instead of the questions.'
              : 'This form is stopped: the page says it is closed. Reopen it to take responses again.'}
        </Alert>
      )}
      <Card>
        <CardHeader title="Link" description="Your form’s own page. Use it in ads, WhatsApp, Instagram bio and emails." />
        <CardBody className="space-y-3">
          <div className="flex gap-2">
            <Input value={link} readOnly className="flex-1 font-mono text-xs" aria-label="Form link" />
            <Button icon={Copy} onClick={() => copy(link, 'Link')}>Copy</Button>
            <a href={link} target="_blank" rel="noreferrer"><Button variant="ghost" icon={ExternalLink} aria-label="Open" /></a>
          </div>
          <div className="flex flex-wrap gap-2">
            <a href={`https://wa.me/?text=${encodeURIComponent(`${form.name}: ${link}`)}`} target="_blank" rel="noreferrer">
              <Button variant="secondary" size="sm" icon={MessageCircle}>Share on WhatsApp</Button>
            </a>
            <a href={`mailto:?subject=${encodeURIComponent(form.name)}&body=${encodeURIComponent(link)}`}>
              <Button variant="secondary" size="sm" icon={Mail}>Email it</Button>
            </a>
          </div>
          <p className="text-xs text-[var(--text-tertiary)]">No account or sign-in needed to fill it in. Each response is checked against your questions, and spam bots are filtered out.</p>
          {editable && <Button variant="ghost" size="sm" icon={RefreshCw} onClick={onRotate}>Replace link</Button>}
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Embed on your website" description="Paste this where the form should appear." />
        <CardBody className="space-y-3">
          <pre className="overflow-x-auto rounded-[var(--radius-md)] bg-[var(--surface-sunken)] p-3 text-xs"><code>{embed}</code></pre>
          <Button icon={Code2} onClick={() => copy(embed, 'Embed code')}>Copy embed code</Button>
        </CardBody>
      </Card>
    </div>
  );
}
