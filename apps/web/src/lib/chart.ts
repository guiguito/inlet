import { useLayoutEffect, useRef, useState } from 'react';

/** The width a chart may draw in, so a drawing fills its panel and its text keeps its size. */
export function useWidth<T extends HTMLElement>(initial = 720): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(initial);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const read = () => setWidth(Math.max(240, Math.round(element.clientWidth)));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

/** Round gridline values from 0 to at or above `max`; whole numbers while `max` holds enough of them. */
export function axisTicks(max: number, count = 4): number[] {
  const rough = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const nice = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= rough)!;
  const step = max >= count ? Math.max(1, Number.isInteger(nice) ? nice : Math.ceil(nice)) : Number.isInteger(max) ? 1 : nice;
  const ticks = [0];
  while (ticks.at(-1)! < max) ticks.push(Number((ticks.length * step).toPrecision(12)));
  return ticks;
}
