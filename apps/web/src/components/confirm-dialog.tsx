import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/**
 * Destructive confirmation (PRD section 20.6): it states what is lost.
 *
 * When `confirmText` is set the operator has to type it, which is reserved for
 * deletions that cascade to collected feedback.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  confirmText,
  onConfirm,
  blocked = false,
  pending = false,
  pendingLabel = 'Deleting',
  harmless = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  children?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmText?: string;
  onConfirm: () => void;
  /** While something inside has still to be answered. */
  blocked?: boolean;
  pending?: boolean;
  /** The button's text while `pending`; deletions keep the default. */
  pendingLabel?: string;
  /** It asks because the act cannot be taken back, and nothing is lost by it. */
  harmless?: boolean;
}) {
  const [typed, setTyped] = useState('');
  // A caller that closes the dialog itself (after its action succeeds) leaves `open` false without
  // `onOpenChange`: the typed name must not survive into the next confirmation (FD-022).
  useEffect(() => {
    if (!open) setTyped('');
  }, [open]);
  const ready = confirmText === undefined || typed.trim() === confirmText;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // The answer of what was confirmed is said here.
        if (!next && pending) return;
        if (!next) setTyped('');
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 text-sm text-muted-foreground">{description}</div>
          </DialogDescription>
        </DialogHeader>

        {children}

        {confirmText ? (
          <div className="space-y-1.5">
            <Label htmlFor="confirm-text">
              Type <span className="font-mono text-foreground">{confirmText}</span> to confirm
            </Label>
            <Input
              id="confirm-text"
              value={typed}
              autoComplete="off"
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>
            {cancelLabel}
          </Button>
          <Button className="h-auto min-h-9 min-w-0 shrink whitespace-normal" variant={harmless ? 'default' : 'destructive'} onClick={onConfirm} disabled={!ready || blocked || pending}>
            {pending ? pendingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
