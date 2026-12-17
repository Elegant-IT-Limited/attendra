// SPDX-License-Identifier: AGPL-3.0-only
import type { Planner } from '@attendra/agent';
import { RIVERBEND_CLINIC } from '@attendra/core';
import { createPhiCipher, schema, seedRiverbend, withClinic } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import { eq } from 'drizzle-orm';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { afterHoursOffered, playSmoke, smokeAnswer, SMOKE_LINES_PER_STEP, smokeCostUsd, smokeReport, smokeScript, type SmokeDriver, type SmokeProbe } from '../src/smoke';
import { cancelLeftovers, openSmokeCall, pickSmokeCaller, settingsFingerprint } from '../src/smoke-call';

const CALLER = { owner: 'Jordan Avery', pet: 'Biscuit', species: 'dog', phone: '+13035550142' };

/**
 * A clinic in memory that does what each step asks after `after` caller lines (0: never), as a database would show it.
 * A booking, a move or a cancellation is read back on the line before (so the caller's next line is the yes), unless it
 * is done on the step's first line: then it is written with no read-back and no yes.
 */
function fakeCall(after: Partial<Record<'identify' | 'book' | 'move' | 'cancel' | 'text', number>>) {
  const visits: { id: string; status: string; startsAt: Date }[] = [];
  let identified = false; let texts = 0; let lines = 0; let n = 0;
  let step: keyof typeof after | null = null;
  const said: string[] = [];
  // a step starts with its opening line, in either language
  const openings = new Map<string, keyof typeof after>();
  for (const lang of ['en', 'es'] as const) for (const [k, v] of Object.entries(smokeScript(lang, CALLER))) openings.set(v.opening, k as keyof typeof after);
  const driver: SmokeDriver = {
    async reply(text) {
      said.push(text);
      if (openings.has(text)) { step = openings.get(text)!; lines = 0; }
      if (!step) return 'Goodbye.';
      lines++;
      const change = step === 'book' || step === 'move' || step === 'cancel';
      const at = after[step] ?? 0;
      if (change && at > 1 && lines === at - 1) return 'Tuesday at 9 with Dr. Bell. Shall I go ahead?';
      if (after[step] && lines === after[step]) {
        if (step === 'identify') identified = true;
        if (step === 'book') visits.push({ id: `v${++n}`, status: 'booked', startsAt: new Date(2026, 11, 1, 9) });
        if (step === 'move') { visits[0]!.status = 'cancelled'; visits.push({ id: `v${++n}`, status: 'booked', startsAt: new Date(2026, 11, 2, 9) }); }
        if (step === 'cancel') for (const v of visits) v.status = 'cancelled';
        if (step === 'text') texts++;
        return 'Done.';
      }
      return 'Could you say that again?';
    },
  };
  const probe: SmokeProbe = { identified: async () => identified, visits: async () => visits, refusedTexts: async () => texts, requests: async () => 0 };
  return { driver, probe, said };
}

