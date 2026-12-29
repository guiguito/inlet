import { useState } from 'react';
import { PlusIcon, TrashIcon } from 'lucide-react';
import { Field } from '@/components/email/parts';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { languageName } from '@/lib/format';

export const languageWords = (code: string) => languageName(code) ?? code;

/** One text in each language (SU-061, SU-086). `kept`: a language that is not to be removed. `onShown`: the one being read or written, for a preview beside. */
export function TextsByLanguage({ texts, max, rows, editable, kept, onChange, onShown }: { texts: Record<string, string>; max: number; rows: number; editable: boolean; kept?: string; /** Undefined: it is removed. */ onChange: (code: string, text: string | undefined) => void; onShown?: (code: string) => void }) {
  const [language, setLanguage] = useState('');
  const codes = Object.keys(texts);
  const adds = languageName(language) !== null && !codes.some((code) => code.toLowerCase() === language.trim().toLowerCase());
  return (
    <>
      {codes.map((code) => (
        <div key={code} className="space-y-1.5">
          <Field label={`Text in ${languageWords(code)}`}>
            {(id) => <Textarea id={id} rows={rows} value={texts[code]} maxLength={max} lang={code} disabled={!editable} onFocus={() => onShown?.(code)} onChange={(event) => (onShown?.(code), onChange(code, event.target.value))} />}
          </Field>
          {editable && codes.length > 1 && code !== kept ? (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 text-muted-foreground"
              onClick={() => {
                onChange(code, undefined);
                onShown?.(codes.find((one) => one !== code)!);
              }}
              type="button"
            >
              <TrashIcon />
              Remove {languageWords(code)}
            </Button>
          ) : null}
        </div>
      ))}
      {editable ? (
        <Field label="Another language" hint={languageName(language) ?? 'A language code, such as fr or pt-BR.'}>
          {(id, hint) => (
            <div className="flex max-w-sm gap-2">
              <Input id={id} value={language} maxLength={35} spellCheck={false} autoCapitalize="none" aria-describedby={hint} onChange={(event) => setLanguage(event.target.value)} />
              <Button
                type="button"
                variant="outline"
                disabled={!adds}
                onClick={() => {
                  const code = Intl.getCanonicalLocales(language.trim())[0]!;
                  onChange(code, '');
                  onShown?.(code);
                  setLanguage('');
                }}
              >
                <PlusIcon />
                Add the language
              </Button>
            </div>
          )}
        </Field>
      ) : null}
    </>
  );
}
