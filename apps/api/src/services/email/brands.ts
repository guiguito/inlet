import { and, asc, eq } from 'drizzle-orm';
import { newId } from '@inlet/shared';
import { DEFAULT_BRAND, type Brand } from '@inlet/shared/email';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/index.js';
import { emailBrands, emailMedia, emailSenders, type EmailDatabaseRow } from '../../db/schema.js';
import { apiError } from '../../lib/errors.js';
import { lockEmailDatabase } from './databases.js';
import { emailPublicUrl } from './public-url.js';

/** Brands (EM-425): the look of messages, and from Release 11 of public pages. */

export type BrandRow = typeof emailBrands.$inferSelect;

/** What a request says of a brand; `brandSchema` checked everything but the two files. */
export type BrandPatch = Partial<Omit<Brand, 'logo' | 'icon'>> & { logoMediaId?: string | null | undefined; iconMediaId?: string | null | undefined };

const notFound = () => apiError('not_found', 'That brand does not exist.');

/**
 * The brand as the compiler takes it: the one a request names, else the sender's. Without either, a
 * database's messages have the default look and its name, as when the sender's was deleted just now.
 */
export async function loadBrand(ctx: AppContext, db: Db, database: EmailDatabaseRow, named: string | null | undefined, ofSender: string | null): Promise<Brand> {
  const brandId = named ?? ofSender;
  const [row] = brandId ? await db.select().from(emailBrands).where(and(eq(emailBrands.id, brandId), eq(emailBrands.emailDatabaseId, database.id))).limit(1) : [];
  if (row) return toBrand(ctx, db, database, row);
  if (named) throw notFound();
  return { ...DEFAULT_BRAND, name: database.name };
}

async function toBrand(ctx: AppContext, db: Db, database: EmailDatabaseRow, row: BrandRow): Promise<Brand> {
  const file = async (id: string | null) => {
    if (id === null) return null;
    const [media] = await db.select({ key: emailMedia.publicKey, alt: emailMedia.alternativeText }).from(emailMedia).where(eq(emailMedia.id, id)).limit(1);
    return media ? { url: emailPublicUrl(ctx, database, `/m/${media.key}`), alt: media.alt } : null;
  };
  return {
    name: row.name,
    logo: await file(row.logoMediaId),
    icon: (await file(row.iconMediaId))?.url ?? null,
    light: row.light,
    dark: row.dark,
    typeface: row.typeface,
    headerAlign: row.headerAlignment,
    cornerRadius: row.cornerRadius,
    links: row.links as Brand['links'],
    footerText: row.footerText,
    sentWithInlet: row.sentWithInlet,
  };
}

/** A brand that is being written, as messages would show it: nothing is stored (EM-425, EM-441). */
export async function draftBrand(ctx: AppContext, database: EmailDatabaseRow, input: BrandPatch & { name: string }): Promise<Brand> {
  const { logo, icon, headerAlign, ...defaults } = DEFAULT_BRAND;
  const set = await columns(ctx.db, database.id, input);
  return toBrand(ctx, ctx.db, database, { logoMediaId: null, iconMediaId: null, ...defaults, headerAlignment: headerAlign, ...set } as BrandRow);
}

async function view(ctx: AppContext, db: Db, database: EmailDatabaseRow, row: BrandRow) {
  const brand = await toBrand(ctx, db, database, row);
  const senders = await db.select({ id: emailSenders.id, label: emailSenders.label }).from(emailSenders).where(eq(emailSenders.brandId, row.id)).orderBy(asc(emailSenders.label));
  return { id: row.id, ...brand, logoMediaId: row.logoMediaId, iconMediaId: row.iconMediaId, usedBySenders: senders, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export async function listBrands(ctx: AppContext, database: EmailDatabaseRow) {
  const rows = await ctx.db.select().from(emailBrands).where(eq(emailBrands.emailDatabaseId, database.id)).orderBy(asc(emailBrands.createdAt), asc(emailBrands.id));
  return Promise.all(rows.map((row) => view(ctx, ctx.db, database, row)));
}

export async function readBrand(ctx: AppContext, database: EmailDatabaseRow, brandId: string) {
  const [row] = await ctx.db.select().from(emailBrands).where(and(eq(emailBrands.id, brandId), eq(emailBrands.emailDatabaseId, database.id))).limit(1);
  if (!row) throw notFound();
  return view(ctx, ctx.db, database, row);
}

/** The columns a patch sets. A file of another database is refused as one that does not exist. */
async function columns(db: Db, databaseId: string, patch: BrandPatch) {
  for (const field of ['logoMediaId', 'iconMediaId'] as const) {
    const id = patch[field];
    if (!id) continue;
    const [media] = await db.select({ id: emailMedia.id }).from(emailMedia).where(and(eq(emailMedia.id, id), eq(emailMedia.emailDatabaseId, databaseId))).for('key share').limit(1);
    if (!media) throw apiError('validation_failed', 'That file is not in the library of this email database.', [{ path: field, code: 'unknown_media', message: `${id} is not in the library.` }]);
  }
  const { headerAlign, ...rest } = patch;
  return { ...rest, ...(headerAlign === undefined ? {} : { headerAlignment: headerAlign }) };
}

export async function createBrand(ctx: AppContext, database: EmailDatabaseRow, input: BrandPatch & { name: string }) {
  const { logo, icon, headerAlign, ...defaults } = DEFAULT_BRAND;
  return ctx.db.transaction(async (tx) => {
    await lockEmailDatabase(tx, database.id);
    const set = await columns(tx, database.id, input);
    const [row] = await tx
      .insert(emailBrands)
      .values({ id: newId('emailBrand'), emailDatabaseId: database.id, ...defaults, headerAlignment: headerAlign, ...set, name: input.name } as typeof emailBrands.$inferInsert)
      .returning();
    return view(ctx, tx, database, row!);
  });
}

/** Changes the look of what is compiled from now on, and of nothing published or scheduled (EM-453). */
export async function updateBrand(ctx: AppContext, database: EmailDatabaseRow, brandId: string, patch: BrandPatch) {
  return ctx.db.transaction(async (tx) => {
    const set = await columns(tx, database.id, patch);
    const [row] = await tx
      .update(emailBrands)
      .set({ ...set, updatedAt: new Date() } as Partial<typeof emailBrands.$inferInsert>)
      .where(and(eq(emailBrands.id, brandId), eq(emailBrands.emailDatabaseId, database.id)))
      .returning();
    if (!row) throw notFound();
    return view(ctx, tx, database, row);
  });
}

/** Its senders go back to the default look. What was published with it keeps it. */
export async function deleteBrand(ctx: AppContext, database: EmailDatabaseRow, brandId: string): Promise<void> {
  const deleted = await ctx.db.delete(emailBrands).where(and(eq(emailBrands.id, brandId), eq(emailBrands.emailDatabaseId, database.id))).returning({ id: emailBrands.id });
  if (!deleted[0]) throw notFound();
}
