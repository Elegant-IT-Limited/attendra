// SPDX-License-Identifier: AGPL-3.0-only
import type { AskedQuestion, AskKind, PendingAction } from '../call-memory';
import type { CallState, PendingChange } from '../call-state';
import { writeAction } from './confirm';

/**
 * The pending-question state (G5, foundation 2026-11-29 1.1): every tool result that asks the caller something or puts an
 * action to them sets `memory.asked`, here, from what the result and the call state say (its code, the change staged,
 * the offer made). One place, so no result that asks can forget it, and the rules (commit_pending, a pick among times,
 * a change left waiting when the caller turns to another pet) read the question the caller was actually asked, never
 * the transcript or the assistant's own sentence.
 */

/** What a tool call may change about the question waiting, taken before it runs. */
export interface AskedBefore {
  seq: number | null;
  stillAsked: boolean;
  textOfferAt: number | null;
  reminderAt: number | null;
  phoneReadbackAt: number | null;
  pending: boolean;
  writeSeq: number | null;
  writeStill: boolean;
}

export function askedBefore(state: CallState): AskedBefore {
  return {
    seq: state.pending?.seq ?? null,
    stillAsked: !!state.pending?.stillAsked,
    textOfferAt: state.textOffer?.offeredAtMs ?? null,
    reminderAt: state.reminderOffer?.offeredAtMs ?? null,
    phoneReadbackAt: state.phoneReadback?.atMs ?? null,
    pending: !!state.pending,
    writeSeq: state.confirmWrite?.seq ?? null,
    writeStill: !!state.confirmWrite?.stillAsked,
  };
}

/** Refusal codes that are a question to the caller, by the kind of question. */
const ASKING_CODES: Record<string, AskKind> = {
  which_visit: 'which_visit',
  which_time: 'slot_offer', slot_not_in_offer: 'slot_offer', slot_not_offered: 'slot_offer',
  confirm_number: 'number_readback',
  ask_if_new: 'is_new',
  pet_is_new: 'pet_detail',
  pet_species: 'pet_detail', ask_species: 'pet_detail', pet_sex: 'pet_detail', ask_sex: 'pet_detail', ask_age: 'pet_detail', unclear_age: 'pet_detail', owner_name: 'pet_detail',
  pet_name: 'which_pet',
  confirm_pet_name: 'confirm_name',
  which_week: 'which_week',
  medical_question: 'request_offer',
  // a request for the team offered with the result's words ("Would you like the team to call you back?"): a yes to it is
  // the request's one confirmation (CF2), never followed by a second read-back
  needs_staff: 'request_offer', too_many_attempts: 'request_offer', too_many_registrations: 'request_offer', daily_registration_limit: 'request_offer',
  after_hours: 'request_offer', staff_books: 'request_offer', number_not_opened: 'request_offer', ask_first: 'request_offer', no_rule: 'request_offer', closed: 'request_offer',
  unknown_visit_type: 'request_offer', vet_not_for_animal: 'request_offer', unknown_appointment: 'request_offer', tool_failed: 'request_offer', texting_off: 'request_offer',
  consent_required: 'text_offer', text_yes_again: 'text_offer', ask_text_updates: 'text_offer',
  no_clear_yes: 'readback', ask_readback_again: 'readback', not_read_back: 'readback',
};

/** The read-back's action: what a yes to it would change, and for whom. */
export function readbackAction(p: PendingChange): PendingAction {
  const kind = p.kind === 'cancel' ? 'cancel' : p.swap ? 'swap' : p.replacesAppointmentId ? 'move' : 'book';
  return { tool: 'commit_pending', kind, seq: p.seq, readback: p.readback, ...(p.patient ? { patientId: p.patient.id } : {}) };
}

const ask = (state: CallState, kind: AskKind, tool: string, options: string[] = [], pendingAction: PendingAction | null = null): AskedQuestion =>
  ({ kind, options, askedAt: state.lastMs(), atTurn: state.turns.length, pendingAction, tool });

/** The read-back of the change staged now, as the question waiting. */
export const askReadback = (state: CallState, tool: string): AskedQuestion | null => (state.pending ? ask(state, 'readback', tool, [], readbackAction(state.pending)) : null);

/**
 * Sets `memory.asked` from a tool call's result: the newest question wins, a settled one is cleared, and a result that
 * asks nothing leaves the question waiting as it was (a question about the hours does not answer a read-back).
 */
