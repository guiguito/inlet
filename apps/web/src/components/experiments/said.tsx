import type { ComponentProps } from 'react';
import type { VariantVerdict } from '@inlet/shared';

/** A sentence of the server as it is, with what it names in backticks set as code. Nothing in it is written again. */
export function Said({ children }: { children: string }) {
  return (
    <>
      {children.split(/`([^`]*)`/).map((part, index) =>
        index % 2 ? (
          <code key={index} className="font-mono text-[0.9em]">
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

/**
 * What is said of each variant beside control, by the sentence of the server. Of several, each begins with its variant, which not every
 * sentence names; data that is not to be read is said once, whoever is asked about.
 */
export function Verdicts({ of, before, ...paragraph }: { of: readonly VariantVerdict[]; before?: string } & Omit<ComponentProps<'p'>, 'children'>) {
  const shown = of.some(({ verdict }) => verdict === 'untrusted') ? of.slice(0, 1) : of;
  return shown.map(({ variant, sentence }) => (
    <p key={variant} {...paragraph}>
      {before}
      <Said>{shown.length > 1 ? `\`${variant}\`: ${sentence}` : sentence}</Said>
    </p>
  ));
}
