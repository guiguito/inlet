import { useState } from 'react';
import type { SupportWebhookEventName } from '@inlet/shared/email';
import type { EmailDatabase } from '@/lib/api';
import { supportWebhookApi } from '@/lib/email-delivery';
import { focusTitle } from '@/components/email/delivery-parts';
import { PeopleProvider, usePlace } from '@/components/email/parts';
import { WebhookKindContext, WebhookPage, WebhooksPanel, type WebhookKind } from '@/components/email/webhooks';
import type { SupportPanelProps } from './parts';

/** Settings, Webhooks (Customer Support SU-133): the panel of Email, without its filters. */

const EVENTS: Record<SupportWebhookEventName, string> = {
  'conversation.opened': 'A conversation is opened',
  'conversation.state_changed': 'A conversation changes state',
  'conversation.assigned': 'A conversation is assigned',
  'conversation.tagged': 'The tags of a conversation change',
  'conversation.rated': 'Somebody says whether it solved their problem',
  'message.received': 'A message arrives',
  'reply.sent': 'A reply leaves',
  'reply.failed': 'A reply does not reach its person',
};

const SUPPORT: WebhookKind = {
  api: supportWebhookApi,
  events: EVENTS,
  filtered: false,
  words: {
    intro: 'Inlet tells a program of yours, such as an issue tracker, what happens in this database. Addresses, user IDs and what people write leave Inlet with it. Each request is signed, and tried again for a day when your program does not answer.',
    leaving: 'Addresses, user IDs and what people write leave with each request',
    notYours: 'Their log holds what people wrote, their addresses and their user IDs, and the address of a program is often a secret in itself. An Admin of this support database can see them.',
    where: 'Requests carry what people and your team write to each other, and the address and the user ID of the person, with whether each is verified, because your program needs them to act. All of it leaves Inlet: send it only to a program that may hold it. Notes are never sent.',
    example: 'Issue tracker',
    checking: <span className="font-medium">docs/SUPPORT.md</span>,
    which: 'Nothing is sent of a conversation in Filtered, nor of an erasure. Events from before the webhook existed are not sent.',
  },
};

export default function WebhookSettings({ database, role, members, userId }: SupportPanelProps) {
  const [kept] = useState(() => new Map<string, unknown>());
  // Shown once, by the answer that made it, and held here alone: the page of the webhook just made is another one than that which made it.
  const [secret, setSecret] = useState<{ webhookId: string; value: string } | null>(null);
  const { open } = usePlace();
  const webhook = open?.startsWith('whk_') || open === 'new-webhook' ? open : null;
  return (
    // The panel of Email asks who is reading and of which database: of the database, its ID alone.
    <PeopleProvider value={{ database: database as unknown as EmailDatabase, isAdmin: role === 'admin', canEdit: role === 'admin' || role === 'creator', members, userId, kept }}>
      <WebhookKindContext.Provider value={SUPPORT}>
        {webhook ? (
          <WebhookPage key={webhook} webhookId={webhook === 'new-webhook' ? null : webhook} secret={secret?.webhookId === webhook ? secret.value : null} onSecret={(value, webhookId) => (setSecret(value === null ? null : { value, webhookId }), value === null && focusTitle())} />
        ) : (
          <WebhooksPanel />
        )}
      </WebhookKindContext.Provider>
    </PeopleProvider>
  );
}