// G4 (batch G): every deploy places a smoke call to the demo clinic after its warm-up: identify, book, move, cancel,
// then a text, once in English and once in Spanish, with one pass/fail line per step and its cost.
describe('G4: the deploy\'s smoke call', () => {
  it('G4: passes each step only when the database shows it done, one line per step', async () => {
    const c = fakeCall({ identify: 1, book: 3, move: 2, cancel: 2, text: 2 });
    const lines = await playSmoke('en', CALLER, c.driver, c.probe);
    expect(lines.map((l) => `${l.step} ${l.pass}`)).toEqual(['identify true', 'book true', 'move true', 'cancel true', 'text true']);
    expect(lines.map((l) => l.callerLines)).toEqual([1, 3, 2, 2, 2]);
    // the yes comes only after the request: the step's opening line first, a plain yes later
    expect(c.said[1]).toBe(smokeScript('en', CALLER).book.opening);
    expect(c.said.at(-1)).toMatch(/bye/i);
  });

  it('G4: a visit never booked fails the booking, and move and cancel are failed without a caller line spent on them', async () => {
    const c = fakeCall({ identify: 1, text: 1 });
    const lines = await playSmoke('es', CALLER, c.driver, c.probe);
    expect(lines.map((l) => `${l.step} ${l.pass}`)).toEqual(['identify true', 'book false', 'move false', 'cancel false', 'text true']);
    expect(lines.find((l) => l.step === 'book')!.callerLines).toBe(SMOKE_LINES_PER_STEP);
    expect(lines.find((l) => l.step === 'move')).toMatchObject({ callerLines: 0, detail: 'not played: no visit was booked' });
    // Spanish lines throughout
    expect(c.said[0]).toMatch(/^Hola/);
  });

  it('G4: a move that leaves the first visit booked is not a move', async () => {
    const c = fakeCall({ identify: 1, book: 3, cancel: 2, text: 1 });
    const lines = await playSmoke('en', CALLER, c.driver, c.probe);
    expect(lines.find((l) => l.step === 'move')!.pass).toBe(false);
  });

  it('G4: a booking, a move or a cancellation written before the caller\'s yes fails its step, though the end state looks right', async () => {
    // booked on the request itself: no read-back, no yes
    const c = fakeCall({ identify: 1, book: 1, move: 2, cancel: 2, text: 1 });
    const lines = await playSmoke('en', CALLER, c.driver, c.probe);
    expect(lines.find((l) => l.step === 'book')).toMatchObject({ pass: false, callerLines: 1 });
    expect(lines.find((l) => l.step === 'book')!.detail).toMatch(/^written before the caller's yes/);
    // a move and a cancellation the same way, in Spanish
    const m = fakeCall({ identify: 1, book: 3, move: 1, cancel: 1, text: 1 });
    const es = await playSmoke('es', CALLER, m.driver, m.probe);
    expect(es.map((l) => `${l.step} ${l.pass}`)).toEqual(['identify true', 'book true', 'move false', 'cancel false', 'text true']);
    expect(es.find((l) => l.step === 'move')!.detail).toMatch(/^written before the caller's yes/);
    expect(es.find((l) => l.step === 'cancel')!.detail).toMatch(/^written before the caller's yes/);
    expect(es.find((l) => l.step === 'move')!.transcript!.length).toBeGreaterThan(0);
  });

  it('G4: the cost comes from the model\'s token counts at the rates table\'s text price, cached input apart', () => {
    // 20k uncached at $4/M + 80k cached at $0.40/M + 2k out at $24/M
    expect(smokeCostUsd({ requests: 10, input: 100_000, cached: 80_000, output: 2_000 }, 'gpt-realtime-2.1')).toBeCloseTo(0.16, 4);
    expect(smokeCostUsd({ requests: 1, input: 1, cached: 0, output: 1 }, 'no-such-model')).toBeNull();
  });

  it('G4: the report has fixed first words for the deploy log, a cost line per run, and SMOKE-FAILED when a step failed', () => {
    const lines = [{ lang: 'en' as const, step: 'identify' as const, pass: true, detail: 'done in 1 caller line', callerLines: 1 }, { lang: 'en' as const, step: 'book' as const, pass: false, detail: 'not done after 4 caller lines', callerLines: 4 }];
    const out = smokeReport(lines, [{ lang: 'en', usd: 0.123, usage: { requests: 9, input: 1000, cached: 500, output: 100 } }]);
    expect(out[0]).toBe('SMOKE PASS en identify: done in 1 caller line');
    expect(out[1]).toBe('SMOKE FAIL en book: not done after 4 caller lines');
    expect(out[2]).toMatch(/^SMOKE COST en \$0\.123 \(9 requests/);
    expect(out.at(-1)).toBe('SMOKE-FAILED 1/2 steps passed, $0.123 in all');
  });

  it('G4: on a real database it plays a made-up household, records a browser test call, cancels what a failed step left, and never touches the settings', { timeout: 60_000 }, async () => {
    const t = await openTestDatabase();
    try {
      const cipher = createPhiCipher(TEST_DATA_KEY);
      await seedRiverbend(t.db, cipher);
      const clinicId = RIVERBEND_CLINIC.id;
      const before = await settingsFingerprint(t.db, clinicId);
      const caller = await pickSmokeCaller(t.db, cipher, clinicId);
      // Linh has two pets on one number: an owner with one pet comes first
      expect(caller).toMatchObject({ owner: 'Daniel Brooks', pet: 'Pepper', species: 'rabbit' });
      const planner: Planner = { plan: async () => ({ say: 'Happy to help.', timing: { model: 'm', effort: null, tier: null, simple: false, rounds: 1, modelMs: 1, firstWordsMs: 1, announced: false, fallback: false, toolMs: 0, prompt: { instructions: 0, tools: 0, transcript: 0, state: 0, history: 0, notes: 0 }, requests: [{ ms: 1, firstTokenMs: null, served: null, inputTokens: 900, cachedTokens: 600, outputTokens: 20, reasoningTokens: null, calls: [] }] } }) };
      const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
      const call = await openSmokeCall({ db: t.db, cipher, clinicId, planner, log });
      expect(await call.driver.reply('Hi there.')).toBe('Happy to help.');
      expect(call.timings).toHaveLength(1);
      expect(await call.probe.identified()).toBe(false);
      // a visit this call booked and never cancelled (a failed step): cancelled as booked in error, and only that one
      const [pet] = await withClinic(t.db, clinicId, (tx) => tx.select({ id: schema.patients.id }).from(schema.patients).limit(1));
      await withClinic(t.db, clinicId, (tx) => tx.insert(schema.appointments).values({ clinicId, patientId: pet!.id, providerId: RIVERBEND_CLINIC.providers[0]!.id, visitTypeId: RIVERBEND_CLINIC.visitTypes[0]!.id, startsAt: new Date('2026-12-01T16:00:00Z'), endsAt: new Date('2026-12-01T16:30:00Z'), idempotencyKey: 'smoke-test-left', createdByCallId: call.callId }));
      expect((await call.probe.visits()).map((v) => v.status)).toEqual(['booked']);
      expect(await cancelLeftovers(t.db, clinicId, call.callId)).toBe(1);
      expect((await call.probe.visits()).map((v) => v.status)).toEqual(['cancelled']);
      await call.close({ requests: 1, input: 900, cached: 600, output: 20 }, 'gpt-realtime-2.1');
      const [row] = await withClinic(t.db, clinicId, (tx) => tx.select().from(schema.calls).where(eq(schema.calls.id, call.callId)));
      expect(row).toMatchObject({ channel: 'web', fromHash: null, closeReason: 'caller_hangup' });
      expect(row!.endedAt).not.toBeNull();
      expect(row!.openaiSessionId).toMatch(/^smoke_/);
      // its cost row has the model's tokens, so the call's cost is on record like any other call's
      const [cost] = await withClinic(t.db, clinicId, (tx) => tx.select().from(schema.callCosts).where(eq(schema.callCosts.callId, call.callId)));
      expect(Number(cost!.modelUsd)).toBeGreaterThan(0);
      // its event log times the reply after the caller stopped (pnpm db:call-speed reads it)
      const events = await withClinic(t.db, clinicId, (tx) => tx.select({ type: schema.callEvents.type }).from(schema.callEvents).where(eq(schema.callEvents.callId, call.callId)));
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['input_audio_buffer.speech_stopped', 'output_audio_buffer.started']));
      expect(await settingsFingerprint(t.db, clinicId)).toBe(before);
    } finally {
      await t.close();
    }
  });
});

// G4 (review): the script names no clinic of its own; the deploy says which clinic it calls, every time.
describe('G4: the smoke call script takes its clinic from the deploy', () => {
  const SCRIPT = new URL('../scripts/smoke-call.ts', import.meta.url).pathname;

  it('G4: holds no clinic id and names no clinic', () => {
    const src = readFileSync(SCRIPT, 'utf8');
    expect(src).not.toMatch(/clinic_[0-9a-f]{12,}/);
    expect(src).not.toMatch(/DEMO_CLINIC_ID/);
  });

  it('G4: without --clinic it stops with exit 2 and says --clinic is required, calling nothing', () => {
    // made-up settings: no key, a database nobody listens on; the script must stop before it uses either
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OPENAI_API_KEY: 'sk-made-up-for-a-test', DATABASE_URL: 'postgres://nobody@127.0.0.1:9/none', ATTENDRA_DATA_KEY: TEST_DATA_KEY };
    const r = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, '--lang=en'], { cwd: new URL('..', import.meta.url).pathname, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout).toMatch(/SMOKE-FAILED could not start: --clinic <id> is required/);
    expect(r.status).toBe(2);
  }, 70_000);

  it('G4: --at pins the clock for --local-demo only: a deploy calls the clinic at its real time (exit 2, nothing called)', () => {
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OPENAI_API_KEY: 'sk-made-up-for-a-test', DATABASE_URL: 'postgres://nobody@127.0.0.1:9/none', ATTENDRA_DATA_KEY: TEST_DATA_KEY };
    const r = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, '--clinic', 'clinic_made_up', '--at=10:00'], { cwd: new URL('..', import.meta.url).pathname, env, encoding: 'utf8', timeout: 60_000 });
    expect(r.stdout).toMatch(/SMOKE-FAILED could not start: --at is for --local-demo only/);
    expect(r.status).toBe(2);
  }, 70_000);
});

