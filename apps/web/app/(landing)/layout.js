import Link from 'next/link';
import { Logo } from '@/components/brand';

/**
 * A company's published form, as its own page: full width, in the company's
 * colours. No workspace shell, session or company-address redirect applies.
 */
export default function LandingLayout({ children }) {
  return (
    <div className="flex min-h-screen flex-col bg-[var(--surface-page)]">
      <main className="flex-1">{children}</main>
      <footer className="py-6 text-center text-xs text-[var(--text-tertiary)]">
        <Link href="/" className="inline-flex items-center gap-1.5 hover:text-[var(--text-secondary)]">
          <Logo size={14} /> Powered by Nexus
        </Link>
      </footer>
    </div>
  );
}
