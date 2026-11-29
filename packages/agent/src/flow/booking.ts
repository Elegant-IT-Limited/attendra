// SPDX-License-Identifier: AGPL-3.0-only
import { callerIdOf, type ClinicConfig, industryPack, PACKS } from '@attendra/core';
import type { CallState } from '../call-state';
import { householdNames } from './voice-tools';

/**
 * Where a visit stands on this call, read from the call state itself (never kept apart from it, so it cannot drift):
 *   idle → number_asked → number_confirmed → pet_chosen → times_offered → readback_pending → done
 * The voice cannot skip a step: the tools refuse a write out of order (a booking needs an offered time, a read-back
 * spoken, and the caller's clear yes since it), and every tool result says what comes next (`next`).
 */
export type FlowStage = 'idle' | 'number_asked' | 'number_confirmed' | 'pet_chosen' | 'times_offered' | 'readback_pending' | 'done';
export const FLOW_STAGES: readonly FlowStage[] = ['idle', 'number_asked', 'number_confirmed', 'pet_chosen', 'times_offered', 'readback_pending', 'done'];

/** The tools that change something: after one of these succeeds the visit is done, until the caller asks for another. */
const COMMITS = new Set(['commit_pending']);
/** The tools that start a new visit on the same call: a done visit is no longer the last word. */
const RESTARTS = new Set(['find_slots', 'propose_booking', 'propose_cancellation', 'list_appointments']);

/** What the flow keeps beyond the call state: whether the last write is the last word yet. Part of the call state's JSON. */
export interface FlowMemory { committedAt: number | null }

export function flowStage(state: CallState, flow: FlowMemory): FlowStage {
  if (state.pending) return 'readback_pending';
  if (flow.committedAt !== null) return 'done';
  if (state.verifiedPatient) return state.offered.size ? 'times_offered' : 'pet_chosen';
  if (state.memory.verified || state.phonesConfirmed.size || state.memory.get('number')?.readBack) return 'number_confirmed';
  if (state.phoneReadback) return 'number_asked';
  return state.offered.size ? 'times_offered' : 'idle';
}

/** Moves the flow on after a tool ran. */
export function afterTool(flow: FlowMemory, name: string, ok: boolean, turn: number) {
  if (ok && COMMITS.has(name)) flow.committedAt = turn;
  else if (RESTARTS.has(name)) flow.committedAt = null;
}

/** The flow's next step as a code (TOOL_CODES' "next:" entries say what each means, once, in the prompt), with the words to say when there are any. */
export interface NextStep { code: string; say?: string }

/**
 * What to do next, from where the visit stands, in the call's language where words are said: the order of a booking
 * as code (number first, then the pet, times before questions, a read-back as a question, the yes, then the commit),
 * as a step code and its words (G7), never instructions in the result. Null when nothing needs doing.
 */
export function nextStep(stage: FlowStage, state: CallState, clinic: ClinicConfig, callerNumber: string | null): NextStep | null {
  const pack = PACKS[state.language];
  const pets = industryPack(clinic.industry).identity === 'pet';
  switch (stage) {
    case 'idle':
      return pets ? { code: 'ask_number', say: pack.profileNumberQuestion({ last4: callerIdOf(callerNumber)?.last4 ?? null }) } : { code: 'find_patient' };
    case 'number_asked':
      return { code: 'wait_number_answer' };
    case 'number_confirmed':
      return state.memory.pets.length ? { code: 'ask_which_pet' } : { code: 'ask_pet_name', say: pack.tool.petNameQuestion };
    case 'pet_chosen':
      return { code: 'offer_times' };
    case 'times_offered':
      return { code: 'take_pick' };
    case 'readback_pending':
      return { code: 'read_back' };
    case 'done': {
      // another visit on the same call keeps the household: never the number question again (T7)
      const names = pets && state.verifiedPatient ? householdNames(state) : [];
      return { code: names.length ? 'done_household' : 'done', say: pack.spoken.anythingElse };
    }
    default:
      return null;
  }
}
