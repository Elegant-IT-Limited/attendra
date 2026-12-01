import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { openTestDatabase } from '../src/testing';

// FLK-17: CI's "postgres" job on PR #208 failed with every test passing: "terminating connection due to administrator
// command" (57P01) reached an idle pooled connection with no 'error' listener, an uncaught exception. close() drops the
// test database WITH (FORCE) as soon as pool.end() resolves, and pg-pool resolves that before its idle connections have
// closed, so the drop can end one of them. Here the server ends them on purpose, the same way, every time.
describe.skipIf(!process.env.ATTENDRA_TEST_DATABASE_URL)('FLK-17: a test database on a real Postgres', () => {
  it('FLK-17: survives the server ending its idle and listening connections (57P01), then closes', async () => {
    const t = await openTestDatabase();
    // a few idle connections in the pool, and one listening for change notices
    await Promise.all([1, 2, 3].map(() => t.client.query('select pg_sleep(0.05)')));
    await t.client.listen('flk17', () => {});
    const ended = await t.owner.execute(sql`select count(*)::int as n from (select pg_terminate_backend(pid) from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()) as x`);
    expect((ended.rows[0] as { n: number }).n).toBeGreaterThanOrEqual(1);
    // the 57P01 messages arrive on those sockets now; with no listener each would end the test run
    await new Promise((r) => setTimeout(r, 500));
    await t.close();
  });
});
