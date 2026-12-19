// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Tool results as `{code, say}` (G7, foundation 2026-11-29 1.3). A refused tool call comes back with its code and, when the
 * caller is to hear something, the words to say from the locale tables, in the caller's language. What a code means for
 * the voice, and the step after it, is said here, once, in every voice's prompt (path A, GPT-Live, Vapi, the planner):
 * never again in each result, where the voice paraphrased it to callers ("contact the clinic directly", "the earlier
 * change won't be used"). The master rules (master-prompt.ts) are not repeated here either.
 */
export const TOOL_CODES: Record<string, string> = {
  // the arguments
  invalid_arguments: 'the arguments did not fit (invalid_fields says which): call it again with what the caller already said',
  date_not_iso: 'pass from_date as YYYY-MM-DD from the days given, the part of day and the time in their own fields, and call again',
  time_not_iso: 'pass from_time as HH:MM (24-hour) with time_mode, and call again',
  invalid_date: 'that day does not exist: say the words, then ask which day they meant',
  date_in_past: 'that day has gone: work out the day they meant from today, then call again',
  superseded: 'the caller asked for something else since: drop this one',
  // who the caller and the pet are
  identity_required: 'find the pet (verify_caller) or add it (register_patient) first; a time already chosen is kept and booked after',
  verify_first: 'look the patient up with verify_caller first',
  not_verified: 'nothing was found with those details, or not yet: ask only for the detail that may be wrong, or whether the pet is new; a pet\'s record waits until it is found',
  phone_required: 'ask the words given, then call again with the number',
  confirm_number: 'the number is read back: on a yes call verify_caller again with it, on a no ask for it again',
  number_not_heard: 'the number was not caught: ask the words given',
  number_again: 'ask the words given for the whole number, once',
  number_not_opened: 'say the words given; take a request for the team only on their yes; a new pet can still be added',
  owner_check: 'ask the words given (the owner\'s name on the profile), then call again with it',
  owner_for_last_four: 'ask the words given, then call again with the last four digits and the pet\'s name',
  ask_last_four: 'ask the words given, then call verify_caller with phone_last4 and pet_name',
  last_four_needed: 'ask the words given for the last four digits',
  last_four_digits: 'ask the words given for the last four digits',
  last_four_not_asked: 'find the pet by the whole number its profile is under',
  last_four_no_match: 'say the words given',
  no_pets_on_number: 'say the words given; with the last four digits and the pet\'s name call verify_caller again; a new pet goes to register_patient',
  pet_name: 'ask the words given for the pet\'s name; nothing was looked up',
  pet_is_new: 'the pet is new: ask the words given, then register_patient',
  ask_if_new: 'ask the words given (is the pet new?)',
  pet_not_on_number: 'say the words given; a new pet goes to register_patient first',
  confirm_pet_name: 'ask the words given; on a yes call register_patient again, on a no ask the pet\'s name',
  owner_name: 'ask the words given, then call again with the owner\'s name',
  pet_species: 'ask the words given, then call again with the caller\'s words quoted',
  ask_species: 'ask the words given, then call again with the caller\'s words quoted',
  pet_sex: 'ask the words given, then call again with the caller\'s words quoted',
  ask_sex: 'ask the words given, then call again with the caller\'s words quoted',
  ask_age: 'ask the words given, then call again with the caller\'s words quoted',
  unclear_age: 'ask the words given; a birthday needs its year',
  unclear_date_of_birth: 'ask the words given for the date of birth',
  guardian_required: 'ask the words given, then call again',
  needs_staff: 'say the words given; take a callback on their yes',
  too_many_attempts: 'say the words given; take a callback number on their yes',
  too_many_registrations: 'say the words given; take a callback on their yes',
  daily_registration_limit: 'say the words given; take a callback on their yes',
  // visits and times
  after_hours: 'offer no times: say the words given; take a request for the team on their yes',
  staff_books: 'say the words given: the team books that visit; take a request on their yes',
  not_offered: 'say the words given and carry on',
  new_patient_visit_type: 'say the words given and look for one of those visits',
  existing_patient_visit_type: 'say the words given and look for one of those visits',
  unknown_provider: 'no vet by that name: use one from the vets given',
  no_provider_for_specialty: 'say the words given; offer what is listed or a callback',
  no_provider_of_gender: 'say the words given and offer the other doctors',
  no_provider_for_patient: 'say the words given and look again with the vets given',
  vet_not_for_animal: 'say the words given; nothing was changed',
  which_week: 'ask the words given, then call find_slots with the week they pick',
  which_time: 'several times were offered and the answer picked none: ask the words given, then propose the one they name',
  slot_not_offered: 'only a time find_slots returned can be proposed: say the words given, then let the caller pick from the latest offer (none yet: call find_slots)',
  slot_not_in_offer: 'that time is from an earlier offer: say the words given (the latest offer again); the caller picks from it',
  slot_taken: 'say the words given and look for times again',
  patient_busy: 'say the words given and offer another time',
  unknown_appointment: 'find the visit with list_appointments first, or say the words given',
  which_visit: 'ask the words given, or propose the visit given (meant), naming nothing else before it',
  visit_changed: 'say the words given; nothing was changed',
  same_pet: 'ask the words given',
  swap_failed: 'say the words given; nothing was changed',
  not_available: 'say the words given, or offer what the clinic can do',
  // the read-back and the yes
  nothing_pending: 'there is nothing to confirm: propose the change first',
  not_read_back: 'read the change back first, as a question',
  readback_answered: 'in a find_slots result: the caller already answered the visit read back to them; call commit_pending with caller_answer as you heard it, and offer none of these times',
  caller_answer_missing: 'the caller answered and you passed no caller_answer: call the same tool again at once with the same details and caller_answer as you heard them; say nothing first',
  no_clear_yes: 'say or ask the words given (a plain yes is enough); answer a question first if they asked one',
  ask_readback_again: 'the last answer was to another question: ask the words given, then wait for their yes',
  wants_change: 'ask the words given, then propose the change they want',
  confirm_action: 'nothing is done yet: ask the words given as your one question and wait; on their clear yes call the same tool again with the same details and caller_answer; on a no or a change nothing is done',
  // requests, texts and the end of the call
  ask_first: 'take nothing yet: say the words given and wait for their answer',
  medical_question: 'say the words given, word for word, then wait for their choice',
  no_callback_number: 'ask the words given, then call again with the number',
  ask_text_updates: 'ask the words given, then call again with text_updates true or false',
  consent_required: 'ask the words given, then send on their yes',
  text_yes_again: 'ask the words given, once',
  texting_off: 'it was said already that this cannot be texted: say the words given, then answer what they say now',
  number_not_allowed: 'say the words given',
  no_number: 'say the words given; when they ask about the number on file, call send_text again after the caller answers, with caller_answer',
  not_textable: 'say the words given and read it out slowly; offer no text again',
  opted_out: 'say the words given and read it out slowly',
  rate_limited: 'say the words given and read it out',
  nothing_to_send: 'say the words given and read it out',
  not_sent: 'say the words given and read it out',
  not_asked: 'ask the words given first',
  caller_not_finished: 'the call is not done: ask the words given, or offer what you can still do',
  // emergencies
  emergency_in_progress: 'give the emergency instructions given (once), and only the words given',
  emergency_question: 'ask the words given, once, and wait for the answer; nothing about hours or the clinic until then',
  emergency_confirm: 'ask the words given, then wait: booking works once they confirm',
  emergency_cleared: 'it is no longer an emergency: carry on with what they want',
  pet_flagged: 'no times or booking for that pet until they answer: ask the words given if not asked yet',
  already_sent: 'the hospital\'s details were texted already: say the words given',
  no_rule: 'no transfer line is set up: say the words given and offer a request for the team',
  closed: 'that line takes calls at other times: say the words given and offer a request for the team',
  not_an_emergency: 'that text is for an animal emergency only: say the words given; read the details out if they ask',
  no_hospital: 'there is no hospital to text: say the words given, then that the team will call right away',
  no_provider_for_animal: 'no vet here is listed for that animal: say so, without guessing why, and offer a request for the team',
  too_far_ahead: 'say the words given; offer to look sooner, or a request for the team',
  unknown_visit_type: 'say the words given (the visits the clinic has); look with the one they pick, or take a request',
  call_ending: 'the call is ending: say nothing more',
  emergency_script_just_said: 'they just heard where to take the animal: say nothing more now; wait for them',
  unknown_tool: 'there is no such tool: use only the tools you have',
  // the booking flow's next step (`next`), when a result has no words of its own
  'next:ask_number': 'ask the words given, then call verify_caller with what they say (phone null for the number calling) and pet_name when they named the pet; a question about the clinic needs no number',
  'next:find_patient': 'find the patient with verify_caller: their full name and date of birth, phone null for the number calling',
  'next:wait_number_answer': 'wait for their answer to the number read back: on a yes call verify_caller again with it, on a no ask for it again',
  'next:ask_which_pet': 'ask which pet the visit is for (the words a result gave), then verify_caller with pet_name',
  'next:ask_pet_name': 'ask the words given, then verify_caller with the name; a pet not on the number is new: register_patient',
  'next:offer_times': 'call find_slots for the visit they asked for (or the likeliest for what they described, from the visit types) and the day and time they asked for, and say which visit the times are for; no questions about preferences first',
  'next:take_pick': 'offer at most three of the times, with the weekday and date; on their pick, propose_booking with its slot_id; another day or time: find_slots again',
  'next:read_back': 'read the change back as a question and wait; on a clear yes, commit_pending at once, with caller_answer; on a no or a change, ask what to change',
  'next:done': 'say it is done, in the words given, then ask the words given',
  'next:done_household': 'say it is done, then ask the words given; another visit is "for which pet?", never the number again',
};

/**
 * Refusal codes that may come back with no words for the caller (batch I): the step after them is the voice's own, said in
 * TOOL_CODES (ask for the details, call again with fixed arguments, say the emergency script, look the visit up). Every
 * other refusal carries its words, in the caller's language: a refusal with nothing to say left the voice to invent a
 * reason or to skip the request (QA-1202-2, "text me the address" answered with "anything else?").
 */
export const VOICE_STEP_CODES: ReadonlySet<string> = new Set([
  'invalid_arguments', 'date_not_iso', 'time_not_iso', 'date_in_past', 'superseded',
  'identity_required', 'verify_first', 'not_verified', 'unclear_date_of_birth', 'last_four_not_asked', 'pet_name',
  'emergency_question', 'emergency_in_progress', 'emergency_cleared',
  'unknown_provider', 'no_provider_for_patient', 'which_visit', 'unknown_appointment',
  'nothing_pending', 'not_read_back', 'not_offered', 'not_available', 'caller_answer_missing',
]);

/**
 * Instructions to the voice in what should be words for the caller: "do not", "never", "say, in a few words", "ask
 * once", "offer to", "call <tool>", "the caller", and the Spanish of them. The first one found, or null. Checks tool
 * results (G7) and the locale tables' tool lines.
 */
const PROSE = /\b(?:do not|don'?t (?:say|ask|look|offer|read|call|book|send|take|transfer|continue|repeat|use)|never (?:say|ask|read|give|book|offer|take|use|mention)|say(?:,| first| so| that| only| word| in| you| the| it| where)|ask (?:once|first|them|the caller|for|again|which|whether|only|exactly)|offer (?:to|a callback|another|one of|those|the)|apologi[sz]e|call (?:verify_caller|register_patient|find_slots|propose_booking|propose_cancellation|commit_pending|create_callback|create_refill_request|send_text|list_appointments|get_clinic_info|end_call|transfer_call|move_visit_to_pet|set_reminder_consent|it again|this again)|the caller\b|carry on|keep everything|look (?:them|it|slots) up|read (?:it|this) back|no (?:diga|pregunte|ofrezca|lo busque)|nunca (?:diga|pregunte)|diga(?:,| que| primero)|pregunte (?:una vez|primero))/i;
export function instructionProse(text: string): string | null {
  return PROSE.exec(text)?.[0] ?? null;
}
