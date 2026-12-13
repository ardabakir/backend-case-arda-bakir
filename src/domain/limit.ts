import { AppError } from './errors.js';

/** Digits only, within 1..max, never clamped. A repeated ?limit arrives as an array and is rejected. */
export function parseLimit(raw: unknown, defaultLimit: number, maxLimit: number): number {
  if (raw === undefined) return defaultLimit;
  // Digits only: Number() alone accepts "1e1", "+5", " 5", "0x10".
  if (typeof raw !== 'string' || raw.length > 10 || !/^\d+$/.test(raw)) throw new AppError('invalid_limit');
  const n = Number(raw);
  if (n < 1 || n > maxLimit) throw new AppError('invalid_limit');
  return n;
}
