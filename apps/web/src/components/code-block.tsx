import { useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

/** Code to read or paste, with the button that copies it. `label` completes "Copy …". */
export function CodeBlock({ code, label, testId, className }: { code: string; label: string; testId?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be refused; the code stays selectable either way.
    }
  };
  return (
    // The button stands beside the code, which scrolls under nothing.
    <div className={cn('flex items-start rounded-md border bg-rail', className)}>
      <pre data-testid={testId} tabIndex={0} className="min-w-0 flex-1 overflow-x-auto rounded-md p-4 font-mono text-[12.5px] leading-relaxed">
        {code}
      </pre>
      <Button type="button" variant="outline" size="icon-sm" className="m-2 shrink-0" onClick={copy} aria-label={copied ? 'Copied' : `Copy ${label}`}>
        {copied ? <CheckIcon className="text-success" /> : <CopyIcon />}
      </Button>
    </div>
  );
}

/** One snippet at a time, chosen by runtime: a reader has one runtime, not seven. */
export function RuntimeSnippets({ snippets, testIdPrefix }: { snippets: readonly { runtime: string; code: string; note?: string | undefined }[]; testIdPrefix?: string }) {
  return (
    // Keyed by position: the value becomes part of an ID, and a runtime's name has spaces.
    <Tabs defaultValue="0">
      <TabsList aria-label="Runtime">
        {snippets.map(({ runtime }, index) => (
          <TabsTrigger key={runtime} value={String(index)}>
            {runtime}
          </TabsTrigger>
        ))}
      </TabsList>
      {snippets.map(({ runtime, code, note }, index) => (
        <TabsContent key={runtime} value={String(index)} className="mt-4 space-y-3">
          {note ? <p className="max-w-[72ch] text-[13px] text-muted-foreground">{note}</p> : null}
          <CodeBlock code={code} label={`the ${runtime} snippet`} {...(testIdPrefix ? { testId: `${testIdPrefix}${runtime}` } : {})} />
        </TabsContent>
      ))}
    </Tabs>
  );
}
