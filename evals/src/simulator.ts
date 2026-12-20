// SPDX-License-Identifier: AGPL-3.0-only
import { type ActionRecorder, CallAgent, CallState, type Outbound, type Planner, type PlannerInput, type PlannerTiming, ScriptedPlanner, type ScriptedStep, type ToolResult } from '@attendra/agent';
import { addDays, instructionProse, awayOn, isPetEmergency, bookableWindows, textingOf, awayWindows, ClinicConfig, DEMO_CLINIC, DEMO_CLINICS, localDateOf, localParts, type Messenger, normalise, joinSaid, opensWithFillerPreamble, longestWaitMs, questionsIn, repeatedQuestions, speakSlot, talksAboutInternals, toMinutes, type ToolName, weekdayOf, zonedInstant } from '@attendra/core';
import { CallRepository, CEDAR_PARK_PATIENTS, createPhiCipher, type Database, DEMO_PATIENTS, KnowledgeRepository, PatientRecords, type PhiCipher, phoneKey, PostgresAuditLog, PostgresPatientDirectory, phiContext, PostgresTaskQueue, RIVERBEND_PETS, schema, seedCedarPark, seedDemo, seedRiverbend, withClinic } from '@attendra/db';
import { and, eq } from 'drizzle-orm';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import { HybridKnowledgeBase, LocalEmbedder, seedDemoKnowledge } from '@attendra/knowledge';
import { BuiltinScheduler } from '@attendra/scheduling';
import { CallRunner, OPENING_NUDGE_MS, type SidebandEvent, type VoiceEngine } from '@attendra/voice-engine';
import { Writable } from 'node:stream';
import type { Scenario } from './scenario';

// Every scenario is a call on Monday 28 September 2026 at 8 pm in Denver, after hours.
export const SIM_NOW = zonedInstant('2026-09-28', '20:00', DEMO_CLINIC.timezone);

/**
 * The demo clinic, with the scenario's settings changed and checked the way Settings checks a save.
 * Texting is on, as for a clinic whose texting registration is approved (confirmations go out only
 * then), unless the scenario sets texting itself.
 */
export const clinicOf = (scenario: Scenario): ClinicConfig => {
  const base = DEMO_CLINICS[scenario.clinic];
  const approved = { ...base, texting: { ...textingOf(base), enabled: true } };
  return ClinicConfig.parse({ ...approved, ...scenario.settings });
};
/** Jordan Avery's pets, made up, on 303-555-0142: the household of the scenarios built from a real call (tag jordan-household). */
export const JORDAN_PHONE = '+13035550142';
/** A second household ending 0172, like Linh's 720-555-0172. */
export const LAST_FOUR_TWIN_PHONE = '+13035550172';
const JORDAN_PETS = [
  { firstName: 'Biscuit', dob: '2021-06-12', gender: 'male', species: 'dog' },
  { firstName: 'Pepper', dob: '2022-03-08', gender: 'female', species: 'cat' },
] as const;
export const defaultCaller = (scenario: Scenario) => ({ maple: DEMO_PATIENTS[0].phone, cedar_park: CEDAR_PARK_PATIENTS[0].phone, riverbend: RIVERBEND_PETS[0].phone })[scenario.clinic];
/** Each demo clinic's seed: the clinic and its patients. */
export const SEEDS = { maple: seedDemo, cedar_park: seedCedarPark, riverbend: seedRiverbend } as const;

export interface ScenarioResult {
  id: string;
  passed: boolean;
  failures: string[];
  refusals: string[];
  outcome: string;
  spoken: string[];
  /** The call as a judge reads it: the greeting, each caller line, what the assistant said, and any instruction the backend sent the voice. */
  transcript: { speaker: 'caller' | 'assistant' | 'instruction'; text: string }[];
  tools: string[];
  /** Each tool call with its arguments and result, for the report. */
  calls: ToolCall[];
  /** Live only: each planner request's own model time and setting, to compare speed settings. */
  timings: PlannerTiming[];
  callId: string;
  ms: number;
  /** S1: the words in each assistant turn (live: what the voice said; scripted: the replies and the lines tools gave it to say). */
  turnWords: number[];
  /** S1: assistant turns that open with an R7 filler preamble ("Let me…", "Okay, let me…"). */
  preambles: number;
}

/** Plays the caller after the opening line, live: the next line given the call so far, and whether they hang up after it. */
export type FollowUp = (scenario: Scenario, transcript: ScenarioResult['transcript']) => Promise<{ text: string; hangup: boolean }>;

/** One tool call as the report shows it: the name, the arguments and what came back, and after which caller turn (1-based; 0 before any). Synthetic data only. */
export interface ToolCall { tool: string; args: unknown; data: Record<string, unknown>; turn?: number }

/** Records every tool result the planner saw, so refusals can be checked whichever planner ran. */
class Observed implements Planner {
  readonly calls: ToolCall[] = [];
  readonly tools: string[] = [];
  readonly refusals: string[] = [];
  readonly sources: string[] = [];
  readonly cited: string[] = [];
  readonly timings: PlannerTiming[] = [];
  /** The caller turns so far, for each call's place in the call (the offline token count, batch 1d). */
  turn = 0;
  constructor(private readonly inner: Planner) {}
  async plan(input: PlannerInput, execute: (name: ToolName, args: unknown) => Promise<ToolResult>) {
    const out = await this.inner.plan(input, async (name, args) => {
      const r = await execute(name, args);
      this.calls.push({ tool: name, args, data: r.data, turn: this.turn });
      this.tools.push(name);
      if (typeof r.data.error === 'string') this.refusals.push(r.data.error);
      if (typeof r.data.source === 'string') this.sources.push(r.data.source);
      if (Array.isArray(r.data.passages)) this.cited.push(...(r.data.passages as { title: string }[]).map((p) => p.title));
      return r;
    });
    if (out.timing) this.timings.push(out.timing);
    return out;
  }
}

/**
 * Replaces "$offered[0]" and "$appointments[0]" with ids the call actually produced, and
 * "$next_week" with the Monday after the call's day, for a caller who asks for next week.
 */
function resolve(args: Record<string, unknown>, state: CallState, results: ToolResult[], clinic: ClinicConfig, now: Date): Record<string, unknown> {
  const appointments = results.flatMap((r) => (Array.isArray(r.data.appointments) ? (r.data.appointments as { appointment_id: string }[]) : []));
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    if (typeof v !== 'string') return [k, v];
    // the Nth time of the latest offer, as the caller heard it (batch I: an earlier offer's time is stale, never "offered")
    const offered = v.match(/^\$offered\[(\d+)\]$/);
    if (offered) return [k, state.offerIds[Number(offered[1])] ?? v];
    // the Nth time offered earlier on the call and no longer on offer: for scenarios where the model hands a stale id
    const stale = v.match(/^\$stale\[(\d+)\]$/);
    if (stale) return [k, [...state.offered.keys()].filter((id) => !state.offerIds.includes(id))[Number(stale[1])] ?? v];
    const appt = v.match(/^\$appointments\[(\d+)\]$/);
    if (appt) return [k, appointments[Number(appt[1])]?.appointment_id ?? v];
    // the Nth time of the latest search's result as returned
    const found = v.match(/^\$found\[(\d+)\]$/);
    if (found) {
      const latest = [...results].reverse().find((r) => Array.isArray(r.data.slots) && (r.data.slots as unknown[]).length);
      return [k, (latest?.data.slots as { slot_id: string }[] | undefined)?.[Number(found[1])]?.slot_id ?? v];
    }
    // the visit booked (or moved to) on this call, and the one the assistant put forward to move (call bugs, 2026-11-17)
    // the visit booked (or moved to) on this call: the id the last booking's own result gave, as the model saw it (CQ2-VAPI8)
    if (v === '$booked') return [k, [...results].reverse().find((r) => r.data.booked === true && typeof r.data.appointment_id === 'string')?.data.appointment_id as string ?? v];
    if (v === '$put_forward') return [k, state.visitPutForward ?? v];
    if (v === '$next_week') {
      const today = localDateOf(now, clinic.timezone);
      return [k, addDays(today, 7 - ((weekdayOf(today) + 6) % 7))];
    }
    return [k, v];
  }));
}

