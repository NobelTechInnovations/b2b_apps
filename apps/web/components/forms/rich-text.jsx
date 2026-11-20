import { Fragment } from 'react';
import { cn } from '@/lib/cn';

/**
 * Simple formatting for page content a company writes on its form: never
 * HTML, so nothing typed into a form can run in a visitor's browser.
 *
 *   # Heading        ## Smaller heading
 *   - a list item    1. a numbered item
 *   **bold**  *italic*  [link text](https://…)
 *
 * A blank line starts a new paragraph.
 */
export function RichText({ text, className }) {
  if (!text?.trim()) return null;
  const blocks = [];
  let list = null;
  const flush = () => { if (list) { blocks.push(list); list = null; } };
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const kind = bullet ? 'ul' : 'ol';
      if (!list || list.kind !== kind) { flush(); list = { kind, items: [] }; }
      list.items.push((bullet ?? numbered)[1]);
      continue;
    }
    flush();
    if (!line.trim()) { blocks.push({ kind: 'gap' }); continue; }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) { blocks.push({ kind: `h${heading[1].length}`, text: heading[2] }); continue; }
    const last = blocks[blocks.length - 1];
    if (last?.kind === 'p') last.lines.push(line); else blocks.push({ kind: 'p', lines: [line] });
  }
  flush();

  return (
    <div className={cn('space-y-3 leading-relaxed', className)}>
      {blocks.map((b, i) => {
        if (b.kind === 'gap') return null;
        if (b.kind === 'h1') return <h2 key={i} className="pt-2 text-xl font-semibold tracking-[-0.01em]"><Inline text={b.text} /></h2>;
        if (b.kind === 'h2') return <h3 key={i} className="pt-1 text-lg font-semibold"><Inline text={b.text} /></h3>;
        if (b.kind === 'h3') return <h4 key={i} className="font-semibold"><Inline text={b.text} /></h4>;
        if (b.kind === 'ul' || b.kind === 'ol') {
          const List = b.kind;
          return (
            <List key={i} className={cn('space-y-1 pl-5', b.kind === 'ul' ? 'list-disc' : 'list-decimal')}>
              {b.items.map((item, j) => <li key={j}><Inline text={item} /></li>)}
            </List>
          );
        }
        return <p key={i}>{b.lines.map((l, j) => <Fragment key={j}>{j > 0 && <br />}<Inline text={l} /></Fragment>)}</p>;
      })}
    </div>
  );
}

const TOKEN = /\[([^\]]+)\]\(((?:https?:\/\/|mailto:|tel:)[^\s)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;

/** Bold, italic and links inside one line. Links only to web pages, email and phone numbers. */
function Inline({ text }) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) parts.push(text.slice(at, m.index));
    if (m[1]) {
      const external = m[2].startsWith('http');
      parts.push(<a key={m.index} href={m[2]} className="font-medium underline underline-offset-2" {...(external ? { target: '_blank', rel: 'noopener noreferrer nofollow' } : {})}>{m[1]}</a>);
    } else if (m[3]) parts.push(<strong key={m.index}>{m[3]}</strong>);
    else parts.push(<em key={m.index}>{m[4]}</em>);
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}
