import { createHash } from 'node:crypto';
import { AppError } from './errors.js';

/** Returns the trimmed original prompt; the length is checked on its NFC form. */
export function validatePrompt(raw: string, maxChars: number): string {
  // A lone surrogate (broken UTF-16) can't be stored or hashed reliably.
  if (!raw.isWellFormed()) throw new AppError('invalid_prompt');
  const prompt = raw.trim();
  if (prompt === '') throw new AppError('invalid_prompt');
  // Postgres text can't hold NUL.
  if (prompt.includes('\u0000')) throw new AppError('invalid_prompt');
  // NFC is quadratic on long runs of combining marks. No code point decomposes into more
  // than 4, so over 4 × maxChars code points can never pass the NFC check: reject early.
  const maxRawCodePoints = maxChars * 4;
  if (prompt.length > maxRawCodePoints && [...prompt].length > maxRawCodePoints) {
    throw new AppError('invalid_prompt');
  }
  // Code points, so an emoji counts as one; .length (UTF-16 units) is the cheap upper bound.
  const nfc = prompt.normalize('NFC');
  if (nfc.length > maxChars && [...nfc].length > maxChars) throw new AppError('invalid_prompt');
  return prompt;
}

/** Cache-key form, also sent to the provider. Plain toLowerCase(), not Turkish, so "TIMEOUT" -> "timeout". */
export function normalizePrompt(prompt: string): string {
  return prompt.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Fixed length, no user text in the key. */
export function cacheKey(normalized: string): string {
  return `gen:v1:${createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}
