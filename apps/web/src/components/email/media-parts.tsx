import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ImageIcon, UploadIcon } from 'lucide-react';
import { messagesApi, type Media } from '@/lib/email-messages';
import { formatBytes } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Problem } from '@/components/page-parts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { errorText, Failed, Field, peopleKey, useAct, usePeople, useRefresh } from './parts';

/** Files of the library (EM-430 to EM-433): choosing one, and adding one with its alternative text. */

export const IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml';
export const imageOf = (files: FileList | undefined | null): File | undefined => [...(files ?? [])].find((file) => IMAGE_TYPES.split(',').includes(file.type));

/** EM-431, said where a file is added. */
export const PUBLIC_WARNING = 'The file becomes public: whoever has its address can see it, without signing in. Nobody can guess the address, but every message that shows the file carries it.';

/** A picture on a chequered ground, so that one with a transparent background is seen. */
export function Picture({ src, alt, className }: { src: string; alt: string; className?: string }) {
  return (
    <span className={cn('grid place-items-center overflow-hidden rounded-md border bg-[repeating-conic-gradient(var(--muted)_0_25%,var(--card)_0_50%)] bg-[length:16px_16px]', className)}>
      <img src={src} alt={alt} loading="lazy" className="max-h-full max-w-full object-contain" />
    </span>
  );
}

export function AltField({ value, onChange, disabled }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  return (
    <Field label="Alternative text" hint="What it says, for whoever does not see it. Leave it empty when it only decorates.">
      {(id, hint) => <Input id={id} dir="auto" maxLength={500} aria-describedby={hint} disabled={disabled} value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );
}

/** Nothing leaves the browser before "Add": the alternative text is asked first, and that the file will be public is said. */
export function UploadDialog({ file, onDone, onClose }: { file: File; onDone: (media: Media) => void; onClose: () => void }) {
  const { database } = usePeople();
  const refresh = useRefresh();
  const [alt, setAlt] = useState('');
  const [local, setLocal] = useState<string>();
  useEffect(() => {
    const address = URL.createObjectURL(file);
    setLocal(address);
    return () => URL.revokeObjectURL(address);
  }, [file]);
  const upload = useAct({
    mutationFn: () => messagesApi.upload(database.id, file, alt.trim()),
    onSuccess: (media) => {
      void refresh();
      onDone(media);
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !upload.isPending && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a picture</DialogTitle>
          <DialogDescription>
            {file.name}, {formatBytes(file.size)}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            // A dialog opened from a form is inside it for React: without this, that form would be sent too.
            event.stopPropagation();
            upload.mutate();
          }}
        >
          {local ? <Picture src={local} alt="" className="h-44 w-full" /> : null}
          <AltField value={alt} onChange={setAlt} />
          <p role="note" className="rounded-md border border-warning/60 bg-warning/10 px-3 py-2 text-[13px]">
            {PUBLIC_WARNING}
          </p>
          <Problem>{upload.error ? errorText(upload.error) : null}</Problem>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={upload.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={upload.isPending}>
              {upload.isPending ? 'Adding' : 'Add the picture'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The button that opens the files of the computer, then the dialog above. */
export function UploadButton({ onDone, children = 'Add a file', size = 'sm', variant = 'outline' }: { onDone: (media: Media) => void; children?: ReactNode; size?: 'sm' | 'default'; variant?: 'outline' | 'default' }) {
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button type="button" size={size} variant={variant} onClick={() => input.current?.click()}>
        <UploadIcon />
        {children}
      </Button>
      <input
        ref={input}
        type="file"
        className="hidden"
        accept={IMAGE_TYPES}
        aria-label="Picture from your computer"
        onChange={(event) => {
          setFile(event.target.files?.[0] ?? null);
          event.target.value = '';
        }}
      />
      {file ? <UploadDialog file={file} onClose={() => setFile(null)} onDone={(media) => (setFile(null), onDone(media))} /> : null}
    </>
  );
}

const SHOWN = 24;
/** The files by name, a page at a time. `render` gives what a file is here: a link, or a button that takes it. */
export function MediaGrid({ q, render, empty }: { q: string; render: (media: Media) => ReactNode; empty: ReactNode }) {
  const { database } = usePeople();
  const [cursors, setCursors] = useState<string[]>([]);
  useEffect(() => setCursors([]), [q]);
  const cursor = cursors.at(-1);
  const page = useQuery({ queryKey: peopleKey(database.id, 'media', q, cursor), queryFn: () => messagesApi.media(database.id, { q, cursor, limit: SHOWN }), placeholderData: keepPreviousData });
  if (page.isLoading) return <Skeleton className="h-40" />;
  if (!page.data) return <Failed error={page.error} retry={page.refetch} />;
  if (page.data.media.length === 0) return empty;
  return (
    <div className="space-y-3">
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]" aria-label="Files">
        {page.data.media.map((media) => (
          <li key={media.id} className="min-w-0">
            {render(media)}
          </li>
        ))}
      </ul>
      {cursors.length > 0 || page.data.nextCursor ? (
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>
            Previous
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={!page.data.nextCursor || page.isPlaceholderData} onClick={() => setCursors([...cursors, page.data.nextCursor!])}>
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}
export function MediaCaption({ media }: { media: Media }) {
  return (
    <>
      <span className="mt-1.5 block truncate text-[13px] font-medium">{media.filename}</span>
      <span className="numeric block text-xs text-muted-foreground">
        {media.width} × {media.height}, {formatBytes(media.bytes)}
      </span>
    </>
  );
}

/** Choosing a picture for a block, a logo or an icon. */
export function PickMedia({ onPick, children = 'Choose a picture' }: { onPick: (media: Media) => void; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const id = useId();
  const take = (media: Media) => {
    setOpen(false);
    onPick(media);
  };
  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <ImageIcon />
        {children}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle>Choose a picture</DialogTitle>
            <DialogDescription>From the library of this email database, or from your computer.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 basis-56 space-y-1.5">
              <Label htmlFor={id}>Search by name or alternative text</Label>
              <Input id={id} type="search" value={q} onChange={(event) => setQ(event.target.value)} />
            </div>
            <UploadButton size="default" onDone={take}>
              From your computer
            </UploadButton>
          </div>
          <MediaGrid
            q={q.trim()}
            empty={<p className="text-sm text-muted-foreground">{q.trim() ? 'No file matches.' : 'The library is empty.'}</p>}
            render={(media) => (
              <button type="button" className="block w-full rounded-md text-left" onClick={() => take(media)}>
                <Picture src={media.url} alt={media.alternativeText} className="h-28 w-full" />
                <MediaCaption media={media} />
              </button>
            )}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
