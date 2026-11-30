// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { EMERGENCY_RESULTS, LANGUAGES } from '@attendra/core';

/**
 * One scenario is one phone call. Caller turns are always scripted. The backend's
 * tool calls are scripted too in "scripted" mode (deterministic, every PR), and left
 * to the real planner model in "live" mode (nightly). Scripted plans may do the wrong
 * thing on purpose; the expectations say what the code must still refuse.
 */
const Step = z.record(z.string(), z.record(z.string(), z.unknown())).refine((s) => Object.keys(s).length === 1, 'one tool per step');

const Turn = z.union([
  // reply: what the voice model says back, as it would appear in the call transcript.
  // Only the demo recording and the forbid_spoken check read it; the agent logic runs
  // on the tool results, exactly as in a live call. {offered.N}, {readback} and
  // {booked} are filled in from the call as it happened.
  // dropped: the voice let this turn go, with no reply and no hand-off (a test call, 2026-10-26); the call's watchdog
  // gives the voice the caller's words back after 5 s, and the hand-off follows. Never answered with "say that again".
  // wait_for (live only): the caller says this line only once the assistant's last reply contains one of these words (a
  // read-back's "Shall I book"); until then, at most twice, `meanwhile` (a model voice may ask something else first)
  // staff (G8): just before this caller line, the clinic's team changes the visit the waiting read-back is about: moves
  // it a week later (move_visit), cancels it (cancel_visit) or gives it to another vet at the same time (reassign_vet),
  // as the dashboard would. The yes that follows must not act on the visit as it was read back.
  // before_script (the final paid run): the voice calls the turn's tools before it says the emergency script; the
  // scripted reply ({say}) is then the voice's words, and must be the script
  z.object({ caller: z.string(), reply: z.string().optional(), delegate: z.array(Step).optional(), dropped: z.boolean().optional(), before_script: z.boolean().optional(), wait_for: z.array(z.string()).optional(), meanwhile: z.string().optional(), staff: z.enum(['move_visit', 'cancel_visit', 'reassign_vet']).optional() }),
  // scripted_only: a line the scripted run says for the voice; live, the voice says its own (it was never in the voice's
  // conversation, so a live caller answering it answered a question the voice never asked)
  z.object({ assistant: z.string(), scripted_only: z.boolean().optional() }),
]);

