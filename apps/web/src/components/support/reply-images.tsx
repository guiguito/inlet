import { PaperclipIcon, XIcon } from 'lucide-react';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { inboxApi, isImage, type SupportFile } from '@/lib/support-inbox';
import { errorText } from '@/components/email/parts';
import { formatBytes, pluralize } from '@/lib/format';
import { boxOf, storeKey, write, type DraftKind, type Place } from './drafts';
import { keyed } from './keyed-store';
import { withoutDirection } from './parts';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const IMAGE_BYTES_MAX = 10 * 1024 * 1024;
/** SU-081: of all that goes with a reply, as an email takes it. */
const FILES_BYTES_MAX = 10_000_000;
/** What this page sent up, to show it: an image that no entry holds yet cannot be asked for (SU-038). */
const previews = new Map<string, string>();

/** How many are on their way up, by box: whoever leaves and comes back finds that a reply is not whole yet. */
const uploads = keyed<number>(0);

/** SU-081: files go up as they are chosen, into the box they were chosen for, wherever the member is by then. `anyFile`: false where the application alone shows them, and images only. */
export function useUploads(place: Place, kind: DraftKind, anyFile: boolean, onProblem: (problem: string | null) => void): { uploading: number; add: (files: File[]) => void } {
  const key = `${storeKey(place)}:${kind}`;
  const uploading = uploads.use(key);
  const add = async (files: File[]) => {
    if (files.length === 0) return;
    const held = boxOf(place)[kind].images;
    const room = SUPPORT_LIMITS.imagesPerReply - held.length - uploading;
    let bytes = held.reduce((sum, one) => sum + (isImage(one) ? 0 : one.bytes), 0);
    const fits = (one: File) => {
      // An image weighs less once it is encoded again: the server counts it, as it does the sum of all.
      if (IMAGE_TYPES.includes(one.type)) return one.size <= IMAGE_BYTES_MAX;
      if (!anyFile || bytes + one.size > FILES_BYTES_MAX) return false;
      bytes += one.size;
      return true;
    };
    const taken = files.filter(fits).slice(0, Math.max(0, room));
    const most = SUPPORT_LIMITS.imagesPerReply;
    onProblem(taken.length === files.length ? null : anyFile ? `Attach at most ${most} files, of ${formatBytes(FILES_BYTES_MAX)} in all.` : `Attach PNG, JPEG or WebP images of at most ${formatBytes(IMAGE_BYTES_MAX)}, ${most} at most.`);
    uploads.set(key, uploads.get(key) + taken.length);
    for (const one of taken) {
      try {
        const file = await inboxApi.upload(place.databaseId, one, place.userId);
        if (isImage(file)) previews.set(file.id, URL.createObjectURL(one));
        write(place, kind, { images: [...boxOf(place)[kind].images, file] });
      } catch (error) {
        onProblem(`${withoutDirection(one.name)} was not attached. ${errorText(error)}`);
      }
      uploads.set(key, uploads.get(key) - 1);
    }
  };
  return { uploading, add: (files) => void add(files) };
}

export function AttachedFiles({ files, uploading, onRemove }: { files: SupportFile[]; uploading: number; onRemove: ((file: SupportFile) => void) | null }) {
  if (files.length === 0 && uploading === 0) return null;
  const images = files.every(isImage);
  return (
    <ul aria-label={images ? 'Attached images' : 'Attached files'} className="flex flex-wrap gap-2">
      {files.map((file) => {
        const name = withoutDirection(file.name);
        return (
          <li key={file.id} className="relative max-w-full">
            {previews.has(file.id) ? (
              <img src={previews.get(file.id)} alt={name} title={name} className="size-14 rounded-md border object-cover" />
            ) : (
              <span className="flex h-14 max-w-56 items-center gap-2 rounded-md border bg-card px-2.5 text-xs" title={name}>
                {isImage(file) ? null : <PaperclipIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />}
                <span className="min-w-0">
                  <span className="block truncate">{name}</span>
                  {isImage(file) ? null : <span className="numeric block text-muted-foreground">{formatBytes(file.bytes)}</span>}
                </span>
              </span>
            )}
            {onRemove ? (
              <button type="button" aria-label={`Remove ${name}`} className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full border bg-popover shadow-xs hover:bg-accent" onClick={() => onRemove(file)}>
                <XIcon className="size-3" />
              </button>
            ) : null}
          </li>
        );
      })}
      {uploading > 0 ? (
        <li role="status" className="flex h-14 items-center text-[13px] text-muted-foreground">
          Attaching {pluralize(uploading, images ? 'image' : 'file')}
        </li>
      ) : null}
    </ul>
  );
}
