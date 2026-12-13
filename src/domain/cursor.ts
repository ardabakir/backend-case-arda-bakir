import { AppError } from './errors.js';

/** The last row of the previous page; the pair is unique, so equal created_at values aren't skipped. */
export interface Cursor {
  createdAt: Date;
  id: string;
}

/** Ours are about 95 characters; the cap stops a huge value before decoding. */
const MAX_CURSOR_LENGTH = 200;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
// Exactly what toISOString() produces for years 0000-9999.
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// Lowercase, as Postgres prints a uuid.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** base64url(JSON) of { createdAt, id }. */
export function encodeCursor(cursor: Cursor): string {
  const json = JSON.stringify({ createdAt: cursor.createdAt.toISOString(), id: cursor.id });
  return Buffer.from(json, 'utf8').toString('base64url');
}

/** Accepts only what encodeCursor could produce; anything else is invalid_cursor. */
export function decodeCursor(raw: unknown): Cursor {
  const invalid = () => new AppError('invalid_cursor');
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) throw invalid();
  // Node's decoder silently skips unknown characters, so check the alphabet and the round-trip.
  if (!BASE64URL.test(raw)) throw invalid();
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.toString('base64url') !== raw) throw invalid();

  let value: unknown;
  try {
    // fatal: invalid UTF-8 throws instead of becoming U+FFFD.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'createdAt' || keys[1] !== 'id') throw invalid();
  const { createdAt, id } = value as Record<string, unknown>;

  if (typeof createdAt !== 'string' || !ISO_MS.test(createdAt)) throw invalid();
  const date = new Date(createdAt);
  // Round-trip rejects impossible dates such as 2026-02-30.
  if (Number.isNaN(date.getTime()) || date.toISOString() !== createdAt) throw invalid();
  // Postgres has no year 0000 (it would be a 500), and no row of ours predates 1970.
  if (date.getTime() < 0) throw invalid();

  if (typeof id !== 'string' || !UUID.test(id)) throw invalid();
  const cursor = { createdAt: date, id };
  // Canonical form only: rejects extra whitespace, another key order or a duplicated key.
  if (encodeCursor(cursor) !== raw) throw invalid();
  return cursor;
}
