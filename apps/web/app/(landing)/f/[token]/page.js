import { notFound } from 'next/navigation';
import { publicApi } from '@/lib/public-api';
import { FormPage } from '@/components/forms/form-page';

export async function generateMetadata({ params }) {
  const { token } = await params;
  const { data } = await publicApi(`/public-forms/${encodeURIComponent(token)}`);
  const title = data?.design?.headline?.trim() || data?.name || 'Form';
  return {
    title,
    description: data?.description?.slice(0, 160) || undefined,
    robots: { index: false },
    openGraph: data ? { title, description: data.description?.slice(0, 160) || undefined } : undefined,
  };
}

export default async function PublicFormPage({ params }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(token)) notFound();
  const { data, status } = await publicApi(`/public-forms/${token}`);
  if (status === 404 || (!data && status < 500)) notFound();
  if (!data) {
    return <p className="px-4 py-16 text-center text-[var(--text-secondary)]">This form is unavailable right now. Please try again in a minute.</p>;
  }
  return <FormPage form={data} token={token} />;
}
