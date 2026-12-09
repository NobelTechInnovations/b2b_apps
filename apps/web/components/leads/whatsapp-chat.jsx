'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, CheckCheck, Clock, FileText, LayoutTemplate, Send, TriangleAlert, X } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { API_BASE } from '@/lib/api-base';
import { cn } from '@/lib/cn';
import { relativeTime } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace';
import { useToast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Alert, Skeleton } from '@/components/ui/primitives';

/* ── templates ────────────────────────────────────────────────────────────── */
export const templateKey = (t) => (t ? `${t.name}|${t.language}` : '');

/** Words in a value that become each lead's own details. */
export const TOKENS = [['{first_name}', 'First name'], ['{name}', 'Full name'], ['{city}', 'City'], ['{company}', 'Company'], ['{phone}', 'Phone']];

const LANG = { en: 'English', en_US: 'English (US)', en_GB: 'English (UK)', hi: 'Hindi', mr: 'Marathi', gu: 'Gujarati', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', bn: 'Bengali', pa: 'Punjabi', ml: 'Malayalam' };

/** An empty set of values for a template, with the first blank set to the lead's first name. */
export function blankValues(t) {
  if (!t) return null;
  return {
    name: t.name, language: t.language,
    header: (t.header?.params ?? []).map(() => ''),
    header_media: '',
    body: t.params.map((_, i) => (i === 0 ? '{first_name}' : '')),
    buttons: t.buttons.filter((b) => b.dynamic).map(() => ''),
  };
}

export function templateReady(t, value) {
  if (!t || !value) return false;
  const media = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(t.header?.format);
  return [...value.header, ...value.body, ...value.buttons].every((v) => v.trim())
    && (!media || /^https:\/\/\S+$/.test(value.header_media.trim()));
}

/** The values as the API wants them (no empty media link). */
export const templatePayload = (value) => ({ ...value, header_media: value.header_media?.trim() || null });

function fill(text, names, values, lead) {
  let out = String(text ?? '');
  names.forEach((name, i) => {
    let v = values[i] || `{{${name}}}`;
    if (lead) {
      v = v.replace(/\{first_name\}/g, lead.first_name || 'there').replace(/\{name\}/g, lead.name || 'there')
        .replace(/\{city\}/g, lead.city || '-').replace(/\{company\}/g, lead.company_name || '-').replace(/\{phone\}/g, lead.phone || '-');
    }
    out = out.replaceAll(`{{${name}}}`, v);
  });
  return out;
}

/**
 * Pick an approved template and fill its blanks. `{first_name}` and the
 * other tokens become each lead's own details when it is sent.
 */
export function TemplatePicker({ templates, value, onChange, lead }) {
  const chosen = templates.find((t) => templateKey(t) === templateKey(value));
  const set = (part, index, v) => onChange({ ...value, [part]: value[part].map((x, i) => (i === index ? v : x)) });
  const media = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(chosen?.header?.format) ? chosen.header.format.toLowerCase() : null;
  const preview = chosen && [
    chosen.header?.format === 'TEXT' ? fill(chosen.header.text, chosen.header.params, value.header, lead) : null,
    fill(chosen.body, chosen.params, value.body, lead),
    chosen.footer,
  ].filter(Boolean).join('\n\n');

  if (!templates.length) {
    return (
      <Alert tone="caution" title="No approved templates yet">
        Make a template in Meta’s WhatsApp Manager and wait for approval (usually minutes to a few hours). It then appears here.
      </Alert>
    );
  }
  return (
    <div className="space-y-3">
      <Field label="Template">
        {(p) => (
          <Select {...p} value={templateKey(value)} onChange={(e) => onChange(blankValues(templates.find((t) => templateKey(t) === e.target.value)))}>
            <option value="">Choose a template…</option>
            {templates.map((t) => (
              <option key={templateKey(t)} value={templateKey(t)}>
                {t.name.replace(/_/g, ' ')} · {LANG[t.language] ?? t.language} · {t.category?.toLowerCase()}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {chosen && (
        <>
          {media && (
            <Field label={`Link to the ${media}`} hint="A public https:// link, e.g. your brochure PDF or a photo.">
              {(p) => <Input {...p} value={value.header_media} placeholder="https://…" onChange={(e) => onChange({ ...value, header_media: e.target.value })} />}
            </Field>
          )}
          {(chosen.header?.params ?? []).map((name, i) => (
            <Field key={`h${name}`} label={`Heading · {{${name}}}`}>
              {(p) => <Input {...p} value={value.header[i]} onChange={(e) => set('header', i, e.target.value)} />}
            </Field>
          ))}
          {chosen.params.map((name, i) => (
            <Field key={`b${name}`} label={`Blank {{${name}}}`}>
              {(p) => <Input {...p} value={value.body[i]} placeholder="Type, or use {first_name}" onChange={(e) => set('body', i, e.target.value)} />}
            </Field>
          ))}
          {chosen.buttons.filter((b) => b.dynamic).map((b, i) => (
            <Field key={`u${b.index}`} label={`End of the “${b.text}” button link`}>
              {(p) => <Input {...p} value={value.buttons[i]} onChange={(e) => set('buttons', i, e.target.value)} />}
            </Field>
          ))}
          <p className="text-xs text-[var(--text-tertiary)]">
            Use {TOKENS.map(([token, label], i) => <span key={token}>{i ? ', ' : ''}<code className="rounded bg-[var(--surface-sunken)] px-1">{token}</code> ({label.toLowerCase()})</span>)} to fill in each lead’s own details.
          </p>
          <div className="rounded-[var(--radius-lg)] bg-[#e7fbe6] p-3 text-sm text-[#111b21] dark:bg-[#144d37] dark:text-[#e9edef]">
            <p className="mb-1 text-[11px] font-medium uppercase tracking-wide opacity-60">Preview</p>
            {media && <p className="mb-1 flex items-center gap-1 text-xs opacity-70"><FileText className="size-3.5" /> {media}</p>}
            <p className="whitespace-pre-line">{preview}</p>
            {chosen.buttons.length > 0 && <p className="mt-2 flex flex-wrap gap-1.5">{chosen.buttons.map((b) => <span key={b.index} className="rounded-full border border-current/20 px-2 py-0.5 text-xs opacity-80">{b.text}</span>)}</p>}
          </div>
        </>
      )}
    </div>
  );
}

/* ── one message ──────────────────────────────────────────────────────────── */
const mediaUrl = (messageId) => `${API_BASE}/api/leads/whatsapp/media/${messageId}`;

function Ticks({ status }) {
  if (status === 'read') return <CheckCheck className="size-3.5 text-[#53bdeb]" aria-label="Read" />;
  if (status === 'delivered') return <CheckCheck className="size-3.5 opacity-60" aria-label="Delivered" />;
  if (status === 'sent') return <Check className="size-3.5 opacity-60" aria-label="Sent" />;
  if (status === 'failed') return <TriangleAlert className="size-3.5 text-[var(--color-critical-600)]" aria-label="Failed" />;
  return <Clock className="size-3.5 opacity-60" aria-label="Sending" />;
}

export function MessageBubble({ message }) {
  const out = message.direction === 'out';
  const time = new Date(message.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  return (
    <div className={cn('flex', out ? 'justify-end' : 'justify-start')}>
      <div className={cn(
        'max-w-[85%] rounded-[var(--radius-lg)] px-3 py-2 text-sm shadow-xs',
        out ? 'rounded-br-sm bg-[#d9fdd3] text-[#111b21] dark:bg-[#005c4b] dark:text-[#e9edef]' : 'rounded-bl-sm bg-[var(--surface-raised)] border border-[var(--border-default)]',
      )}>
        {message.template_name && <p className="mb-1 flex items-center gap-1 text-[11px] font-medium opacity-60"><LayoutTemplate className="size-3" /> {message.template_name.replace(/_/g, ' ')}</p>}
        {message.media && (
          message.type === 'image' || message.type === 'sticker'
            ? <a href={mediaUrl(message.id)} target="_blank" rel="noreferrer"><img src={mediaUrl(message.id)} alt={message.body ?? 'Photo'} loading="lazy" className="mb-1 max-h-56 rounded-[var(--radius-md)] object-cover" /></a>
            : message.type === 'audio'
              ? <audio controls preload="none" src={mediaUrl(message.id)} className="mb-1 h-9 max-w-full" />
              : <a href={mediaUrl(message.id)} target="_blank" rel="noreferrer" className="mb-1 flex items-center gap-1.5 underline underline-offset-2"><FileText className="size-4" /> {message.media.filename ?? message.media.label ?? 'File'}</a>
        )}
        {message.body && <p className="whitespace-pre-line break-words">{message.body}</p>}
        <p className="mt-1 flex items-center justify-end gap-1 text-[11px] opacity-60">
          {out && message.by && <span>{message.by} ·</span>}
          <span>{time}</span>
          {out && <Ticks status={message.status} />}
        </p>
        {message.status === 'failed' && message.error && <p className="mt-1 text-xs text-[var(--color-critical-600)]">{message.error}</p>}
      </div>
    </div>
  );
}

/* ── the chat on a lead ───────────────────────────────────────────────────── */
/**
 * A lead's WhatsApp conversation. Free text while Meta's 24-hour window is
 * open (they wrote in the last day); otherwise an approved template.
 * New messages appear every few seconds while it is open.
 */
export function WhatsAppChat({ lead, onSent, height = 'max-h-96' }) {
  const toast = useToast();
  const { can } = useWorkspace();
  const [chat, setChat] = useState(null);
  const [error, setError] = useState(null);
  const [text, setText] = useState('');
  const [templating, setTemplating] = useState(false);
  const [values, setValues] = useState(null);
  const [busy, setBusy] = useState(false);
  const scroller = useRef(null);
  const leadId = lead.id;

  const load = useCallback(async () => {
    try {
      setChat((await api.get(`/leads/leads/${leadId}/whatsapp`)).data);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the chat.');
    }
  }, [leadId]);

  useEffect(() => {
    setChat(null);
    setText('');
    setValues(null);
    setTemplating(false);
    load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const count = chat?.messages.length ?? 0;
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [count]);

  const templates = chat?.templates ?? [];
  const chosen = useMemo(() => templates.find((t) => templateKey(t) === templateKey(values)), [templates, values]);
  const useTemplate = templating || (chat && !chat.window_open);

  async function send() {
    setBusy(true);
    try {
      await api.post(`/leads/leads/${leadId}/whatsapp`, useTemplate ? { template: templatePayload(values) } : { text: text.trim() });
      setText('');
      setValues(null);
      setTemplating(false);
      await load();
      onSent?.();
    } catch (err) {
      toast.error('Not sent', { description: err instanceof ApiError ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  }

  if (error) return <Alert tone="critical">{error}</Alert>;
  if (!chat) return <Skeleton className="h-40" />;
  if (!chat.number) return <p className="text-sm text-[var(--text-tertiary)]">Add a phone number to this lead to chat on WhatsApp.</p>;

  const closes = chat.window_ends_at ? new Date(chat.window_ends_at) : null;
  return (
    <div className="space-y-3">
      <div ref={scroller} className={cn('space-y-2 overflow-y-auto rounded-[var(--radius-lg)] bg-[#efeae2] p-3 dark:bg-[#0b141a]', height)}>
        {chat.messages.length === 0
          ? <p className="py-6 text-center text-sm text-[#54656f] dark:text-[#8696a0]">No messages yet. Start with an approved template.</p>
          : chat.messages.map((m) => <MessageBubble key={m.id} message={m} />)}
      </div>

      {!chat.connected ? (
        <p className="text-xs text-[var(--text-tertiary)]">WhatsApp is paused or not connected for this workspace, so new messages cannot be sent.</p>
      ) : can('leads.leads.edit') && (
        <div className="space-y-2">
          <p className="text-xs text-[var(--text-tertiary)]">
            {chat.window_open
              ? `They wrote recently: you can type freely until ${closes.toLocaleString('en-IN', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`
              : chat.window_ends_at
                ? `Their last message was ${relativeTime(new Date(closes.getTime() - 86_400_000))}. WhatsApp only allows an approved template until they reply.`
                : 'They have not written to you yet. WhatsApp only allows an approved template to start the chat.'}
          </p>
          {useTemplate ? (
            <>
              <TemplatePicker templates={templates} value={values ?? { name: '', language: '', header: [], header_media: '', body: [], buttons: [] }} onChange={setValues} lead={lead} />
              <div className="flex justify-end gap-2">
                {chat.window_open && <Button variant="ghost" size="sm" icon={X} onClick={() => { setTemplating(false); setValues(null); }}>Type instead</Button>}
                <Button variant="primary" size="sm" icon={Send} loading={busy} disabled={!templateReady(chosen, values)} onClick={send}>Send template</Button>
              </div>
            </>
          ) : (
            <div className="flex items-end gap-2">
              <Textarea
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && text.trim()) { e.preventDefault(); send(); } }}
                placeholder="Type a message… (Enter to send, Shift+Enter for a new line)"
                aria-label="WhatsApp message"
                className="flex-1"
              />
              <div className="flex flex-col gap-1">
                <Button variant="primary" size="icon" icon={Send} aria-label="Send" loading={busy} disabled={!text.trim()} onClick={send} />
                <Button variant="ghost" size="icon" icon={LayoutTemplate} aria-label="Use a template" title="Use a template" onClick={() => setTemplating(true)} />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}


/* ── one template to many leads ───────────────────────────────────────────── */
/**
 * The leads list's "WhatsApp" bulk action: one approved template to up to
 * 100 selected leads, each with their own name and details filled in.
 */
export function BulkWhatsAppModal({ ids, templates, onClose, onDone }) {
  const toast = useToast();
  const [values, setValues] = useState(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const chosen = templates.find((t) => templateKey(t) === templateKey(values));
  const tooMany = ids.length > 100;

  async function send() {
    setBusy(true);
    try {
      const r = (await api.post('/leads/whatsapp/bulk', { ids, template: templatePayload(values) })).data;
      setResult(r);
      const parts = [r.skipped ? `${r.skipped} skipped (no number, or not yours)` : null, r.failed ? `${r.failed} failed` : null].filter(Boolean);
      (r.sent ? toast.success : toast.error)(`Sent to ${r.sent} lead${r.sent === 1 ? '' : 's'}`, parts.length ? { description: parts.join(' · ') } : undefined);
      onDone?.();
      if (!r.failed) onClose();
    } catch (err) {
      toast.error('Not sent', { description: err instanceof ApiError ? err.message : undefined });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={`WhatsApp ${ids.length} lead${ids.length === 1 ? '' : 's'}`}
      description="WhatsApp allows only approved templates for messages to many people. Each lead gets their own name and details."
      footer={<><Button variant="ghost" onClick={onClose}>Close</Button><Button variant="primary" icon={Send} loading={busy} disabled={tooMany || !templateReady(chosen, values) || Boolean(result)} onClick={send}>Send to {ids.length}</Button></>}
    >
      <div className="space-y-4">
        {tooMany && <Alert tone="caution">Choose 100 leads or fewer at a time.</Alert>}
        <TemplatePicker templates={templates} value={values ?? { name: '', language: '', header: [], header_media: '', body: [], buttons: [] }} onChange={setValues} />
        {result?.errors?.length > 0 && (
          <Alert tone="critical" title={`${result.failed} not sent`}>
            <ul className="mt-1 space-y-0.5 text-xs">{result.errors.map((e) => <li key={e.lead_id}><b>{e.name}</b>: {e.message}</li>)}</ul>
          </Alert>
        )}
      </div>
    </Modal>
  );
}
