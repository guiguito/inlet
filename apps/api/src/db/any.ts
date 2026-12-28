import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** `inArray` for a list that no limit bounds: one parameter, where that has one for each value and PostgreSQL takes 65,535 of them in a query. */
export const isAnyOf = (column: AnyPgColumn, values: readonly (string | number)[]): SQL => sql`${column} = any(${sql.param([...values])}::${sql.raw(column.getSQLType())}[])`;
