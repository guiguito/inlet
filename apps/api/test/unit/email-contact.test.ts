import { describe, expect, it } from 'vitest';
import { attributesPatchSchema, attributesSchema, attributeType, brandSchema, contactNameSchema, contactUserIdSchema, DEFAULT_BRAND, mergeAttributes, normalizeAddress, senderSchema, tagsSchema } from '@inlet/shared/email';

describe('EM-011: addresses', () => {
  it.each([
    [' Ada.L+x@Example.COM ', 'Ada.L+x@example.com', 'ada.l+x@example.com'],
    ['ada@MÜNCHEN.example', 'ada@xn--mnchen-3ya.example', 'ada@xn--mnchen-3ya.example'],
    ["o'brien@mail.example.co.uk", "o'brien@mail.example.co.uk", "o'brien@mail.example.co.uk"],
    ['a..b@docomo.example', 'a..b@docomo.example', 'a..b@docomo.example'],
  ])('%j', (input, address, key) => {
    expect(normalizeAddress(input)).toEqual({ address, key });
  });

  it.each([
    '', 'ada', '@example.com', 'ada@', 'ada@localhost', 'ada@example', 'ada@-a.example', 'ada@a..example', 'ada@example.com.', 'ada@1.2.3.4', 'ada@[1.2.3.4]', 'ada@example.com:25', 'ada@example.com/x', 'ada@a b.example', 'ada@%61.example',
    'adé@example.com', 'a\u0000b@example.com', 'a\r\nBcc: x@example.com', 'a b@example.com', 'a,b@example.com', '<ada>@example.com', 'a@b@example.com', `${'a'.repeat(243)}@example.com`,
  ])('refuses %j', (input) => {
    expect(normalizeAddress(input)).toBeNull();
  });

  it('accepts 254 characters', () => {
    expect(normalizeAddress(`${'a'.repeat(242)}@example.com`)?.address).toHaveLength(254);
  });
});

describe('EM-012, EM-010: user IDs and names', () => {
  it('takes an opaque ID as it is, and refuses one that stands for nobody or could not be stored', () => {
    for (const id of ['u1', ' u 1 ', 'é'.repeat(128)]) expect(contactUserIdSchema.parse(id)).toBe(id);
    for (const id of ['', ' ', 'NULL', '0', 'anonymous', '00000000-0000-0000-0000-000000000000', 'x'.repeat(129), 'a\u0000b', 'a\nb', 'a\uD800b']) expect(contactUserIdSchema.safeParse(id).success, JSON.stringify(id)).toBe(false);
  });

  it('keeps a name on one line, and none when nothing is left', () => {
    expect(contactNameSchema.parse('  Ada\r\nBcc: x\u2028y ')).toBe('Ada Bcc: x y');
    expect(contactNameSchema.parse(' \n ')).toBeNull();
    expect(contactNameSchema.safeParse('x'.repeat(201)).success).toBe(false);
  });
});

describe('EM-015: attributes and tags', () => {
  it('takes strings, finite numbers, booleans and instants, under valid keys', () => {
    expect(attributesSchema.safeParse({ plan: 'pro', count: 1.5, beta: false, since: '2026-12-23T10:00:00Z' }).success).toBe(true);
    for (const wrong of [{ a: Number.NaN }, { a: Infinity }, { a: null }, { a: [1] }, { a: 'x'.repeat(501) }, { '1a': 1 }, { 'a.b': 1 }, { ['a'.repeat(65)]: 1 }, { '': 1 }]) expect(attributesSchema.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
  });

  it('bounds their number and their size', () => {
    const many = (count: number, value: unknown) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, value]));
    expect(attributesSchema.safeParse(many(100, 1)).success).toBe(true);
    expect(attributesSchema.safeParse(many(101, 1)).success).toBe(false);
    expect(attributesSchema.safeParse(many(40, 'x'.repeat(500))).success).toBe(false);
  });

  it('merges key by key, null removing one (EM-014)', () => {
    expect(mergeAttributes({ a: 1, b: 2 }, attributesPatchSchema.parse({ b: null, c: 'x' }))).toEqual({ a: 1, c: 'x' });
  });

  it('names the type a value has', () => {
    expect(['x', 1, true, '2026-12-23T10:00:00+01:00', '2026-12-23', '2026-02-30T10:00:00Z'].map(attributeType)).toEqual(['string', 'number', 'boolean', 'instant', 'string', 'string']);
  });

  it('keeps a tag once whatever its case, 50 at most', () => {
    expect(tagsSchema.parse([' VIP ', 'vip', 'Early'])).toEqual(['VIP', 'Early']);
    expect(tagsSchema.safeParse(Array.from({ length: 51 }, (_, index) => `t${index}`)).success).toBe(false);
    for (const wrong of ['', ' ', 'x'.repeat(65), 'a\nb']) expect(tagsSchema.safeParse([wrong]).success).toBe(false);
  });
});

describe('EM-245, EM-425: sender and brand', () => {
  it('validates what is typed', () => {
    expect(brandSchema.parse({ ...DEFAULT_BRAND, name: 'Harbour', footerText: { 'fr-ca': 'x' } }).footerText).toEqual({ 'fr-CA': 'x' });
    expect(brandSchema.safeParse({ ...DEFAULT_BRAND, name: 'H', logo: { url: 'javascript:x', alt: '' } }).success).toBe(false);
    expect(senderSchema.parse({ name: 'A\r\nBcc: x', address: 'a@b.example', replyTo: null, postalAddress: null }).name).toBe('A Bcc: x');
    expect(senderSchema.safeParse({ name: 'A', address: 'nope', replyTo: null, postalAddress: null }).success).toBe(false);
  });
});
