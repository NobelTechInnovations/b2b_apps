'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2, Copy, ExternalLink, MessageCircle, Pause, PhoneCall, Play, RefreshCw, Trash2, KeyRound, Save, CircleAlert,
} from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { relativeTime } from '@/lib/format';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Checkbox, Field, Input, PasswordInput, Select } from '@/components/ui/input';
import { ConfirmModal, Modal } from '@/components/ui/modal';
import { Alert, Badge, Card, CardBody, CardHeader, PageHeader, Skeleton } from '@/components/ui/primitives';
import { Chip, PeoplePicker, forgetLeadsMeta } from '@/components/leads/lead-kit';

const message = (err, fallback) => (err instanceof ApiError ? err.message : fallback);

function CopyField({ label, value, hint }) {
  const toast = useToast();
  return (
    <Field label={label} hint={hint}>
      {(p) => (
        <div className="flex gap-2">
          <Input {...p} value={value} readOnly onFocus={(e) => e.target.select()} className="font-mono text-xs" />
          <Button variant="secondary" size="icon" icon={Copy} aria-label={`Copy ${label}`} onClick={() => navigator.clipboard.writeText(value).then(() => toast.success(`${label} copied`))} />
        </div>
      )}
    </Field>
  );
}

function Steps({ children }) {
  return <ol className="list-decimal space-y-2 pl-5 text-sm text-[var(--text-secondary)] marker:text-[var(--text-tertiary)]">{children}</ol>;
}

const STATUS = {
  active: { tone: 'positive', label: 'Connected' },
  paused: { tone: 'neutral', label: 'Paused' },
  error: { tone: 'critical', label: 'Needs attention' },
};

/**
 * Leads → WhatsApp & calls. Owners and admins connect the company's own
 * WhatsApp Business number (Meta's official API) and its Zoho Voice account.
 */
export default function ChannelsClient() {
  const [data, setData] = useState(null);
  const [meta, setMeta] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const response = await api.get('/leads/channels');
      setData(response.data);
      setMeta(response.meta);
      setError(null);
    } catch (err) {
      setError(message(err, 'Could not load the connections.'));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const changed = (kind, view) => {
    setData((d) => ({ ...d, [kind]: view }));
    forgetLeadsMeta();
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader
        title="WhatsApp & calls"
        description="Chat with leads on your WhatsApp Business number, and have every Zoho Voice call land on the right lead by itself."
      />
      {error && <Alert tone="critical">{error}</Alert>}
      {!data && !error && <div className="space-y-4"><Skeleton className="h-48" /><Skeleton className="h-48" /></div>}
      {data && (
        <>
          <WhatsAppCard view={data.whatsapp} team={meta.team} onChange={(v) => changed('whatsapp', v)} />
          <ZohoCard view={data.zoho_voice} team={meta.team} zoho={meta.zoho} onChange={(v) => changed('zoho_voice', v)} />
        </>
      )}
    </div>
  );
}

