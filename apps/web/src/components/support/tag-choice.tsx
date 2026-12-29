import { useId } from 'react';
import type { SupportTag } from '@/lib/api';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { TagDot } from './parts';

/** Tags that something puts on a conversation by itself (SU-052, SU-086). Nothing while there is none. */
export function TagChoice({ legend, tags, chosen, disabled = false, onChange }: { legend: string; tags: SupportTag[]; chosen: string[]; disabled?: boolean; onChange: (tagIds: string[]) => void }) {
  const ids = useId();
  if (tags.length === 0) return null;
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2.5">
        {tags.map((tag) => (
          <div key={tag.id} className="flex items-center gap-2">
            <Checkbox id={`${ids}-${tag.id}`} checked={chosen.includes(tag.id)} disabled={disabled} onCheckedChange={(on) => onChange(on ? [...chosen, tag.id] : chosen.filter((id) => id !== tag.id))} />
            <Label htmlFor={`${ids}-${tag.id}`} className="flex items-center gap-1.5 font-normal">
              <TagDot color={tag.color} />
              {tag.name}
            </Label>
          </div>
        ))}
      </div>
    </fieldset>
  );
}
/** They have no order: one that was ticked and unticked again is no change. */
export const sameTags = (a: string[], b: string[]) => a.toSorted().join() === b.toSorted().join();