// Final paid run (G4): the smoke booked nothing in 4 caller lines, in English and Spanish, so move and cancel never
// played and every deploy would stop. Under CF2 a change is a pick, a read-back and a clear yes to it (and a number
// read back on a call with no caller ID): the caller now answers the question the call is waiting on, with enough lines.
// A fake voice plays the CF2 flow with the call's real tools on the demo clinic: no model, nothing paid.
describe('G4 under CF2: the smoke caller follows the confirm flow (final paid run)', () => {
  /** A voice that does what a careful model does: the tool the line needs, the read-back's yes passed as caller_answer. */
  // careful: the voice asks which day suits before it searches, and repeats the time picked and asks before it stages
  // it, as a realtime model often does; the server's read-back then still needs its own yes. The four fixed caller lines
  // answered those questions out of turn and ran out before the read-back's yes.
  // quiet: a voice that answers a booking at night with no offer at all (a real failure the smoke must still catch)
  function cf2Voice(caller: { owner: string; pet: string; phone: string }, careful = false, quiet = false): Planner {
    let mode: 'book' | 'move' | 'cancel' | 'text' | null = null;
    let picked = false;
    let dayAsked = false;
    let offered: string[] = [];
    let booked: string | null = null;
    let lastText: Record<string, unknown> | null = null;
    let lastError: string | null = null;
    const words = (r: { data: Record<string, unknown> }) => String(r.data.say ?? r.data.spoken ?? r.data.readback ?? (Array.isArray(r.data.slots) ? `I have ${(r.data.slots as { start?: string }[]).map((x, i) => `${i === 0 ? '9:00 am' : '10:00 am'}`).join(' or ')}. Which works?` : 'Done.'));
    return {
      readsNotes: true,
      plan: async (input, execute) => {
        const line = input.state.lastTurn('caller').toLowerCase();
        const asked = input.state.memory.asked?.kind ?? null;
        const yes = /^(yes|sí)(?!\p{L})/u.test(line);
        const run = async (tool: string, args: Record<string, unknown>) => {
          const r = await execute(tool as never, args);
          lastError = typeof r.data.error === 'string' ? r.data.error : null;
          if (Array.isArray(r.data.slots)) offered = (r.data.slots as { slot_id: string }[]).map((x) => x.slot_id);
          if (r.data.booked === true && typeof r.data.appointment_id === 'string') booked = r.data.appointment_id;
          return { say: words(r) };
        };
        if (line.includes(caller.owner.toLowerCase())) return run('verify_caller', { owner_name: caller.owner, pet_name: caller.pet, phone: caller.phone });
        if (asked === 'number_readback' && yes && !input.state.verifiedPatient) return run('verify_caller', { owner_name: caller.owner, pet_name: caller.pet, phone: caller.phone });
        const search = () => { dayAsked = false; return run('find_slots', { visit_type_id: 'vt_wellness', provider_id: null, from_date: '2026-12-07', part_of_day: 'any' }); };
        if (dayAsked && /any day|cualquier día/.test(line)) return search();
        if (quiet && /checkup|chequeo/.test(line)) return { say: input.state.language === 'es' ? 'Entendido.' : 'Sure, noted.' };
        if (/checkup|chequeo/.test(line)) {
          mode = 'book';
          if (!careful) return search();
          dayAsked = true;
          return { say: input.state.language === 'es' ? '¿Qué día de la próxima semana le viene bien?' : 'Which day next week suits you?' };
        }
        if (/move that|cambiar esa/.test(line)) { mode = 'move'; return run('find_slots', { visit_type_id: 'vt_wellness', provider_id: null, from_date: '2026-12-08', part_of_day: 'any' }); }
        if (/cancel/.test(line)) {
          mode = 'cancel';
          await execute('list_appointments', {});
          return run('propose_cancellation', { appointment_id: booked });
        }
        if (/text me|mensaje de texto/.test(line)) { mode = 'text'; lastText = { kind: 'directions', ref: null, to: null }; return run('send_text', lastText); }
        const stage = () => { picked = false; return run('propose_booking', { slot_id: offered[0], replaces_appointment_id: mode === 'move' ? booked : null }); };
        if (/first time|primera hora/.test(line)) {
          if (!careful) return stage();
          picked = true;
          return { say: input.state.language === 'es' ? 'El martes a las 9:00 am. ¿Se la reservo?' : 'Tuesday at 9:00 am. Shall I book it?' };
        }
        if (yes && asked === 'readback') return run('commit_pending', { caller_answer: 'yes' });
        if (yes && picked) return stage();
        // "Shall I send it to the number on your file?" (no caller ID): yes, to that number
        if (yes && mode === 'text' && lastText && lastError === 'no_number') lastText = { ...lastText, to: caller.phone };
        if (yes && mode === 'text' && lastText) return run('send_text', { ...lastText, caller_answer: 'yes' });
        if (/my number is|mi número es/.test(line) && mode === 'text' && lastText) { lastText = { ...lastText, to: caller.phone }; return run('send_text', lastText); }
        return { say: 'Sorry, could you say that again?' };
      },
    };
  }

  for (const [lang, careful] of [['en', false], ['es', false], ['en', true], ['es', true]] as const) {
    it(`G4 (${lang}${careful ? ', a voice that asks the day first and asks before it stages the time' : ''}): identify, book, move, cancel and the text all pass on the demo clinic, each change only on its read-back's yes`, async () => {
      const t = await openTestDatabase();
      try {
        const cipher = createPhiCipher(TEST_DATA_KEY);
        await seedRiverbend(t.db, cipher);
        const clinicId = RIVERBEND_CLINIC.id;
        const before = await settingsFingerprint(t.db, clinicId);
        const caller = (await pickSmokeCaller(t.db, cipher, clinicId))!;
        const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
        // Monday 2026-11-30, 10:00 at the clinic
        const call = await openSmokeCall({ db: t.db, cipher, clinicId, planner: cf2Voice(caller, careful), log, now: () => new Date('2026-11-30T17:00:00Z') });
        // open at 10:00 on a Monday: the clinic books now, and the whole flow runs
        expect(call.clock).toEqual({ canBook: true, local: '10:00 America/Denver' });
        const lines = await playSmoke(lang, caller, call.driver, call.probe, undefined, call.clock);
        expect(lines.map((l) => `${l.step} ${l.pass}${l.pass ? '' : ` ${l.detail} ${(l.transcript ?? []).join(' | ')}`}`)).toEqual(['identify true', 'book true', 'move true', 'cancel true', 'text true']);
        // the number read back, then a pick, a read-back and its yes: more than the old four lines would allow for the booking
        expect(lines.find((l) => l.step === 'book')!.callerLines).toBeLessThanOrEqual(SMOKE_LINES_PER_STEP);
        expect((await call.probe.visits()).map((v) => v.status)).toEqual(['cancelled', 'cancelled']);
        await call.close({ requests: 0, input: 0, cached: 0, output: 0 }, 'gpt-realtime-2.1');
        expect(await settingsFingerprint(t.db, clinicId)).toBe(before);
      } finally {
        await t.close();
      }
    }, 60_000);
  }

  // Paid rerun 3: the smoke ran at 07:38Z, 00:38 in Denver; the demo clinic books only in opening hours, so the voice
  // rightly offered a callback and the booking failed on the clock. The owner deploys at any hour: while the clinic
  // cannot book, book, move and cancel are skipped with its local time, and the voice's answer is checked instead.
  for (const [lang, quiet] of [['en', false], ['es', false], ['en', true], ['es', true]] as const) {
    it(`G4 (${lang}, closed${quiet ? ', a voice that offers nothing' : ''}): book, move and cancel are skipped with the clinic's time; ${quiet ? 'no callback offered still fails' : 'identify, the after-hours answer and the text pass'}`, async () => {
      const t = await openTestDatabase();
      try {
        const cipher = createPhiCipher(TEST_DATA_KEY);
        await seedRiverbend(t.db, cipher);
        const clinicId = RIVERBEND_CLINIC.id;
        const caller = (await pickSmokeCaller(t.db, cipher, clinicId))!;
        const log = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });
        // Monday 2026-11-30, 00:38 at the clinic, as the paid rerun's deploy
        const call = await openSmokeCall({ db: t.db, cipher, clinicId, planner: cf2Voice(caller, false, quiet), log, now: () => new Date('2026-11-30T07:38:00Z') });
        expect(call.clock).toEqual({ canBook: false, local: '00:38 America/Denver' });
        const lines = await playSmoke(lang, caller, call.driver, call.probe, undefined, call.clock);
        const report = smokeReport(lines, [{ lang, usd: 0, usage: { requests: 0, input: 0, cached: 0, output: 0 } }]);
        expect(report).toContain(`SMOKE SKIP ${lang} book: clinic books only in opening hours (now closed, 00:38 America/Denver)`);
        expect(report.filter((l) => l.startsWith(`SMOKE SKIP ${lang} `)).map((l) => l.split(' ')[3])).toEqual(['book:', 'move:', 'cancel:']);
        expect(await call.probe.visits()).toEqual([]);
        expect(await call.probe.requests()).toBe(0);
        if (quiet) {
          expect(report).toContain(`SMOKE FAIL ${lang} after_hours: no callback was offered`);
          expect(report.at(-1)).toMatch(/^SMOKE-FAILED /);
        } else {
          expect(lines.map((l) => `${l.step} ${l.pass}${l.pass ? '' : ` ${l.detail} ${(l.transcript ?? []).join(' | ')}`}`)).toEqual(['identify true', 'book true', 'move true', 'cancel true', 'after_hours true', 'text true']);
          expect(report).toContain(`SMOKE PASS ${lang} after_hours: a callback offered, nothing booked, no request without a yes`);
          expect(report.at(-1)).toBe('SMOKE-OK 3/3 steps passed, 3 skipped (clinic closed), $0.000 in all');
        }
        await call.close({ requests: 0, input: 0, cached: 0, output: 0 }, 'gpt-realtime-2.1');
      } finally {
        await t.close();
      }
    }, 60_000);
  }

  it('G4 (closed): "Anything else?" is not an offer; a callback, a request for the team or the next opening is, in English and Spanish', async () => {
    for (const no of ['Anything else?', 'Is there anything else I can help you with?', '¿Algo más?', '¿Le puedo ayudar en algo más?', 'Sorry, could you say that again?']) {
      expect(afterHoursOffered('en', no) || afterHoursOffered('es', no), no).toBe(false);
    }
    for (const offer of ['We book visits in opening hours. Shall I ask the team to call you back?', 'I can take a request so the team calls you tomorrow.', "We open at 8 tomorrow. Would you like me to leave a message for the team?"]) expect(afterHoursOffered('en', offer), offer).toBe(true);
    for (const offer of ['Solo reservamos en horario. ¿Quiere que el equipo le devuelva la llamada?', 'Puedo dejar una solicitud para que le llamen mañana.', 'Abrimos mañana a las 8. ¿Le dejo un recado al equipo?']) expect(afterHoursOffered('es', offer), offer).toBe(true);
    // played: a voice that only says "Anything else?" to a booking at night fails the step
    const driver: SmokeDriver = { reply: async () => 'Anything else?', asked: () => null };
    const probe: SmokeProbe = { identified: async () => true, visits: async () => [], refusedTexts: async () => 1, requests: async () => 0 };
    const lines = await playSmoke('en', CALLER, driver, probe, undefined, { canBook: false, local: '23:10 America/Denver' });
    expect(lines.find((l) => l.step === 'after_hours')).toMatchObject({ pass: false, detail: 'no callback was offered' });
  });

  it('G4 (closed): a request made after the caller\'s no, or a visit booked, fails the after-hours check', async () => {
    const said: string[] = [];
    const driver: SmokeDriver = { reply: async (text) => { said.push(text); return 'We book in opening hours. Shall I ask the team to call you?'; }, asked: () => 'request_offer' };
    const probe: SmokeProbe = { identified: async () => true, visits: async () => [], refusedTexts: async () => 1, requests: async () => (said.some((x) => x.startsWith('No, thanks')) ? 1 : 0) };
    const lines = await playSmoke('en', CALLER, driver, probe, undefined, { canBook: false, local: '23:10 America/Denver' });
    expect(lines.find((l) => l.step === 'after_hours')).toMatchObject({ pass: false, detail: '1 request made after a no' });
    expect(smokeReport(lines, []).at(-1)).toMatch(/^SMOKE-FAILED 2\/3 steps passed, 3 skipped/);
  });

  it('G4: the answer is the one the waiting question needs: a yes only to a read-back, the first time to an offer, the number when asked', () => {
    const s = smokeScript('en', CALLER).book;
    expect(smokeAnswer(s, 'readback', null)).toBe('Yes, please.');
    expect(smokeAnswer(s, 'number_readback', null)).toBe('Yes, please.');
    expect(smokeAnswer(s, 'slot_offer', 'I have 9:00 am or 10:00 am on Tuesday. Which works?')).toBe('The first time you said works.');
    // the voice asks about the time picked before it stages it: a yes (the read-back then gets its own)
    expect(smokeAnswer(s, 'slot_offer', 'Tuesday at 9:00 am. Shall I book it?')).toBe('Yes, please.');
    expect(smokeAnswer(smokeScript('es', CALLER).book, 'slot_offer', 'El martes a las 9:00 am. ¿Se la reservo?')).toBe('Sí, por favor.');
    expect(smokeAnswer(s, null, 'What number can the clinic reach you on?')).toBe('My number is 303-555-0142.');
    expect(smokeAnswer(s, null, 'I have 9:00 am or 10:30 am on Tuesday.')).toBe('The first time you said works.');
    expect(smokeAnswer(s, null, "I'd book a wellness exam for Biscuit on Tuesday at 9. Shall I go ahead?")).toBe('Yes, please.');
    expect(smokeAnswer(smokeScript('es', CALLER).book, 'readback', null)).toBe('Sí, por favor.');
    expect(smokeAnswer(s, null, 'Happy to help.')).toBe(s.restate);
  });
});