/* ═════════════════════════════════════════════════════════════ WHATSAPP */
function WhatsAppCard({ view, team, onChange }) {
  const toast = useToast();
  const [connecting, setConnecting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(null);

  async function patch(body, done) {
    setBusy('patch');
    try {
      onChange((await api.patch('/leads/channels/whatsapp', body)).data);
      if (done) toast.success(done);
    } catch (err) {
      toast.error('Could not save', { description: message(err) });
    } finally {
      setBusy(null);
    }
  }

  async function refresh() {
    setBusy('templates');
    try {
      const v = (await api.post('/leads/channels/whatsapp/templates', {})).data;
      onChange(v);
      toast.success(`${v.templates.filter((t) => t.status === 'APPROVED').length} approved templates`);
    } catch (err) {
      toast.error('Could not refresh templates', { description: message(err) });
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    try {
      await api.del('/leads/channels/whatsapp');
      onChange(null);
      toast.success('WhatsApp disconnected', { description: 'Past chats stay on the leads.' });
    } catch (err) {
      toast.error('Could not disconnect', { description: message(err) });
    }
  }

  const status = view && STATUS[view.status];
  return (
    <Card>
      <CardHeader
        title={<span className="flex items-center gap-2"><MessageCircle className="size-5 text-[#25d366]" /> WhatsApp Business</span>}
        description="Meta’s official WhatsApp Cloud API, on your own number. You pay Meta directly for conversations; Nexus adds nothing."
        action={status && <Badge tone={status.tone} dot>{status.label}</Badge>}
      />
      <CardBody className="space-y-6">
        {!view ? (
          <div className="space-y-4">
            <ul className="grid gap-2 text-sm text-[var(--text-secondary)] sm:grid-cols-2">
              <li>• A WhatsApp chat on every lead, and one inbox for the team</li>
              <li>• Approved templates to one lead or 100 at once, with their name filled in</li>
              <li>• Someone new who messages you becomes a lead</li>
              <li>• Sent, delivered and read ticks; the lead’s owner is told of new messages</li>
            </ul>
            <Button variant="primary" icon={MessageCircle} onClick={() => setConnecting(true)}>Connect WhatsApp</Button>
          </div>
        ) : (
          <>
            {view.last_error && <Alert tone={view.status === 'error' ? 'critical' : 'caution'} icon={CircleAlert}>{view.last_error}</Alert>}
            <div className="grid gap-4 sm:grid-cols-3">
              <Stat label="Number" value={view.display_phone ?? view.phone_number_id} />
              <Stat label="Business name" value={view.verified_name ?? '—'} />
              <Stat label="Quality" value={view.quality ? view.quality.toLowerCase() : '—'} />
            </div>

            <section className="space-y-3 rounded-[var(--radius-lg)] border border-[var(--border-default)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">Replies from leads (webhook)</h4>
                {view.last_event_at
                  ? <Badge tone="positive" size="sm" dot>Working · last {relativeTime(view.last_event_at)}</Badge>
                  : <Badge tone="caution" size="sm" dot>Nothing received yet</Badge>}
              </div>
              <Steps>
                <li>Open <a className="text-[var(--text-brand)] underline" href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer">your Meta app</a> → <b>WhatsApp → Configuration</b> → Webhook → <b>Edit</b>.</li>
                <li>Paste the two values below and press <b>Verify and save</b>.</li>
                <li>Under <b>Webhook fields</b>, press <b>Manage</b> and subscribe to <b>messages</b>.</li>
              </Steps>
              <div className="grid gap-3 sm:grid-cols-2">
                <CopyField label="Callback URL" value={view.webhook_url} />
                <CopyField label="Verify token" value={view.verify_token} />
              </div>
            </section>

            <section className="space-y-3">
              <h4 className="text-sm font-semibold">New people who message you</h4>
              <Checkbox
                label="Make them a lead"
                description="When a number that is not in your leads writes to you, it becomes a new lead (source: WhatsApp)."
                checked={view.new_leads}
                disabled={busy === 'patch'}
                onChange={(e) => patch({ new_leads: e.target.checked }, e.target.checked ? 'New chats become leads' : 'New chats are ignored')}
              />
              {view.new_leads && (
                <div className="space-y-2 pl-6">
                  <p className="text-xs text-[var(--text-tertiary)]">Give new WhatsApp leads to (none chosen: they stay unassigned):</p>
                  <PeoplePicker team={team} value={view.assign_to} onChange={(assign_to) => patch({ assign_to })} disabled={busy === 'patch'} />
                  {view.assign_to.length > 1 && (
                    <div className="flex gap-1.5">
                      <Chip active={view.assign_mode === 'split'} onClick={() => patch({ assign_mode: 'split' })}>Take turns</Chip>
                      <Chip active={view.assign_mode === 'share'} onClick={() => patch({ assign_mode: 'share' })}>Give every lead to all of them</Chip>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold">Message templates</h4>
                <div className="flex gap-2">
                  <a href="https://business.facebook.com/wa/manage/message-templates/" target="_blank" rel="noreferrer">
                    <Button variant="ghost" size="sm" iconRight={ExternalLink}>Make a template</Button>
                  </a>
                  <Button variant="secondary" size="sm" icon={RefreshCw} loading={busy === 'templates'} onClick={refresh}>Refresh</Button>
                </div>
              </div>
              <p className="text-xs text-[var(--text-tertiary)]">
                WhatsApp lets you start a chat, or write after 24 hours of silence, only with a template Meta has approved. Templates are checked again every few hours.
                {view.templates_synced_at ? ` Last checked ${relativeTime(view.templates_synced_at)}.` : ''}
              </p>
              {view.templates.length === 0 ? (
                <p className="text-sm text-[var(--text-tertiary)]">No templates yet.</p>
              ) : (
                <ul className="divide-y divide-[var(--border-default)] rounded-[var(--radius-lg)] border border-[var(--border-default)]">
                  {view.templates.map((t) => (
                    <li key={`${t.name}|${t.language}`} className="flex items-start justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">{t.name.replace(/_/g, ' ')} <span className="font-normal text-[var(--text-tertiary)]">· {t.language} · {t.category?.toLowerCase()}</span></p>
                        <p className="line-clamp-2 text-xs text-[var(--text-secondary)]">{t.body}</p>
                      </div>
                      <Badge size="sm" tone={t.status === 'APPROVED' ? 'positive' : t.status === 'REJECTED' ? 'critical' : 'caution'}>{t.status.toLowerCase()}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="flex flex-wrap gap-2 border-t border-[var(--border-default)] pt-4">
              <Button variant="secondary" size="sm" icon={KeyRound} onClick={() => setConnecting(true)}>Change keys</Button>
              {view.status === 'paused'
                ? <Button variant="secondary" size="sm" icon={Play} onClick={() => patch({ status: 'active' }, 'WhatsApp resumed')}>Resume</Button>
                : <Button variant="secondary" size="sm" icon={Pause} onClick={() => patch({ status: 'paused' }, 'WhatsApp paused')}>Pause</Button>}
              <div className="flex-1" />
              <Button variant="danger-ghost" size="sm" icon={Trash2} onClick={() => setRemoving(true)}>Disconnect</Button>
            </div>
          </>
        )}
      </CardBody>
      {connecting && <WhatsAppConnect view={view} onClose={() => setConnecting(false)} onSaved={(v) => { onChange(v); setConnecting(false); }} />}
      <ConfirmModal
        open={removing}
        onClose={() => setRemoving(false)}
        onConfirm={async () => { setRemoving(false); await disconnect(); }}
        danger
        confirmLabel="Disconnect"
        title="Disconnect WhatsApp?"
        description="No messages can be sent or received in Nexus until it is connected again. Past chats stay on the leads."
      />
    </Card>
  );
}

function Stat({ label, value }) {
  return (
    <div>
      <p className="text-xs text-[var(--text-tertiary)]">{label}</p>
      <p className="mt-0.5 truncate text-sm font-medium">{value}</p>
    </div>
  );
}

function WhatsAppConnect({ view, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({ phone_number_id: view?.phone_number_id ?? '', waba_id: view?.waba_id ?? '', access_token: '', app_secret: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value.trim() }));
  const ready = /^\d{5,25}$/.test(form.phone_number_id) && /^\d{5,25}$/.test(form.waba_id) && (view || (form.access_token && form.app_secret));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = { phone_number_id: form.phone_number_id, waba_id: form.waba_id };
      if (form.access_token) body.access_token = form.access_token;
      if (form.app_secret) body.app_secret = form.app_secret;
      const v = (await api.put('/leads/channels/whatsapp', body)).data;
      toast.success(`Connected ${v.display_phone ?? 'WhatsApp'}`, { description: 'Now set up the webhook so replies arrive.' });
      onSaved(v);
    } catch (err) {
      setError(message(err, 'Could not connect.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={view ? 'Change WhatsApp keys' : 'Connect WhatsApp'}
      description="Four values from Meta. They are checked with Meta before saving, and the token and secret are stored encrypted."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!ready} onClick={save}>Check and connect</Button></>}
    >
      <div className="space-y-5">
        <Steps>
          <li>In <a className="text-[var(--text-brand)] underline" href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer">Meta for Developers</a>, create a <b>Business</b> app and add <b>WhatsApp</b> to it. Add your business phone number under WhatsApp → API Setup (or try Meta’s free test number first).</li>
          <li>On <b>WhatsApp → API Setup</b>, copy the <b>Phone number ID</b> and the <b>WhatsApp Business Account ID</b>.</li>
          <li>In <a className="text-[var(--text-brand)] underline" href="https://business.facebook.com/settings/system-users" target="_blank" rel="noreferrer">Business Settings → System users</a>, add an <b>Admin</b> system user, give it your app and your WhatsApp account (full control), then <b>Generate token</b> with <code>whatsapp_business_messaging</code> and <code>whatsapp_business_management</code>, expiry <b>Never</b>.</li>
          <li>In your app’s <b>App settings → Basic</b>, press Show next to <b>App secret</b> and copy it.</li>
        </Steps>
        {error && <Alert tone="critical">{error}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Phone number ID" required>{(p) => <Input {...p} inputMode="numeric" value={form.phone_number_id} onChange={set('phone_number_id')} placeholder="e.g. 106540352242922" />}</Field>
          <Field label="WhatsApp Business Account ID" required>{(p) => <Input {...p} inputMode="numeric" value={form.waba_id} onChange={set('waba_id')} placeholder="e.g. 102290129340398" />}</Field>
          <Field label="Permanent access token" required={!view} hint={view ? 'Leave empty to keep the saved one.' : 'Starts with EAA…'}>
            {(p) => <PasswordInput {...p} autoComplete="off" value={form.access_token} onChange={set('access_token')} />}
          </Field>
          <Field label="App secret" required={!view} hint={view ? 'Leave empty to keep the saved one.' : '32 letters and numbers.'}>
            {(p) => <PasswordInput {...p} autoComplete="off" value={form.app_secret} onChange={set('app_secret')} />}
          </Field>
        </div>
      </div>
    </Modal>
  );
}

/* ═══════════════════════════════════════════════════════════ ZOHO VOICE */
function ZohoCard({ view, team, zoho, onChange }) {
  const toast = useToast();
  const [connecting, setConnecting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(null);
  const [agents, setAgents] = useState({});
  const [lastRun, setLastRun] = useState(null);

  useEffect(() => {
    setAgents(Object.fromEntries((view?.users ?? []).map((u) => [u.key, u.user_id ?? ''])));
  }, [view?.users]);
  const dirty = (view?.users ?? []).some((u) => (agents[u.key] ?? '') !== (u.user_id ?? ''));

  async function run(key, fn, done) {
    setBusy(key);
    try {
      const result = await fn();
      if (done) toast.success(typeof done === 'function' ? done(result) : done);
      return result;
    } catch (err) {
      toast.error('That did not work', { description: message(err) });
      return null;
    } finally {
      setBusy(null);
    }
  }

  const patch = (body, done) => run('patch', async () => onChange((await api.patch('/leads/channels/zoho_voice', body)).data), done);
  const saveAgents = () => run('agents', async () => onChange((await api.put('/leads/channels/zoho_voice/agents', {
    agents: Object.fromEntries(Object.entries(agents).map(([k, u]) => [k, u || null])),
  })).data), 'Matches saved');
  const refreshAgents = () => run('refresh', async () => onChange((await api.post('/leads/channels/zoho_voice/agents/refresh', {})).data), 'Zoho Voice people refreshed');
  const syncNow = async () => {
    const result = await run('sync', async () => (await api.post('/leads/channels/zoho_voice/sync', {})).data);
    if (result) {
      setLastRun(result);
      const fresh = await api.get('/leads/channels').catch(() => null);
      if (fresh) onChange(fresh.data.zoho_voice);
    }
  };

  const status = view && STATUS[view.status];
  const region = zoho.regions.find((r) => r.key === view?.dc);
  return (
    <Card>
      <CardHeader
        title={<span className="flex items-center gap-2"><PhoneCall className="size-5 text-[#e42527]" /> Zoho Voice</span>}
        description="Every call your team makes or receives in Zoho Voice is added to the lead with that number, a few minutes after it ends."
        action={status && <Badge tone={status.tone} dot>{status.label}</Badge>}
      />
      <CardBody className="space-y-6">
        {!view ? (
          <div className="space-y-4">
            <ul className="grid gap-2 text-sm text-[var(--text-secondary)] sm:grid-cols-2">
              <li>• Calls logged by themselves: who called, how long, answered or not</li>
              <li>• A missed call from a lead books a call-back for its owner</li>
              <li>• Call recordings play right on the lead</li>
              <li>• Your “Call update” notes join the same call, so nothing counts twice</li>
            </ul>
            <Alert tone="info">
              Zoho Voice does not let other apps start a call. Your team dials from the Zoho Voice app or extension as usual. Tap a lead’s number, or copy it in.
              Nexus reads the call log every 3 minutes.
            </Alert>
            <Button variant="primary" icon={PhoneCall} onClick={() => setConnecting(true)}>Connect Zoho Voice</Button>
          </div>
        ) : (
          <>
            {view.last_error && <Alert tone={view.status === 'error' ? 'critical' : 'caution'} icon={CircleAlert}>{view.last_error}</Alert>}
            <div className="grid gap-4 sm:grid-cols-3">
              <Stat label="Region" value={region?.label ?? view.dc} />
              <Stat label="Calls last read" value={view.last_synced_at ? relativeTime(view.last_synced_at) : 'Not yet'} />
              <Stat label="Last call added" value={view.last_event_at ? relativeTime(view.last_event_at) : 'None yet'} />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" size="sm" icon={RefreshCw} loading={busy === 'sync'} onClick={syncNow}>Read calls now</Button>
              {lastRun && (
                <span className="text-xs text-[var(--text-secondary)]">
                  <CheckCircle2 className="mr-1 inline size-3.5 text-[var(--color-positive-600)]" />
                  {lastRun.logged + lastRun.created} new call{lastRun.logged + lastRun.created === 1 ? '' : 's'} added
                  {lastRun.merged ? `, ${lastRun.merged} joined to call updates` : ''}
                  {lastRun.created ? `, ${lastRun.created} new caller lead${lastRun.created === 1 ? '' : 's'}` : ''}
                  {lastRun.unmatched ? ` · ${lastRun.unmatched} number${lastRun.unmatched === 1 ? '' : 's'} not in your leads` : ''}
                </span>
              )}
            </div>

            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Who is who</h4>
                  <p className="text-xs text-[var(--text-tertiary)]">Each Zoho Voice person’s calls are credited to the Nexus person chosen here. Matched by email to start with.</p>
                </div>
                <Button variant="ghost" size="sm" icon={RefreshCw} loading={busy === 'refresh'} onClick={refreshAgents}>Refresh list</Button>
              </div>
              {view.users.length === 0 ? (
                <p className="text-sm text-[var(--text-tertiary)]">No people found in Zoho Voice.</p>
              ) : (
                <div className="divide-y divide-[var(--border-default)] rounded-[var(--radius-lg)] border border-[var(--border-default)]">
                  {view.users.map((u) => (
                    <div key={u.key} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">{u.name ?? 'Unnamed'}{u.extension ? <span className="font-normal text-[var(--text-tertiary)]"> · ext {u.extension}</span> : null}</p>
                        <p className="truncate text-xs text-[var(--text-tertiary)]">{u.email ?? '—'}</p>
                      </div>
                      <Select className="w-56" aria-label={`Nexus person for ${u.name}`} value={agents[u.key] ?? ''} onChange={(e) => setAgents((a) => ({ ...a, [u.key]: e.target.value }))}>
                        <option value="">Not in Nexus</option>
                        {team.map((m) => <option key={m.user_id} value={m.user_id}>{m.name ?? m.email}</option>)}
                      </Select>
                    </div>
                  ))}
                </div>
              )}
              {dirty && <div className="flex justify-end"><Button variant="primary" size="sm" icon={Save} loading={busy === 'agents'} onClick={saveAgents}>Save matches</Button></div>}
            </section>

            <section className="space-y-3">
              <h4 className="text-sm font-semibold">Callers who are not leads yet</h4>
              <Checkbox
                label="Make them a lead"
                description="An incoming call from an unknown number becomes a lead (source: Phone call), owned by whoever took the call."
                checked={view.unknown_callers}
                disabled={busy === 'patch'}
                onChange={(e) => patch({ unknown_callers: e.target.checked }, e.target.checked ? 'New callers become leads' : 'New callers are ignored')}
              />
              {view.unknown_callers && (
                <div className="space-y-2 pl-6">
                  <p className="text-xs text-[var(--text-tertiary)]">When nobody matched took the call, give the lead to:</p>
                  <PeoplePicker team={team} value={view.assign_to} onChange={(assign_to) => patch({ assign_to })} disabled={busy === 'patch'} />
                </div>
              )}
            </section>

            <div className="flex flex-wrap gap-2 border-t border-[var(--border-default)] pt-4">
              <Button variant="secondary" size="sm" icon={KeyRound} onClick={() => setConnecting(true)}>Reconnect</Button>
              {view.status === 'paused'
                ? <Button variant="secondary" size="sm" icon={Play} onClick={() => patch({ status: 'active' }, 'Zoho Voice resumed')}>Resume</Button>
                : <Button variant="secondary" size="sm" icon={Pause} onClick={() => patch({ status: 'paused' }, 'Zoho Voice paused')}>Pause</Button>}
              <div className="flex-1" />
              <Button variant="danger-ghost" size="sm" icon={Trash2} onClick={() => setRemoving(true)}>Disconnect</Button>
            </div>
          </>
        )}
      </CardBody>
      {connecting && <ZohoConnect view={view} zoho={zoho} onClose={() => setConnecting(false)} onSaved={(v) => { onChange(v); setConnecting(false); }} />}
      <ConfirmModal
        open={removing}
        onClose={() => setRemoving(false)}
        onConfirm={async () => {
          setRemoving(false);
          await run('remove', async () => { await api.del('/leads/channels/zoho_voice'); onChange(null); }, 'Zoho Voice disconnected');
        }}
        danger
        confirmLabel="Disconnect"
        title="Disconnect Zoho Voice?"
        description="New calls stop appearing on leads. Calls already added stay where they are."
      />
    </Card>
  );
}

function ZohoConnect({ view, zoho, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState({ dc: view?.dc ?? 'in', client_id: view?.client_id ?? '', client_secret: '', code: '', api_host: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value.trim() }));
  const region = zoho.regions.find((r) => r.key === form.dc);
  const sameClient = view && view.client_id === form.client_id && view.dc === form.dc;
  const ready = form.client_id.length >= 10 && (form.client_secret || sameClient) && form.code.length >= 10;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const body = { dc: form.dc, client_id: form.client_id, code: form.code };
      if (form.client_secret) body.client_secret = form.client_secret;
      if (form.api_host) body.api_host = form.api_host;
      const v = (await api.put('/leads/channels/zoho_voice', body)).data;
      toast.success('Zoho Voice connected', { description: `${v.users.length} people found. Check who is who below.` });
      onSaved(v);
    } catch (err) {
      setError(message(err, 'Could not connect.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={view ? 'Reconnect Zoho Voice' : 'Connect Zoho Voice'}
      description="Uses a Zoho “Self Client”, which only you control. The secret is stored encrypted, and Nexus can only read calls and people."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!ready} onClick={save}>Check and connect</Button></>}
    >
      <div className="space-y-5">
        <Field label="Your Zoho region" hint="Indian Zoho accounts (zoho.in) are India.">
          {(p) => (
            <Select {...p} value={form.dc} onChange={set('dc')}>
              {zoho.regions.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
            </Select>
          )}
        </Field>
        <Steps>
          <li>Sign in to the <a className="text-[var(--text-brand)] underline" href={region?.console} target="_blank" rel="noreferrer">Zoho API Console</a> as a Zoho Voice admin. Press <b>Add Client → Self Client → Create</b>.</li>
          <li>On the <b>Client Secret</b> tab, copy the <b>Client ID</b> and <b>Client Secret</b> below.</li>
          <li>
            On the <b>Generate Code</b> tab, paste this in Scope:
            <div className="mt-1.5 flex gap-2">
              <code className="flex-1 rounded bg-[var(--surface-sunken)] px-2 py-1.5 text-xs">{zoho.scopes}</code>
              <Button variant="secondary" size="icon-sm" icon={Copy} aria-label="Copy scope" onClick={() => navigator.clipboard.writeText(zoho.scopes).then(() => toast.success('Scope copied'))} />
            </div>
          </li>
          <li>Choose <b>10 minutes</b>, type “Nexus” as the description, press <b>Create</b> (pick your Zoho Voice organisation if asked), and copy the code. Paste it below and connect within those 10 minutes.</li>
        </Steps>
        {error && <Alert tone="critical">{error}</Alert>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Client ID" required>{(p) => <Input {...p} value={form.client_id} onChange={set('client_id')} placeholder="1000.XXXXXXXX" autoComplete="off" />}</Field>
          <Field label="Client Secret" required={!sameClient} hint={sameClient ? 'Leave empty to keep the saved one.' : undefined}>
            {(p) => <PasswordInput {...p} value={form.client_secret} onChange={set('client_secret')} autoComplete="off" />}
          </Field>
          <Field label="Code" required className="sm:col-span-2" hint="Works once, and only for the minutes you chose.">
            {(p) => <Input {...p} value={form.code} onChange={set('code')} placeholder="1000.xxxxxxxx.xxxxxxxx" autoComplete="off" />}
          </Field>
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer text-[var(--text-secondary)]">Advanced</summary>
          <div className="mt-3">
            <Field label="Zoho Voice API server" hint={`Only if Zoho support gives you a different one. Default: ${region?.voice ?? ''}`}>
              {(p) => <Input {...p} value={form.api_host} onChange={set('api_host')} placeholder="https://voice.zoho.in" />}
            </Field>
          </div>
        </details>
        <p className="text-xs text-[var(--text-tertiary)]">
          Need help? See <a className="underline" href="https://www.zoho.com/accounts/protocol/oauth/self-client/overview.html" target="_blank" rel="noreferrer">Zoho’s Self Client guide</a>.
        </p>
      </div>
    </Modal>
  );
}
