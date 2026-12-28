import type { FastifyReply } from 'fastify';
import type { AppContext } from '../../context.js';
import type { SupportAttachmentRow } from '../../db/schema.js';
import { attachmentNotFound, UNKNOWN_TYPE } from '../../services/support/timeline.js';

/** Section 11: what somebody sent is handed out as a file to keep. No browser shows, runs or guesses at it, on Inlet's own address least of all. */
export const asDownload = (reply: FastifyReply, type: string, disposition: string): FastifyReply =>
  reply
    .type(type)
    .header('cache-control', 'no-store')
    .header('content-disposition', `attachment; ${disposition}`)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "default-src 'none'; sandbox");

/** RFC 6266: the name for whoever reads ASCII alone, then the whole of it. */
const named = (name: string): string =>
  `filename="${name.replace(/[^\w .-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** An image is what Inlet encoded, and says so. Any other file is the sender's: it has its name, and no type. */
export async function sendAttachment(ctx: AppContext, reply: FastifyReply, { id, name, storedType, width, storageKey }: SupportAttachmentRow): Promise<FastifyReply> {
  const object = await ctx.storage.get(storageKey);
  if (!object) throw attachmentNotFound();
  return (width > 0 ? asDownload(reply, storedType, `filename="${id}.webp"`) : asDownload(reply, UNKNOWN_TYPE, named(name))).send(object.stream);
}
