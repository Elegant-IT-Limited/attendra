// SPDX-License-Identifier: AGPL-3.0-only
import { type ClinicConfig, joinSaid, localName, PACKS, TOOL_CODES, TOOL_NAMES, type ToolName } from '@attendra/core';
import { toolDefinitions } from '../planner';
import type { ToolResult } from '../tools';
import type { FlowStage, NextStep } from './booking';
import type { CallState } from '../call-state';
import { NOT_OFFERED_VISIT } from '../visit-offer';

/** The clinic's clock: a tool of its own, the one source for the time, the day and whether the clinic is open (V-3). */
export const CLINIC_NOW = {
  type: 'function' as const,
  name: 'clinic_now',
  description: 'The clinic\'s local time, date and time zone, whether it is open now, when it closes or next opens, and whether a visit can be booked right now or is taken as a request for the team. Call it before saying anything about the time, the day, opening hours today, or "good morning/afternoon/evening" after the greeting. Never say the clinic is open or closed without it. Its days list answers "is the clinic open <day>?" for the next days, today first, holidays and special days included.',
  strict: true,
  parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
};

/** Every tool the voice may call on the tools path: the backend's tools, as the planner has them, and the clinic's clock. */
export const VOICE_TOOL_NAMES = [...TOOL_NAMES, 'clinic_now'] as const;
export type VoiceToolName = ToolName | 'clinic_now';
export const isVoiceTool = (name: string): name is VoiceToolName => (VOICE_TOOL_NAMES as readonly string[]).includes(name);

/** The clinic's visit types as the voice may name them: id and name, the only ids find_slots takes on the tools path. */
export const visitTypeChoices = (clinic: ClinicConfig) => clinic.visitTypes.map((v) => ({ id: v.id, name: localName(v, 'en') }));

/**
 * The function tools for a clinic's voice on the tools path, engine-neutral (JSON schema, strict). A visit type is never
 * a guess (a test call made one up and the call died on it): find_slots takes only the clinic's own visit type ids, listed
 * in its schema with their names.
 */
export function voiceToolDefinitions(clinic: ClinicConfig) {
  const choices = visitTypeChoices(clinic);
  return [...toolDefinitions(clinic).map((t) => {
    if (t.name !== 'find_slots') return t;
    const params = t.parameters as { properties: Record<string, Record<string, unknown>> };
    return {
      ...t,
      parameters: { ...params, properties: { ...params.properties, visit_type_id: { type: 'string', enum: [...choices.map((c) => c.id), NOT_OFFERED_VISIT], description: `The visit, one of: ${choices.map((c) => `${c.id} (${c.name})`).join(', ')}. Take it from what the caller asked for; when they did not say, the most likely one for what they described. ${NOT_OFFERED_VISIT} when they asked for something that is none of these (grooming, a boarding stay): the result says what to answer; never another visit in its place.` } } },
    };
  }), CLINIC_NOW];
}

/**
 * What a tool hands the voice, the same for every engine (G7: {code, say}):
 * - `ok`, and `code`: a reason code when refused ("not_verified", "slot_taken", "after_hours"), else what happened; what
 *   each code means for the voice comes with the result that carries it (`do`, core TOOL_CODES): the step is read where
 *   it applies, not looked up in a glossary of a hundred codes in the prompt (batch N);
 * - `say`: the words for the caller, from the locale tables, in their language (said as written, or lightly smoothed,
 *   never changed); none when the step is the voice's alone;
 * - `data`: the facts (times, names, hours), nothing else is to be stated;
 * - `stage` and `next`: where the visit stands, and the booking flow's next step, as a code.
 */
export interface VoiceToolOutput {
  ok: boolean; code: string; say?: string; data: Record<string, unknown>; stage?: FlowStage; next?: string;
  /** What to do now for this code (core TOOL_CODES), when the code has a step of its own. */
  do?: string;
}

/** The step for a result's code, when it has one: what the voice does next, read where it applies. */
export function stepFor(code: string): { do?: string } {
  const step = TOOL_CODES[code];
  return step ? { do: step } : {};
}

