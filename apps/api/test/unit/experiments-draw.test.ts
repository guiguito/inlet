import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileTemplate, type ConfigTemplate } from '@inlet/shared';
import { EventStore } from '../../src/db/clickhouse.js';
import { SqlParams } from '../../src/services/analytics-query.js';
import { bucketSql, drawnVariantSql } from '../../src/services/experiments/enrol.js';
import { TEST_CLICKHOUSE_DATABASE, TEST_ENV } from '../setup/config.js';

/** Experiments EX-012: the event store draws a unit as Remote Config B.3 does. Otherwise every unit of a split is in the wrong group, or in none. */

const SALT = 'abcdefgh12345678';

describe('the draw, in the event store', () => {
  let store: EventStore;
  beforeAll(async () => {
    store = new EventStore({ url: TEST_ENV.INLET_CLICKHOUSE_URL, database: TEST_CLICKHOUSE_DATABASE, migrate: false, log: pino({ level: 'silent' }) });
    await store.connect();
  });
  afterAll(() => store.close());

  it('has the buckets of B.3', async () => {
    const p = new SqlParams();
    const units = ['0192f5a0-0000-7000-8000-000000000001', 'user-42', 'Zoé'];
    const rows = await store.query<{ b: number }>(`SELECT ${bucketSql('unit', SALT, p)} AS b FROM (SELECT arrayJoin(${p.add(units, 'Array(String)')}) AS unit)`, p.values);
    expect(rows.map((row) => Number(row.b))).toEqual([8996, 637, 5888]);
  });

  it.each([[[5000, 5000]], [[9000, 1000]], [[1, 9999]], [[2000, 3000, 1, 4999]]])('gives each unit the variant compileTemplate does, for the weights %j', async (weights) => {
    const variants = weights.map((weight, at) => ({ key: `v'${at}`, weight }));
    for (const unit of ['installation', 'user'] as const) {
      const ids = Array.from({ length: 1000 }, (_, at) => (unit === 'installation' ? randomUUID() : `${['user', 'Zoé', '名前', "o'x\\"][at % 4]}-${at}`));
      const template = {
        parameters: [{ key: 'copy', type: 'string', default: '', live: false, conditional: [{ condition: 'cnd_9r3v8w2n6h5j', variant: variants[0]!.key, value: 'x' }] }],
        conditions: [{ id: 'cnd_9r3v8w2n6h5j', name: 'Copy', kind: 'split', rules: [], unit, salt: SALT, experiment: 'copy', variants }],
      } as unknown as ConfigTemplate;
      const config = compileTemplate(template);
      const expected = ids.map((id) => config.resolve(config.evaluate(unit === 'installation' ? { installationId: id } : { userId: id }, 0)).experiments.copy);
      expect(expected).not.toContain(undefined);
      const p = new SqlParams();
      const type = unit === 'installation' ? 'Array(UUID)' : 'Array(String)';
      const rows = await store.query<{ v: string }>(`SELECT ${drawnVariantSql('unit', SALT, variants, p)} AS v FROM (SELECT arrayJoin(${p.add(ids, type)}) AS unit)`, p.values);
      expect(rows.map((row) => row.v)).toEqual(expected);
    }
  });
});
