import { DEMO_CLINIC } from '@attendra/core';
import { CallRepository, createPhiCipher, ensureWorkerJobsView, seedDemo } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import { Writable } from 'node:stream';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBoss, ensureQueues, jobId, QUEUES } from '../src/queue';
import { handlers } from '../src/runtime';
import { ModelSummariser } from '../src/summarise';

// REV-1 (review 2026-11-26): the call ids whose summary failed on the OpenAI quota were kept in the worker's memory only,
// so a worker restart between the summary's last try and its dead letter turned the dead letter into job_failed instead
// of openai_quota. The cause is now read from the failed job itself, which Postgres keeps. Made-up call; no OpenAI call.
const cipher = createPhiCipher(TEST_DATA_KEY);
const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
let t: Awaited<ReturnType<typeof openTestDatabase>>;
let calls: CallRepository;
let boss: PgBoss;
let n = 0;

async function closedCall() {
  const callId = await calls.open(DEMO_CLINIC.id, `live_quota_restart_${++n}`, '+13035550147');
  await calls.appendSegment(DEMO_CLINIC.id, callId, { speaker: 'caller', text: 'Hi, can I book a check-up for my dog?', startMs: 0, endMs: 900 });
  await calls.close(DEMO_CLINIC.id, callId, { reason: 'caller_hangup', voiceSeconds: 30, outcome: 'info', emergency: false });
  return callId;
}

const failWith = (err: () => Error) => new ModelSummariser({ responses: { create: async () => { throw err(); } } } as never, 'gpt-test');
const quotaError = () => Object.assign(new Error('429 You exceeded your current quota'), { status: 429, code: 'insufficient_quota', type: 'insufficient_quota', error: { type: 'insufficient_quota', code: 'insufficient_quota' } });
const rateLimit = () => Object.assign(new Error('429 Rate limit reached for requests'), { status: 429, code: 'rate_limit_exceeded', type: 'requests' });

function alertsSpy() {
  const sent: { kind: string; where?: { clinicId?: string; callId?: string } }[] = [];
  return { sent, alerts: { alert: (kind: string, _text: string, where?: { clinicId?: string; callId?: string }) => { sent.push({ kind, where }); }, resolved: () => {}, note: () => {}, flush: async () => {} } };
}

/** One summary job run to its end by pg-boss (no retries left), as the worker runs it, then its dead letter's data. */
async function failLastTry(summariser: ModelSummariser, callId: string) {
  const before = handlers({ boss, db: t.db, cipher, summariser, log, alerts: alertsSpy().alerts });
  await boss.send(QUEUES.summariseCall, { clinicId: DEMO_CLINIC.id, callId }, { id: jobId(QUEUES.summariseCall, callId) });
  const [job] = await boss.fetch<{ clinicId: string; callId: string }>(QUEUES.summariseCall);
  const err = await before.summariseCall(job!.data).then(() => null, (e: Error) => e);
  await boss.fail(QUEUES.summariseCall, job!.id, err ?? undefined);
  for (let i = 0; i < 50; i++) {
    const dead = (await boss.fetch<Record<string, unknown>>(QUEUES.deadLetter)).find((j) => j.data.callId === callId);
    if (dead) return dead.data;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('no dead letter');
}

beforeAll(async () => {
  t = await openTestDatabase();
  await seedDemo(t.db, cipher);
  calls = new CallRepository(t.db, cipher);
  boss = createBoss({ pglite: t.client });
  await boss.start();
  await ensureQueues(boss, { retryLimit: 0, retryDelay: 1, retryBackoff: false });
  await ensureWorkerJobsView((text) => boss.getDb().executeSql(text));
}, 60_000);
afterAll(async () => { await boss.stop({ graceful: false }); await t.close(); });

describe('REV-1: the quota cause survives a worker restart', () => {
  it('REV-1: a dead letter read by a restarted worker still says openai_quota, never job_failed', async () => {
    const callId = await closedCall();
    const data = await failLastTry(failWith(quotaError), callId);
    // the worker restarts here: a new set of handlers with nothing in memory reads the dead letter
    const { sent, alerts } = alertsSpy();
    await handlers({ boss, db: t.db, cipher, summariser: failWith(quotaError), log, alerts }).deadLetter(data);
    expect(sent.map((a) => a.kind)).toEqual(['openai_quota']);
    expect(sent[0]!.where).toEqual({ clinicId: DEMO_CLINIC.id, callId });
  }, 30_000);

  it('REV-1: any other failure read after a restart is still job_failed', async () => {
    const callId = await closedCall();
    const data = await failLastTry(failWith(rateLimit), callId);
    const { sent, alerts } = alertsSpy();
    await handlers({ boss, db: t.db, cipher, summariser: failWith(rateLimit), log, alerts }).deadLetter(data);
    expect(sent.map((a) => a.kind)).toEqual(['job_failed']);
  }, 30_000);
});
