import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
export { schema };

export type DbHandle = { db: Db; pool: Pool };

/** A lost connection that nobody listens to ends the process. The query it breaks says so, and the next one opens another. */
const heard = () => undefined;

/**
 * Column names are declared explicitly in schema.ts, so no casing strategy is set.
 *
 * JIT is off, as PostgreSQL 19 has it: compiling a worker's look at a long queue costs far more than the look
 * (DECISIONS 37.17). Said after connecting, since a pooler such as PgBouncer refuses it as a startup option.
 * One that pools by transaction may not bring it to the connection of the next query: `runMigrations` says it for the role.
 */
export function createDb(connectionString: string): DbHandle {
  const pool = new Pool({
    connectionString,
    max: 10,
    onConnect: async (client) => {
      // One lost between two queries of a transaction, when the pool does not listen.
      client.on('error', heard);
      await client.query('set jit = off');
    },
  });
  // One lost while idle, or before it was ever given: a restart of PostgreSQL closes them all.
  pool.on('error', heard);
  return { db: drizzle({ client: pool, schema }), pool };
}
