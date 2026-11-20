'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, Check, Globe, Mail, MapPin, MessageCircle, Phone, PauseCircle, Lock, ArrowRight } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Button } from '@/components/ui/button';
import { PublicForm } from './public-form';
import { RichText } from './rich-text';

export const DEFAULT_ACCENT = '#4f46e5';

/** `#4f46e5` moved `amount` (0–1) of the way to `toward` (white or black). */
function mix(hex, toward, amount) {
  const n = parseInt(hex.slice(1), 16);
  const t = toward === 'white' ? 255 : 0;
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v + (t - v) * amount));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** The form's colour as the theme's brand scale, so buttons, focus rings and links all follow it. */
function accentVars(accent) {
  const a = /^#[0-9a-f]{6}$/i.test(accent ?? '') ? accent : DEFAULT_ACCENT;
  return {
    '--color-brand-50': mix(a, 'white', 0.92), '--color-brand-100': mix(a, 'white', 0.84), '--color-brand-300': mix(a, 'white', 0.5),
    '--color-brand-400': mix(a, 'white', 0.25), '--color-brand-500': mix(a, 'white', 0.1), '--color-brand-600': a,
    '--color-brand-700': mix(a, 'black', 0.15), '--color-brand-800': mix(a, 'black', 0.3), '--form-accent': a,
  };
}

const BACKGROUND = {
  plain: () => ({ background: 'var(--surface-page)' }),
  tint: (a) => ({ background: mix(a, 'white', 0.94) }),
  gradient: (a) => ({ background: `linear-gradient(160deg, ${mix(a, 'white', 0.82)} 0%, ${mix(a, 'white', 0.96)} 45%, var(--surface-page) 100%)` }),
  dark: (a) => ({ background: `linear-gradient(160deg, ${mix(a, 'black', 0.72)} 0%, #0b1020 70%)` }),
};

const waLink = (number) => `https://wa.me/${String(number).replace(/[^0-9]/g, '')}`;
const safeUrl = (url) => (/^(https?:\/\/|mailto:|tel:)/i.test(url ?? '') ? url : null);

/**
 * A published form as its own page: the company's logo, colours and
 * content around the questions, and the thank-you page after. It renders the
 * live page and the builder's preview alike; `view` lets the preview show
 * the thank-you page without submitting.
 */
