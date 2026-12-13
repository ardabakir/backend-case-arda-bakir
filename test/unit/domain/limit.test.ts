import { describe, expect, it } from 'vitest';
import { AppError } from '../../../src/domain/errors.js';
import { parseLimit } from '../../../src/domain/limit.js';

function rejects(raw: unknown): void {
  try {
    parseLimit(raw, 20, 100);
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('invalid_limit');
    return;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be rejected`);
}

describe('parseLimit', () => {
  it('uses the default when absent', () => {
    expect(parseLimit(undefined, 20, 100)).toBe(20);
  });

  it('accepts 1 through max', () => {
    expect(parseLimit('1', 20, 100)).toBe(1);
    expect(parseLimit('2', 20, 100)).toBe(2);
    expect(parseLimit('100', 20, 100)).toBe(100);
  });

  it.each([
    ['zero', '0'],
    ['over the max (not clamped)', '101'],
    ['negative', '-1'],
    ['empty (?limit=)', ''],
    ['exponent', '1e1'],
    ['plus sign', '+5'],
    ['leading space', ' 5'],
    ['trailing space', '5 '],
    ['decimal', '5.0'],
    ['hex', '0x10'],
    ['text', 'ten'],
    ['huge', '9'.repeat(400)],
    ['Infinity', 'Infinity'],
    ['repeated (?limit=1&limit=2)', ['1', '2']],
    ['a number (not a string)', 5],
    ['null', null],
  ])('rejects %s', (_n, raw) => rejects(raw));
});
