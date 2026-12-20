// SPDX-License-Identifier: AGPL-3.0-only
/**
 * G4: the smoke call wired to a real database (production's, in the deployed engine image, or an in-process one for a
 * local measure): the demo clinic's own settings and records, the call recorded as a browser test call, every tool run
 * against the real schedule. smoke.ts has the steps and the checks; this file has the call around them.
 */
import { CallAgent, CallState, offerInSpokenOrder, type Planner, type PlannerTiming } from '@attendra/agent';
import { asE164, callPath, ClinicConfig, clinicNow, type Messenger, openAiEngineOf, REPLY_TRIGGERS } from '@attendra/core';
import { TwilioMessenger } from '@attendra/telephony';
import { CallEventLog, CallRepository, clinicById, type Database, type PhiCipher, phiContext, PostgresAuditLog, PostgresPatientDirectory, PostgresTaskQueue, schema, withClinic } from '@attendra/db';
import type { Logger } from '@attendra/observability';
import { BuiltinScheduler } from '@attendra/scheduling';
import { and, asc, eq, isNotNull, isNull, notInArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { SmokeCaller, SmokeClock, SmokeDriver, SmokeProbe, SmokeUsage } from './smoke';

/** The texts a booking, move or cancel sends by itself: not what the caller asked to have texted. */
const CONFIRMATIONS = ['booking_confirmed', 'change_confirmed', 'cancel_confirmed'];

/**
 * The household the smoke call plays: the clinic's own made-up records (the demo clinic's baseline), never one a call
 * created, with an owner's name, a species and a number on file. An owner with one pet first, so "my dog" is that pet.
 */
export async function pickSmokeCaller(db: Database, cipher: PhiCipher, clinicId: string): Promise<SmokeCaller | null> {
  const p = schema.patients;
  const rows = await withClinic(db, clinicId, (tx) => tx.select({ firstNameEnc: p.firstNameEnc, guardianNameEnc: p.guardianNameEnc, speciesEnc: p.speciesEnc, phoneEnc: p.phoneEnc })
    .from(p).where(and(eq(p.clinicId, clinicId), isNull(p.deletedAt), isNull(p.createdByCallId), eq(p.status, 'active'), isNotNull(p.phoneEnc), isNotNull(p.guardianNameEnc), isNotNull(p.speciesEnc)))
    .orderBy(asc(p.createdAt), asc(p.id)).limit(200));
  const ctx = (column: string) => phiContext(clinicId, column);
  const people = rows.map((r) => ({
    pet: cipher.decrypt(r.firstNameEnc, ctx('patients.first_name')),
    owner: cipher.decrypt(r.guardianNameEnc!, ctx('patients.guardian_name')),
    species: cipher.decrypt(r.speciesEnc!, ctx('patients.species')),
    phone: cipher.decrypt(r.phoneEnc!, ctx('patients.phone')),
  })).filter((x) => x.pet && x.owner && x.species && /\d{10}/.test(x.phone.replace(/\D/g, '')));
  const perPhone = new Map<string, number>();
  for (const x of people) perPhone.set(x.phone, (perPhone.get(x.phone) ?? 0) + 1);
  return people.find((x) => perPhone.get(x.phone) === 1) ?? people[0] ?? null;
}

/** The clinic's settings as stored: read before and after the smoke, which must never change them. */
export const settingsFingerprint = async (db: Database, clinicId: string) => JSON.stringify(await clinicById(db, clinicId));

/** Visits this call left booked (a step that failed half-way), cancelled as booked in error: the smoke leaves no visit behind. */
export async function cancelLeftovers(db: Database, clinicId: string, callId: string): Promise<number> {
  const a = schema.appointments;
  const rows = await withClinic(db, clinicId, (tx) => tx.update(a).set({ status: 'cancelled', cancelReason: 'booked_in_error', cancelledByCallId: callId, statusChangedAt: new Date() })
    .where(and(eq(a.clinicId, clinicId), eq(a.createdByCallId, callId), eq(a.status, 'booked'))).returning({ id: a.id }));
  return rows.length;
}

export interface SmokeCall {
  callId: string;
  driver: SmokeDriver;
  /** The caller's longest wait for the first word of a reply (a hold line counts, as on a call), ms. */
  longestWaitMs(): number;
  probe: SmokeProbe;
  /** Every model request of the call, with its tokens. */
  timings: PlannerTiming[];
  /** Whether the clinic books on this call now, and its local time (book, move and cancel are skipped when it cannot). */
  clock: SmokeClock;
  /** Ends the call as a caller's hang-up, with what it cost, and writes the rest of its event log. */
  close(usage: SmokeUsage, model: string): Promise<void>;
}

/**
 * Opens one smoke call: a browser test call (channel web, no caller ID, no number kept) on the clinic, recorded and
 * audited as one, with its event log (so `pnpm db:call-speed` times its replies; with no audio, a reply's start is the
 * model's finished text; the path is the clinic's engine with the tools flow). Texts are refused as a test call's are,
 * before any carrier, with their row: `refusedTexts` counts the rows of texts the caller asked for (not confirmations).
 */
export async function openSmokeCall(o: { db: Database; cipher: PhiCipher; clinicId: string; planner: Planner; log: Logger; now?: () => Date; callerId?: string | null }): Promise<SmokeCall> {
  const { db, cipher, clinicId, log } = o;
  const now = o.now ?? (() => new Date());
  const parsed = ClinicConfig.safeParse(await clinicById(db, clinicId));
  if (!parsed.success) throw new Error(`clinic ${clinicId}: no such clinic, or its settings do not parse`);
  const clinic = parsed.data;
  const calls = new CallRepository(db, cipher);
  // tagged with the path it runs on: the clinic's OpenAI engine (gpt-realtime in text mode is path A's), tools flow; it
  // showed as unknown/tools (batch I, QA-1202-8)
  const engine = openAiEngineOf(clinic) ?? 'gpt-realtime';
  const callId = await calls.open(clinic.id, `smoke_${randomUUID()}`, null, 'web', undefined, null, { engine, voiceFlow: 'tools' });
  // a browser test call never texts anyone (the voice service's testCallTexts): asked to send, it is refused as test_call
  // by the real messenger, which records the row (status not_sent, reason test_call), as on a test call: a promised text
  // shows in the export (batch I, QA-1202-5). No carrier here: a null sender.
  const sms = new TwilioMessenger(db, cipher, null, () => clinic.phoneNumbers[0]!, { actor: 'voice-agent' });
  const messenger: Messenger = { sendTemplate: (id, input) => sms.sendTemplate(id, { ...input, testCall: true }) };
  const backend = { patients: new PostgresPatientDirectory(db, cipher), scheduler: new BuiltinScheduler(db, 'voice-agent', cipher), tasks: new PostgresTaskQueue(db, cipher), audit: new PostgresAuditLog(db), messenger };
  const reloadClinic = async () => { const p = ClinicConfig.safeParse(await clinicById(db, clinic.id)); return p.success ? p.data : null; };
  const actions = { record: (a: { tool: string; argsRedacted: unknown; result: unknown; revision: number; patientId?: string | null }) => calls.recordAction(clinic.id, callId, { tool: a.tool, argsRedacted: a.argsRedacted, result: a.result, taskRevision: a.revision, patientId: a.patientId }) };
  const timings: PlannerTiming[] = [];
  const events = new CallEventLog(db, clinic.id, callId, callPath(engine, 'tools'), { onError: (err) => log.warn({ call_id: callId, err: { name: (err as Error).name } }, 'smoke call events not written') });
  const started = Date.now();
  const at = () => Date.now() - started;
  // each turn's guard notes go to the voice with that turn (the voice reads them on path A), as on a call
  let notes: string[] = [];
  const planner: Planner = {
    readsNotes: true,
    plan: async (input, execute) => {
      const out = await o.planner.plan({ ...input, notes: [...(input.notes ?? []), ...notes] }, async (name, args) => {
        firstToolAt ??= at();
        events.add({ type: 'response.function_call_arguments.done', atMs: at() });
        return execute(name, args);
      });
      if (out.timing) timings.push(out.timing);
      return out;
    },
  };
  // with --caller-id the household's own number is the caller ID, as on a real phone call; without it, none (a browser
  // test call, a withheld number): the two branches every identity and text step has (foundation 2026-12-20, 6.1)
  const callerNumber = o.callerId ? asE164(clinic, o.callerId) : null;
  const agent = new CallAgent(new CallState(), { clinic, reloadClinic, callId, callerNumber, history: null, now, log, channel: 'web' }, backend, planner, log, actions);
  agent.state.answersAcrossPieces = true;
  let turn = 0;
  agent.onAgentTranscript(clinic.greeting, 0, 1);
  await calls.appendSegment(clinic.id, callId, { speaker: 'agent', text: clinic.greeting, startMs: 0, endMs: 1 });

  let turnStart = 0;
  // the voice's hold line on a call (realtime.ts, on the turn's silence clock): "One moment." once tools are out and the
  // caller has heard nothing for tool_hold_line ms. The smoke has no audio, so it is logged where the call would say it,
  // and the turn's speed reads as the caller hears it (batch N)
  let firstToolAt: number | null = null;
  let longestWait = 0;
  const driver: SmokeDriver = {
    async reply(text) {
      const t0 = at();
      turnStart = t0;
      firstToolAt = null;
      events.add({ type: 'input_audio_buffer.speech_started', atMs: Math.max(0, t0 - 1) });
      events.add({ type: 'input_audio_buffer.speech_stopped', atMs: t0 });
      const heard = agent.onCallerTranscript(text, t0, t0 + 1);
      notes = heard.flatMap((x) => (x.type === 'instructions' && !x.context ? [x.content] : []));
      await calls.appendSegment(clinic.id, callId, { speaker: 'caller', text, startMs: t0, endMs: t0 + 1 });
      const out = await agent.onDelegation(`smoke_${++turn}`);
      const said = out.flatMap((x) => (x.type === 'commentary' ? [x.content] : [])).join(' ').trim() || null;
      const t1 = at();
      const holdAt = firstToolAt === null ? null : Math.max(t0 + REPLY_TRIGGERS.tool_hold_line.ms, firstToolAt);
      if (said) longestWait = Math.max(longestWait, (holdAt !== null && holdAt < t1 ? holdAt : t1) - t0);
      if (said && holdAt !== null && holdAt < t1) {
        events.add({ type: 'turn.hold_for_tools', atMs: holdAt });
        events.add({ type: 'output_audio_buffer.started', atMs: holdAt });
      }
      if (said) {
        events.add({ type: 'output_audio_buffer.started', atMs: t1 });
        const guard = agent.onAgentTranscript(said, t1, t1 + 1);
        await calls.appendSegment(clinic.id, callId, { speaker: 'agent', text: said, startMs: t1, endMs: t1 + 1 });
        // a guard on what was said (a claim with no tool, a request passed over) starts a reply of its own on a call:
        // played here too, so the smoke hears what a caller would
        const again = guard.flatMap((x) => (x.type === 'instructions' && !x.context ? [x.content] : []));
        if (again.length) {
          notes = again;
          const more = (await agent.onDelegation(`smoke_${++turn}`)).flatMap((x) => (x.type === 'commentary' ? [x.content] : [])).join(' ').trim();
          if (more) {
            const t2 = at();
            agent.onAgentTranscript(more, t2, t2 + 1);
            await calls.appendSegment(clinic.id, callId, { speaker: 'agent', text: more, startMs: t2, endMs: t2 + 1 });
            return `${said} ${more}`;
          }
        }
      }
      return said;
    },
    // the question the call waits on, as a tool result of the last reply set it: the caller answers that (CF2). One
    // asked earlier is stale when the voice has since asked something in its own words ("Which day suits you?")
    asked: () => { const q = agent.state.memory.asked; return q && q.askedAt >= turnStart ? q.kind : null; },
    // the latest offer as the caller heard it, and the time read back and waiting for a yes (batch I: the smoke checks facts)
    facts: () => ({ offer: offerInSpokenOrder(agent.state, clinic.timezone).map((x) => x.start), pending: agent.state.pending?.kind === 'book' ? agent.state.pending.slot.start : null }),
  };

  const a = schema.appointments;
  const m = schema.smsMessages;
  const probe: SmokeProbe = {
    identified: async () => {
      if (agent.state.verifiedPatient) return true;
      const [row] = await withClinic(db, clinic.id, (tx) => tx.select({ patientId: schema.calls.patientId }).from(schema.calls).where(and(eq(schema.calls.id, callId), eq(schema.calls.clinicId, clinic.id))));
      return !!row?.patientId;
    },
    visits: () => withClinic(db, clinic.id, (tx) => tx.select({ id: a.id, status: a.status, startsAt: a.startsAt }).from(a)
      .where(and(eq(a.clinicId, clinic.id), eq(a.createdByCallId, callId))).orderBy(asc(a.startsAt))),
    refusedTexts: async () => (await withClinic(db, clinic.id, (tx) => tx.select({ id: m.id }).from(m)
      .where(and(eq(m.clinicId, clinic.id), eq(m.callId, callId), eq(m.status, 'not_sent'), eq(m.failureReason, 'test_call'), notInArray(m.template, CONFIRMATIONS))))).length,
    requests: async () => (await withClinic(db, clinic.id, (tx) => tx.select({ id: schema.tasks.id }).from(schema.tasks)
      .where(and(eq(schema.tasks.clinicId, clinic.id), eq(schema.tasks.callId, callId))))).length,
  };
  // the clinic's own clock and after-hours setting, as the call's facts read them (core clinicNow): open, or "book" after hours
  const local = clinicNow(clinic, now());
  const clock: SmokeClock = { canBook: local.visitsNow === 'book', local: `${local.time} ${local.zone}` };

  return {
    callId, driver, probe, timings, clock, longestWaitMs: () => longestWait,
    async close(usage, model) {
      await agent.onCallEnd().catch(() => {});
      await calls.close(clinic.id, callId, {
        reason: 'caller_hangup', voiceSeconds: null, outcome: agent.state.outcome, emergency: false, language: agent.state.language,
        usage: { models: { [`${model}:text`]: { input: usage.input, cached: usage.cached, output: usage.output } } },
      });
      await events.close();
    },
  };
}