export function FormPage({ form, token, preview = false, view = 'form' }) {
  const [done, setDone] = useState(false);
  const design = form.design ?? {};
  const accent = /^#[0-9a-f]{6}$/i.test(design.accent ?? '') ? design.accent : DEFAULT_ACCENT;
  const layout = design.layout ?? 'card';
  const dark = design.background === 'dark';
  const showThanks = done || view === 'thanks';
  const accepting = form.state !== 'paused' && form.state !== 'closed' && form.open !== false;
  const headline = design.headline?.trim() || form.name;

  const brand = (design.logo_url || layout === 'landing') && (
    <div className="flex items-center gap-3">
      {design.logo_url && <img src={design.logo_url} alt="" className="h-10 w-auto max-w-[180px] object-contain" />}
    </div>
  );

  const body = showThanks ? (
    <ThankYou form={form} preview={preview} />
  ) : !accepting ? (
    <Unavailable form={form} />
  ) : (
    <PublicForm form={form} token={token} preview={preview} onDone={() => setDone(true)} />
  );

  const card = (
    <div className="panel w-full p-6 shadow-lg @md:p-8">
      {layout !== 'landing' && (
        <div className="mb-6 space-y-3">
          {design.logo_url && layout !== 'banner' && <img src={design.logo_url} alt="" className="h-12 w-auto max-w-[200px] object-contain" />}
          {!showThanks && (
            <>
              <h1 className="text-2xl font-semibold tracking-[-0.02em]">{headline}</h1>
              {form.description && <p className="whitespace-pre-wrap text-[var(--text-secondary)]">{form.description}</p>}
            </>
          )}
        </div>
      )}
      {layout === 'landing' && !showThanks && (
        <p className="mb-5 text-lg font-semibold">{design.form_title?.trim() || 'Enquire now'}</p>
      )}
      {body}
    </div>
  );

  return (
    <div className="@container min-h-full" style={{ ...accentVars(accent), ...BACKGROUND[design.background ?? 'plain'](accent) }}>
      {layout === 'landing' ? (
        <div className="mx-auto max-w-6xl px-4 py-8 @md:px-8 @md:py-12">
          <header className={cn('mb-10 flex flex-wrap items-center justify-between gap-3', dark && 'text-white')}>
            {brand || <span />}
            <ContactButtons contact={design.contact} dark={dark} />
          </header>
          {/* On a phone: headline and highlights, then the form, then the rest. Side by side on wider screens. */}
          <div className="grid items-start gap-8 @3xl:grid-cols-[1.1fr_1fr] @3xl:gap-x-10">
            <section className={cn('space-y-6', dark ? 'text-white' : 'text-[var(--text-primary)]')}>
              <h1 className={cn('text-3xl font-bold tracking-[-0.03em] @md:text-5xl', dark && 'text-white')}>{headline}</h1>
              {form.description && <p className={cn('whitespace-pre-wrap text-lg', dark ? 'text-white/80' : 'text-[var(--text-secondary)]')}>{form.description}</p>}
              {design.highlights?.length > 0 && (
                <ul className="grid gap-2.5 @md:grid-cols-2">
                  {design.highlights.map((h) => (
                    <li key={h} className="flex items-start gap-2">
                      <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-white" style={{ background: accent }}><Check className="size-3.5" /></span>
                      <span>{h}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <div className="@3xl:sticky @3xl:top-6 @3xl:col-start-2 @3xl:row-span-2 @3xl:row-start-1">{card}</div>
            {(design.cover_url || design.content?.trim() || contactItems(design.contact).length > 0) && (
              <section className={cn('space-y-6 @3xl:-mt-2', dark ? 'text-white' : 'text-[var(--text-primary)]')}>
                {design.cover_url && <img src={design.cover_url} alt="" className="aspect-[16/9] w-full rounded-2xl object-cover shadow-md" />}
                <RichText text={design.content} className={dark ? 'text-white/85 [&_h2]:text-white [&_h3]:text-white [&_h4]:text-white' : 'text-[var(--text-secondary)]'} />
                <ContactList contact={design.contact} dark={dark} />
              </section>
            )}
          </div>
        </div>
      ) : (
        <div className={cn('pb-10', layout === 'banner' ? '' : 'px-4 pt-10 @md:pt-14')}>
          {layout === 'banner' && (
            <div className="relative h-48 w-full overflow-hidden @md:h-72" style={{ background: design.cover_url ? undefined : `linear-gradient(135deg, ${accent}, ${mix(accent, 'black', 0.35)})` }}>
              {design.cover_url && <img src={design.cover_url} alt="" className="absolute inset-0 size-full object-cover" />}
              {design.logo_url && (
                <div className="absolute left-4 top-4 rounded-xl bg-white/95 px-3 py-2 shadow-md @md:left-6 @md:top-6">
                  <img src={design.logo_url} alt="" className="h-9 w-auto max-w-[180px] object-contain" />
                </div>
              )}
            </div>
          )}
          <div className={cn('mx-auto w-full max-w-xl', layout === 'banner' && 'relative z-10 -mt-10 px-4')}>
            {card}
            {(design.content || design.contact) && !showThanks && accepting && (
              <div className={cn('mt-6 space-y-5 px-1', dark ? 'text-white/85 [&_h2]:text-white [&_h3]:text-white [&_h4]:text-white' : 'text-[var(--text-secondary)]')}>
                <RichText text={design.content} />
                <ContactList contact={design.contact} dark={dark} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ThankYou({ form, preview }) {
  const t = form.thank_you ?? {};
  const target = safeUrl(t.redirect_url);
  const seconds = t.redirect_seconds ?? 5;
  const [left, setLeft] = useState(seconds);

  // Onward to the company's page after a few seconds (never from the preview).
  useEffect(() => {
    if (preview || !target) return undefined;
    if (left <= 0) { window.location.assign(target); return undefined; }
    const timer = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(timer);
  }, [left, target, preview]);

  const button = safeUrl(t.button_url);
  return (
    <div className="space-y-5 py-4 text-center">
      <span className="mx-auto grid size-14 place-items-center rounded-full" style={{ background: 'var(--color-brand-50)', color: 'var(--form-accent)' }}>
        <CheckCircle2 className="size-8" />
      </span>
      <h2 className="text-2xl font-semibold tracking-[-0.02em]">{t.heading || form.thank_you_message || 'Thank you — we have received your response.'}</h2>
      <RichText text={t.body} className="text-left text-[var(--text-secondary)]" />
      {button && t.button_label && (
        <a href={button} {...(button.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
          <Button variant="primary" size="lg" iconRight={ArrowRight} className="mt-2">{t.button_label}</Button>
        </a>
      )}
      {t.show_contact && <div className="pt-2 text-left"><ContactList contact={form.design?.contact} /></div>}
      {target && (
        <p className="text-xs text-[var(--text-tertiary)]">
          {preview ? `Visitors go on to ${target} after ${seconds} seconds.` : `Taking you on in ${Math.max(left, 0)} seconds… `}
          {!preview && <a href={target} className="underline">Go now</a>}
        </p>
      )}
    </div>
  );
}

function Unavailable({ form }) {
  const paused = form.state === 'paused';
  const Icon = paused ? PauseCircle : Lock;
  return (
    <div className="space-y-3 py-6 text-center">
      <Icon className="mx-auto size-10 text-[var(--text-tertiary)]" />
      <p className="text-lg font-medium">{paused ? 'Taking a short break' : 'This form is closed'}</p>
      <p className="text-[var(--text-secondary)]">
        {paused ? form.paused_message || 'We are not taking responses right now. Please check back soon.' : 'It is no longer accepting responses.'}
      </p>
      <div className="pt-2 text-left"><ContactList contact={form.design?.contact} /></div>
    </div>
  );
}

function contactItems(contact = {}) {
  return [
    contact.phone && { icon: Phone, label: contact.phone, href: `tel:${contact.phone.replace(/[^+0-9]/g, '')}`, short: 'Call' },
    contact.whatsapp && { icon: MessageCircle, label: `WhatsApp ${contact.whatsapp}`, href: waLink(contact.whatsapp), short: 'WhatsApp' },
    contact.email && { icon: Mail, label: contact.email, href: `mailto:${contact.email}`, short: 'Email' },
    safeUrl(contact.website) && { icon: Globe, label: contact.website.replace(/^https?:\/\//, '').replace(/\/$/, ''), href: contact.website, short: 'Website' },
    contact.address && { icon: MapPin, label: contact.address, href: `https://maps.google.com/?q=${encodeURIComponent(contact.address)}`, short: 'Visit' },
  ].filter(Boolean);
}

function ContactList({ contact, dark }) {
  const items = contactItems(contact);
  if (!items.length) return null;
  return (
    <ul className="space-y-2 text-sm">
      {items.map((c) => (
        <li key={c.short}>
          <a href={c.href} target={c.href.startsWith('http') ? '_blank' : undefined} rel="noopener noreferrer" className={cn('inline-flex items-start gap-2 hover:underline', dark ? 'text-white/90' : 'text-[var(--text-secondary)]')}>
            <c.icon className="mt-0.5 size-4 shrink-0" style={{ color: dark ? undefined : 'var(--form-accent)' }} />{c.label}
          </a>
        </li>
      ))}
    </ul>
  );
}

function ContactButtons({ contact, dark }) {
  const items = contactItems(contact).filter((c) => c.short === 'Call' || c.short === 'WhatsApp');
  if (!items.length) return null;
  return (
    <div className="flex gap-2">
      {items.map((c) => (
        <a key={c.short} href={c.href} target={c.href.startsWith('http') ? '_blank' : undefined} rel="noopener noreferrer"
          className={cn('inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium', dark ? 'border-white/30 text-white hover:bg-white/10' : 'border-[var(--border-default)] bg-[var(--surface-raised)] hover:bg-[var(--surface-hover)]')}>
          <c.icon className="size-4" />{c.short}
        </a>
      ))}
    </div>
  );
}