/**
 * The tool result shaped for the voice. A visit type the clinic does not have comes back with the ones it does, with
 * their ids, from find_slots itself (visit_types, in the caller's language), as on the planner path.
 */
export function shapeForVoice(name: string, result: ToolResult, stage: FlowStage | null, next: NextStep | null): VoiceToolOutput {
  // the words: a tool's spoken line, find_slots' say_as, a refusal's line, a question asked after them (then_ask)
  const { error, say, spoken, say_as: sayAs, then_ask: thenAsk, ...data } = result.data as Record<string, unknown> & { error?: unknown; say?: unknown; spoken?: unknown; say_as?: unknown; then_ask?: unknown };
  const out: VoiceToolOutput = {
    ok: result.ok,
    code: typeof error === 'string' ? error : result.ok ? okOutcome(name, data) : 'refused',
    data, ...(stage ? { stage } : {}),
  };
  // a question the caller asked, answered from the facts, with the settle to ask after it: the settle stays a fact
  // (then_ask), never the voice's only words, so the answer comes first (answer_first; paid rerun 2)
  const ownWords = [spoken, sayAs, say].some((w) => typeof w === 'string' && !!w.trim());
  const afterAnswer = !ownWords && data.answer_first === true && typeof thenAsk === 'string';
  if (afterAnswer) data.then_ask = thenAsk;
  const parts = [spoken, sayAs, say, afterAnswer ? null : thenAsk].filter((w): w is string => typeof w === 'string' && !!w.trim());
  const words = joinSaid(...[...new Set(parts)]);
  if (words) out.say = words;
  // a tool with words of its own has the last word; the flow's next step is for when it has none, and a read-back's
  if (next && !out.say) { out.next = next.code; if (next.say) out.say = next.say; }
  else if (next && result.ok && stage === 'readback_pending') out.next = next.code;
  return { ...out, ...stepFor(out.code) };
}

const okOutcome = (name: string, data: Record<string, unknown>) => {
  if (data.booked) return 'booked';
  if (data.cancelled) return 'cancelled';
  if (data.verified) return 'found';
  if (data.registered) return 'added';
  if (data.texted) return 'texted';
  if (data.transferring) return 'transferring';
  if (data.ending) return 'ending';
  if (name === 'find_slots') return Array.isArray(data.slots) && data.slots.length ? 'times_found' : 'no_times';
  return 'ok';
};

/**
 * The call's state in one short line, for the voice model on the tools path (batch 1d): who was found, what waits for
 * a yes, what is done. Added to its conversation when it changes, so it is still there once the oldest turns are cut.
 * Null before anything happened. No record data beyond the pet's first name the caller already heard.
 */
/** The household's pets this call knows: those on the number, and the one found or added, first names only. */
export function householdNames(state: Pick<CallState, 'verifiedPatient' | 'memory'>): string[] {
  const names = [...state.memory.pets];
  const pet = state.verifiedPatient?.firstName;
  if (pet && !names.some((n) => n.toLowerCase() === pet.toLowerCase())) names.push(pet);
  return names;
}

export function callStateNote(state: Pick<CallState, 'verifiedPatient' | 'pending' | 'done'> & Partial<Pick<CallState, 'memory' | 'language'>>): string | null {
  // the household stays known on the call: another visit is "For Tango or another pet?", never the number again (T7, a
  // tester's call 2026-11-24: "Can you make another appointment?" got the profile number question again)
  const pets = state.verifiedPatient && state.memory ? householdNames(state as CallState) : [];
  const parts = [
    state.verifiedPatient ? `found: ${state.verifiedPatient.firstName}${state.verifiedPatient.isNew ? ' (new)' : ''}` : null,
    pets.length ? `Number confirmed; pets on it: ${pets.join(', ')}. For another visit ask only "${PACKS[state.language ?? 'en'].forWhichPet({ names: pets })}", never the number again` : null,
    state.pending ? `waiting for a yes to: ${state.pending.readback}` : null,
    state.done.length ? `done: ${state.done.join('; ')}` : null,
  ].filter(Boolean);
  return parts.length ? `Call state. ${parts.join('. ')}.` : null;
}
