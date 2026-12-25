import type { ReactNode } from 'react';
import { savedReplyGaps } from '@inlet/shared/support-core';
import { parseReply, type ReplyInline } from '@inlet/shared/support-markdown';

/** The values left to fill in a saved reply (SU-086), told apart from what was written. */
const BRACES = /(\{\{[^{}]*\}\})/;
const withGaps = (text: string): ReactNode[] =>
  text.split(BRACES).map((part, index) =>
    savedReplyGaps(part).length > 0 ? (
      <mark key={index} className="rounded-sm bg-warning/25 px-0.5 text-foreground outline outline-warning/60">
        {part}
      </mark>
    ) : (
      part
    ),
  );

const inline = (nodes: ReplyInline[]): ReactNode[] =>
  nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return <span key={index}>{withGaps(node.text)}</span>;
      case 'code':
        return (
          <code key={index} className="rounded-sm bg-secondary px-1 font-mono text-[12.5px]">
            {node.text}
          </code>
        );
      case 'bold':
        return <strong key={index}>{inline(node.children)}</strong>;
      case 'italic':
        return <em key={index}>{inline(node.children)}</em>;
      case 'link':
        return (
          <a key={index} href={node.href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
            {inline(node.children)}
          </a>
        );
    }
  });

/** A reply or a note as it is shown (SU-081): nodes, never HTML, so what anybody wrote stays text. */
export function ReplyMarkdown({ markdown }: { markdown: string }) {
  return (
    <div className="space-y-3 whitespace-pre-wrap break-words text-sm leading-relaxed">
      {parseReply(markdown).map((block, index) => {
        if (block.type === 'paragraph') return <p key={index}>{inline(block.children)}</p>;
        if (block.type === 'quote')
          return (
            <blockquote key={index} className="border-l-2 pl-3 text-muted-foreground">
              {inline(block.children)}
            </blockquote>
          );
        if (block.type === 'code')
          return (
            <pre key={index} tabIndex={0} className="overflow-x-auto rounded-md border bg-rail p-3 font-mono text-[12.5px]">
              {block.text}
            </pre>
          );
        const List = block.ordered ? 'ol' : 'ul';
        return (
          <List key={index} className={block.ordered ? 'list-decimal space-y-1 pl-5' : 'list-disc space-y-1 pl-5'}>
            {block.items.map((item, at) => (
              <li key={at}>{inline(item)}</li>
            ))}
          </List>
        );
      })}
    </div>
  );
}
