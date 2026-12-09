import { Suspense } from 'react';
import InboxClient from './inbox-client';

export const metadata = { title: 'WhatsApp' };

export default function Page() {
  return (
    <Suspense>
      <InboxClient />
    </Suspense>
  );
}
