import { useRef } from 'react';
import { groupSizes, type Content, type SendingTest } from '@inlet/shared/email';
import { copyOf, sameValue } from '@/lib/email-blocks';
import { Input } from '@/components/ui/input';
import { calledLanguage } from './message-words';
import { Field, Toggle } from './parts';
import { SpanInput } from './plan-field';
import { NumberInput, people } from './sending-parts';

/** Two versions tested against each other (EM-617, EM-618). A is the campaign as it is written; B is what differs. */

const WHAT = { subject: 'The subject', sender_name: 'The name of the sender', content: 'The whole message' } as const;
/** EM-618, A.3. */
const TELLS_FROM = 30;

const sharesOf = ({ sharePercent, splitPercent, choose }: SendingTest) => ({ sharePercent, splitPercent, choose });

export function TestField({ test, onChange, content, count, heldOut, hasGoal, disabled }: { test: SendingTest | null; onChange: (test: SendingTest | null) => void; content: Content; /** Who receives it, and who is held out. */ count: number | null; heldOut: number; hasGoal: boolean; disabled: boolean }) {
  const shared = test ? sharesOf(test) : ({ sharePercent: 20, splitPercent: 50, choose: 'person' } as const);
  // EM-405: what was written of a B is kept while the page is open, whatever is chosen meanwhile.
  const written = useRef<{ [What in SendingTest['what']]?: Extract<SendingTest, { what: What }>['b'] }>({});
  const last = useRef(test);
  const copied = () => Object.fromEntries(Object.entries(content).map(([language, edition]) => [language, copyOf(edition)]));
  /** What a B of its own content began as. While it is still that, nobody has written in it: turning the test on again copies A as it is then, in place of a stale copy. */
  const began = useRef<Content | null>(null);
  if (began.current === null && test?.what === 'content' && sameValue(test.b.content, content)) began.current = copied();
  if (test) {
    last.current = test;
    Object.assign(written.current, { [test.what]: test.b });
  }
  const fresh = (what: SendingTest['what']): SendingTest => (what === 'subject' ? { what, b: { subjects: {} }, ...shared } : what === 'sender_name' ? { what, b: { senderName: '' }, ...shared } : { what, b: { content: copied() }, ...shared });
  /** The B that was written, or else a new one. */
  const begin = (what: SendingTest['what'], shares: Pick<SendingTest, 'sharePercent' | 'splitPercent' | 'choose'> = shared): SendingTest => {
    const before = written.current[what];
    if (before && !(what === 'content' && sameValue((before as { content: Content }).content, began.current))) return { what, b: before, ...shares } as SendingTest;
    if (what === 'content') began.current = copied();
    return { ...fresh(what), ...shares };
  };
  const by = test === null || test.choose === 'person' ? 'person' : test.choose.by;
  const sizes = test && count !== null ? groupSizes(count, { holdoutPercent: 0, sharePercent: test.sharePercent, splitPercent: test.splitPercent }) : null;
  return (
    <div className="space-y-5" data-testid="test-field">
      <Toggle checked={test !== null} disabled={disabled} onChange={(on) => onChange(on ? begin(last.current?.what ?? 'subject', last.current ? sharesOf(last.current) : shared) : null)} label="Test two versions" explains="Some receive A, some B, and everybody else the one that did better." />
      {test ? (
        <fieldset disabled={disabled} className="min-w-0 space-y-4">
          <Field label="What differs in version B" className="max-w-md">
            {(id) => (
              <select id={id} className="select-native w-full" value={test.what} onChange={(event) => onChange(begin(event.target.value as SendingTest['what']))}>
                {Object.entries(WHAT).map(([value, words]) => (
                  <option key={value} value={value}>
                    {words}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {test.what === 'subject' ? (
            Object.keys(content).map((language) => (
              <Field key={language} label={Object.keys(content).length === 1 ? 'Subject of version B' : `Subject of version B, ${calledLanguage(language)}`} hint={content[language]!.subject ? `Version A: ${content[language]!.subject}` : undefined}>
                {(id, hint) => <Input id={id} dir="auto" maxLength={500} aria-describedby={hint} value={test.b.subjects[language] ?? ''} onChange={(event) => onChange({ ...test, b: { subjects: { ...test.b.subjects, [language]: event.target.value } } })} />}
              </Field>
            ))
          ) : test.what === 'sender_name' ? (
            <Field label="Sender name of version B">{(id) => <Input id={id} dir="auto" maxLength={500} value={test.b.senderName} onChange={(event) => onChange({ ...test, b: { senderName: event.target.value } })} />}</Field>
          ) : (
            <p className="text-sm">Write it with the message above: choose Version B over the editor. It began as a copy of A.</p>
          )}
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label="Share of the test, in %">{(id) => <NumberInput id={id} min={1} max={100} value={test.sharePercent} onValue={(sharePercent) => onChange({ ...test, sharePercent })} />}</Field>
            <Field label="Of those, who receive A, in %">{(id) => <NumberInput id={id} min={10} max={90} value={test.splitPercent} onValue={(splitPercent) => onChange({ ...test, splitPercent })} />}</Field>
          </div>
          {sizes ? (
            <div className="space-y-1 text-sm" data-testid="test-sizes">
              <p className="numeric">
                <span className="font-medium">
                  {sizes.a.toLocaleString()} receive A and {sizes.b.toLocaleString()} receive B.
                </span>{' '}
                {count! > sizes.test ? `The ${people(count! - sizes.test)} left wait for the version that wins.` : 'Nobody is left to wait for the version that wins.'}
              </p>
              {Math.min(sizes.a, sizes.b) < TELLS_FROM ? <p className="text-muted-foreground">With fewer than {TELLS_FROM} people for a version, nobody can tell which is better.</p> : null}
              {heldOut > 0 ? <p className="text-muted-foreground">Those held out are in neither.</p> : null}
            </div>
          ) : null}
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <Field label="Who chooses the version that wins" hint={by === 'clicks' ? 'Only people who accept individual tracking are counted. Sending is refused when fewer than 30 of them are expected for a version.' : by === 'goal' && !hasGoal ? 'Set a goal below: sending is refused without one.' : by === 'person' ? 'The others wait until somebody chooses on this page.' : undefined}>
              {(id, hint) => (
                <select id={id} className="select-native w-full" aria-describedby={hint} value={by} onChange={(event) => onChange({ ...test, choose: event.target.value === 'person' ? 'person' : { by: event.target.value as 'goal' | 'clicks', afterHours: test.choose === 'person' ? 4 : test.choose.afterHours } })}>
                  <option value="person">Somebody of your team</option>
                  <option value="goal">Whichever leads more people to the goal</option>
                  <option value="clicks">Whichever more people click</option>
                </select>
              )}
            </Field>
            {test.choose === 'person' ? null : <SpanInput label="Decided this long after the test left" minutes={test.choose.afterHours * 60} max={168 * 60} units={['hours', 'days']} disabled={disabled} onChange={(minutes) => test.choose !== 'person' && onChange({ ...test, choose: { ...test.choose, afterHours: minutes / 60 } })} />}
          </div>
          {by === 'person' ? null : <p className="text-[13px] text-muted-foreground">When nobody can tell, the others receive A, and the page says so. You can choose before.</p>}
        </fieldset>
      ) : null}
    </div>
  );
}
