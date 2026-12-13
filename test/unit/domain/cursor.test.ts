import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../../../src/domain/cursor.js';
import { AppError } from '../../../src/domain/errors.js';

const ID = '0b6a3c1e-8f2d-4a5b-9c7e-1d2f3a4b5c6d';
const AT = new Date('2026-12-13T10:20:30.456Z');

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const b64json = (v: unknown) => b64(JSON.stringify(v));

function rejects(raw: unknown): void {
  try {
    decodeCursor(raw);
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('invalid_cursor');
    return;
  }
  throw new Error(`expected ${JSON.stringify(raw)?.slice(0, 80)} to be rejected`);
}

describe('encodeCursor / decodeCursor', () => {
  it('round-trips with millisecond precision', () => {
    const raw = encodeCursor({ createdAt: AT, id: ID });
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(raw, 'base64url').toString())).toEqual({ createdAt: AT.toISOString(), id: ID });
    const back = decodeCursor(raw);
    expect(back.id).toBe(ID);
    expect(back.createdAt.getTime()).toBe(AT.getTime());
  });

  it('round-trips a timestamp with 000 milliseconds and the epoch', () => {
    for (const d of [new Date('2026-01-01T00:00:00.000Z'), new Date(0)]) {
      expect(decodeCursor(encodeCursor({ createdAt: d, id: ID })).createdAt.getTime()).toBe(d.getTime());
    }
  });

  it('accepts the range ends: 1970-01-01 and 9999-12-31T23:59:59.999Z', () => {
    for (const iso of ['1970-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z']) {
      expect(decodeCursor(b64json({ createdAt: iso, id: ID })).createdAt.toISOString()).toBe(iso);
    }
  });

  it.each([
    ['undefined', undefined],
    ['a number', 5],
    ['an array (repeated ?cursor=)', [encodeCursor({ createdAt: AT, id: ID })]],
    ['empty', ''],
    ['garbage', 'not a cursor!'],
    ['garbage base64url', 'abcdef'],
    ['very long input', 'A'.repeat(10_000)],
    ['valid but over the length cap', b64json({ createdAt: AT.toISOString(), id: ID, pad: 'x'.repeat(300) })],
  ])('rejects %s', (_n, raw) => rejects(raw));

  it('rejects standard base64 and padding variants', () => {
    // The standard-base64 characters '+', '/' and '=' padding are rejected
    // wherever they appear, as are whitespace and other stray characters.
    const good = encodeCursor({ createdAt: AT, id: ID });
    expect(decodeCursor(good).id).toBe(ID);
    const at = (c: string, i: number) => good.slice(0, i) + c + good.slice(i + 1);
    for (const i of [0, 10, good.length - 1]) {
      rejects(at('+', i));
      rejects(at('/', i));
    }
    rejects(`${good}=`);
    rejects(`${good}==`);
    rejects(` ${good}`);
    rejects(`${good}\n`);
    rejects(`${good}.`);
  });

  it('rejects truncated or extended input', () => {
    const good = encodeCursor({ createdAt: AT, id: ID });
    rejects(good.slice(0, -1));
    rejects(good.slice(0, -4));
    rejects(`${good}A`);
    rejects(`${good}AA`);
    rejects(`${good}AAAA`);
  });

  it.each([
    ['not JSON', b64('{createdAt:')],
    ['invalid UTF-8', Buffer.from([0x7b, 0xff, 0xfe, 0x7d]).toString('base64url')],
    ['JSON null', b64json(null)],
    ['a JSON string', b64json('x')],
    ['a JSON number', b64json(1)],
    ['a JSON array', b64json([AT.toISOString(), ID])],
    ['an empty object', b64json({})],
    ['a missing id', b64json({ createdAt: AT.toISOString() })],
    ['a missing createdAt', b64json({ id: ID })],
    ['an extra field', b64json({ createdAt: AT.toISOString(), id: ID, x: 1 })],
    ['a numeric createdAt', b64json({ createdAt: AT.getTime(), id: ID })],
    ['a numeric id', b64json({ createdAt: AT.toISOString(), id: 1 })],
    ['a null id', b64json({ createdAt: AT.toISOString(), id: null })],
    ['an object id', b64json({ createdAt: AT.toISOString(), id: { $gt: '' } })],
  ])('rejects %s', (_n, raw) => rejects(raw));

  it.each([
    ['no milliseconds', '2026-12-13T10:20:30Z'],
    ['microseconds', '2026-12-13T10:20:30.456789Z'],
    ['an offset instead of Z', '2026-12-13T13:20:30.456+03:00'],
    ['a date only', '2026-12-13'],
    ['an impossible day', '2026-02-30T00:00:00.000Z'],
    ['an impossible hour', '2026-12-13T25:00:00.000Z'],
    ['a six-digit year', '+010000-01-01T00:00:00.000Z'],
    ['a negative expanded year', '-000001-01-01T00:00:00.000Z'],
    ['year 0000 (Postgres has no year 0, review M4-1)', '0000-01-01T00:00:00.000Z'],
    ['year 0001', '0001-01-01T00:00:00.000Z'],
    ['a time before 1970', '1969-12-31T23:59:59.999Z'],
    ['free text', 'yesterday'],
    ['an empty string', ''],
  ])('rejects a createdAt with %s', (_n, createdAt) => rejects(b64json({ createdAt, id: ID })));

  it.each([
    ['not a uuid', 'abc'],
    ['uppercase', ID.toUpperCase()],
    ['no dashes', ID.replaceAll('-', '')],
    ['braces', `{${ID}}`],
    ['too long', `${ID}0`],
    ['SQL', "' OR 1=1 --"],
    ['an empty string', ''],
  ])('rejects an id that is %s', (_n, id) => rejects(b64json({ createdAt: AT.toISOString(), id })));

  it('rejects non-canonical JSON (whitespace, key order, duplicate keys)', () => {
    const iso = AT.toISOString();
    rejects(b64(`{ "createdAt": "${iso}", "id": "${ID}" }`));
    rejects(b64(`{"id":"${ID}","createdAt":"${iso}"}`));
    rejects(b64(`{"createdAt":"2020-01-01T00:00:00.000Z","createdAt":"${iso}","id":"${ID}"}`));
  });
});
