import { Suspense } from 'react';
import ChannelsClient from './channels-client';

export const metadata = { title: 'WhatsApp & calls' };

export default function Page() {
  return (
    <Suspense>
      <ChannelsClient />
    </Suspense>
  );
}
