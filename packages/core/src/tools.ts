// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { CallerAnswerArg } from './caller-answer';
import { Gender, TransferTarget } from './clinic';

/**
 * Arguments for every backend tool, as the planner model must send them. The same
 * schemas become the JSON schema of the function tools, so the contract and the
 * validator cannot drift apart.
 */
/** A day as YYYY-MM-DD: dates come from the model as ISO arguments, checked by code (G6). */
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A words quote: what the caller said, as they said it, for code to find in their turns (G6). */
// (a quote sent as true or false is no quote: the value itself is checked against the caller's words; paid rerun 2026-11-30)
export const SaidQuote = z.preprocess((v) => (typeof v === 'boolean' ? null : v), z.string().trim().min(1).max(120).nullable().default(null));
/** The visit the caller picked, by what they named, with their own words for it (G6). */
// (given as a plain string, the model's own words for it: no error; the caller's words decide which; paid rerun 2)
export const PickedVisit = z.preprocess((v) => (typeof v === 'string' ? null : v), z.object({
  by: z.enum(['vet', 'pet', 'owner', 'date', 'time']),
  said: z.string().trim().min(1).max(120),
}).nullable().default(null).describe('When the caller has more than one visit: how they picked this one (by its vet, pet, owner, date or time) and their own words for it. Null when they have one visit or did not pick.'));

export const ToolArgs = {
  // the patient's name and date of birth, and the phone number on their file: null means the number they are calling from
  verify_caller: z.object({ full_name: z.string().min(3), date_of_birth: z.string().min(4), phone: z.string().min(3).max(30).nullable().default(null) }),
  // a new patient, after verify_caller found nobody and the caller said they are new; guardian_name for anyone under 18
  register_patient: z.object({
    first_name: z.string().trim().min(1).max(60), last_name: z.string().trim().min(1).max(60), date_of_birth: z.string().min(4),
    // female, male, other, or undisclosed when they prefer not to say: asked, never guessed from a name or a voice
    gender: Gender,
    phone: z.string().min(3).max(30).nullable().default(null), guardian_name: z.string().trim().min(3).max(120).nullable().default(null),
    // the caller's answer to the read-back of these details (CF1): added only on a clear yes
    caller_answer: CallerAnswerArg,
  }),
  // date: the day a question is about ("who is the vet on 13/02?"), as YYYY-MM-DD from the date table; null when none (G6, REV-7)
  get_clinic_info: z.object({ question: z.string().min(2), date: IsoDate.nullable().default(null) }),
  // a short topic ("parking", "fasting before blood work"), never a name or other personal detail
  search_knowledge: z.object({ question: z.string().min(2).max(300) }),
  find_slots: z.object({
    visit_type_id: z.string(),
    provider_id: z.string().nullable(),
    // when the caller asks for a female or a male doctor
    provider_gender: z.enum(['female', 'male']).nullable().default(null),
    // the kind of doctor or department the caller asked for, as get_clinic_info lists it
    specialty: z.string().min(2).max(60).nullable().default(null),
    from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    part_of_day: z.enum(['morning', 'afternoon', 'any']),
    // the earliest time of day the caller wants, 24-hour local: "after 3" or "at 3:30" is 15:00 or 15:30; null when they said none
    from_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null),
    // how the caller said that time: "at 4" or "is 4 free?" (at), "around 5", "earlier than 6" (before), "after 3" (after);
    // earliest: the first times from from_time on. Null: as the call memory heard it
    time_mode: z.enum(['at', 'around', 'before', 'after', 'earliest']).nullable().default(null),
    // the caller asked for one exact day and time and is already found: a free exact time is staged at once and read back
    propose_if_exact: z.boolean().nullable().default(null),
  }),
  list_appointments: z.object({}),
  // the verified pet's next visits, its last one and its usual vet: dates, vets and kinds of visit, nothing medical
  visit_summary: z.object({}),
  // Writes happen in two steps. propose_* stores the change and returns the read-back
  // sentence; commit_pending performs it only if the caller has said yes since.
  // picked_visit: how the caller named the visit to move or cancel, when they have more than one (by its vet, pet, owner,
  // date or time) and their own words for it: the code checks those words pick that visit (G6)
  propose_booking: z.object({ slot_id: z.string(), replaces_appointment_id: z.string().nullable(), picked_visit: PickedVisit }),
  propose_cancellation: z.object({ appointment_id: z.string(), picked_visit: PickedVisit }),
  // a pet's visit given to another pet of the same household, at the same time with the same vet: one read-back, one yes,
  // one text (T8, a tester's call 2026-11-24). Veterinary clinics only
  move_visit_to_pet: z.object({ appointment_id: z.string(), pet_name: z.string().min(1), picked_visit: PickedVisit }),
  // caller_answer: the caller's answer to the read-back, as heard; code vetoes a yes their words hedge or say no to (G6)
  commit_pending: z.object({ caller_answer: CallerAnswerArg }),
  // callback_number null: the number they are calling from, when the caller says that one is fine
  // text_updates: the caller's answer to the text offer (true yes, false no); null when it was not asked
  // caller_answer (here, on create_callback and on send_text): the caller's answer to the offer or read-back of it (G6)
  create_refill_request: z.object({ medication: z.string().min(2), pharmacy: z.string().min(2), callback_number: z.string().min(3).max(30).nullable().default(null), text_updates: z.boolean().nullable().default(null), caller_answer: CallerAnswerArg }),
  create_callback: z.object({
    reason: z.string().min(3).max(200), callback_number: z.string().min(3).max(30).nullable().default(null),
    // one of the clinic's own request topics, as get_clinic_info lists them, when one fits
    topic: z.string().max(80).nullable().default(null),
    caller_answer: CallerAnswerArg,
  }),
  // text the caller something they just heard: the clinic's address, hours, emergency hospital, a doctor's details,
  // the answer just given (ref: its source id), or one of the clinic's links (ref: its id). Sent only after a spoken yes.
  send_text: z.object({
    kind: z.enum(['directions', 'hours', 'emergency_hospital', 'provider', 'answer', 'link']),
    ref: z.string().max(80).nullable().default(null),
    // null: the number they are calling from; a number only when it is the one on their file
    to: z.string().min(7).max(30).nullable().default(null),
    caller_answer: CallerAnswerArg,
  }),
  // after a booking, the caller's answer to the question about reminder texts
  set_reminder_consent: z.object({ agreed: z.boolean() }),
  transfer_call: z.object({ target: TransferTarget }),
  end_call: z.object({ reason: z.string().max(100) }),
} as const;

export type ToolName = keyof typeof ToolArgs;
export type ToolArgsOf<T extends ToolName> = z.infer<(typeof ToolArgs)[T]>;
export const TOOL_NAMES = Object.keys(ToolArgs) as ToolName[];
