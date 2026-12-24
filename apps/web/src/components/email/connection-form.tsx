import { useId, useState } from 'react';
import { ApiError } from '@/lib/api';
import type { ProviderField, ProviderForm, SettingValue } from '@/lib/email-delivery';
import { CodeBlock } from '@/components/code-block';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Field } from './parts';

/** The settings of a provider, drawn from its form (EM-200, EM-216): nothing here knows which provider it is. */

/** As they are typed: a number field can be empty. */
export type Typed = Record<string, string | boolean>;

export const typedFrom = (fields: ProviderField[], saved: Record<string, unknown> = {}): Typed =>
  Object.fromEntries(fields.map(({ name, kind, store }) => [name, kind === 'checkbox' ? saved[name] === true : store === 'settings' && saved[name] != null ? String(saved[name]) : '']));

/** What to send: only what differs from `before`, and `null` to clear. A credential of several parts goes whole. */
export function settingsFrom(fields: ProviderField[], typed: Typed, before: Typed): Record<string, SettingValue> {
  const replaced = fields.some(({ name, store }) => store === 'credential' && String(typed[name] ?? '').trim() !== '');
  return Object.fromEntries(
    fields
      .filter(({ name, store }) => typed[name] !== undefined && (store === 'credential' ? replaced : typed[name] !== before[name]))
      .map(({ name, kind }): [string, SettingValue] => {
        const value = typed[name]!;
        return [name, typeof value === 'boolean' ? value : value.trim() === '' ? null : kind === 'number' ? Number(value) : value.trim()];
      }),
  );
}

const needed = (field: ProviderField, typed: Typed) => field.required === true && !(field.unless !== undefined && typed[field.unless] === true);
export const complete = (fields: ProviderField[], typed: Typed) => fields.every((field) => !needed(field, typed) || typed[field.name] === true || String(typed[field.name] ?? '').trim() !== '');

/** `adding`: what setting up events fills in is put aside, for whoever has set them up already. */
export function ProviderFields({ fields, typed, onChange, error, adding = false }: { fields: ProviderField[]; typed: Typed; /** Only what is being typed. */ onChange: (patch: Typed) => void; error: unknown; adding?: boolean }) {
  const [shown, setShown] = useState(false);
  const lists = useId();
  const problems = error instanceof ApiError ? new Map(error.details.map(({ path, message }) => [path, message])) : new Map<string, string>();
  // One that another answer makes useless is not asked for.
  const asked = fields.filter(({ unless }) => unless === undefined || typed[unless] !== true);
  const later = asked.filter(({ bySetUp }) => adding && bySetUp);
  const drawn = (some: ProviderField[]) =>
    some.map((field) => {
      const { name, label, help, kind, store, options, placeholder, min, max } = field;
      const problem = problems.get(`settings.${name}`);
      const value = typed[name];
      const set = (next: string | boolean) => onChange({ [name]: next });
      if (kind === 'checkbox') {
        return (
          <div key={name} className="flex items-start gap-2.5">
            <Checkbox id={`setting-${name}`} className="mt-0.5" checked={value === true} aria-describedby={`setting-${name}-hint`} onCheckedChange={(checked) => set(checked === true)} />
            <div className="space-y-0.5">
              <Label htmlFor={`setting-${name}`}>{label}</Label>
              <p id={`setting-${name}-hint`} className="text-[13px] text-muted-foreground">
                {help}
              </p>
            </div>
          </div>
        );
      }
      const secret = store !== 'settings';
      return (
        <Field key={name} label={needed(field, typed) ? label : `${label} (optional)`} hint={<>{help}{problem ? <span className="block text-destructive">{problem}</span> : null}</>}>
          {(id, hint) =>
            kind === 'select' ? (
              <select id={id} className="select-native w-full" aria-describedby={hint} value={String(value ?? '')} onChange={(event) => set(event.target.value)}>
                <option value="">Choose</option>
                {options?.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            ) : (
              <>
                <Input
                  id={id}
                  list={options ? `${lists}-${name}` : undefined}
                  type={kind === 'number' ? 'number' : secret && !shown ? 'password' : 'text'}
                  className={kind === 'number' ? undefined : 'font-mono text-[12.5px]'}
                  autoComplete={secret ? 'new-password' : options ? undefined : 'off'}
                  spellCheck={false}
                  aria-describedby={hint}
                  aria-invalid={problem !== undefined}
                  placeholder={placeholder}
                  min={min}
                  max={max}
                  value={String(value ?? '')}
                  onChange={(event) => set(event.target.value)}
                />
                {options ? (
                  <datalist id={`${lists}-${name}`}>
                    {options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </datalist>
                ) : null}
              </>
            )
          }
        </Field>
      );
    });
  return (
    <>
      {drawn(asked.filter((field) => !later.includes(field)))}
      {later.length > 0 ? (
        <details open={later.some(({ name }) => problems.has(`settings.${name}`)) || undefined}>
          <summary className="text-sm font-medium">Its events are set up already</summary>
          <div className="space-y-4 pt-3">
            <p className="text-[13px] text-muted-foreground">Leave this empty if you do not know what it is. Inlet sets events up with you once it is connected.</p>
            {drawn(later)}
          </div>
        </details>
      ) : null}
      {asked.some(({ store }) => store !== 'settings') ? (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          Secrets are stored encrypted and never shown again.
          <Button type="button" variant="ghost" size="sm" aria-pressed={shown} onClick={() => setShown(!shown)}>
            {shown ? 'Hide what I pasted' : 'Show what I pasted'}
          </Button>
        </p>
      ) : null}
    </>
  );
}

/** EM-200: how to get the credential, what each feature asks of it, and the smallest policy that grants it. */
export function Permissions({ form }: { form: ProviderForm }) {
  const features = (
    <ul className="divide-y rounded-md border text-[13px]">
      {form.permissions.map(({ feature, permissions, policy }) => (
        <li key={feature} className="px-3 py-2">
          {policy ? (
            <details>
              <summary className="font-medium">{feature}</summary>
              <div className="space-y-2 pb-1 pt-2">
                <p className="break-words font-mono text-xs text-muted-foreground">{permissions.join(', ')}</p>
                <CodeBlock code={policy} label={`the policy for ${feature}`} className="[&_pre]:max-h-60 [&_pre]:overflow-y-auto" />
              </div>
            </details>
          ) : (
            <>
              <span className="font-medium">{feature}:</span> {permissions.join(', ')}
            </>
          )}
        </li>
      ))}
    </ul>
  );
  return (
    <div className="space-y-4">
      <ol className="list-decimal space-y-2 pl-5 text-sm">
        {form.credentialSteps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {form.policy ? (
        <>
          <div className="space-y-2">
            <CodeBlock code={form.policy} label="the whole policy" className="[&_pre]:max-h-60 [&_pre]:overflow-y-auto" />
            <p className="text-[13px] text-muted-foreground">That is the smallest policy that covers everything. Inlet works with less, and then says what it cannot do or check.</p>
          </div>
          <details>
            <summary className="text-sm font-medium">What each part of the policy is for</summary>
            <div className="pt-3">{features}</div>
          </details>
        </>
      ) : (
        <div className="space-y-2">
          <p className="text-[13px] text-muted-foreground">What each permission is for:</p>
          {features}
        </div>
      )}
    </div>
  );
}
