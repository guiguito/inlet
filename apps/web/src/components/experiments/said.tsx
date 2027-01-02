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
