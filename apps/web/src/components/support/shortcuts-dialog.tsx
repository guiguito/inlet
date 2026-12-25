import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { MOD, SHORTCUTS } from './shortcuts';

/** SU-089: the list of keys, one press away. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Keys</DialogTitle>
          <DialogDescription>Single letters work while no field has the focus. Esc leaves the reply, which is kept.</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 sm:grid-cols-2">
          {SHORTCUTS.map(({ group, keys }) => (
            <section key={group}>
              <h3 className="pb-1.5 text-[13px] font-medium text-muted-foreground">{group}</h3>
              <dl className="space-y-1.5 text-sm">
                {keys.map(([key, does]) => (
                  <div key={key} className="flex items-center justify-between gap-3">
                    <dt>{does}</dt>
                    <dd className="flex shrink-0 gap-1">
                      {key.split('+').map((part) => (
                        <kbd key={part} className="min-w-6 rounded-sm border border-input bg-secondary px-1.5 py-0.5 text-center font-sans text-xs">
                          {part === 'mod' ? MOD : part}
                        </kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
