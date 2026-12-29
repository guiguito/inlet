import { readFile, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { examples } from './godot-examples.js';

const fileOf = (name: string) => new URL(`../../godot/tests/examples/${name}.json`, import.meta.url);
const all = await examples();
const written = (name: string) => `[\n${all[name]!.map((one) => JSON.stringify(one)).join(',\n')}\n]\n`;

it('has the examples that the shared code gives today', async () => {
  for (const name of Object.keys(all)) {
    if (process.env.WRITE_EXAMPLES) await writeFile(fileOf(name), written(name));
    expect(await readFile(fileOf(name), 'utf8').catch(() => ''), `${name}.json is not what the shared code answers: npm run godot:examples, then make the Godot SDK agree`).toBe(written(name));
  }
});

const outs = (name: string) => all[name]!.map(({ out }) => out as { ok?: boolean; code?: string; codes?: string[]; warnings?: { code: string }[] });

it('has an example for every reason an event is refused by its content', () => {
  expect(new Set(outs('events').flatMap(({ code }) => code ?? []))).toEqual(new Set(['invalid_event', 'missing_identity', 'event_too_large']));
  expect(new Set(outs('events').flatMap(({ warnings }) => warnings ?? []).map(({ code }) => code))).toEqual(new Set(['truncated', 'placeholder_user_id']));
});

it('has an example for every reason an answer is refused', async () => {
  const source = await readFile(new URL('../../shared/src/feedback-core.ts', import.meta.url), 'utf8');
  const codes = [...source.matchAll(/(?:code: |invalid\(\s*)'([a-z_]+)'/g)].map(([, code]) => code!);
  const met = new Set(outs('answers').flatMap(({ codes: found }) => found ?? []));
  expect([...new Set(codes)].filter((code) => !met.has(code))).toEqual([]);
});
