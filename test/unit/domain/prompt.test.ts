import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../src/domain/errors.js';
import { cacheKey, normalizePrompt, validatePrompt } from '../../../src/domain/prompt.js';

function rejects(raw: string, max = 2000): void {
  try {
    validatePrompt(raw, max);
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('invalid_prompt');
    return;
  }
  throw new Error(`expected ${JSON.stringify(raw)} to be rejected`);
}

describe('validatePrompt', () => {
  it('trims and returns the prompt', () => {
    expect(validatePrompt('  Merhaba  Dünya \n', 2000)).toBe('Merhaba  Dünya');
  });

  it.each([
    ['empty', ''],
    ['spaces only', '   '],
    ['tabs, newlines and NBSP only', '\t\n 　'],
  ])('rejects %s', (_name, raw) => rejects(raw));

  it('accepts exactly the maximum and rejects one more', () => {
    expect(validatePrompt('a'.repeat(10), 10)).toBe('a'.repeat(10));
    rejects('a'.repeat(11), 10);
  });

  it('checks the length after trimming', () => {
    expect(validatePrompt(`  ${'a'.repeat(10)}  `, 10)).toBe('a'.repeat(10));
  });

  it('counts an emoji as one character (code points, not UTF-16 units)', () => {
    const tenEmoji = '😀'.repeat(10); // 20 UTF-16 units
    expect(validatePrompt(tenEmoji, 10)).toBe(tenEmoji);
    rejects('😀'.repeat(11), 10);
  });

  it('counts after NFC, so a decomposed letter is one character', () => {
    const decomposed = 'u\u0308'.repeat(10); // "ü" as u + combining diaeresis: 20 code points
    expect(validatePrompt(decomposed, 10)).toBe(decomposed);
    rejects('u\u0308'.repeat(11), 10);
  });

  describe('pre-NFC bound of 4 × maxChars code points (security review S-1)', () => {
    // U+03B1 U+0313 U+0300 U+0345 composes to the single code point U+1F82,
    // the longest canonical decomposition in Unicode (4 code points).
    const fourToOne = '\u03b1\u0313\u0300\u0345';

    it('accepts exactly 4 × maxChars code points that NFC folds to maxChars', () => {
      const raw = fourToOne.repeat(10); // 40 code points, NFC: 10
      expect([...raw].length).toBe(40);
      expect([...raw.normalize('NFC')].length).toBe(10);
      expect(validatePrompt(raw, 10)).toBe(raw);
    });

    it('rejects one code point over the bound', () => {
      rejects(`${fourToOne.repeat(10)}\u0345`, 10);
    });

    it('rejects a long run of combining marks without normalizing it', () => {
      const marks = ['\u0345', '\u0301', '\u0323', '\u0334'];
      let attack = 'a';
      for (let i = 0; i < 16_000; i++) attack += marks[i % 4];
      const normalize = vi.spyOn(String.prototype, 'normalize');
      try {
        rejects(attack, 2000);
        expect(normalize).not.toHaveBeenCalled();
      } finally {
        normalize.mockRestore();
      }
    });

    it('leaves a normal maximum-length prompt to the NFC rule', () => {
      const emoji = '😀'.repeat(2000); // 4000 UTF-16 units, 2000 code points
      expect(validatePrompt(emoji, 2000)).toBe(emoji);
      rejects('😀'.repeat(2001), 2000);
    });
  });

  it('returns the trimmed original, not its NFC form (PLAN section 3, DECISIONS #40)', () => {
    const returned = validatePrompt('  cafe\u0301  ', 2000);
    expect(returned).toBe('cafe\u0301');
    expect(returned).not.toBe('caf\u00e9');
  });

  it('rejects NUL', () => rejects('a\u0000b'));

  it.each([
    ['a lone high surrogate', 'a\ud83d'],
    ['a lone low surrogate', '\ude00b'],
  ])('rejects %s', (_name, raw) => rejects(raw));
});

describe('normalizePrompt', () => {
  it('lowercases, trims and collapses whitespace runs', () => {
    expect(normalizePrompt('  MERHABA   Dünya\t\n NASILSIN  ')).toBe('merhaba dünya nasilsin');
  });

  it('makes merhaba and MERHABA the same', () => {
    expect(normalizePrompt('MERHABA')).toBe(normalizePrompt('merhaba'));
  });

  it('uses plain lowercase, so TIMEOUT becomes timeout (not the Turkish dotless ı)', () => {
    expect(normalizePrompt('TIMEOUT deneme')).toBe('timeout deneme');
  });

  it('collapses Unicode spaces such as NBSP', () => {
    expect(normalizePrompt('a  b　c')).toBe('a b c');
  });

  it('gives composed and decomposed forms the same result', () => {
    expect(normalizePrompt('Dünya')).toBe(normalizePrompt('Dünya'));
  });
});

describe('cacheKey', () => {
  it('is gen:v1: plus a SHA-256 hex digest', () => {
    expect(cacheKey('merhaba')).toMatch(/^gen:v1:[0-9a-f]{64}$/);
  });

  it('is the same for the same normalized prompt and differs otherwise', () => {
    expect(cacheKey(normalizePrompt('MERHABA'))).toBe(cacheKey(normalizePrompt(' merhaba ')));
    expect(cacheKey('merhaba')).not.toBe(cacheKey('merhaba!'));
  });
});
