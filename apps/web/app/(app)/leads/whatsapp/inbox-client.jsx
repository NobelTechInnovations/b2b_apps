'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, Check, CheckCheck, ExternalLink, MessageCircle, Search, Settings2 } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useWorkspace } from '@/lib/workspace';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, Avatar, Card, EmptyState, PageHeader, Skeleton } from '@/components/ui/primitives';
import { Chip } from '@/components/leads/lead-kit';
import { WhatsAppChat } from '@/components/leads/whatsapp-chat';

const FILTERS = [['all', 'All'], ['unread', 'Unread'], ['mine', 'My leads']];

function when(value) {
  const d = new Date(value);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function lastLine(c) {
  const text = c.last_body ?? c.last_media?.label ?? '';
  return text.replace(/\s+/g, ' ').slice(0, 90);
}

/**
 * The team's WhatsApp inbox: every lead conversation, newest first. People
 * see the leads they own or share; managers see everyone's.
 */
export default function InboxClient() {
  const router = useRouter();
  const params = useSearchParams();
  const { can } = useWorkspace();
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [list, setList] = useState(null);
  const [info, setInfo] = useState({});
  const [error, setError] = useState(null);
  const [active, setActive] = useState(null);
  const wanted = params.get('lead');

  const load = useCallback(async () => {
    try {
      const response = await api.get('/leads/whatsapp/inbox', { query: { filter, q: q.trim() || undefined, limit: 50 } });
      setList(response.data);
      setInfo(response.meta);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load the inbox.');
    }
  }, [filter, q]);

  useEffect(() => {
    const t = setTimeout(load, q ? 300 : 0);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 20_000);
    return () => { clearTimeout(t); clearInterval(timer); };
  }, [load, q]);

  // A notification's link opens that lead's chat, even if it is not on this page.
  useEffect(() => {
    if (!wanted || active?.id === wanted) return;
    const hit = list?.find((c) => c.id === wanted);
    if (hit) { setActive(hit); return; }
    if (list) api.get(`/leads/leads/${wanted}`).then((r) => setActive(r.data)).catch(() => {});
  }, [wanted, list, active?.id]);

  const open = (c) => {
    setActive(c);
    router.replace(`/leads/whatsapp?lead=${c.id}`, { scroll: false });
    setList((rows) => rows?.map((r) => (r.id === c.id ? { ...r, wa_unread: 0 } : r)));
  };

  const notConnected = info.connected === false;
  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="WhatsApp"
        description={info.display_phone ? `Chats with your leads on ${info.display_phone}.` : 'Chats with your leads, newest first.'}
        actions={can('leads.settings.manage') && (
          <Link href="/leads/channels"><Button variant="secondary" size="sm" icon={Settings2}>WhatsApp settings</Button></Link>
        )}
      />
      {error && <Alert tone="critical" className="mb-4">{error}</Alert>}
      {notConnected && (
        <Alert tone="caution" className="mb-4" title="WhatsApp is not connected">
          {can('leads.settings.manage')
            ? <>Connect your WhatsApp Business number in <Link className="underline" href="/leads/channels">WhatsApp &amp; calls</Link> to chat with leads from here.</>
            : 'Ask an owner or admin to connect the company’s WhatsApp Business number.'}
        </Alert>
      )}

      <Card className="grid min-h-[70vh] overflow-hidden md:grid-cols-[20rem_1fr]">
        {/* conversations */}
        <div className={cn('flex min-h-0 flex-col border-[var(--border-default)] md:border-r', active && 'hidden md:flex')}>
          <div className="space-y-2 border-b border-[var(--border-default)] p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-[var(--text-tertiary)]" />
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or number" aria-label="Search chats" className="pl-8" />
            </div>
            <div className="flex gap-1.5">
              {FILTERS.map(([value, label]) => (
                <Chip key={value} active={filter === value} onClick={() => setFilter(value)}>
                  {label}{value === 'unread' && info.unread ? ` · ${info.unread}` : ''}
                </Chip>
              ))}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {!list && <div className="space-y-2 p-3"><Skeleton className="h-14" /><Skeleton className="h-14" /><Skeleton className="h-14" /></div>}
            {list?.length === 0 && (
              <EmptyState
                icon={MessageCircle}
                title={filter === 'unread' ? 'All caught up' : 'No chats yet'}
                description={filter === 'unread' ? 'No unread messages.' : 'Send a template from a lead, or wait for a lead to message your WhatsApp number.'}
              />
            )}
            {list?.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => open(c)}
                className={cn(
                  'flex w-full items-start gap-3 border-b border-[var(--border-subtle,var(--border-default))] px-3 py-3 text-left hover:bg-[var(--surface-hover)]',
                  active?.id === c.id && 'bg-[var(--surface-active)]',
                )}
              >
                <Avatar name={c.name} size="md" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className={cn('truncate text-sm', c.wa_unread ? 'font-semibold' : 'font-medium')}>{c.name}</span>
                    <span className={cn('shrink-0 text-[11px]', c.wa_unread ? 'font-medium text-[#1fa855]' : 'text-[var(--text-tertiary)]')}>{when(c.wa_last_at)}</span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1 text-xs text-[var(--text-secondary)]">
                    {c.last_direction === 'out' && (c.last_status === 'read'
                      ? <CheckCheck className="size-3.5 shrink-0 text-[#53bdeb]" />
                      : c.last_status === 'delivered' ? <CheckCheck className="size-3.5 shrink-0 opacity-60" /> : <Check className="size-3.5 shrink-0 opacity-60" />)}
                    <span className="truncate">{lastLine(c)}</span>
                    {c.wa_unread > 0 && <span className="ml-auto shrink-0 rounded-full bg-[#25d366] px-1.5 text-[11px] font-semibold text-white">{c.wa_unread}</span>}
                  </span>
                  {c.owner && <span className="mt-0.5 block truncate text-[11px] text-[var(--text-tertiary)]">{c.owner.name}{c.window_open ? ' · can reply freely' : ''}</span>}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* the chat */}
        <div className={cn('flex min-h-0 flex-col', !active && 'hidden md:flex')}>
          {active ? (
            <>
              <div className="flex items-center gap-3 border-b border-[var(--border-default)] px-4 py-3">
                <Button variant="ghost" size="icon" icon={ArrowLeft} aria-label="Back to chats" className="md:hidden" onClick={() => { setActive(null); router.replace('/leads/whatsapp', { scroll: false }); }} />
                <Avatar name={active.name} size="md" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{active.name}</p>
                  <p className="truncate text-xs text-[var(--text-tertiary)]">{[active.phone, active.company_name, active.city].filter(Boolean).join(' · ')}</p>
                </div>
                <Link href={`/leads?open=${active.id}`}><Button variant="secondary" size="sm" icon={ExternalLink}>Open lead</Button></Link>
              </div>
              <div className="flex-1 p-4">
                <WhatsAppChat key={active.id} lead={active} onSent={load} height="h-[50vh]" />
              </div>
            </>
          ) : (
            <EmptyState icon={MessageCircle} title="Choose a chat" description="Messages your leads send arrive here, and on each lead." className="m-auto" />
          )}
        </div>
      </Card>
    </div>
  );
}