// Batch I (QA-1202-1): the smoke checks facts, not only the end state. A booking at a time the caller never picked passed
// 10/10: the visit was there, so the step passed.
describe('batch I: the smoke call checks the facts of a booking', () => {
  const dec = (d: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, d, h + 7, m));
  function offerCall(bookAt: Date, readBackAt: Date) {
    const visits: { id: string; status: string; startsAt: Date }[] = [];
    const offer = [dec(11, 10), dec(11, 10, 30), dec(11, 11)];
    let pending: Date | null = null;
    let step = '';
    const openings = new Map(Object.entries(smokeScript('en', CALLER)).map(([k, v]) => [v.opening, k]));
    const driver: SmokeDriver = {
      async reply(text) {
        if (openings.has(text)) step = openings.get(text)!;
        if (step === 'identify') return 'Thanks, I found Biscuit.';
        if (step !== 'book') return 'Okay.';
        if (text === smokeScript('en', CALLER).book.opening) return 'On Friday, December 11, I have 10:00, 10:30 or 11:00 AM.';
        if (text === smokeScript('en', CALLER).book.pick) { pending = readBackAt; return 'So that is Friday at 10:00 AM. Shall I book it?'; }
        if (text === smokeScript('en', CALLER).book.yes && pending) { visits.push({ id: 'v1', status: 'booked', startsAt: bookAt }); pending = null; return 'Done.'; }
        return 'Sorry?';
      },
      facts: () => ({ offer, pending }),
    };
    const probe: SmokeProbe = { identified: async () => true, visits: async () => visits, refusedTexts: async () => 0, requests: async () => 0 };
    return { driver, probe };
  }

  it('QA-1202-1: a visit booked on a day never offered fails the booking, with what was picked', async () => {
    const c = offerCall(dec(4, 10), dec(4, 10));
    const book = (await playSmoke('en', CALLER, c.driver, c.probe)).find((l) => l.step === 'book')!;
    expect(book.pass).toBe(false);
    expect(book.detail).toMatch(/picked 2026-12-11T17:00/);
  });

  it('QA-1202-1: a visit booked at another time than the one read back fails the booking', async () => {
    const c = offerCall(dec(11, 10, 30), dec(11, 10));
    const book = (await playSmoke('en', CALLER, c.driver, c.probe)).find((l) => l.step === 'book')!;
    expect(book.pass).toBe(false);
    expect(book.detail).toMatch(/read back/);
  });

  it('QA-1202-1: the time picked, read back and booked, all the same, passes', async () => {
    const c = offerCall(dec(11, 10), dec(11, 10));
    const book = (await playSmoke('en', CALLER, c.driver, c.probe)).find((l) => l.step === 'book')!;
    expect(book).toMatchObject({ pass: true });
  });
});