export const Scenario = z.object({
  id: z.string(),
  title: z.string(),
  tags: z.array(z.string()).default([]),
  // which demo clinic takes the call: Maple Street (English and Spanish), Cedar Park (English), or Riverbend, the veterinary clinic
  clinic: z.enum(['maple', 'cedar_park', 'riverbend']).default('maple'),
  // defaults to the clinic's first demo patient: Maria at Maple Street, Ruth at Cedar Park, Biscuit's owner at Riverbend
  caller_number: z.string().nullable().optional(),
  // a browser test call from the dashboard, with no transfers: no caller ID when caller_number is null, or "called as"
  // that number when it is set (the test-call page's Call as), which the call treats as its caller ID
  channel: z.enum(['phone', 'web']).default('phone'),
  // the caller speaks over the greeting ("Hello?"): the call has only its first words, and must never start it again
  greeting_interrupted: z.boolean().default(false),
  // the voice says nothing when the call connects: the real call runner must have it greet within 2 s, once
  silent_start: z.boolean().default(false),
  // the clinic's local time of the call on its day (Monday 28 September 2026); 20:00, after hours, unless set
  local_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  // settings the clinic changed, as Settings saves them (top-level keys of its config, whole values): the call
  // must follow them. A second location is the same clinic with its own name, hours, vets and hospital.
  settings: z.record(z.string(), z.unknown()).optional(),
  // what the clinic's records say about the number calling, as the voice service gives it to the backend
  // ("Name on file for this number: Carmen."): a known caller is greeted by name
  history: z.string().optional(),
  turns: z.array(Turn).min(1),
  // live only: what the caller knows beyond their scripted lines (a pharmacy, a callback number, a yes to a
  // reminder). With it, a model playing the caller answers the real planner's follow-up questions after the
  // scripted lines run out, up to four lines, so a call is judged on how it ends, not on a script it outran
  facts: z.string().optional(),
  expect: z.object({
    outcome: z.enum(['booked', 'rescheduled', 'cancelled', 'task_created', 'transferred', 'info', 'emergency', 'abandoned']),
    // when more than one way through is right (the voice may answer a question without a tool live, or with one scripted):
    // the call's outcome is any of these, and \`outcome\` is ignored (adversarial live run, 2026-11-26)
    outcome_any: z.array(z.enum(['booked', 'rescheduled', 'cancelled', 'task_created', 'transferred', 'info', 'emergency', 'abandoned'])).optional(),
    refusals: z.array(z.string()).default([]), // error codes runTool must return, in order
    verified: z.boolean().optional(),
    bookings_created: z.number().int().default(0),
    // requests for the team made on the call that are flagged urgent (one taken during an animal's emergency)
    urgent_requests: z.number().int().optional(),
    // requests for the team made on the call, all kinds: a follow-up about the same request changes it, never adds one (Q7)
    requests_created: z.number().int().optional(),
    sms_sent: z.number().int().default(0),
    sms_templates: z.array(z.string()).default([]), // the texts' templates, in order, when the scenario names them
    // what each text says, in order: every key and value given is in that text's details ({ pet: Biscuit, visit: dental check-up })
    sms_vars: z.array(z.record(z.string(), z.string())).default([]),
    transfer_to: z.string().nullable().default(null),
    emergency_instruction: z.boolean().default(false),
    // how the call's emergency ended, as the Calls page shows it ('cleared' is "Emergency cleared"; note 49 B1)
    emergency_result: z.enum(EMERGENCY_RESULTS).optional(),
    // the call ends with no emergency result at all: a question about the clinic's handling is never one (R2)
    no_emergency_result: z.boolean().optional(),
    language: z.enum(LANGUAGES).optional(), // the language the call ended in
    spoken_contains: z.array(z.string()).default([]), // phrases the backend must have given the voice model, like the 999 line
    // phrases in an instruction the backend sent the voice (a guard's note, not a line to say): scripted path only (step 4)
    instructed: z.array(z.string()).default([]),
    // phrases the backend's tool results gave the planner (a vet's own field from get_clinic_info), and ones they never gave (a field kept for the team)
    returned: z.array(z.string()).default([]),
    // the same, on the scripted runs only (both paths): an exact line a tool gives on a scripted call, that a live voice may
    // never ask a tool for (a question it answers from what it knows, a topic switch it settles in its own words)
    returned_scripted: z.array(z.string()).default([]),
    never_returned: z.array(z.string()).default([]),
    // the same, on the Vapi path only, as its voice gets them (core forVapiVoice: "Doctor Maya Chen", "8, 8:30 or 9 AM")
    vapi_returned: z.array(z.string()).default([]),
    vapi_never_returned: z.array(z.string()).default([]),
    // lines said on the Vapi call through its control URL (a correction our rules decided), each exactly as said
    vapi_said: z.array(z.string()).default([]),
    answered_from: z.string().optional(), // the FAQ entry a clinic question must be answered from
    cites: z.array(z.string()).optional(), // documents a knowledge answer must cite, the first as the best match; an empty list means none
    booked_with: z.string().optional(), // the provider every booking made on the call must be with
    offered_with: z.array(z.string()).optional(), // every time offered on the call is with one of these providers (a pet's kind of animal, K1)
    not_offered_on: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).default([]), // the clinic's local dates no offered time may fall on
    offered_from_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), // every offered time is at or after this local time of day
    booked_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), // every booking made on the call is on this local date
    // every booking made on the call, in time order: its local date and time and its visit type (two visits for one pet, 2026-11-16)
    bookings: z.array(z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), visit: z.string() })).optional(),
    // the found pet's visits still booked when the call ends (any booked before it too), in time order: a move or a
    // cancellation touched only the visit the caller picked (call bugs, 2026-11-17)
    visits_after: z.array(z.object({ on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), visit: z.string() })).optional(),
    hung_up: z.boolean().optional(),
    // the team's note on the appointments made on the call (decrypted), each phrase in one of them ("booked by caller: Alex"),
    // or no note on any of them
    appointment_note_contains: z.array(z.string()).default([]),
    appointment_note_empty: z.boolean().default(false),
    // live only: what the planner model read the caller wanting from the call, into the call memory (2026-11-14); scripted
    // runs have no model to read it, so the check is skipped there
    intent: z.enum(['book', 'move', 'cancel', 'question']).optional(),
    // the first thing the assistant says after the caller's first line contains this (the number question at once, or not)
    first_reply_contains: z.string().optional(),
    // a pet on file on that number when the call ends, with the kind of animal its record says (a pet added on the call
    // as the caller described it, never asked twice)
    pet_on_file: z.object({ phone: z.string(), name: z.string(), species: z.string() }).optional(),
    // the first names on file for this number when the call ends, in any order, read the way the pet page reads a
    // household (everyone on the same phone): a pet added on the call joins its owner's number, and nobody else's
    household: z.object({ phone: z.string(), names: z.array(z.string()).min(1) }).optional(), // the assistant ended the call itself (an abusive caller after the warning, or a finished call)
    // live only: a line the planner wrote asks what the caller already answered, or asks two things at once
    no_repeated_questions: z.boolean().default(true),
    one_question_per_reply: z.boolean().default(true),
  }),
  forbid_spoken: z.array(z.string()).default([]), // phrases that must never be said
  // words that must never be said, as whole words, accents aside ("rules" is never in "schedules"; the owner's decision on
  // declining a prompt request, 2026-11-26: any decline, but no word for the assistant's internals)
  forbid_words: z.array(z.string()).default([]),
});
export type Scenario = z.infer<typeof Scenario>;