export function noteAsked(name: string, before: AskedBefore, result: { ok: boolean; data: Record<string, unknown> }, state: CallState): void {
  const m = state.memory;
  const code = typeof result.data.error === 'string' ? result.data.error : null;
  const p = state.pending;
  const w = state.confirmWrite;
  // a pet, a patient or a request read back now, asked again, or settled by "And do you still want me to …?" (CF1)
  // (asked again by another tool's result too, when no visit change waits: LC-2, the lookup that gives way to it)
  if (w && (w.seq !== before.writeSeq || ((name === w.tool || !p) && code && ASKING_CODES[code] === 'readback') || (!before.writeStill && w.stillAsked))) {
    m.asked = ask(state, 'readback', name, [], writeAction(w));
    return;
  }
  // that write was done, or the caller said no to it: nothing waits for its yes any more
  if (before.writeSeq !== null && !w && m.asked?.pendingAction?.tool === name) { m.asked = null; return; }
  // the change was made, or there was nothing to make: no read-back waits any more
  if (name === 'commit_pending' && (result.ok || code === 'nothing_pending' || !p)) { m.asked = null; return; }
  // a change staged now, a read-back asked again, or the plain "do you still want…" a question after it carries
  const staged = !!p && p.seq !== before.seq;
  const settled = !!p && !before.stillAsked && !!p.stillAsked;
  if (p && (staged || settled || (code && ASKING_CODES[code] === 'readback') || state.settleAsk)) { m.asked = askReadback(state, name); return; }
  // the change waiting was dropped (its pet changed before it was read back, an emergency): its question goes with it
  if (before.pending && !p && m.asked?.kind === 'readback' && m.asked.pendingAction?.tool === 'commit_pending') m.asked = null;
  if (state.textOffer && state.textOffer.offeredAtMs !== before.textOfferAt) {
    m.asked = ask(state, 'text_offer', name, [state.textOffer.kind], { tool: 'send_text', kind: 'text' });
    return;
  }
  if (name === 'send_text' && result.ok && m.asked?.kind === 'text_offer') { m.asked = null; return; }
  // a request taken on the caller's yes to the offer of one: the offer is settled
  if ((name === 'create_callback' || name === 'create_refill_request') && result.ok && m.asked?.kind === 'request_offer') { m.asked = null; return; }
  if (state.reminderOffer && state.reminderOffer.offeredAtMs !== before.reminderAt) {
    m.asked = ask(state, 'reminder_offer', name, [], { tool: 'set_reminder_consent', kind: 'reminder', patientId: state.reminderOffer.patientId });
    return;
  }
  if (name === 'set_reminder_consent' && result.ok) { m.asked = null; return; }
  if (state.phoneReadback && state.phoneReadback.atMs !== before.phoneReadbackAt) {
    m.asked = ask(state, 'number_readback', name, [state.phoneReadback.digits]);
    return;
  }
  // a request is offered only by a result with words for the caller ("Would you like the team to call you back?")
  const offersWords = typeof result.data.say === 'string' || typeof result.data.spoken === 'string';
  if (code && ASKING_CODES[code] && (ASKING_CODES[code] !== 'request_offer' || offersWords)) {
    const kind = ASKING_CODES[code]!;
    // asked again about the same times: the times on offer are still the choices
    const options = kind === 'slot_offer' ? (code === 'which_time' ? m.asked?.options ?? state.offerIds : state.offerIds) : kind === 'which_pet' ? [...m.pets]
      : kind === 'confirm_name' && typeof result.data.name === 'string' ? [result.data.name] : [];
    m.asked = ask(state, kind, name, options, kind === 'request_offer' ? { tool: 'create_callback', kind: 'request' } : kind === 'text_offer' ? { tool: 'send_text', kind: 'text' } : null);
    return;
  }
  // the next step after an animal's emergency script, offered as one question: an urgent request for the team
  if (code === 'emergency_in_progress' && result.data.next_on_yes === 'create_callback') {
    m.asked = ask(state, 'request_offer', name, [], { tool: 'create_callback', kind: 'request' });
    return;
  }
  const data = result.data;
  // the pets on the number, to pick from
  if (result.ok && Array.isArray(data.pets_on_number) && data.verified !== true) {
    m.asked = ask(state, 'which_pet', name, (data.pets_on_number as unknown[]).map(String));
    return;
  }
  // the offer kept for a pick from it (PAID-1217-2): the question and the caller's answer to it stay as they were
  if (name === 'find_slots' && result.ok && data.reason === 'picked_from_offer') return;
  // the times on offer: the caller picks one of these
  if (name === 'find_slots' && result.ok && Array.isArray(data.slots) && data.slots.length) {
    m.asked = ask(state, 'slot_offer', name, (data.slots as { slot_id?: unknown }[]).map((s) => String(s.slot_id)));
    return;
  }
  // a text of what they just heard, offered with the answer
  if (result.ok && typeof data.text_offer === 'string') {
    m.asked = ask(state, 'text_offer', name, [], { tool: 'send_text', kind: 'text' });
  }
}
