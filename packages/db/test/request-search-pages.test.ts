import { DEMO_CLINIC } from '@attendra/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPhiCipher, FrontDeskRepository, PostgresTaskQueue, saveClinic, type TaskCursor, taskCursorOf } from '../src';
import { openTestDatabase, TEST_DATA_KEY } from '../src/testing';

// REV-2 / D6 (batch G): a request search for open and done together stopped at 200 rows, open first, so with more than
// 200 open matches no done request was ever shown. A search now pages on with a cursor (keyset): the next page starts
// after the last row shown, in the same order, and no row comes twice. Made-up requests only.
const cipher = createPhiCipher(TEST_DATA_KEY);
const CLINIC = { ...DEMO_CLINIC, id: 'clinic_rev2', name: 'Willow Creek Vets', phoneNumbers: ['+13035550191'] };
let t: Awaited<ReturnType<typeof openTestDatabase>>;
let desk: FrontDeskRepository;

beforeAll(async () => {
  t = await openTestDatabase();
  await saveClinic(t.db, 'org_rev2', CLINIC);
  await t.owner.execute(sql`insert into auth_users (id, name, email) values ('u_rev2', 'Rae Desk', 'rae@example.test')`);
  desk = new FrontDeskRepository(t.db, cipher);
  const queue = new PostgresTaskQueue(t.db, cipher);
  for (let i = 0; i < 208; i++) {
    const made = await queue.create(CLINIC.id, { type: 'callback', callId: null, patientId: null, idempotencyKey: `rev2-${i}`, details: { reason: `kennel question ${i}` } });
    if (i < 3) await t.owner.execute(sql`update tasks set status = 'done', done_at = now() - make_interval(mins => ${i}) where id = ${made.id}`);
  }
}, 120_000);
afterAll(() => t.close());

describe('REV-2: request search pages past 200', () => {
  it('D6: a search of open and done pages on with a cursor, open first, then done, none twice', async () => {
    const page = (after?: TaskCursor) => desk.listTasks(CLINIC.id, { status: 'all', limit: 200, q: 'kennel', after }, 'u_rev2');
    const first = await page();
    expect(first).toHaveLength(200);
    expect(first.every((r) => r.status === 'open')).toBe(true);
    const second = await page(taskCursorOf(first.at(-1)!));
    expect(second.map((r) => r.status)).toEqual([...Array(5).fill('open'), 'done', 'done', 'done']);
    expect(new Set([...first, ...second].map((r) => r.id)).size).toBe(208);
    // and without words, the same: open only, in pages
    const plain = await desk.listTasks(CLINIC.id, { status: 'open', limit: 100 }, 'u_rev2');
    const next = await desk.listTasks(CLINIC.id, { status: 'open', limit: 200, after: taskCursorOf(plain.at(-1)!) }, 'u_rev2');
    expect(next).toHaveLength(105);
    expect(new Set([...plain, ...next].map((r) => r.id)).size).toBe(205);
  });
});
