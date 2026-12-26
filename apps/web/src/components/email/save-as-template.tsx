import { useState } from 'react';
import { toast } from 'sonner';
import { isLost } from '@/lib/email-sendings';
import { messagesApi } from '@/lib/email-messages';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ActProblem, Note } from './delivery-parts';
import { Field, useAct, usePeople, usePlace, useRefresh } from './parts';

/** EM-422, of an issue, a campaign, or a message whose content came with its request. */
export function SaveAsTemplate({ from, name: proposed = '', title, explains, warns, onClose }: { from: { fromMessageId: string } | { fromSendingId: string }; name?: string; title: string; explains: string; warns?: string; onClose: () => void }) {
  const { database } = usePeople();
  const { go } = usePlace();
  const refresh = useRefresh();
  const [name, setName] = useState(proposed);
  const save = useAct({
    mutationFn: () => messagesApi.createTemplate(database.id, { name: name.trim(), ...from }),
    onSuccess: ({ id }) => {
      onClose();
      go({ panel: 'templates', open: id, on: null });
      void refresh();
      toast.success('Template created. Nothing is sent before you publish it.');
    },
    // It may be there all the same.
    onError: (error) => void (isLost(error) && refresh()),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !save.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{explains}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) save.mutate();
          }}
        >
          {warns ? <Note>{warns}</Note> : null}
          <Field label="Name" hint="For your team. Its key is made from it, and you can change both.">
            {(id, hint) => <Input id={id} required autoFocus maxLength={200} aria-describedby={hint} value={name} onChange={(event) => setName(event.target.value)} />}
          </Field>
          <ActProblem error={save.error} lost="No answer came, so the template may be there already. Look under Templates and media before you press again." />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={save.isPending || name.trim() === ''}>
              {save.isPending ? 'Creating' : 'Create the template'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
