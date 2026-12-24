import { useQuery } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';
import { emailApi } from '@/lib/email';
import { Button } from '@/components/ui/button';
import { ContactLink, peopleKey, usePeople } from './parts';

const CONFLICTS = ['user_id_taken', 'contact_conflict', 'address_change_required'];

/** EM-012, EM-023: the other contact of a refusal, by its address, and the one way out of it that is ours to offer. */
export function ConflictWith({ error, own, onMove, pending = false }: { error: unknown; own: string | null; onMove?: () => void; pending?: boolean }) {
  const { database } = usePeople();
  const other = error instanceof ApiError && CONFLICTS.includes(error.code) ? error.details.map((detail) => detail.message).find((id) => id.startsWith('ctc_') && id !== own) : undefined;
  const contact = useQuery({ queryKey: peopleKey(database.id, 'contact', other), queryFn: () => emailApi.contact(database.id, other!), enabled: other !== undefined });
  if (other === undefined) return null;
  const movable = onMove && (error as ApiError).code !== 'contact_conflict';
  return (
    <div className="flex flex-wrap items-center gap-3 text-[13px]">
      <span>
        The other contact:{' '}
        <ContactLink id={other} className="font-medium underline underline-offset-4">
          {contact.data?.address ?? other}
        </ContactLink>
      </span>
      {movable ? (
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onMove}>
          Take the user ID from them
        </Button>
      ) : null}
    </div>
  );
}
