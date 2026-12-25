import type { FastifyRequest } from 'fastify';
import { apiError } from './errors.js';

/**
 * A file too large says so. Whatever else is wrong with a form, cut short, without a boundary or with a second file, has one
 * answer: the library's own depends on whether the second file came with the first or after it.
 */
const unreadable = (error: unknown): unknown =>
  (error as { code?: unknown }).code === 'FST_REQ_FILE_TOO_LARGE'
    ? error
    : apiError('validation_failed', 'That form could not be read. Send one complete multipart/form-data body, with one file and at most four other fields.', [{ path: 'file', code: 'unreadable', message: 'Send one file.' }]);

/** What the sender's form yields, its parts or the bytes of one. Only its own failures are the sender's mistake, not those of whoever reads it. */
export async function* fromForm<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
  try {
    yield* source;
  } catch (error) {
    throw unreadable(error);
  }
}

/** The part named `file` of a form, held in memory, and its text fields. */
export async function readUpload(request: FastifyRequest): Promise<{ file: Buffer | undefined; filename: string; mediaType: string; fields: Map<string, string> }> {
  if (!request.isMultipart()) throw apiError('unsupported_media_type', 'Send the file as multipart/form-data, in a part named file.');
  let file: Buffer | undefined;
  let filename = '';
  /** What the sender says: never believed. */
  let mediaType = '';
  const fields = new Map<string, string>();
  for await (const part of fromForm(request.parts())) {
    if (part.type === 'file') {
      // Read in any case: a part left unread would hold the request open.
      const bytes = await part.toBuffer().catch((error: unknown) => {
        throw unreadable(error);
      });
      if (part.fieldname === 'file') [file, filename, mediaType] = [bytes, part.filename ?? '', part.mimetype];
    } else fields.set(part.fieldname, String(part.value));
  }
  return { file, filename, mediaType, fields };
}
