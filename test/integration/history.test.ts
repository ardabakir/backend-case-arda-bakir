// GET /v1/generations end to end against the real Postgres (PLAN.md section 2,
// brief section 4). Rows with deliberately tied created_at values are inserted
// with SQL for a unique user per test; no per-test wipes.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeCursor } from '../../src/domain/cursor.js';
import { ControllableProvider } from '../helpers/controllable-provider.js';
import { createTestApp, getGenerations, postGeneration, type TestApp } from '../helpers/test-app.js';

const newUser = () => `hist-${randomUUID()}`;

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp(new ControllableProvider({ autoResolve: true }));
});
afterAll(() => t.close());

/**
 * Inserts `count` succeeded rows for a user; every `tie` consecutive rows share
 * one created_at. Returns the ids in the expected order (created_at DESC, id DESC).
 */
async function seedHistory(userId: string, count: number, tie = 3): Promise<string[]> {
  const { rows } = await t.pool.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO generations (user_id, prompt, prompt_normalized, result, cached, status, created_at)
       SELECT $1, 'P ' || i, 'p ' || i, 'Sonuç: p ' || i, i % 2 = 0, 'succeeded',
              timestamptz '2026-12-01 12:00:00.000+00' + (i / $3) * interval '1 millisecond'
         FROM generate_series(0, $2 - 1) AS i
       RETURNING id, created_at)
     SELECT id FROM ins ORDER BY created_at DESC, id DESC`,
    [userId, count, tie],
  );
  return rows.map((r) => r.id);
}

/** Follows nextCursor to the end; returns every page's body. */
async function allPages(userId: string, limit: number) {
  const pages: { items: { id: string }[]; nextCursor: string | null }[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 1000; guard++) {
    const res = await getGenerations(t.app, userId, { limit: String(limit), ...(cursor ? { cursor } : {}) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    pages.push(body);
    if (body.nextCursor === null) return pages;
    cursor = body.nextCursor;
  }
  throw new Error('nextCursor never ended');
}

describe('GET /v1/generations', () => {
  it('limit=2 over tied created_at values: every row exactly once, newest first; pending rows never appear', async () => {
    const user = newUser();
    // 11 rows (odd, so the last page is partial), in groups of 3 sharing a created_at.
    const expected = await seedHistory(user, 11);
    // A pending reservation, newer than all of them: it must not show up.
    await t.pool.query(
      `INSERT INTO generations (user_id, prompt, prompt_normalized, cached, status, lease_expires_at)
       VALUES ($1, 'pending', 'pending', false, 'pending', now() + interval '30 seconds')`,
      [user],
    );

    const pages = await allPages(user, 2);
    expect(pages.map((p) => p.items.length)).toEqual([2, 2, 2, 2, 2, 1]);
    const ids = pages.flatMap((p) => p.items.map((i) => i.id));
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(11);
  });

  it('returns POSTed generations with the same item shape as the 201 body', async () => {
    const user = newUser();
    const id = randomUUID();
    const created = [];
    for (const p of [`bir ${id}`, `iki ${id}`]) {
      const res = await postGeneration(t.app, user, { prompt: p });
      expect(res.statusCode).toBe(201);
      created.push(res.json());
    }
    const res = await getGenerations(t.app, user);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: created.reverse(), nextCursor: null });
  });

  it("never returns another user's rows", async () => {
    const user = newUser();
    const other = newUser();
    const mine = await seedHistory(user, 3);
    await seedHistory(other, 5);
    const body = (await getGenerations(t.app, user)).json();
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(mine);
    // Another user's cursor only moves the position; it never shows that user's rows.
    const otherFirst = (await getGenerations(t.app, other, { limit: '1' })).json();
    const viaOther = (await getGenerations(t.app, user, { cursor: otherFirst.nextCursor })).json();
    for (const i of viaOther.items) expect(mine).toContain(i.id);
  });

  it('empty history -> { items: [], nextCursor: null }', async () => {
    const res = await getGenerations(t.app, newUser());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ items: [], nextCursor: null });
  });

  it('limit defaults to HISTORY_DEFAULT_LIMIT (20) and allows HISTORY_MAX_LIMIT (100)', async () => {
    const user = newUser();
    const expected = await seedHistory(user, 101);
    const byDefault = (await getGenerations(t.app, user)).json();
    expect(byDefault.items.map((i: { id: string }) => i.id)).toEqual(expected.slice(0, 20));
    expect(byDefault.nextCursor).not.toBeNull();

    const max = (await getGenerations(t.app, user, { limit: '100' })).json();
    expect(max.items).toHaveLength(100);
    const rest = (await getGenerations(t.app, user, { limit: '100', cursor: max.nextCursor })).json();
    expect(rest).toEqual({ items: [expect.objectContaining({ id: expected[100] })], nextCursor: null });
  });

  it.each([
    ['0', '?limit=0'],
    ['101', '?limit=101'],
    ['-1', '?limit=-1'],
    ['abc', '?limit=abc'],
    ['1e1', '?limit=1e1'],
    ['5.0', '?limit=5.0'],
    ['+5', '?limit=%2B5'],
    ['empty', '?limit='],
    ['repeated', '?limit=1&limit=2'],
  ])('limit %s -> 400 invalid_limit', async (_n, qs) => {
    const res = await t.app.inject({ method: 'GET', url: `/v1/generations${qs}`, headers: { 'x-user-id': newUser() } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_limit' });
  });

  it.each([
    ['garbage', '?cursor=garbage'],
    ['empty', '?cursor='],
    ['standard base64 padding', `?cursor=${encodeURIComponent(`${encodeCursor({ createdAt: new Date(), id: randomUUID() })}=`)}`],
    ['a non-uuid id', `?cursor=${Buffer.from(JSON.stringify({ createdAt: new Date().toISOString(), id: 'x' })).toString('base64url')}`],
    ['repeated', `?cursor=a&cursor=b`],
    // Review M4-1: year 0000 is valid for JS Date but not for Postgres (was a 500).
    ['dated year 0000', `?cursor=${Buffer.from(JSON.stringify({ createdAt: '0000-01-01T00:00:00.000Z', id: randomUUID() })).toString('base64url')}`],
  ])('cursor %s -> 400 invalid_cursor', async (_n, qs) => {
    const res = await t.app.inject({ method: 'GET', url: `/v1/generations${qs}`, headers: { 'x-user-id': newUser() } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_cursor' });
  });

  it('no X-User-Id -> 401 unauthorized, even with a bad limit', async () => {
    const res = await t.app.inject({ method: 'GET', url: '/v1/generations?limit=abc' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });
});
