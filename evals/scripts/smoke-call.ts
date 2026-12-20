// SPDX-License-Identifier: AGPL-3.0-only
/**
 * G4: the deploy's smoke call (evals/src/smoke.ts says what it does and why). Run by deploy.sh after the warm-up, inside
 * the new engine image with the voice service's settings:
 *   deploy/compose.sh run --rm --no-deps -T -w /app/evals voice node --import tsx scripts/smoke-call.ts --clinic <id>
 * and on a laptop, against an in-process copy of the veterinary demo clinic, to measure it (needs OPENAI_API_KEY):
 *   pnpm --filter @attendra/evals exec tsx scripts/smoke-call.ts --local-demo
 * Options: --clinic <id> (required unless --local-demo: the deploy passes its demo clinic), --lang=en,es (default both),
 * --caller-id (the household's number as the caller ID, as a phone call has; default none, as a browser test call),
 * --at=HH:MM (with --local-demo only, for tests: the clinic's clock pinned to that local time today, so the whole flow can
 * be measured at any hour). A clinic that books only in opening hours and is closed now: book, move and cancel print
 * SMOKE SKIP with its local time, and SMOKE PASS|FAIL <language> after_hours checks the voice offered a callback and made
 * nothing without a yes; the run still passes on identify, that answer and the text. Prints one line per step (SMOKE PASS|FAIL),
 * the cost of each run (SMOKE COST), the call ids (SMOKE-CALLS), their time window (SMOKE-WINDOW) and last SMOKE-OK or
 * SMOKE-FAILED. Exit 0 all passed, 1 a step failed, 2 it could not start (nothing was called).
 */
import { localDateOf, RIVERBEND_CLINIC, zonedInstant } from '@attendra/core';
import { clinicById, connect, createPhiCipher, type Database, seedRiverbend } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import OpenAI from 'openai';
import { playSmoke, type SmokeLang, type SmokeLine, smokeCostUsd, smokeReport, type SmokeUsage, usageOf } from '../src/smoke';
import { cancelLeftovers, openSmokeCall, pickSmokeCaller, settingsFingerprint } from '../src/smoke-call';
import { ToolsPathPlanner } from '../src/tools-voice';


const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); if (i >= 0) return args[i + 1]; return args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1); };
const local = args.includes('--local-demo');
const langs = (flag('--lang') ?? 'en,es').split(',').filter((l): l is SmokeLang => l === 'en' || l === 'es');
const model = process.env.ATTENDRA_REALTIME_MODEL || 'gpt-realtime-2.1';
const stop = (why: string): never => { console.log(`SMOKE-FAILED could not start: ${why}`); process.exit(2); };
const pinned = flag('--at');
const withCallerId = args.includes('--caller-id');
const SMOKE_MAX_WAIT_MS = 4000;
// --day=YYYY-MM-DD (with --local-demo and --at only): that day instead of today, so a weekend run can play the weekday flow
const pinnedDay = flag('--day');
if (pinnedDay && (!local || !pinned || !/^\d{4}-\d{2}-\d{2}$/.test(pinnedDay))) stop('--day=YYYY-MM-DD goes with --local-demo and --at');
if (pinned && !local) stop('--at is for --local-demo only: a deploy calls the clinic at its real time');
if (pinned && !/^([01]\d|2[0-3]):[0-5]\d$/.test(pinned)) stop('--at takes HH:MM, the clinic\'s local time');

// the deploy names the clinic it calls every time: this script holds no clinic of its own
if (!local && !flag('--clinic')) stop('--clinic <id> is required (the demo clinic the deploy calls), or --local-demo');
if (!process.env.OPENAI_API_KEY) stop('no OPENAI_API_KEY');
if (!langs.length) stop('--lang takes en, es or en,es');
const log = createLogger({ name: 'smoke', level: 'warn', destination: process.stderr });