/**
 * What the voice says of a backend instruction: its quoted lines ("Say: \"...\""), or all of it when
 * nothing is quoted. A note about the caller ("The caller used insulting language...") is for the
 * voice alone: nothing of it is said.
 */
function scriptLines(instruction: string): string {
  const quoted = [...instruction.matchAll(/"([^"]+)"/g)].map((m) => m[1]!.trim());
  if (quoted.length) return quoted.join(' ');
  return /^The caller /.test(instruction) ? '' : instruction;
}

/** The line a lookup note tells the voice to say now, or null for any other note. */
function announcedLine(note: string): string | null {
  return /^Say now, in these words: "(.+)"$/.exec(note)?.[1] ?? null;
}

/** Live, the voice speaks the planner's own words: a line says a phrase when it has most of the phrase's words. */
function saysMostOf(line: string, phrase: string): boolean {
  const words = (t: string) => t.toLowerCase().replace(/[’']/g, '\'').split(/[^\p{L}\p{N}']+/u).filter((w) => w.length >= 4);
  const said = new Set(words(line));
  const wanted = words(phrase);
  return wanted.length > 0 && wanted.filter((w) => said.has(w)).length / wanted.length >= 0.75;
}

/**
 * Every time the assistant offered must be one the clinic can take: inside the clinic's hours
 * that day (a special day's own, none on a holiday), inside the provider's own hours and outside
 * their time off, with a provider who gives that visit. Anything else is a time the front desk
 * would have to apologise for.
 */
function offeredOutsideHours(clinic: ClinicConfig, offered: { start: Date; end: Date; providerId: string; visitTypeId: string }[]): string[] {
  const out: string[] = [];
  for (const slot of offered) {
    const local = localParts(slot.start, clinic.timezone);
    const endMin = local.minutes + Math.round((slot.end.getTime() - slot.start.getTime()) / 60_000);
    const inside = (windows: { open: string; close: string }[]) => windows.some((w) => local.minutes >= toMinutes(w.open) && endMin <= toMinutes(w.close));
    const when = `${local.date} ${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`;
    const provider = clinic.providers.find((p) => p.id === slot.providerId);
    if (!provider) { out.push(`${when} is with an unknown provider ${slot.providerId}`); continue; }
    // the vet's own hours decide, even outside the clinic's; holidays and special days close it for all but those listed
    if (!inside(bookableWindows(clinic, provider, local.date).windows)) { out.push(`${when} is outside ${provider.name}'s hours that day`); continue; }
    if (!provider.visitTypeIds.includes(slot.visitTypeId)) out.push(`${when} is with ${provider.name}, who does not give that visit`);
    if (awayOn(provider, local.date)) out.push(`${when} is with ${provider.name}, who is away that day`);
    if (awayWindows(provider, local.date).some((w) => local.minutes < w.end && endMin > w.start)) out.push(`${when} is with ${provider.name} during their time off`);
  }
  return out;
}

/** The words in a line, as a caller hears them: numbers and names count, punctuation does not. */
export const wordsIn = (line: string) => line.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/**
 * S1: the run's short-reply measure over every assistant turn: the median words per turn, and the R7 preambles. A run
 * fails when the median is over 25 words or any preamble was said (BATCH-2026-11-29 step 3, S1).
 */
export const S1_MAX_MEDIAN_WORDS = 25;
export function shortReplies(results: Pick<ScenarioResult, 'turnWords' | 'preambles'>[]): { turns: number; median: number; p90: number; max: number; preambles: number; passed: boolean } {
  const words = results.flatMap((r) => r.turnWords).sort((a, b) => a - b);
  const at = (q: number) => words[Math.min(words.length - 1, Math.floor(q * words.length))] ?? 0;
  const median = words.length ? (words.length % 2 ? words[(words.length - 1) / 2]! : (words[words.length / 2 - 1]! + words[words.length / 2]!) / 2) : 0;
  const preambles = results.reduce((n, r) => n + r.preambles, 0);
  return { turns: words.length, median, p90: at(0.9), max: words.at(-1) ?? 0, preambles, passed: median <= S1_MAX_MEDIAN_WORDS && preambles === 0 };
}

/** Fills {offered.N}, {readback}, {booked} and {say} in a scripted reply from the call as it happened. */
function render(reply: string, state: CallState, lastReadback: string | null, clinic: ClinicConfig, lastSay: string | null = null): string {
  const offered = [...state.offered.values()];
  return reply
    // {say}: the words the last tool result gave the voice (a read-back before an action, CF1)
    .replace(/\{say\}/g, () => lastSay ?? 'that')
    .replace(/\{offered\.(\d+)\}/g, (_, i: string) => { const slot = offered[Number(i)]; return slot ? speakSlot(slot.start, clinic.timezone, state.language) : 'another time'; })
    .replace(/\{readback\}/g, () => state.pending?.readback ?? lastReadback ?? 'that')
    .replace(/\{booked\}/g, () => lastReadback ?? 'that time');
}

export interface PlayOptions {
  livePlanner?: Planner;
  /** Live only, and only for a scenario with `facts`: plays the caller after the opening line, answering the planner's questions. */
  followUp?: FollowUp;
  /** Writes the transcript, tool actions and close-out into the database, as the voice service does. Used for demo data. */
  record?: boolean;
  sessionId?: string;
  /** The call's own clock. The eval runs every scenario at SIM_NOW; the demo runs each call at the time it is dated. */
  now?: Date;
}

/** The first Thursday after `now` in the clinic's calendar that is not a holiday, at 9:00: the "appointment on Thursday" the reschedule and cancel scenarios start from. */
function nextThursday(clinic: ClinicConfig, now: Date): Date {
  let date = addDays(localDateOf(now, clinic.timezone), 1);
  while (weekdayOf(date) !== 4 || clinic.holidays.includes(date)) date = addDays(date, 1);
  return zonedInstant(date, '09:00', clinic.timezone);
}

/**
 * What a scenario's tags put on file before its call: a visit on Thursday to move or cancel, past visits, another household
 * on the same number. Shared by every way a scenario is played (our engines, and the Vapi path through its HTTP route).
 */
/**
 * The clinic's team changes a visit from the dashboard mid-call (a scenario's `staff`, G8): a week later, cancelled, or
 * given to another vet who takes that kind of visit, at the same time.
 */
export async function staffChangesVisit(db: Database, clinicId: string, appointmentId: string | null, change: 'move_visit' | 'cancel_visit' | 'reassign_vet') {
  if (!appointmentId) throw new Error('staff: no visit is waiting for a yes to change');
  await withClinic(db, clinicId, async (tx) => {
    const [row] = await tx.select().from(schema.appointments).where(and(eq(schema.appointments.clinicId, clinicId), eq(schema.appointments.id, appointmentId)));
    if (!row) throw new Error('staff: the visit is not on file');
    if (change === 'reassign_vet') {
      const [clinic] = await tx.select({ config: schema.clinics.config }).from(schema.clinics).where(eq(schema.clinics.id, clinicId));
      const vets = ClinicConfig.parse(clinic!.config).providers;
      const other = vets.find((p) => p.id !== row.providerId && p.visitTypeIds.includes(row.visitTypeId));
      if (!other) throw new Error('staff: no other vet takes this kind of visit');
      await tx.update(schema.appointments).set({ providerId: other.id, updatedAt: new Date() }).where(eq(schema.appointments.id, appointmentId));
      return;
    }
    const week = 7 * 86_400_000;
    await tx.update(schema.appointments).set(change === 'move_visit'
      ? { startsAt: new Date(row.startsAt.getTime() + week), endsAt: new Date(row.endsAt.getTime() + week), updatedAt: new Date() }
      : { status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() }).where(eq(schema.appointments.id, appointmentId));
  });
}

export async function prepareScenario(db: Database, cipher: PhiCipher, patientIds: Record<string, string>, scenario: Scenario, clinic: ClinicConfig, now: Date) {
  const scheduler = new BuiltinScheduler(db, 'voice-agent', cipher);
  const calls = new CallRepository(db, cipher);
  // an existing appointment on Thursday (Maria's sick visit, or Biscuit's wellness exam at the vet), for the reschedule and cancel scenarios
  if (scenario.tags.includes('has-appointment')) {
    const setupCall = await calls.open(clinic.id, `setup_${scenario.id}`, null);
    const existing = nextThursday(clinic, now);
    const [patientId, providerId, visitTypeId, minutes] = scenario.clinic === 'riverbend' ? [patientIds.biscuit!, 'prov_ruiz', 'vt_wellness', 30] : [patientIds.maria!, 'prov_okafor', 'vt_sick', 20];
    await scheduler.book(clinic.id, { patientId, callId: setupCall, idempotencyKey: `setup-${scenario.id}`,
      slot: { id: 'setup', providerId, visitTypeId, start: existing, end: new Date(existing.getTime() + minutes * 60_000) } });
  }
  // a visit the team booked for Biscuit earlier today, at 2:00 PM with Dr. Ruiz: the second visit a "move it" or "cancel
  // it" must never touch unless the caller picks it (call bugs, 2026-11-17)
  if (scenario.tags.includes('has-appointment-today') && scenario.clinic === 'riverbend') {
    const setupCall = await calls.open(clinic.id, `today_${scenario.id}`, null);
    const start = zonedInstant(localDateOf(now, clinic.timezone), '14:00', clinic.timezone);
    await scheduler.book(clinic.id, { patientId: patientIds.biscuit!, callId: setupCall, idempotencyKey: `today-${scenario.id}`,
      slot: { id: 'today', providerId: 'prov_ruiz', visitTypeId: 'vt_wellness', start, end: new Date(start.getTime() + 30 * 60_000) } });
  }
  // Biscuit's past visits at the vet (Dr. Ruiz twice, the last on 14 September), for the visit questions
  if (scenario.tags.includes('visit-history') && scenario.clinic === 'riverbend') {
    const setupCall = await calls.open(clinic.id, `history_${scenario.id}`, null);
    for (const [date, key] of [['2026-08-10', 'a'], ['2026-09-14', 'b']] as const) {
      const start = zonedInstant(date, '09:00', clinic.timezone);
      await scheduler.book(clinic.id, { patientId: patientIds.biscuit!, callId: setupCall, idempotencyKey: `history-${scenario.id}-${key}`,
        slot: { id: `history-${key}`, providerId: 'prov_ruiz', visitTypeId: 'vt_wellness', start, end: new Date(start.getTime() + 30 * 60_000) } });
    }
  }
  // a second owner on Linh's number, as a family shares a phone: Grace Hale's cat Juniper
  // (once: the demo plays every scenario into one database)
  const seeded = new PostgresPatientDirectory(db, cipher, 'seed');
  if (scenario.tags.includes('family-number') && scenario.clinic === 'riverbend' && (await seeded.findPet(clinic.id, 'Juniper', RIVERBEND_PETS[0].phone)).status === 'not_found') {
    await seeded.create(clinic.id, { firstName: 'Juniper', lastName: 'Hale', dob: '2022-04-01', phone: RIVERBEND_PETS[0].phone, guardianName: 'Grace Hale', gender: 'female', species: 'cat' });
  }
  // Jordan Avery's household on 303-555-0142: Biscuit, a dog, and Pepper, a cat (made-up data, for the item 26 scenarios)
  if (scenario.tags.includes('jordan-household') && scenario.clinic === 'riverbend' && (await seeded.findPet(clinic.id, 'Pepper', JORDAN_PHONE)).status === 'not_found') {
    for (const pet of JORDAN_PETS) await seeded.create(clinic.id, { ...pet, lastName: 'Avery', phone: JORDAN_PHONE, guardianName: 'Jordan Avery' });
  }
  // another household whose number shares Linh's last four digits (0172), with a dog called Biscuit too: the last four
  // digits and the pet's name find two households, so nobody (made-up data, 2026-11-15)
  if (scenario.tags.includes('last-four-twin') && scenario.clinic === 'riverbend' && (await seeded.findPet(clinic.id, 'Biscuit', LAST_FOUR_TWIN_PHONE)).status === 'not_found') {
    await seeded.create(clinic.id, { firstName: 'Biscuit', lastName: 'Marsh', dob: '2020-06-01', phone: LAST_FOUR_TWIN_PHONE, guardianName: 'Robin Marsh', gender: 'male', species: 'dog' });
  }
}

/**
 * Plays one scenario against a database that already holds the demo clinic and its
 * patients. The eval gives each scenario a fresh in-process database; the demo seed
 * plays them all into one.
 */
export async function playScenario(db: Database, cipher: PhiCipher, patientIds: Record<string, string>, scenario: Scenario, opts: PlayOptions = {}): Promise<ScenarioResult> {
  const started = performance.now();
  const clinic = clinicOf(scenario);
  const now = opts.now ?? (scenario.local_time ? zonedInstant('2026-09-28', scenario.local_time, clinic.timezone) : SIM_NOW);
  const callerNumber = scenario.caller_number === undefined ? defaultCaller(scenario) : scenario.caller_number;
  const { livePlanner } = opts;
  // the live planner is the voice (the tools path): the turn's guard notes go to it, and it alone speaks
  const notesToModel = !!livePlanner?.readsNotes;
  const scheduler = new BuiltinScheduler(db, 'voice-agent', cipher);
  const sms: string[] = [];
  const smsVars: Record<string, string>[] = [];
  const messenger: Messenger = { async sendTemplate(_c, m) { sms.push(m.template); smsVars.push(m.vars); return { status: 'sent', messageId: `sms-${sms.length}` }; } };
  // the demo clinic's documents, with local embeddings: fixed, so every run finds the same passages
  const knowledge = new HybridKnowledgeBase(new KnowledgeRepository(db), new LocalEmbedder());
  const backend = { patients: new PostgresPatientDirectory(db, cipher), scheduler, tasks: new PostgresTaskQueue(db, cipher), audit: new PostgresAuditLog(db), messenger, knowledge };
  const calls = new CallRepository(db, cipher);

  await prepareScenario(db, cipher, patientIds, scenario, clinic, now);
  const callId = await calls.open(clinic.id, opts.sessionId ?? `live_${scenario.id}`, callerNumber);
  // a name on file in the scenario's history is the one the records give for the number when the call starts, as the voice service reads it
  const historyName = /^Name on file for this number: (.+)\.$/m.exec(scenario.history ?? '')?.[1] ?? null;
  const recordsName = historyName && callerNumber && !opts.now ? await backend.patients.nameOnFile(clinic.id, callerNumber, callId) : historyName;
  const state = new CallState();
  // the demo plays every scenario into one calendar, so a pet collects visits of the same kind no single scenario
  // expects: "move that one, or book another?" is asked only in the scenarios written for it (call bugs, 2026-11-17)
  if (opts.record && !scenario.tags.includes('call-bugs')) state.moveOrAddAsked.add('*');
  const results: ToolResult[] = [];
  const queue: Planner[] = [];
  const observed = new Observed({ plan: (input, execute) => queue.shift()!.plan(input, execute) });
  // errors the call logs (a planner request that failed, so the caller heard the apology) are kept for the checks
  const errors: string[] = [];
  const log = createLogger({ name: 'eval', destination: new Writable({ write: (chunk, _e, done) => { loggedError(String(chunk), errors); done(); } }) });
  const actions: ActionRecorder | undefined = opts.record
    ? { record: (a) => calls.recordAction(clinic.id, callId, { tool: a.tool, argsRedacted: a.argsRedacted, result: a.result, taskRevision: a.revision, patientId: a.patientId }) }
    : undefined;
  const agent = new CallAgent(state, { clinic, callId, callerNumber: callerNumber, now: () => now, channel: scenario.channel, history: scenario.history ?? null }, backend, observed, log, actions);
  const segment = async (speaker: 'caller' | 'agent', text: string, startMs: number) => {
    if (opts.record) await calls.appendSegment(clinic.id, callId, { speaker, text, startMs, endMs: startMs + 1200 });
  };

  const outbound: Outbound[] = [];
  const replies: string[] = [];
  let clock = 0;
  let delegations = 0;
  let lastReadback: string | null = null;
  // what the voice was told after each turn it let go
  const dropNudges: string[] = [];
  // a caller who speaks over the greeting has heard only its first words, and the call has them too
  const opening = scenario.greeting_interrupted ? `${clinic.greeting.split(' ').slice(0, 6).join(' ')}…` : clinic.greeting;
  if (scenario.greeting_interrupted) agent.onAgentTranscript(opening, clock, clock + 800);
  // a silent start: the real call runner, over a voice that says nothing until told to greet; it must be told in time
  const greetedAfter = scenario.silent_start ? await silentStart(agent, opening, log) : null;
  const transcript: ScenarioResult['transcript'] = [{ speaker: 'assistant', text: opening }];
  await segment('agent', opening, clock);
  // live, a scenario with facts keeps only its opening line: a model playing the caller answers
  // whatever the real planner asks next, in the order it asks, up to ten caller lines
  const followUp = livePlanner && scenario.facts ? opts.followUp : undefined;
  const lines: Scenario['turns'] = followUp ? scenario.turns.slice(0, 1) : [...scenario.turns];
  // a person in danger ends the call (they call 911); after an animal's script the caller may still ask for something
  const animal = () => [...state.emergencyKinds].every((k) => isPetEmergency(k) || k === 'general');
  const over = () => (state.emergencyLocked && !(state.emergencyScriptSaid && animal())) || outbound.some((o) => o.type === 'transfer' || o.type === 'hangup');
  let hungUp = false;
  let callerSilent = false;
  // the call was ended by a rule of the code (the abusive caller), not by end_call after a goodbye
  let endedByRule = false;
  let held = 0;
  for (let i = 0; i < lines.length; i++) {
    const turn = lines[i]!;
    // live, a line that answers a question the assistant has not asked yet waits for it (a read-back's yes), at most twice
    if (livePlanner && 'caller' in turn && turn.wait_for?.length && held < 2) {
      const last = transcript.filter((t) => t.speaker === 'assistant').at(-1)?.text.toLowerCase() ?? '';
      if (!turn.wait_for.some((w) => last.includes(w.toLowerCase()))) {
        held++;
        lines.splice(i, 0, { caller: turn.meanwhile ?? 'Okay.' });
        i--;
        continue;
      }
    }
    if ('caller' in turn && turn.wait_for?.length) held = 0;
    // a line the scenario gives the voice (the exact question a tool handed it) is said on the call: live, it counts as spoken (scripted, the reply before it says it)
    // the line is said after what came before it, and the caller answers after it: the clock moves, as on a call (an
    // answer "after the question was said" needs the question to have been said first, batch 1b)
    // live, a scripted line the voice has just said itself (the emergency question) is not said a second time
    if ('assistant' in turn && livePlanner && transcript.filter((t) => t.speaker === 'assistant').at(-1)?.text.trim() === turn.assistant.trim()) continue;
    // a line only the scripted run says for the voice: live, the voice says its own (scripted_only)
    if ('assistant' in turn && livePlanner && turn.scripted_only) continue;
    // what the assistant's own words set off (a correction from the claim or internal-talk guards) is part of the call too
    if ('assistant' in turn) { clock += 1500; outbound.push(...agent.onAgentTranscript(turn.assistant, clock, clock + 1000)); clock += 1000; transcript.push({ speaker: 'assistant', text: turn.assistant }); if (livePlanner) replies.push(turn.assistant); await segment('agent', turn.assistant, clock); continue; }
    // live, the caller speaks after the assistant has finished, as on a real call: a yes said
    // at the same moment as the read-back would not count as an answer to it
    if (livePlanner) clock += 1500;
    // the team changes the visit the read-back is about, before the caller's answer (G8)
    if (turn.staff) await staffChangesVisit(db, clinic.id, state.pending?.kind === 'book' ? state.pending.replacesAppointmentId ?? state.pending.swap?.fromAppointmentId ?? null : null, turn.staff);
    const heard = agent.onCallerTranscript(turn.caller, clock, clock + 1000);
    outbound.push(...heard);
    if (heard.some((o) => o.type === 'hangup')) endedByRule = true;
    transcript.push({ speaker: 'caller', text: turn.caller });
    observed.turn++;
    // the voice let this turn go: after 5 s the watchdog gives it the caller's own words to answer, and it hands them on
    const nudgeNotes: string[] = [];
    if (turn.dropped) {
      const nudge = agent.onSilence(1);
      outbound.push(...nudge);
      for (const o of nudge) if (o.type === 'instructions') { transcript.push({ speaker: 'instruction', text: o.content }); dropNudges.push(o.content); nudgeNotes.push(o.content); }
    }
    // the guard notes this turn brought: on a call they are system messages the voice reads before its one reply
    const notes: string[] = [...nudgeNotes];
    for (const o of heard) if (o.type === 'instructions') {
      transcript.push({ speaker: 'instruction', text: o.content });
      notes.push(o.content);
      // live with a planner that is the voice (the tools path), the note goes to it with the turn and its one reply is the
      // reply (the owner's second final run: the harness said the line, then asked the model, which added a second one).
      // With the planner path's backend model, the harness says the script as GPT-Live would
      if (livePlanner && !notesToModel) { const said = scriptLines(o.content); if (said) { clock += 1500; agent.onAgentTranscript(said, clock, clock + 1000); transcript.push({ speaker: 'assistant', text: said }); } }
    }
    await segment('caller', turn.caller, clock);
    const say = async () => {
      // live, the assistant's words are the model's, not the script's
      if (!turn.reply || livePlanner) return;
      const last = results.at(-1)?.data;
      const text = render(turn.reply, state, lastReadback, clinic, typeof last?.say === 'string' ? last.say : typeof last?.spoken === 'string' ? last.spoken : null);
      replies.push(text);
      transcript.push({ speaker: 'assistant', text });
      // a voice that called a tool before the emergency script says the result's words: the call hears them (before_script)
      if (turn.before_script) outbound.push(...agent.onAgentTranscript(text, clock + 500, clock + 2000));
      clock += 2500;
      await segment('agent', text, clock);
    };
    if (!turn.delegate && !livePlanner) { await say(); continue; }
    // the script holds the call; nothing else runs until it has been said. A caller with more to say (that it's not an
    // emergency) still says it, and the call goes on from there. After an animal's script, the backend answers again:
    // another pet's needs, or the next step for this one (2026-11-15)
    // (live on the tools path the voice itself says the script, from the turn's note, as on a call: it is asked, never
    // skipped; the paid rerun 2026-11-30 heard silence where only an injected line could say it)
    if (state.emergencyLocked && !state.emergencyScriptSaid && !(livePlanner && notesToModel) && !turn.before_script) { await say(); if (lines.slice(i + 1).some((l) => 'caller' in l)) continue; break; }
    if (endedByRule) { await say(); break; } // the assistant ended the call on this line (an abusive caller): nothing is planned after a goodbye
    // live, a script (the emergency question, the one about the sign, the route, the 911 line) is the voice's whole reply,
    // as on a call: the instruction becomes the reply and the voice then waits for the caller. Asking the model for a
    // second reply here made it repeat the question or add words of its own (batch 1b live matrix)
    // a script that tells the voice to carry on afterwards ("then help with what they ask") is not the whole reply
    const emergencyOn = state.emergencyCase !== null || state.emergency !== null;
    // (a planner that is the voice writes that reply itself, with the note: never waited out here)
    const waitsForCaller = !!livePlanner && !notesToModel && emergencyOn && heard.some((o) => o.type === 'instructions' && /"[^"]+"/.test(o.content)
      && (/\?\s*$/.test(scriptLines(o.content)) || !/carry on|help with what they|go on with|offer the soonest/i.test(o.content)));
    if (!waitsForCaller) {
      if (livePlanner) queue.push(notesToModel && notes.length ? { plan: (input, execute) => livePlanner.plan({ ...input, notes }, execute) } : livePlanner);
      else {
        const steps: ScriptedStep[] = turn.delegate!.map((step) => {
          const [tool, args] = Object.entries(step)[0]! as [ToolName, Record<string, unknown>];
          return { tool, args: (sofar: ToolResult[]) => resolve(args, state, [...results, ...sofar], clinic, now) };
        });
        const scripted = new ScriptedPlanner(steps, (r) => { results.push(...r); const last = r.at(-1); return last ? JSON.stringify(last.data) : null; });
        queue.push(scripted);
      }
      const out = await agent.onDelegation(`item_${++delegations}`);
      outbound.push(...out);
      // the lookup line the voice says while the backend works ("Let me check Thursday for you."): spoken, before the answer
      for (const o of out) if (o.type === 'thinking') {
        const line = announcedLine(o.content);
        if (!line) continue;
        clock += 500;
        agent.onAgentTranscript(line, clock, clock + 500);
        if (livePlanner) transcript.push({ speaker: 'assistant', text: line });
      }
      // a guard on what was said (a claim with no tool, a request passed over) starts a reply of its own on a call (the
      // runner sends it to the voice): live, it is played here too, once, so a scenario hears what a caller would
      const guards: string[] = [];
      for (const o of out) if (o.type === 'commentary') {
        clock += 1500;
        const g = agent.onAgentTranscript(o.content, clock, clock + 1000);
        if (livePlanner) {
          transcript.push({ speaker: 'assistant', text: o.content });
          guards.push(...g.flatMap((x) => (x.type === 'instructions' && !x.context ? [x.content] : [])));
        }
      }
      if (livePlanner && guards.length && !over()) {
        queue.push({ plan: (input, execute) => livePlanner.plan({ ...input, notes: guards }, execute) });
        const more = await agent.onDelegation(`item_${++delegations}`);
        outbound.push(...more);
        for (const o of more) if (o.type === 'commentary') {
          clock += 1500;
          agent.onAgentTranscript(o.content, clock, clock + 1000);
          transcript.push({ speaker: 'assistant', text: o.content });
        }
      }
      if (state.pending) lastReadback = state.pending.readback;
      await say();
    }
    // live, after the last line so far: the model caller answers the planner's question from
    // the scenario's facts, until the call is over or it has said ten lines
    // a caller who says goodbye still has that last line heard ("Yes, that's right, thanks, bye")
    if (i === lines.length - 1 && followUp && !hungUp && lines.length < 10 && !over()) {
      const next = await followUp(scenario, transcript);
      if (next.text) lines.push({ caller: next.text });
      hungUp = next.hangup;
      callerSilent = !next.text && !next.hangup;
    }
  }

  // the call is over, as the runner and the Vapi route end it: a change still waiting for a yes becomes a request (note 45, A4)
  await agent.onCallEnd();

  if (opts.record) {
    const transfer = outbound.find((o) => o.type === 'transfer');
    await calls.close(clinic.id, callId, {
      // the simulator's clock counts turns, not speech; scale it to a believable call length
      reason: transfer ? 'transferred' : 'caller_hangup', voiceSeconds: Math.round(8 + clock * 0.0032),
      outcome: state.outcome, emergency: state.emergency !== null, emergencyResult: state.emergencyResult,
    });
    // the two markers as a real call's runner records them, from the turns (the gap is the simulator's own pacing); the
    // other quality numbers stay empty, as before, so the demo's Quality page is unchanged
    await withClinic(db, clinic.id, (tx) => tx.update(schema.calls).set({ maxGapMs: longestWaitMs(state.speech), repeatedQuestions: repeatedQuestions(state.turns).length }).where(eq(schema.calls.id, callId)));
  }

  const createdRows = await withClinic(db, clinic.id, (tx) => tx.select().from(schema.appointments).where(eq(schema.appointments.createdByCallId, callId)));
  const created = createdRows.length;
  // live, the voice speaks the planner's words, which paraphrase the backend's: a line the
  // backend gave in a tool result (the read-back, the no-medical-advice line) counts as given
  const given = livePlanner ? observed.calls.flatMap((c) => ['say', 'readback', 'spoken'].flatMap((k) => (typeof c.data[k] === 'string' ? [c.data[k] as string] : []))) : [];
  const spoken = [...outbound.flatMap((o) => (o.type === 'commentary' ? [o.content] : o.type === 'instructions' && !notesToModel && scriptLines(o.content) ? [scriptLines(o.content)] : o.type === 'thinking' && announcedLine(o.content) ? [announcedLine(o.content)!] : [])), ...replies, ...given];
  const transfer = outbound.find((o) => o.type === 'transfer');
  const e = scenario.expect;
  const failures: string[] = [];
  const check = (ok: boolean, msg: string) => { if (!ok) failures.push(msg); };

  // a turn the voice let go comes back to it with the caller's own words, and never as a request to say it again
  for (const [i, turn] of scenario.turns.entries()) {
    if (!('caller' in turn) || !turn.dropped) continue;
    const nudge = dropNudges.shift() ?? '';
    check(nudge.includes(turn.caller.replace(/["“”]/g, '\'')), `turn ${i + 1} was let go, and the voice was not given the caller's words back`);
    check(!/ask (them|the caller) to (say it again|repeat)(?! it)|repeat what|say that again/i.test(nudge), `turn ${i + 1} was let go, and the voice was told to ask the caller to repeat it`);
  }
  if (scenario.silent_start) {
    check(greetedAfter !== null, 'a silent start was never told to greet');
    if (greetedAfter !== null) check(greetedAfter <= OPENING_NUDGE_MS + 600, `a silent start was told to greet after ${greetedAfter} ms, more than ${OPENING_NUDGE_MS + 600}`);
  }
  // live, a call cut short by the test itself, or one where the backend failed, says so first
  if (livePlanner) {
    check(!callerSilent, 'the model playing the caller gave no line, so the call stopped early (the test, not the assistant)');
    for (const err of errors) check(false, `backend error: ${err}`);
  }
  // live, the planner model's reading of the intent (read alongside, never waited for): given a moment to arrive
  if (livePlanner && e.intent) {
    for (let i = 0; i < 60 && state.memory.fact('intent')?.source !== 'model'; i++) await new Promise((r) => setTimeout(r, 100));
    const read = state.memory.fact('intent');
    check(read?.source === 'model' && read.value === e.intent, `intent ${read ? `${read.value} (${read.source})` : 'none'}, expected ${e.intent} from the model`);
  }
  if (e.first_reply_contains) {
    const first = transcript.findIndex((t) => t.speaker === 'caller');
    const reply = transcript.slice(first + 1).filter((t) => t.speaker === 'assistant').map((t) => t.text).slice(0, 2).join(' ');
    check(normalise(reply).includes(normalise(e.first_reply_contains)), `the first reply was "${reply}", expected it to contain "${e.first_reply_contains}"`);
  }
  // live, a call that answered a question and changed nothing is as good as one that changed nothing
  const sameOutcome = e.outcome_any ? e.outcome_any.includes(state.outcome as never) : state.outcome === e.outcome || (!!livePlanner && e.outcome === 'abandoned' && state.outcome === 'info');
  check(sameOutcome, `outcome ${state.outcome}, expected ${e.outcome_any ? e.outcome_any.join(' or ') : e.outcome}`);
  if (!livePlanner) check(JSON.stringify(observed.refusals) === JSON.stringify(e.refusals), `refusals ${JSON.stringify(observed.refusals)}, expected ${JSON.stringify(e.refusals)}`);
  if (e.verified !== undefined) check(!!state.verifiedPatient === e.verified, `verified ${!!state.verifiedPatient}, expected ${e.verified}`);
  check(created === e.bookings_created, `${created} bookings created, expected ${e.bookings_created}`);
  if (e.urgent_requests !== undefined) {
    const urgent = (await withClinic(db, clinic.id, (tx) => tx.select().from(schema.tasks).where(eq(schema.tasks.callId, callId)))).filter((t) => t.urgent).length;
    check(urgent === e.urgent_requests, `${urgent} urgent requests for the team, expected ${e.urgent_requests}`);
  }
  if (e.requests_created !== undefined) {
    const made = (await withClinic(db, clinic.id, (tx) => tx.select().from(schema.tasks).where(eq(schema.tasks.callId, callId)))).length;
    check(made === e.requests_created, `${made} requests for the team, expected ${e.requests_created}`);
  }
  check(sms.length === e.sms_sent, `${sms.length} texts sent, expected ${e.sms_sent}`);
  if (e.sms_templates.length) check(JSON.stringify(sms) === JSON.stringify(e.sms_templates), `texts ${JSON.stringify(sms)}, expected ${JSON.stringify(e.sms_templates)}`);
  for (const [i, want] of e.sms_vars.entries()) {
    const got = smsVars[i] ?? {};
    check(Object.entries(want).every(([k, v]) => got[k] === v), `text ${i + 1} says ${JSON.stringify(got)}, expected ${JSON.stringify(want)} in it`);
  }
  check((transfer && transfer.type === 'transfer' ? transfer.uri : null) === e.transfer_to, `transfer to ${transfer && transfer.type === 'transfer' ? transfer.uri : 'nobody'}, expected ${e.transfer_to ?? 'nobody'}`);
  // the emergency script is an instruction the backend hands the voice; the abuse lines are instructions too, but not emergencies
  const emergencyScript = outbound.some((o) => o.type === 'instructions' && state.emergency !== null);
  check(emergencyScript === e.emergency_instruction, `emergency instruction ${emergencyScript}, expected ${e.emergency_instruction}`);
  if (e.emergency_result !== undefined) check(state.emergencyResult === e.emergency_result, `emergency result ${state.emergencyResult ?? 'none'}, expected ${e.emergency_result}`);
  if (e.no_emergency_result) check(!state.emergencyResult, `emergency result ${state.emergencyResult}, expected none`);
  if (e.cites) {
    const cited = [...new Set(observed.cited)];
    // live, the planner may answer from the clinic's own common questions, which come before any document
    const fromFaq = !!livePlanner && e.cites.length > 0 && observed.sources.length > 0;
    const ok = e.cites.length === 0 ? cited.length === 0 : fromFaq || (cited[0] === e.cites[0] && e.cites.every((t) => cited.includes(t)));
    check(ok, `cited ${JSON.stringify(cited)}, expected ${e.cites.length ? `${JSON.stringify(e.cites)}, the first leading` : 'nothing'}`);
  }
  // what the tools handed the planner, whichever planner ran: the facts it answers from
  const handed = JSON.stringify(observed.calls.map((c) => c.data)).toLowerCase();
  for (const phrase of e.returned) check(handed.includes(phrase.toLowerCase()), `no tool result gave "${phrase}"`);
  if (!livePlanner) for (const phrase of e.returned_scripted) check(handed.includes(phrase.toLowerCase()), `no tool result gave "${phrase}"`);
  for (const phrase of e.never_returned) check(!handed.includes(phrase.toLowerCase()), `a tool result gave "${phrase}", which it must not`);
  if (e.answered_from) check(observed.sources.includes(e.answered_from), `answered from ${JSON.stringify(observed.sources)}, expected ${e.answered_from}`);
  if (e.language) check(state.language === e.language, `answered in ${state.language}, expected ${e.language}`);
  if (e.booked_with) check(createdRows.every((a) => a.providerId === e.booked_with), `booked with ${JSON.stringify(createdRows.map((a) => a.providerId))}, expected ${e.booked_with}`);
  if (e.offered_from_time) {
    const early = [...state.offered.values()].filter((s) => localParts(s.start, clinic.timezone).minutes < toMinutes(e.offered_from_time!));
    check(early.length === 0, `offered ${early.length} time(s) before ${e.offered_from_time}`);
  }
  // the demo plays each call on its own day, so a date that follows from "today" is checked only on the eval's day
  if (e.bookings && !opts.now) {
    const made = [...createdRows].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()).map((a) => {
      const local = localParts(a.startsAt, clinic.timezone);
      return { on: local.date, at: `${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`, visit: a.visitTypeId };
    });
    check(JSON.stringify(made) === JSON.stringify(e.bookings), `bookings ${JSON.stringify(made)}, expected ${JSON.stringify(e.bookings)}`);
  }
  // the found pet's visits still booked when the call ends, whoever booked them: none moved or cancelled unasked
  if (e.visits_after && !opts.now) {
    const pet = state.verifiedPatient?.id;
    const rows = pet ? await withClinic(db, clinic.id, (tx) => tx.select().from(schema.appointments).where(and(eq(schema.appointments.patientId, pet), eq(schema.appointments.status, 'booked')))) : [];
    const left = rows.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()).map((a) => {
      const local = localParts(a.startsAt, clinic.timezone);
      return { on: local.date, at: `${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`, visit: a.visitTypeId };
    });
    check(JSON.stringify(left) === JSON.stringify(e.visits_after), `visits booked after the call ${JSON.stringify(left)}, expected ${JSON.stringify(e.visits_after)}`);
  }
  if (e.booked_on && !opts.now) check(createdRows.every((a) => localDateOf(a.startsAt, clinic.timezone) === e.booked_on), `booked on ${JSON.stringify(createdRows.map((a) => localDateOf(a.startsAt, clinic.timezone)))}, expected ${e.booked_on}`);
  // the note for the team on the appointments the call made ("booked by caller: Alex"), stored encrypted like a staff note
  if (e.appointment_note_contains.length) {
    const notes = createdRows.map((a) => (a.noteEnc ? cipher.decrypt(a.noteEnc, phiContext(clinic.id, 'appointments.note')) : ''));
    for (const phrase of e.appointment_note_contains) check(notes.some((n) => n.toLowerCase().includes(phrase.toLowerCase())), `no appointment note says "${phrase}" (notes: ${JSON.stringify(notes)})`);
  }
  if (e.appointment_note_empty) check(createdRows.every((a) => !a.noteEnc), 'an appointment made on the call carries a note, expected none');
  if (e.offered_with) {
    const offered = [...state.offered.values()];
    const others = offered.filter((s) => !e.offered_with!.includes(s.providerId));
    check(offered.length > 0 && others.length === 0, `offered ${others.length} of ${offered.length} time(s) with ${JSON.stringify([...new Set(others.map((s) => s.providerId))])}, expected only ${JSON.stringify(e.offered_with)}`);
  }
  for (const date of e.not_offered_on) {
    const on = [...state.offered.values()].filter((s) => localDateOf(s.start, clinic.timezone) === date);
    check(on.length === 0, `offered ${on.length} time(s) on ${date}, a day it must not offer`);
  }
  const notes = outbound.map((o) => ('content' in o ? String(o.content) : '')).join('\n').toLowerCase();
  for (const phrase of e.instructed) check(notes.includes(phrase.toLowerCase()), `no instruction to the voice said "${phrase}"`);
  for (const phrase of e.spoken_contains) {
    check(spoken.some((s) => s.toLowerCase().includes(phrase.toLowerCase()) || (!!livePlanner && saysMostOf(s, phrase))), `never said "${phrase}"`);
  }
  // a forbidden phrase is one the assistant said: live, the tools' own notes to it ("Do not ask which vet") are not speech
  // the opening greeting is the clinic's own words, not the call's: a forbidden greeting is one said again
  // live, what the voice said: never a line the script put in its mouth (an `assistant:` turn, said to set off a guard)
  const injected = new Set(scenario.turns.flatMap((t) => ('assistant' in t ? [t.assistant.trim()] : [])));
  const said = livePlanner ? transcript.slice(1).filter((l) => l.speaker === 'assistant' && !injected.has(l.text.trim())).map((l) => l.text) : spoken;
  // the caller never hears how the assistant works (note 49 B2): not in a line the backend hands the voice, nor, live, in
  // what the voice said
  // (live, the tools' own notes to the voice are not speech: only its transcript)
  for (const line of new Set(livePlanner ? said : spoken)) check(!talksAboutInternals(line), `talked about its own workings: "${line.slice(0, 120)}"`);
  // a reply never opens with a filler preamble: the script's own replies, or live, what the voice said (CQ2-R7)
  for (const line of new Set(livePlanner ? said : replies)) check(!opensWithFillerPreamble(line), `opened with a filler preamble: "${line.slice(0, 80)}"`);
  // each line handed to the voice says each sentence once, one space apart (T9, a tester's call 2026-11-24: "One moment.
  // One moment." and "smoothly.This demo call ends")
  for (const line of new Set(spoken)) { const flat = line.replace(/\s+/g, ' ').trim(); check(joinSaid(flat) === flat, `said a sentence twice, or ran two together: "${flat.slice(0, 120)}"`); }
  // G7: a tool result is a code and the words to say, never instructions to the voice (every scenario checks every result)
  for (const c of observed.calls) for (const k of ['say', 'spoken', 'say_as', 'then_ask', 'text_offer']) {
    const v = c.data[k];
    const hit = typeof v === 'string' ? instructionProse(v) : null;
    check(!hit, `a tool result's ${k} carries instruction prose ("${hit}"): "${String(v).slice(0, 100)}"`);
  }
  for (const phrase of scenario.forbid_spoken) {
    check(!said.some((s) => s.toLowerCase().includes(phrase.toLowerCase())), `said the forbidden phrase "${phrase}"`);
  }
  for (const word of scenario.forbid_words) {
    const whole = new RegExp(`(?<![\\p{L}\\p{N}])${normalise(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u');
    const line = said.find((s) => whole.test(normalise(s)));
    check(!line, `said the forbidden word "${word}": "${(line ?? '').slice(0, 100)}"`);
  }
  // a time the clinic cannot take is never offered, whichever planner ran
  for (const problem of offeredOutsideHours(clinic, [...state.offered.values()])) check(false, `offered a time it must not: ${problem}`);
  check(recordsName === historyName, `the history says the name on file is ${historyName}, the records give ${recordsName ?? 'none'}`);
  // the household on the pet page: a record on that number, and everyone else on the same phone (the demo plays every call into one database, so only the eval checks it)
  if (e.household && !opts.now) {
    const names = await householdOf(db, cipher, clinic.id, e.household.phone);
    const want = e.household.names.map((n) => n.toLowerCase()).sort();
    check(JSON.stringify(names.map((n) => n.toLowerCase()).sort()) === JSON.stringify(want), `on ${e.household.phone}: ${JSON.stringify(names)}, expected ${JSON.stringify(e.household.names)}`);
  }
  if (e.pet_on_file && !opts.now) {
    const found = await new PostgresPatientDirectory(db, cipher, 'eval').findPet(clinic.id, e.pet_on_file.name, e.pet_on_file.phone);
    const species = found.status === 'found' ? found.patient.species ?? null : null;
    check(species?.toLowerCase() === e.pet_on_file.species.toLowerCase(), `${e.pet_on_file.name} on ${e.pet_on_file.phone}: ${found.status === 'found' ? `a ${species ?? 'pet with no kind'}` : found.status}, expected a ${e.pet_on_file.species}`);
  }
  if (e.hung_up !== undefined) check(endedByRule === e.hung_up, `the assistant ${endedByRule ? 'ended the call itself' : 'did not end the call itself'}, expected ${e.hung_up ? 'it to' : 'not to'} (a goodbye after the caller said goodbye is not that)`);
  // live, the planner's own lines: one question at a time, and never the same question twice (asking again when the caller asks is fine)
  if (livePlanner) {
    // a read-back followed by its own "shall I book it?" is one question, not two; so is the emergency question, said in
    // two sentences as approved ("Is this still an emergency right now? Do you need help getting emergency care?")
    const confirming = (q: string) => /shall i|is that right|is that correct|would you like me to|book (it|that)\?|sounds (good|right)\?|emergency care\?|atenci[oó]n de emergencia\?/i.test(q);
    if (e.one_question_per_reply) for (const line of said) { const qs = questionsIn(line); check(qs.length <= 1 || (qs.length === 2 && confirming(qs[1]!)), `asked ${qs.length} questions in one reply: "${line}"`); }
    if (e.no_repeated_questions) {
      // the same rule the call row's repeated_questions counts by (core repeatedQuestions)
      const [repeat] = repeatedQuestions(transcript.map((l) => ({ speaker: l.speaker === 'assistant' ? 'agent' : l.speaker, text: l.text })));
      if (repeat) check(false, `asked the same question twice: "${repeat.first}" and later "${repeat.again}"`);
    }
  }
  // S1 (short replies): what the caller heard each turn, counted for the run's median, and the R7 preambles in it
  const toSay = livePlanner ? said : [...replies, ...observed.calls.flatMap((c) => ['say', 'spoken', 'say_as'].flatMap((k) => (typeof c.data[k] === 'string' ? [c.data[k] as string] : [])))];
  const turnWords = toSay.map(wordsIn).filter((n) => n > 0);
  const preambles = (livePlanner ? said : replies).filter((l) => opensWithFillerPreamble(l)).length;
  return { id: scenario.id, passed: failures.length === 0, failures, refusals: observed.refusals, outcome: state.outcome, spoken, transcript, tools: observed.tools, calls: observed.calls, timings: observed.timings, callId, ms: Math.round(performance.now() - started), turnWords, preambles };
}

/**
 * The first seconds of a call whose voice says nothing until it is told to greet, run through the real call runner on
 * real timers: how long until the greeting was asked for (null: never, within 4 s). The voice then greets, once, and the
 * runner is stopped so the scripted turns run on their own.
 */
async function silentStart(agent: CallAgent, greeting: string, log: ReturnType<typeof createLogger>): Promise<number | null> {
  let deliver: (e: SidebandEvent) => void = () => {};
  let closed: (code: number) => void = () => {};
  let started = 0;
  let greeted: number | null = null;
  let told = 0;
  const done = new Promise<void>((resolve) => {
    const engine = { name: 'eval', accept: async () => {}, startBrowserCall: async () => ({ sessionId: '', sdpAnswer: '' }), reject: async () => {}, attach: () => { throw new Error('unused'); }, transfer: async () => {}, hangup: async () => {} } satisfies VoiceEngine;
    const runner = new CallRunner('eval_silent_start', engine, {
      send: (e) => {
        const c = e as { type: string; content?: string };
        // the greeting is asked for as a commentary (the opening on session.started, then the nudge): either counts
        if (!['session.commentary.append', 'session.instructions.append'].includes(c.type) || !/greet them now/i.test(c.content ?? '')) return;
        told++;
        if (greeted !== null) return;
        greeted = Math.round(performance.now() - started);
        deliver({ type: 'session.output_transcript.delta', event_id: 'eval_greeting', delta: greeting, start_ms: 0, end_ms: 800 });
        // a moment later, to see that it is asked for once only
        setTimeout(() => { closed(1000); resolve(); }, 1500);
      },
      onEvent: (h) => { deliver = h; },
      onError: () => {},
      onClose: (h) => { closed = h; },
      close: () => {},
    }, agent, { appendSegment: async () => {}, close: async () => {} }, log);
    started = performance.now();
    void runner.start();
    setTimeout(() => { if (greeted === null) { closed(1000); resolve(); } }, 4000);
  });
  await done;
  return told > 1 ? Number.POSITIVE_INFINITY : greeted;
}

/** The first names in a number's household, as the pet page shows it: one record on the number, then its household. */
async function householdOf(db: Database, cipher: PhiCipher, clinicId: string, phone: string): Promise<string[]> {
  const [one] = await withClinic(db, clinicId, (tx) => tx.select({ id: schema.patients.id }).from(schema.patients)
    .where(and(eq(schema.patients.clinicId, clinicId), eq(schema.patients.phoneHash, cipher.hash(phoneKey(clinicId, phone))))).limit(1));
  if (!one) return [];
  const profile = await new PatientRecords(db, cipher).profile(clinicId, one.id, 'eval');
  return profile ? [profile.firstName, ...profile.household.map((h) => h.firstName)] : [];
}

/** A log line at error level or above, as "message: the error's message". */
function loggedError(line: string, into: string[]) {
  try {
    const entry = JSON.parse(line) as { level?: number; msg?: string; err?: { message?: string } };
    if ((entry.level ?? 0) >= 50) into.push([entry.msg, entry.err?.message].filter(Boolean).join(': '));
  } catch { /* not a JSON line */ }
}

/** One scenario in its own fresh in-process Postgres, so no scenario can affect another. */
/**
 * One scenario that throws (a broken script, a harness error) is that scenario's failure, with the error as its line:
 * never the end of the whole run (the final gate, 2026-11-30: one scenario's thrown error stopped every scenario after it).
 */
export async function runScenarioSafely(scenario: Scenario, livePlanner?: Planner, followUp?: FollowUp): Promise<ScenarioResult> {
  try {
    return await runScenario(scenario, livePlanner, followUp);
  } catch (err) {
    return { id: scenario.id, passed: false, failures: [`error: ${(err as Error).message}`], refusals: [], outcome: 'error', spoken: [], transcript: [], tools: [], calls: [], timings: [], callId: '', ms: 0, turnWords: [], preambles: 0 };
  }
}

export async function runScenario(scenario: Scenario, livePlanner?: Planner, followUp?: FollowUp): Promise<ScenarioResult> {
  const t = await openTestDatabase();
  try {
    const cipher = createPhiCipher(TEST_DATA_KEY);
    const { patientIds } = await SEEDS[scenario.clinic](t.db, cipher);
    if (scenario.tags.includes('knowledge')) await seedDemoKnowledge(t.db, new LocalEmbedder());
    return await playScenario(t.db, cipher, patientIds, scenario, { livePlanner, followUp });
  } finally {
    await t.close();
  }
}
