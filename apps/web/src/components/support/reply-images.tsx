import { XIcon } from 'lucide-react';
import { SUPPORT_LIMITS } from '@inlet/shared/support-core';
import { inboxApi, type SupportImage } from '@/lib/support-inbox';
import { errorText } from '@/components/email/parts';
import { formatBytes, pluralize } from '@/lib/format';
import { boxOf, storeKey, write, type DraftKind, type Place } from './drafts';
import { keyed } from './keyed-store';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const IMAGE_BYTES_MAX = 10 * 1024 * 1024;
/** What this page sent up, to show it: an image that no entry holds yet cannot be asked for (SU-038). */
const previews = new Map<string, string>();

/** How many are on their way up, by box: whoever leaves and comes back finds that a reply is not whole yet. */
const uploads = keyed<number>(0);

/** SU-081: images go up as they are chosen, into the box they were chosen for, wherever the member is by then. */
export function useUploads(place: Place, kind: DraftKind, onProblem: (problem: string | null) => void): { uploading: number; add: (files: File[]) => void } {
  const key = `${storeKey(place)}:${kind}`;
  const uploading = uploads.use(key);
  const add = async (files: File[]) => {
    if (files.length === 0) return;
    const room = SUPPORT_LIMITS.imagesPerReply - boxOf(place)[kind].images.length - uploading;
    const taken = files.filter((one) => IMAGE_TYPES.includes(one.type) && one.size <= IMAGE_BYTES_MAX).slice(0, Math.max(0, room));
    onProblem(taken.length < files.length ? `Attach PNG, JPEG or WebP images of at most ${formatBytes(IMAGE_BYTES_MAX)}, ${SUPPORT_LIMITS.imagesPerReply} at most.` : null);
    uploads.set(key, uploads.get(key) + taken.length);
    for (const one of taken) {
      try {
        const image = await inboxApi.upload(place.databaseId, one, place.userId);
        previews.set(image.id, URL.createObjectURL(one));
        write(place, kind, { images: [...boxOf(place)[kind].images, image] });
      } catch (error) {
        onProblem(`${one.name} was not attached. ${errorText(error)}`);
      }
      uploads.set(key, uploads.get(key) - 1);
    }
  };
  return { uploading, add: (files) => void add(files) };
}

export function AttachedImages({ images, uploading, onRemove }: { images: SupportImage[]; uploading: number; onRemove: ((image: SupportImage) => void) | null }) {
  if (images.length === 0 && uploading === 0) return null;
  return (
    <ul aria-label="Attached images" className="flex flex-wrap gap-2">
      {images.map((image) => (
        <li key={image.id} className="relative">
          {previews.has(image.id) ? <img src={previews.get(image.id)} alt={image.name} title={image.name} className="size-14 rounded-md border object-cover" /> : <span className="flex h-14 max-w-40 items-center truncate rounded-md border bg-card px-2 text-xs">{image.name}</span>}
          {onRemove ? (
          <button type="button" aria-label={`Remove ${image.name}`} className="absolute -right-1.5 -top-1.5 grid size-5 place-items-center rounded-full border bg-popover shadow-xs hover:bg-accent" onClick={() => onRemove(image)}>
            <XIcon className="size-3" />
          </button>
          ) : null}
        </li>
      ))}
      {uploading > 0 ? (
        <li role="status" className="flex h-14 items-center text-[13px] text-muted-foreground">
          Attaching {pluralize(uploading, 'image')}
        </li>
      ) : null}
    </ul>
  );
}