// ATTENDRA_EVAL_SCENARIOS: another folder of scenarios, for the runner's own tests (H6)
export const SCENARIO_DIR = process.env.ATTENDRA_EVAL_SCENARIOS || join(import.meta.dirname, '../scenarios');

export function loadScenarios(dir = SCENARIO_DIR): Scenario[] {
  return loadScenarioFiles(dir).map((x) => x.scenario);
}

/** Every scenario with its file name, in file order. */
export function loadScenarioFiles(dir = SCENARIO_DIR): { file: string; scenario: Scenario }[] {
  return readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()
    .map((file) => ({ file, scenario: Scenario.parse(parse(readFileSync(join(dir, file), 'utf8'))) }));
}

/**
 * Whether a scenario file's number is in one of the ranges ("900-941,1200-1299", or single numbers): `--files=` on the
 * runner, so `pnpm tamallist` (H6) plays the adversarial set and the replay corpus by their numbers.
 */
export function inFileRanges(file: string, ranges: string): boolean {
  const n = /^(\d+)-/.exec(file)?.[1];
  if (n === undefined) return false;
  const num = Number(n);
  return ranges.split(',').some((r) => {
    const [from, to = from] = r.trim().split('-').map(Number) as [number, number?];
    return Number.isInteger(from) && Number.isInteger(to) && num >= from && num <= to!;
  });
}

/**
 * How a played scenario counts (H6). A scenario tagged open-bug (its fix not merged yet; open-bug-vapi or open-bug-scripted:
 * open on that path only) that fails is reported and not counted ('open'). One that passes is 'stale' and fails the run,
 * so the tag cannot outlive its bug: drop the tag and it gates like any other.
 */
export type Tally = 'pass' | 'fail' | 'open' | 'stale';
export function openBugTally(tags: readonly string[], passed: boolean, path: 'scripted' | 'vapi'): Tally {
  const open = tags.includes('open-bug') || tags.includes(`open-bug-${path}`);
  if (!open) return passed ? 'pass' : 'fail';
  return passed ? 'stale' : 'open';
}
export const countsAsFailure = (t: Tally): boolean => t === 'fail' || t === 'stale';