let db: Database;
let clinicId: string;
let cipher;
let closeDb = async () => {};
if (local) {
  const t = await openTestDatabase();
  cipher = createPhiCipher(TEST_DATA_KEY);
  await seedRiverbend(t.db, cipher);
  db = t.db; clinicId = RIVERBEND_CLINIC.id; closeDb = () => t.close();
} else {
  if (!process.env.DATABASE_URL || !process.env.ATTENDRA_DATA_KEY) stop('DATABASE_URL and ATTENDRA_DATA_KEY are needed (the voice service has both)');
  db = connect(process.env.DATABASE_URL!);
  cipher = createPhiCipher(process.env.ATTENDRA_DATA_KEY!);
  clinicId = flag('--clinic')!;
}

const before = await settingsFingerprint(db, clinicId);
if (before === 'null') stop(`no clinic ${clinicId}`);
const caller = await pickSmokeCaller(db, cipher, clinicId);
if (!caller) stop(`clinic ${clinicId} has no household with an owner, a species and a number to play`);

const since = new Date();
// --at: today at that local time in the clinic's zone, the clock moving on from there as the call goes
let now: (() => Date) | undefined;
if (pinned) {
  const zone = (await clinicById(db, clinicId))?.timezone ?? 'UTC';
  const start = zonedInstant(pinnedDay ?? localDateOf(new Date(), zone), pinned, zone);
  const began = Date.now();
  now = () => new Date(start.getTime() + (Date.now() - began));
}
const lines: SmokeLine[] = [];
const costs: { lang: SmokeLang; usd: number | null; usage: SmokeUsage }[] = [];
const callIds: string[] = [];
const extra: string[] = [];
for (const lang of langs) {
  const voice = new ToolsPathPlanner(new OpenAI({ maxRetries: 1 }), 'a', model);
  let callId: string | null = null;
  try {
    const call = await openSmokeCall({ db, cipher, clinicId, planner: voice, log, now, callerId: withCallerId ? caller.phone : null });
    callId = call.callId;
    callIds.push(call.callId);
    lines.push(...await playSmoke(lang, caller!, call.driver, call.probe, undefined, call.clock));
    // a reply the caller waited for longer than this, with nothing said, fails the call (foundation 2026-12-20, 6.2)
    const wait = call.longestWaitMs();
    extra.push(wait > SMOKE_MAX_WAIT_MS ? `SMOKE FAIL ${lang} speed: the caller waited ${(wait / 1000).toFixed(1)} s with nothing said (limit ${SMOKE_MAX_WAIT_MS / 1000} s)` : `SMOKE NOTE ${lang} longest wait ${(wait / 1000).toFixed(1)} s`);
    const usage = usageOf(call.timings);
    costs.push({ lang, usd: smokeCostUsd(usage, model), usage });
    const left = await cancelLeftovers(db, clinicId, call.callId);
    if (left) extra.push(`SMOKE NOTE ${lang}: ${left} visit${left === 1 ? '' : 's'} a failed step left booked, cancelled as booked in error`);
    await call.close(usage, model);
  } catch (err) {
    extra.push(`SMOKE FAIL ${lang} call: ${(err as Error).message.slice(0, 200)}`);
    if (callId) await cancelLeftovers(db, clinicId, callId).catch(() => 0);
  } finally {
    voice.close();
  }
}
const until = new Date(Date.now() + 1000);
const after = await settingsFingerprint(db, clinicId);
const report = smokeReport(lines, costs);
const settingsChanged = after !== before;
for (const l of report.slice(0, -1)) console.log(l);
for (const l of extra) console.log(l);
if (settingsChanged) console.log('SMOKE FAIL settings: the clinic\'s settings changed during the smoke call; look at the audit log now');
console.log(`SMOKE-CALLS ${callIds.join(' ') || 'none'}`);
console.log(`SMOKE-WINDOW ${since.toISOString()} ${until.toISOString()}`);
const failed = settingsChanged || extra.some((l) => l.startsWith('SMOKE FAIL')) || lines.length < langs.length * 5 || lines.some((l) => !l.pass);
console.log(failed && report.at(-1)!.startsWith('SMOKE-OK') ? report.at(-1)!.replace('SMOKE-OK', 'SMOKE-FAILED') : report.at(-1)!);
await closeDb();
process.exit(failed ? 1 : 0);
