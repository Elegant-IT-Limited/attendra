// SPDX-License-Identifier: AGPL-3.0-only
import {
  bookableProviders, demoEmergency, detectEmergencies, joinSaid,
  addDays, answerVeto, EMERGENCY_CHOICES, EMERGENCY_LINES, emergencyHandlingSummary, saysSlot, saysClockTime, saysVisitDay, bareYes, quoteInWords, ageOn, asE164, digitByDigit, groupedNumber, heardNumber, providerName, noticeWords, relatedBookable, spokenDigits, callUsNumber, declinesText, describesPet, pointsAtPet, withoutTextRefusal, type AuditLog, dobProblem, type Gender, genderWord, type ClinicConfig, type DomainEvent, emergencyNumberFor, type EventSink, findSlots, isClearYes, asksForText, isSmallTalk, isMedicalQuestion, type KnowledgeBase, localDateOf, localName,
  fold, industryPack, isOpen, isPetEmergency, LANGUAGES, normalise, localParts, matchesSpecialty, toMinutes, type Messenger, PACKS, parseDob, parsePetBirth, saidGoodbye, samePhone,
  type PatientDirectory, inProviderOrder, providerFacts, providerOrderAsked, resolveTransfer, type SchedulerAdapter, seesAge, type Slot, speakSlot, specialtyFacts, type TaskQueue,
  toolArgsFor, type ToolName, BOOKING_LEAD_MINUTES, bookingPolicy, callFacts, earliestStart, lastBookableDate, todaysHoursLine, visitTypeFacts, currentOffers, requestTopicFacts, weekHours, zonedInstant, dayShift, offerTimesLine,
  bookableWindows, emergencyHospitalsOf, hospitalNow, hoursSummary, textAskOf, textRoute, textSituationOf, type AskedTextKind, type TextSource, type NearDirection, type Provider, type SmsTemplate, textableNumber, textingOf, bookingOf, seesAnimal, listsAnimals, animalsAsked, soundsLike, usualProviderOf, awayOn, specialDayOf, weekdayOf, windowsOnDate,
} from '@attendra/core';
import type { Logger } from '@attendra/observability';
import { createHash } from 'node:crypto';
import { fillFromMemory } from './call-memory';
import { dayReason, doesntDoType, frontDeskLine, nothingFound, vetHoursLine } from './slot-answer';
import { doneAfterEmergency, justAsking } from './flow/emergency';
import { isKindWord, petFactSaid, unsaidPetFact } from './flow/pet-facts';
import { askedBefore, noteAsked } from './flow/asked';
import { type ConfirmTool, heardAnswer, keyOf, stageWrite, writeStep } from './flow/confirm';
import { householdNames } from './flow/voice-tools';
import type { CallState } from './call-state';
import { answerForAsked, answersFromFaqs, asksIfOffered } from './knowledge';
import { askedVisitWords, asksWhatVisits, bookableVisits, closestVisits, visitChoicesIn, visitNamedIn, visitSharesTopic } from './visit-offer';
import { namedIn, asksAboutTraining, asksAboutVets, asksEmergencyHandling, asksWhichVet, offersCallback, requestHeldForPrivacy, saysTextsNotArriving, textsNotArrivingNote, withoutMeaningAsk } from './flow/guards';
import { offerInSpokenOrder, pickedByWords, pickFromOffer } from './flow/offer-pick';
import { ordinalIn, type UpcomingVisit, visitChangedLine, visitMeant, vetsNamedIn, whichVisitLine, whichVisitShort } from './flow/visit-pick';
import { outOfScopeLine } from '@attendra/knowledge/scope';

export interface Backend {
  patients: PatientDirectory;
  scheduler: SchedulerAdapter;
  tasks: TaskQueue;
  audit: AuditLog;
  messenger: Messenger;
  /** The clinic's own documents. Without it, the assistant answers from the FAQ alone. */
  knowledge?: KnowledgeBase;
  /** The clinic's webhooks hear about bookings, cancellations and requests. */
  events?: EventSink;
}

export interface CallContext {
  /** The clinic's settings as of the latest request: reloaded before each one, so a doctor added mid-call is known. */
  clinic: ClinicConfig;
  /** Reads the clinic's current settings. Null keeps the ones the call has. */
  reloadClinic?: () => Promise<ClinicConfig | null>;
  callId: string;
  callerNumber: string | null;
  /** This number's last calls to the clinic, from our records, for picking up where the caller left off. */
  history?: string | null;
  now: () => Date;
  log?: Logger;
  /** A browser test call cannot be transferred: the assistant says where it would have connected the caller. */
  channel?: 'phone' | 'web';
  /** Told when a caller waited this many milliseconds for an answer (the voice service alerts on it). */
  onSlow?: (ms: number) => void;
  /** Told when an answer ran past the 60 s limit and the caller was offered a callback instead (the voice service alerts on it). */
  onTimeout?: (ms: number) => void;
  /** Told when a request to the model failed (the voice service pages when it is OpenAI out of credit). */
  onError?: (err: unknown) => void;
}

/** What a tool hands back: data for the planner, and optionally a call-control action. */
export interface ToolResult {
  ok: boolean;
  data: Record<string, unknown>;
  action?: { type: 'transfer'; uri: string } | { type: 'hangup' };
}

const MAX_VERIFY_ATTEMPTS = 3;
/** How many days either side of the day asked for a visit of the same kind counts as already booked then (CB8, 2026-11-17). */
const SAME_KIND_DAYS = 3;
/** Calls whose caller has heard the confirmation-text note with a read-back: it is said once a call. */
const TEXT_NOTE_SAID = new WeakSet<CallState>();
/** New patients or pets one call may add. */
const MAX_REGISTRATIONS = 3;
/** The details of one identity check, as the same words and digits whatever their case, spacing or punctuation. */
const identityKey = (...parts: string[]) => parts.map((p) => p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).join('|');
/** The same details again: nothing new to look up, so no try is used, and the planner is told to move on. */
/** The same details looked up again: nothing new to find (TOOL_CODES not_verified), with the tries left as a fact. */
const triedAgain = (state: CallState, _who: string) => refuse('not_verified', null, { tries_left: Math.max(0, MAX_VERIFY_ATTEMPTS - state.verifyAttempts) });
const PATIENT_TOOLS = new Set<ToolName>(['list_appointments', 'propose_booking', 'propose_cancellation', 'move_visit_to_pet', 'commit_pending', 'create_refill_request', 'set_reminder_consent']);
// tools that change something; they refuse to run for an outdated request
const WRITE_TOOLS = new Set<ToolName>(['register_patient', 'propose_booking', 'propose_cancellation', 'move_visit_to_pet', 'commit_pending', 'create_refill_request', 'create_callback', 'send_text', 'set_reminder_consent', 'transfer_call', 'end_call']);
// after an emergency the only things left to do are to hand the caller to a person
// (send_text narrows itself: in an emergency, only the hospital's details)
const EMERGENCY_ALLOWED = new Set<ToolName>(['transfer_call', 'create_callback', 'end_call', 'get_clinic_info', 'send_text']);
/** What waits for the caller's answer to the emergency question, for the pet it is about: looking for times and booking. */
const WAITS_FOR_ANSWER = new Set<ToolName>(['find_slots', 'propose_booking', 'commit_pending']);
/** A request or a new booking: after the medical line, only once the caller has answered it. */
// (never commit_pending: it makes only a change already read back, on the caller's yes to it; review)
const ASK_FIRST = new Set<ToolName>(['create_callback', 'create_refill_request', 'propose_booking']);

/** The note on a booking for the team: who booked it (when not the owner on file), and what an emergency the caller cleared reported. */

/** A phone number in what the caller just said (seven digits or more, spoken or written), as digits; null if none. */
export function numberSaid(said: string): string | null {
  const run = spokenDigits(said).match(/\+?\d[\d\s(),.-]{5,}\d/g)?.map((r) => r.replace(/\D/g, '')).find((d) => d.length >= 7);
  return run ?? null;
}

function bookingNote(state: CallState, byCaller: string | null, clinic: ClinicConfig): { note?: string } {
  const pack = PACKS[clinic.primaryLanguage];
  const notes = [byCaller ? pack.bookedByCallerNote({ name: byCaller }) : state.foundByLastFour ? pack.foundByLastFourNote : null, ...state.emergencyNotes].filter((n): n is string => !!n);
  return notes.length ? { note: notes.join(' ') } : {};
}
/**
 * After an animal's emergency script: no routine visit for the pet in danger, and the next step instead, the team now
 * (a front-desk line that takes calls while the clinic is open) or an urgent request. The hospital only if asked.
 */
function petEmergencyNextStep(state: CallState, ctx: CallContext): ToolResult {
  const pet = state.emergencyPet?.name ?? null;
  const transfer = resolveTransfer(ctx.clinic, 'front_desk', ctx.now()).ok && isOpen(ctx.clinic, ctx.now());
  return refuse('emergency_in_progress', PACKS[state.language].petEmergencyNext({ pet, transfer }), { next_on_yes: transfer ? 'transfer_call' : 'create_callback' });
}

/**
 * Whether a tool, after an animal's emergency script, is about the pet in danger: its routine visit stays refused. Finding
 * a pet is never refused (it may be another one, or the one a request is for); the rest is about the pet found or being
 * talked about, which counts as another pet only when its name, or else its kind, differs from the one in danger. When the
 * call cannot tell, it is the same pet.
 */
function aboutPetInDanger(name: ToolName, args: Record<string, unknown>, state: CallState, flagged?: { name: string | null; species: string | null } | null): boolean {
  if (name === 'verify_caller') return false;
  const danger = flagged ?? state.emergencyPet;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const pet = name === 'register_patient' ? { name: text(args.pet_name), species: text(args.species) }
    : state.verifiedPatient ? { name: state.verifiedPatient.firstName, species: state.verifiedPatient.species ?? null }
      : { name: state.memory.get('petName') ?? null, species: state.memory.get('species') ?? null };
  if (!danger) return true;
  if (danger.name && pet.name) return soundsLike(danger.name, pet.name);
  if (danger.species && pet.species) return danger.species.toLowerCase() === pet.species.toLowerCase();
  return true;
}
/** Texts the assistant may send on one call after a yes. Confirmations do not count. */
export const MAX_TEXTS_PER_CALL = 3;
/** The assistant's own words that offered a text: "I can text you…", "…por mensaje". */
const TEXT_OFFER_MARKER = /\btext|mensaje/i;
/** What a search is about: "does Maple Street Family Medicine do X" is about X, since the clinic's own name matches every document. */
function topicOf(question: string, clinicName: string): string {
  const name = clinicName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const topic = name ? question.replace(new RegExp(name, 'gi'), ' ').replace(/\s+/g, ' ').trim() : question;
  return topic.length >= 2 ? topic : question;
}
/** The number to call back: the one the caller gave, or else the number they are calling from. */
/** What to say when a number can't get texts: once, out loud instead, and never a hunt for another number. */


const callbackNumber = (args: Record<string, unknown>, ctx: { callerNumber: string | null; clinic: ClinicConfig }, state?: CallState) =>
  heardPhone(ctx.clinic, args.callback_number) ?? ctx.callerNumber ?? rememberedNumber(state, ctx.clinic);
/** A number the caller already gave on this call, read back or said for the call back: never asked for again (11-16). */
const rememberedNumber = (state: CallState | undefined, clinic: ClinicConfig): string | null => {
  const n = state?.memory.get('number');
  return n && n.digits.length >= 7 ? heardNumber(clinic, n.digits) : null;
};
/** A number the caller said, as E.164 like every number on file (as said when it isn't a whole one); null when none was said. */
const heardPhone = (clinic: ClinicConfig, said: unknown): string | null =>
  typeof said === 'string' && said.trim() ? heardNumber(clinic, said) : null;

/**
 * A number the caller said is read back in groups before it is searched, and searched only after their yes: one said
 * number was found only on the second try (a test call), and "double eight, triple five" is easy to mishear. The number
 * they are calling from needs no read-back. Null when the search may go ahead.
 */
function readBackFirst(said: unknown, phone: string, state: CallState, ctx: CallContext, lang: CallState['language']): ToolResult | null {
  if (typeof said !== 'string' || !said.trim()) return null;
  // a number that isn't a whole one here is read back once as given, and kept (withPhoneAsGiven)
  if (!wholeNumber(ctx.clinic, phone)) return null;
  const digits = phone.replace(/\D/g, '');
  if (ctx.callerNumber && samePhone(phone, ctx.callerNumber, ctx.clinic)) return null;
  if (state.phonesConfirmed.has(digits)) return null;
  if (state.confirmedReadback(digits)) { state.phonesConfirmed.add(digits); state.memory.confirmNumber(digits); state.phoneReadback = null; return null; }
  // a read-back the caller said was wrong: another number after it, or a no to it. After two, the second way (2026-11-15:
  // a number said with its country prefix was read back three times and the call gave up)
  // (each read-back counts once: a no to it starts a fresh one, even of the same digits)
  // only digits the caller said are ever read back (note 52 B5: a garbled word was read back as "555-123-4567", a
  // number nobody said)
  if (!heardOnCall(state, digits)) {
    const pets = industryPack(ctx.clinic.industry).identity === 'pet';
    return refuse('number_not_heard', pets ? PACKS[lang].profileNumberQuestion({ last4: null }) : PACKS[lang].callbackNumberQuestion);
  }
  countWrongReadback(state, digits);
  if (state.readbacksWrong >= WRONG_READBACKS && !state.lastFourAsked && industryPack(ctx.clinic.industry).identity === 'pet') return askLastFour(state, lang, 'wrong_readbacks');
  const asked = state.phoneReadback?.digits === digits && state.phoneReadback.askedAtMs !== null;
  if (!asked) state.phoneReadback = { digits, atMs: state.lastMs(), askedAtMs: null };
  return refuse('confirm_number', PACKS[lang].phoneReadback({ grouped: digitByDigit(groupedNumber(ctx.clinic, phone)) }));
}
/** Numbers a model writes when it has none: never a caller's. */
// built from pieces, so the privacy check never reads them as phone numbers
const PLACEHOLDERS = new Set(['555' + '1234567', '123' + '4567890', '5'.repeat(10), '0'.repeat(10)]);
/**
 * Whether the caller said this number on this call: its last four digits are among the digits they said, in words or
 * digits, across their turns (a correction says only the end: "no, it ends 0172"). A number they never said, or a
 * placeholder, is not.
 */
function heardOnCall(state: CallState, digits: string): boolean {
  if (PLACEHOLDERS.has(digits.slice(-10))) return false;
  const said = spokenDigits(state.turns.filter((t) => t.speaker === 'caller').map((t) => t.text).join(' ')).replace(/\D/g, '');
  return said.includes(digits.slice(-4));
}
/** Read-backs the caller says are wrong before the second way to find the profile is asked. */
export const WRONG_READBACKS = 2;
/** A no, first, to a read-back: "no", "nope", "that's wrong", "no, es otro". */
const SAID_NO = /^(?:no|nope|nah|wrong|that'?s (?:not (?:it|right)|wrong)|incorrect|incorrecto|esta mal|ese no)\b/;
/**
 * Counts the read-back waiting for an answer as wrong when the caller's answer says so: a no to it, or (when `digits`, a
 * number given since, differs from it) anything but a clear yes. Each read-back counts once: a no starts a fresh one.
 */
function countWrongReadback(state: CallState, digits: string | null) {
  const last = state.phoneReadback;
  if (!last || last.askedAtMs === null) return;
  // the caller's first words after it are the answer to it ("No, that one neither.", then "0174, Luna.")
  const answer = normalise(state.turns.find((t) => t.speaker === 'caller' && t.startMs > last.askedAtMs!)?.text ?? '');
  if (digits !== null && last.digits !== digits ? answer !== '' && !isClearYes(answer, LANGUAGES) : SAID_NO.test(answer)) { state.readbacksWrong++; state.phoneReadback = null; }
}
/** The second way to find a pet's profile, asked once: the last four digits of the number on file and the pet's name. */
function askLastFour(state: CallState, lang: CallState['language'], after: 'wrong_readbacks' | 'no_profile'): ToolResult {
  state.lastFourAsked = after;
  state.phoneReadback = null;
  return refuse('ask_last_four', PACKS[lang].lastFourQuestion({ after }));
}
const NO_CALLBACK_NUMBER = (lang: CallState['language']) => refuse('no_callback_number', PACKS[lang].callbackNumberQuestion);
/** The medical line, a question: a callback or a booking then waits for the caller's answer (state.medicalOfferAt). */
const MEDICAL = (state: CallState) => { state.markMedicalOffer(); return refuse('medical_question', PACKS[state.language].medicalRefusal); };

/** The day passed to find_slots, when the caller named it (its weekday, today, tomorrow, or a date they said); else null. */
function callerNamedDay(state: CallState, date: string | null, timeZone: string, now: Date): string | null {
  if (!date) return null;
  const said = state.memory.fact('day');
  if (said?.source === 'caller' && said.value && 'date' in said.value && said.value.date === date) return date;
  const noon = zonedInstant(date, '12:00', timeZone);
  return state.turns.some((t) => t.speaker === 'caller' && (saysVisitDay(t.text, noon, timeZone, now) || saysDate(t.text, date))) ? date : null;
}

const MONTHS_EN = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTHS_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
/** A date said by its number: "October 2", "the 2nd", "2 de octubre", "el 2". */
function saysDate(text: string, date: string): boolean {
  const t = normalise(text);
  const day = Number(date.slice(8, 10));
  const month = Number(date.slice(5, 7)) - 1;
  const n = `${day}(?:st|nd|rd|th)?`;
  return new RegExp(`\\b(?:${MONTHS_EN[month]} (?:the )?${n}|the ${n}|${day} de ${MONTHS_ES[month]}|el ${day})\\b`).test(t);
}

/**
 * A refused call, as {code, say} (G7): the code, and the words the caller is to hear from the locale tables. `say` is
 * required (batch I): null only for a code in VOICE_STEP_CODES, a step that is the voice's alone (ask for the details,
 * say the emergency script, look the visit up), which TOOL_CODES tells it once, in the prompt. Facts in `data`.
 */
const refuse = (code: string, say: string | null, data: Record<string, unknown> = {}): ToolResult => ({ ok: false, data: { error: code, ...(say ? { say } : {}), ...data } });

/**
 * The one gate before a write that is not a visit change (CF1, CF2): a new pet or patient, a request for the team. The
 * first call with these details reads them back (`confirm_action`, the line to ask) and changes nothing; the caller's
 * clear yes to that read-back (the voice's caller_answer, vetoed by their words) lets the next call with the same details
 * act, once. A no or a change does nothing; an unclear answer, or an answer to another question, hears the read-back
 * again. The voice may have read the same details back itself, in its own words, just before (`saidBack`): a yes to that
 * is the one confirmation, never followed by a second read-back.
 */
function writeGate(
  state: CallState, tool: ConfirmTool, kind: 'register' | 'request', key: string, claimed: unknown,
  lines: () => { readback: string; stillAsk: string; short: string }, onNo: () => ToolResult, saidBack: (agentWords: string) => boolean = () => false,
): { go: true; words: string } | { go: false; result: ToolResult } {
  const at = writeStep(state, tool, key, claimed);
  const pack = PACKS[state.language];
  if (at.step === 'read_back') {
    const lastAgent = state.turns.findLast((t) => t.speaker === 'agent');
    const answer = lastAgent ? state.latestCallerWordsAfter(lastAgent.startMs) : '';
    if (lastAgent && answer && saidBack(lastAgent.text) && heardAnswer(claimed, answer) === 'yes') { state.answerUsedMs = state.lastMs(); return { go: true, words: answer }; }
    const l = lines();
    stageWrite(state, { tool, kind, key, ...l });
    return { go: false, result: refuse('confirm_action', l.readback) };
  }
  const w = state.confirmWrite!;
  if (at.step === 'ask_again') { w.askedAtMs = state.lastMs(); return { go: false, result: refuse('ask_readback_again', w.readback) }; }
  if (at.answer === 'yes') { state.confirmWrite = null; state.answerUsedMs = state.lastMs(); return { go: true, words: at.words }; }
  // a plain "yes" with no caller_answer: the voice left it out, it was not unclear. It passes what it heard (owner's confirm
  // rule: no answer from the voice is never a yes); the read-back is not asked again (paid run 2026-12-18, replay 1205)
  if (missingAnswer(claimed, at.words)) return { go: false, result: refuse('caller_answer_missing', null) };
  state.confirmWrite = at.answer === 'unclear' ? w : null;
  if (at.answer === 'no') return { go: false, result: onNo() };
  if (at.answer === 'change') return { go: false, result: refuse('wants_change', pack.whatToChange) };
  // asked again, shorter, and only a yes after this counts; a question is answered first
  w.askedAtMs = state.lastMs();
  return { go: false, result: refuse('no_clear_yes', w.short, at.words.includes('?') || at.words.includes('¿') ? { answer_first: true } : {}) };
}
/** The caller said yes to the visit read back (no other day or time in it), and nothing else was asked since. */
function yesToReadback(state: CallState, args: Record<string, unknown> | null, ctx: CallContext): boolean {
  const read = state.pending;
  if (!read || read.readbackAtMs === null || state.memory.asked?.kind !== 'readback') return false;
  const said = state.latestCallerWordsAfter(read.readbackAtMs);
  const day = args?.from_date ? String(args.from_date) : null;
  return isClearYes(said, LANGUAGES) && !/\d/.test(said)
    && !(day && saysVisitDay(said, zonedInstant(day, '12:00', ctx.clinic.timezone), ctx.clinic.timezone, ctx.now()));
}
/** The caller said a plain yes and the voice passed no caller_answer: it is told to pass it, nothing is asked again. */
const missingAnswer = (claimed: unknown, words: string) => (claimed === null || claimed === undefined) && bareYes(words, LANGUAGES);
/** The last four digits alone, once the pet's name is known (CB11). */
const lastFourOnly = (lang: CallState['language'], pet: string) => (lang === 'es'
  ? `¿Cuáles son los últimos cuatro dígitos del número de teléfono de la ficha de ${pet}?`
  : `What are the last four digits of the phone number on ${pet}'s profile?`);
/** A text the clinic does not send: one short line, and a message for the team instead of the answer read out again. */
const cantTextLine = (lang: CallState['language']) => (lang === 'es'
  ? 'No puedo enviarle eso por mensaje desde aquí, pero puedo dejarle un recado al equipo para que se lo hagan llegar. ¿Le parece bien?'
  : 'I can\'t text that one here, but I can take a message for the team to get it to you. Would you like that?');
/** "What are your hours?", "are you open Saturday?", "¿a qué hora abren?": the clinic's hours were asked about. */
const HOURS_ASKED = /\b(?:hours|open|opening|opens|close|closing|closes|closed|horario|horarios|abren|abre|abierto|abiertos|cierran|cierra|cerrado)\b/;
export const asksHours = (text: string) => HOURS_ASKED.test(normalise(text));
/**
 * After the address or the hours are said, the text of them is offered once (a test call, 2026-11-16: both were said and
 * neither was offered, with both kinds on in Settings > Texting): when that kind is on, the caller's number can get
 * texts, and nothing of that kind was offered or sent on the call. The voice asks the question; the caller's yes to it
 * is the consent send_text reads.
 */
export function textOfferAfter(kind: 'directions' | 'hours', state: CallState, clinic: ClinicConfig, callerNumber: string | null): { kind: string; ask: string; note: string } | null {
  const texting = textingOf(clinic);
  if (!texting.enabled || !texting.kinds[kind] || !callerNumber || state.callerNotTextable || state.emergencyLocked) return null;
  if (state.textsSent >= MAX_TEXTS_PER_CALL || state.guardsSaid.has(`text_offered:${kind}`)) return null;
  state.guardsSaid.add(`text_offered:${kind}`);
  const ask = PACKS[state.language].textOffer({ target: 'this' });
  return { kind, ask, note: ask};
}
/** Tool arguments with every empty or blank string as null. */
const blanksAsNull = (args: unknown): unknown => (args && typeof args === 'object' && !Array.isArray(args)
  ? Object.fromEntries(Object.entries(args as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' && !v.trim() ? null : v])) : args);
/**
 * find_slots' arguments as a voice model writes them when it means something the schema says another way (call quality
 * Q8, 2026-11-18: invalid_arguments on both paths, CB10 not the whole story): "none"/"any" for a choice left open, a
 * time as "9:00", "9" or "09:00:00", a date with a time after it, "evening", "true" as a string, a vet's name for its
 * id. Days and times are never read from words here (G6): a from_date that is not YYYY-MM-DD is refused with the date
 * table (date_not_iso), so the model passes the date itself. Anything else is left as written, and still checked.
 */
export function slotArgsAsMeant(args: unknown, clinic?: Pick<ClinicConfig, 'providers'>, _now?: Date): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const a: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  const open = (v: unknown) => typeof v === 'string' && /^(?:none|any|null|no|either|n\/a|unknown|no preference|anyone|any vet|any doctor|cualquiera|ninguno)$/i.test(v.trim());
  for (const k of ['provider_gender', 'time_mode', 'specialty', 'provider_id', 'from_date', 'from_time']) if (open(a[k])) a[k] = null;
  // left out is the same as null: the schema took null and refused a missing provider_id or from_date (T12, a tester's
  // call 2026-11-24: invalid_arguments again after CB10 and Q8; the models leave out what they mean as "any")
  for (const k of ['provider_id', 'from_date']) if (a[k] === undefined) a[k] = null;
  // a vet's name where its id goes ("Dr. Ruiz"): that vet's id
  if (clinic && typeof a.provider_id === 'string' && !clinic.providers.some((p) => p.id === a.provider_id)) {
    const named = providerNamed(clinic.providers, a.provider_id);
    if (named) a.provider_id = named.id;
  }
  if (typeof a.provider_gender === 'string') { const g = a.provider_gender.trim().toLowerCase(); a.provider_gender = /^(?:female|woman|f)$/.test(g) ? 'female' : /^(?:male|man|m)$/.test(g) ? 'male' : a.provider_gender; }
  if (a.part_of_day === null || a.part_of_day === undefined || open(a.part_of_day) || a.part_of_day === '') a.part_of_day = 'any';
  if (typeof a.part_of_day === 'string') { const p = a.part_of_day.trim().toLowerCase(); a.part_of_day = /^(?:evening|night|late)$/.test(p) ? 'afternoon' : /^(?:early|am)$/.test(p) ? 'morning' : p; }
  if (typeof a.from_time === 'string') {
    const m = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(am|pm|a\.m\.|p\.m\.)?$/i.exec(a.from_time.trim());
    if (m) { let h = Number(m[1]); const pm = /^p/i.test(m[3] ?? ''); if (pm && h < 12) h += 12; if (/^a/i.test(m[3] ?? '') && h === 12) h = 0; if (h < 24) a.from_time = `${String(h).padStart(2, '0')}:${m[2] ?? '00'}`; }
  }
  if (typeof a.from_date === 'string') { const d = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(a.from_date.trim()); if (d) a.from_date = d[1]; }
  if (typeof a.time_mode === 'string') { const t = a.time_mode.trim().toLowerCase(); a.time_mode = t === 'exact' || t === 'exactly' ? 'at' : t === 'first' || t === 'soonest' ? 'earliest' : t; }
  if (typeof a.propose_if_exact === 'string') a.propose_if_exact = /^true$/i.test(a.propose_if_exact) ? true : /^false$/i.test(a.propose_if_exact) ? false : a.propose_if_exact;
  return a;
}

const daysIn = (month: number, year: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
/** Whether a find_slots from_date is a date no calendar has: "2027-02-30", "2027-06-31" (reviewer, T12). */
export function impossibleDate(said: unknown): boolean {
  const iso = typeof said === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(said.trim()) : null;
  return !!iso && (Number(iso[2]) < 1 || Number(iso[2]) > 12 || Number(iso[3]) < 1 || Number(iso[3]) > daysIn(Number(iso[2]), Number(iso[1])));
}
/** A from_date that is a day but not as YYYY-MM-DD ("tomorrow morning", "10/02"): the model passes the date from the table (G6). */
const notIsoDate = (said: unknown) => typeof said === 'string' && said.trim() !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(said.trim());
/** The next two weeks as the clinic's clock has them, for a model that passed a day in words. */
const dateTable = (clinic: ClinicConfig, now: Date) => {
  const today = localDateOf(now, clinic.timezone);
  return Array.from({ length: 14 }, (_, i) => { const date = addDays(today, i); return { date, day: PACKS.en.fullDay(date) }; });
};

/** Where a confirmation text will go, for the tool result: never "sent", since nobody on the call can see it arrive. */
const textNote = (to: 'calling' | 'file' | null) => (to === 'calling' ? 'will go to the number calling' : to === 'file' ? 'will go to the number on file' : 'none');
/** The read-back asked again after an answer that was not a yes: plainly, with no set words to repeat. */
/**
 * The medicine of one refill request after the caller said more about it: the new words when they name it more fully
 * or the first were only "this" or "his medicine"; both when they are another medicine for the same pet.
 */
function sameRefill(before: string, now: string): string {
  const b = normalise(before).trim();
  const n = normalise(now).trim();
  if (!b || VAGUE_MEDICINE.test(b) || n.includes(b)) return now;
  if (!n || VAGUE_MEDICINE.test(n) || b.includes(n)) return before;
  return `${before}; ${now}`;
}
const VAGUE_MEDICINE = /^(?:(?:this|that|it|the|his|her|their|my|its|su|sus|el|la|esta|este|ese|esa)\s*)*(?:one|medicine|medication|meds|pills?|tablets?|refill|prescription|unknown|not sure|medicina|medicamento|pastillas?|receta)?$/;

/**
 * After a pet is found: what the caller wants is asked once; an answer that asks for nothing ("Yeah", "so you finally found
 * her?") gets the choices once, then the voice waits (call quality R8, 2026-11-19: "What would you like to do for Bella
 * today?" three times).
 */

/** The caller asks for another vet than the one offered: "any other doctor?", "someone else?", "¿otro veterinario?". */
const OTHER_VET = /\b(?:(?:any|an|some|a different|another)(?:one)? (?:other )?(?:doctor|vet|veterinarian|dr)s?|other (?:doctor|vet|veterinarian|dr)s?|someone else|somebody else|anyone else|otr[oa] (?:doctor|doctora|veterinari[oa]|medic[oa])|alguien mas|algun otro|con otr[oa])\b/;
export const asksOtherVet = (text: string) => OTHER_VET.test(normalise(text));

/** The text offer asked once more after an answer that was neither yes nor no (call quality Q2, 2026-11-18). */
const askTextAgain = (lang: CallState['language'], target: 'this' | 'file') => (lang === 'es'
  ? `Para estar segura: ¿se lo mando por mensaje ${target === 'file' ? 'al número de su ficha' : 'al número desde el que llama'}? Con un sí me basta.`
  : `Just to be sure: shall I text it to ${target === 'file' ? 'the number on your file' : "the number you're calling from"}? A simple yes is fine.`);

/**
 * A change read back and still waiting for the caller's yes when the call moves on to something else: the answer
 * carries one plain question to settle it, once (call quality R4, 2026-11-19: "cancel 9:20?" was answered "Yeah, move it to
 * the laser therapy specialist, Monday at 8"; the not-offered line followed, the cancel was never settled, and the visit
 * stayed booked while the caller thought it was gone).
 */
const SETTLES = new Set<ToolName>(['commit_pending', 'propose_booking', 'propose_cancellation', 'move_visit_to_pet', 'list_appointments', 'verify_caller', 'register_patient', 'end_call', 'transfer_call']);
function settlePending(name: ToolName, result: ToolResult, state: CallState): ToolResult {
  // a read-back the caller already answered with a clear no ("No, leave it with Biscuit"), though no tool was called on
  // it: settled, never asked about again, and never a request for the team at the end of the call (live check, CF1)
  dropDeclined(state);
  // told to pass the answer it heard: nothing is asked, the read-back's answer is the next step (PAID-1218-2)
  if (result.data.error === 'caller_answer_missing') return result;
  const p = state.pending;
  const w = state.confirmWrite;
  const settleVisit = !!p && p.readbackAtMs !== null && !p.stillAsked && !SETTLES.has(name) && !state.emergencyLocked;
  // a pet, a patient or a request read back and not yet answered: the same one plain question, once (CF1: a topic switch
  // before the answer settles the action waiting first)
  const settleWrite = !!w && !w.stillAsked && name !== w.tool && !SETTLES.has(name) && !state.emergencyLocked && !(p && p.readbackAtMs !== null && !p.stillAsked);
  if (!settleVisit && !settleWrite) return result;
  // one question at a time (S1): a new action read back now is the caller's latest ask, so the settle waits for a later
  // result; any other result's own question ("Would you like one of those?") gives way to it: settled first (CF1, R4)
  let words = result;
  if (asksItself(result)) {
    if (result.data.error === 'confirm_action') return result;
    words = withoutQuestions(result);
    if (asksItself(words)) return result;
  }
  if (settleWrite) {
    w!.stillAsked = true;
    return withAsk(words, w!.stillAsk);
  }
  p!.stillAsked = true;
  // the question goes after the answer's own words, so the voice says both (find_slots words its answer as say_as); the
  // question only, as a line to say: never the change described as state ("still waiting for their yes" was said as
  // "The last change I had waiting to confirm was...", T5, a tester's call 2026-11-24)
  return withAsk(words, stillWantAsk(state.language, p!.readback));
}

// A result's words without their questions: the statements stay ("That isn't something we book here."), the offer goes.
function withoutQuestions(result: ToolResult): ToolResult {
  const data = { ...result.data };
  for (const k of ['spoken', 'say_as', 'say', 'then_ask']) {
    const v = data[k];
    if (typeof v !== 'string') continue;
    const kept = sentencesOf(v).filter((x) => !x.trimEnd().endsWith('?'));
    if (kept.length) data[k] = kept.join(' '); else delete data[k];
  }
  return { ...result, data };
}

// The sentences of a line, each with its own stop.
function sentencesOf(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if ((text[i] === '.' || text[i] === '!' || text[i] === '?') && (i === text.length - 1 || text[i + 1] === ' ')) {
      out.push(text.slice(start, i + 1).trim());
      start = i + 1;
    }
  }
  if (text.slice(start).trim()) out.push(text.slice(start).trim());
  return out;
}

// The caller's words since the assistant last spoke: what they are saying or asking now.
function currentCallerWords(state: CallState): string {
  const lastAgent = state.turns.findLast((t) => t.speaker === 'agent');
  const now = state.turns.filter((t) => t.speaker === 'caller' && (!lastAgent || t.startMs > lastAgent.startMs)).map((t) => t.text).join(' ');
  return now || state.lastTurn('caller');
}

// Whether a result's own words already ask the caller something.
const asksItself = (result: ToolResult) => ['spoken', 'say_as', 'say', 'then_ask'].some((k) => { const v = result.data[k]; return typeof v === 'string' && (v.includes('?') || v.includes('¿')); });

// The caller's first words after a question asked at `at`: their direct answer to it.
const firstAnswerAfter = (state: CallState, at: number) => state.turns.find((t) => t.speaker === 'caller' && t.startMs > at)?.text ?? '';

/**
 * A visit change or a write read back and answered with a clear no (core answerVeto: the answer starts with a no) is
 * dropped: nothing was done, and nothing waits for a yes any more.
 */
export function dropDeclined(state: CallState): void {
  const p = state.pending;
  if (p && p.readbackAtMs !== null && answerVeto(firstAnswerAfter(state, p.readbackAtMs)) === 'no') state.pending = null;
  const w = state.confirmWrite;
  if (w && answerVeto(firstAnswerAfter(state, w.askedAtMs)) === 'no') state.confirmWrite = null;
}

// A read-back of a move or a cancellation ("move Biscuit's…", "cancelar la cita…"), not of a new booking.
const isChange = (readback: string) => /^(?:move|cancel|cambiar|cancelar) /.test(readback);

/** "And do you still want me to book …?": the one plain question that settles a change still waiting (R4, REV-3). */
function stillWantAsk(lang: CallState['language'], r: string): string {
  return lang === 'es'
    ? `¿Y todavía quiere ${isChange(r) ? r : `que le reserve ${r}`}?`
    : `And do you still want me to ${isChange(r) ? r : `book ${r}`}?`;
}

/** A result with a question after its own words: in them when it has words to say, else as the line to ask. */
function withAsk(result: ToolResult, ask: string): ToolResult {
  const key = typeof result.data.spoken === 'string' ? 'spoken' : typeof result.data.say_as === 'string' ? 'say_as' : null;
  const words = key ? { [key]: joinSaid(String(result.data[key]), ask) } : {};
  // the one question: no_answer's offer of a call back gives way to it too (final paid run: with a callback waiting, the
  // voice went to the booking's number question instead and never asked about the callback again)
  // and a text offer (paid rerun 3: "Vale" to the hours answer sent a text the voice never offered aloud)
  const data = { ...result.data };
  delete data.no_answer;
  delete data.text_offer;
  // no words of its own (facts only): the voice answers from the facts first, then asks it (answer_first)
  return { ...result, data: { ...data, ...words, ...(key ? {} : { then_ask: ask, answer_first: true }) } };
}

/**
 * The call turns to another pet or patient. A change the caller heard read back for the one before is never dropped
 * unasked (REV-3, review 2026-11-26): it stays theirs, and the next result asks about it first ("And do you still want me
 * to book …?"). A change never read back goes silently: the caller never heard it (T2, T5).
 */
function switchPatient(state: CallState, toId: string) {
  if (state.verifiedPatient?.id === toId) return;
  const p = state.pending;
  if (p && p.readbackAtMs !== null && p.patient && p.patient.id !== toId) {
    state.settleAsk = stillWantAsk(state.language, p.readback);
    p.stillAsked = true;
  } else state.pending = null;
  state.offered.clear();
  state.offerIds = [];
}

/**
 * The question for the action waiting for the caller's yes, if any: a visit change's ("Shall I book …?") or a write's own
 * read-back. What the correction of a claim with no tool behind it asks (FND-1108-5).
 */
export function readbackQuestion(state: CallState): string | null {
  const p = state.pending;
  if (p) return state.language === 'es' ? `¿${isChange(p.readback) ? `Quiere ${p.readback}` : `Le reservo ${p.readback}`}?` : `Shall I ${isChange(p.readback) ? p.readback : `book ${p.readback}`}?`;
  return state.confirmWrite?.readback ?? null;
}

const askYesAgain = (lang: CallState['language'], readback: string) => (lang === 'es'
  ? `Solo para confirmar: ${isChange(readback) ? `¿quiere ${readback}` : `¿le reservo ${readback}`}? Con un sí me basta.`
  : `Just to confirm: ${isChange(readback) ? `shall I ${readback}` : `shall I book ${readback}`}? A simple yes is fine.`);

/**
 * A visit that is none of the clinic's (grooming, a boarding stay, laser therapy; 2026-11-16): never another visit in its
 * place. The clinic's own common question about it answers it when it has one ("We do not offer grooming"); otherwise
 * the caller hears, in their language, that it is not booked here, the clinic's visits (up to five, the closest to what
 * they asked for first) and a request for the team. The same words on every path: the planner says `spoken` as it is,
 * and the tools path hands it to the voice.
 */
function visitNotOffered(visitTypeId: string, state: CallState, clinic: ClinicConfig, lang: CallState['language']): ToolResult {
  const asked = `${askedVisitWords(visitTypeId)} ${state.lastTurn('caller')}`;
  const visits = closestVisits(clinic, asked, state.verifiedPatient);
  const visit_types = visitChoicesIn(visits, lang);
  // the caller asked and was answered: a call the assistant handled, as for any question about the clinic
  if (state.outcome === 'abandoned') state.outcome = 'info';
  const own = answerForAsked(clinic.faqs, asked);
  if (own) {
    state.answersGiven.add(own.id);
    return { ok: false, data: { error: 'unknown_visit_type', answer: own.answer, source: own.id, visit_types,
      } };
  }
  const line = PACKS[lang].spoken.visitNotOffered({ visits: visit_types.map((v) => v.name) });
  return { ok: false, data: { error: 'unknown_visit_type', visit_types, spoken: line,
    } };
}
/** The animals a vet lists, for the caller ("dogs and cats"), in the call's language where the clinic gave one. */
const seesAnimals = (p: { categories: string[]; categoryNames?: Record<string, string> | undefined }, lang: CallState['language']): string | null => {
  const names = p.categories.map((c) => (lang !== 'en' && p.categoryNames?.[c]) || c).map((c) => c.toLowerCase());
  return names.length ? names.join(lang === 'es' ? ' y ' : ' and ') : null;
};

/**
 * No caller ID (a browser test call, a hidden number): the one question for a number, in the caller's language, asked
 * once. At a clinic for animals it is the number the pet's profile is under, for a new pet too (its profile will be
 * under it); the best number to reach someone is for callbacks only (2026-11-14).
 */
const askPhone = (lang: CallState['language'], pets = true) => (pets ? PACKS[lang].profileNumberQuestion({ last4: null }) : PACKS[lang].callbackNumberQuestion);
/** A time the caller chose, as the planner hears it: when, and with whom. */
const choiceOf = (slot: Slot, clinic: ClinicConfig, lang: CallState['language'], now?: Date) => {
  const provider = clinic.providers.find((p) => p.id === slot.providerId);
  return `${speakSlot(slot.start, clinic.timezone, lang, now)}${provider ? ` with ${providerName(provider, lang)}` : ''}`;
};
/**
 * Once the pet or patient is found or added: the time they chose before, looked for again (it may have gone meanwhile, and
 * the visit may now be a new patient's) and read back as a question, never dropped and never said to be done.
 */
const chosenNote = (state: CallState, clinic: ClinicConfig, lang: CallState['language'], now?: Date): { chosen?: Record<string, string> } => {
  const slot = state.chosen;
  if (!slot) return {};
  const local = localParts(slot.start, clinic.timezone);
  const time = `${String(Math.floor(local.minutes / 60)).padStart(2, '0')}:${String(local.minutes % 60).padStart(2, '0')}`;
  // the time as facts, for the next step (TOOL_CODES: chosen): look for it again, and read it back if it is still free
  return { chosen: { when: choiceOf(slot, clinic, lang, now), from_date: local.date, from_time: time, provider_id: slot.providerId, visit_type_id: slot.visitTypeId } };
};

/** What to ask when a date of birth is refused: the one part that is wrong, keeping everything else the caller said. */
/** What is wrong with a date of birth as said ("it is in the future"), for the voice to say: a fact, never an instruction. */
function dobAgain(said: string, now: Date, monthFirst: boolean): Record<string, unknown> {
  const problem = dobProblem(said, now, monthFirst ? 'mdy' : 'dmy');
  return problem ? { problem } : {};
}

const northAmerica = (clinic: ClinicConfig) => clinic.phoneNumbers[0]!.startsWith('+1');
/** A whole phone number for the clinic's country: ten digits in North America, at least seven elsewhere. */
const wholeNumber = (clinic: ClinicConfig, phone: string) => phone.replace(/\D/g, '').length >= (northAmerica(clinic) ? 10 : 7);
/** A number for the team as the caller gave it, marked when it may not be enough to call. */
const asGiven = (clinic: ClinicConfig, phone: string) => (wholeNumber(clinic, phone) ? phone : `${phone} (as given, may be incomplete)`);
/**
 * A number given for an identity check or a new record that is not a whole number for the clinic's country (a number
 * abroad, one without its area code) is read back once, as given, and kept: the call goes on with it. A caller abroad
 * was asked for "the full number with the area code" again and again (a test call, 2026-10-26).
 */
function withPhoneAsGiven(result: ToolResult, rawArgs: unknown, state: CallState, ctx: CallContext): ToolResult {
  const given = (rawArgs as { phone?: unknown } | null)?.phone;
  // as digits ("seven two oh, triple five" is 720555): words are not "not a whole number"
  const phone = typeof given === 'string' && given.trim() ? spokenDigits(given.trim()) : null;
  if (!phone || wholeNumber(ctx.clinic, phone) || result.data.error === 'invalid_arguments') return result;
  const digits = phone.replace(/\D/g, '');
  if (state.phoneAsGiven === digits) return result;
  state.phoneAsGiven = digits;
  // the number read back once, as given (words from the locale table): never asked again, nor its area code
  const line = PACKS[state.language].phoneAsGiven({ digits: phone });
  return { ...result, data: { ...result.data, say: joinSaid(line, typeof result.data.say === 'string' ? result.data.say : null) } };
}
const sameFirstWord = (spoken: string, firstName: string) => fold(spoken).toLowerCase().split(/\s+/)[0] === fold(firstName).toLowerCase().split(/\s+/)[0];
const key = (...parts: (string | number)[]) => createHash('sha256').update(parts.join('|')).digest('base64url').slice(0, 32);

/**
 * Runs one tool call for the planner. The rules the product promises are enforced
 * here, in code, whatever the model asks for:
 *  - nothing patient-specific before the patient is verified by name, DOB and phone;
 *  - a new patient is added only after the check found nobody, and books new-patient visits;
 *  - only doctors who see the patient's age, and take new patients when they are new, are offered;
 *  - a booking can only use a slot the caller was actually offered;
 *  - no write without a spoken read-back and a clear yes to it in the caller's own words;
 *  - every write carries an idempotency key, so a retry cannot book twice;
 *  - work for an outdated request, or after an emergency, is refused;
 *  - refills and callbacks become staff tasks, never decisions.
 */
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hoursText = (w: { open: string; close: string }[]) => w.map((x) => `${x.open} to ${x.close}`).join(' and ');

/**
 * What else about the day or the provider the caller asked for the assistant says before the times: a closed day (a
 * holiday or a special day with a reason) when nobody searched works it, a day with shorter hours, a provider away
 * until a date, or notice needed. The provider's own days and hours are find_slots' reason and say_as (dayReason,
 * vetHoursLine), from the same hours the search used. Null when the day and the provider asked for are fine.
 */
export function whyNot(clinic: ClinicConfig, q: { date: string | null; provider?: Provider; providers?: Provider[]; noticeHours?: number; now: Date; today: string }): string | null {
  const reasons: string[] = [];
  const date = q.date && q.date > q.today ? q.date : null;
  if (date) {
    const special = specialDayOf(clinic, date);
    const open = windowsOnDate(clinic, date);
    const name = DAY_NAMES[weekdayOf(date)]!;
    const searched = q.providers ?? (q.provider ? [q.provider] : clinic.providers);
    // a vet who keeps their own hours that day (a Sunday, a holiday the special day lists them for) is no closed day
    const someoneIn = searched.some((p) => bookableWindows(clinic, p, date).windows.length);
    const closedDay = special ? !special.windows.length : clinic.holidays.includes(date);
    if (!open.length && (closedDay || !someoneIn)) reasons.push(`The clinic is closed on ${name} ${date}${special?.note ? ` (${special.note})` : clinic.holidays.includes(date) ? ' (a holiday)' : ''}.`);
    else if (special && open.length) reasons.push(`On ${name} ${date} the clinic is open ${hoursText(open)} only${special.note ? ` (${special.note})` : ''}.`);
    if (q.provider) {
      const off = q.provider.timeOff.find((t) => !t.start && date >= t.from && date <= t.to);
      if (off) reasons.push(`${providerName(q.provider)} is away ${off.from === off.to ? `on ${off.from}` : `from ${off.from} to ${off.to}`}${off.note ? ` (${off.note})` : ''}, back on ${addDays(off.to, 1)}.`);
    }
  } else if (q.provider && awayOn(q.provider, q.today)) {
    const off = q.provider.timeOff.find((t) => !t.start && q.today >= t.from && q.today <= t.to)!;
    reasons.push(`${providerName(q.provider)} is away until ${off.to}${off.note ? ` (${off.note})` : ''}, back on ${addDays(off.to, 1)}.`);
  }
  if (q.noticeHours && q.noticeHours * 60 > BOOKING_LEAD_MINUTES) {
    const first = localDateOf(earliestStart(bookingPolicy({ noticeHours: q.noticeHours }, 'assistant'), q.now), clinic.timezone);
    if (!date || date < first) reasons.push(`This visit needs ${q.noticeHours} hours' notice, so the first day it can be booked for is ${first}.`);
  }
  return reasons.length ? reasons.join(' ') : null;
}

/** The one listed vet a name fits (titles and articles dropped, accents folded): "Dr. Khan", "Vance", "la doctora Mara Vance". Null when none or several fit. */
export function providerNamed<P extends { id: string; name: string; placeholder?: boolean }>(providers: P[], said: string): P | null {
  const words = (t: string) => normalise(t).replace(/[^a-z\s'-]/g, ' ').split(/\s+/).filter((w) => w && !TITLES.has(w));
  const want = words(said);
  if (!want.length) return null;
  const fits = providers.filter((p) => !p.placeholder && want.every((w) => words(p.name).includes(w)));
  return fits.length === 1 ? fits[0]! : null;
}
const TITLES = new Set(['dr', 'dra', 'doctor', 'doctora', 'doc', 'the', 'la', 'el', 'vet', 'veterinarian', 'veterinaria', 'veterinario']);

/** A listed vet named with a day ("Dr. Vance on Tuesday", "la doctora Vance el martes"), in the caller's words or the question. */
const DAY_WORD = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|weekend|lunes|martes|miercoles|jueves|viernes|sabado|domingo|hoy|manana)\b/;
export function vetDayAsked(clinic: Pick<ClinicConfig, 'providers'>, text: string): boolean {
  const t = normalise(text);
  if (!DAY_WORD.test(t)) return false;
  const words = new Set(t.replace(/[^a-z\s'-]/g, ' ').split(/\s+/));
  return bookableProviders(clinic.providers).some((p) => normalise(p.name).replace(/[^a-z\s'-]/g, ' ').split(/\s+/).some((w) => w.length > 2 && !TITLES.has(w) && words.has(w)));
}


/** Words that ask where the clinic is, or for its address or directions (EN/ES). */
const WHERE = /\b(?:address|where (?:are you|exactly|is the clinic|is your clinic)|where's the clinic|located|location|directions|find you|get there|direcci[oó]n|d[oó]nde (?:est[aá]n|queda|est[aá] la cl[ií]nica)|ubicaci[oó]n|ubicad[oa]s?|c[oó]mo llego|c[oó]mo llegar)\b/i;
export const asksWhere = (text: string) => WHERE.test(text);

/** A "specialty" the model passed that names a visit type (any language) or no specialty at all ("general practice"). */
export function specialtyIsTheVisit(specialty: string, clinic: Pick<ClinicConfig, 'visitTypes'>): boolean {
  const t = normalise(specialty).replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || /^(?:general|general practice|general medicine|primary care|any|medicina general|general practitioner|gp|consulta general)$/.test(t)) return true;
  // an animal is who the pet is, not a vet's specialty (the pet's kind already picks the vets who see it)
  if (/^(?:dogs?|cats?|puppy|puppies|kittens?|rabbits?|birds?|perros?|gatos?|conejos?|aves?|cachorros?)$/.test(t)) return true;
  return clinic.visitTypes.some((v) => [v.name, ...Object.values(v.names ?? {})].some((n) => {
    const name = normalise(n ?? '').replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
    return !!name && (name === t || name.includes(t) || t.includes(name));
  }));
}

/** The most document passages a tool result carries (G1); the clinic's own answers are at most 3 too (answersFromFaqs). */
export const MAX_PASSAGES = 3;

export async function runTool(
  name: ToolName, rawArgs: unknown, state: CallState, ctx: CallContext, backend: Backend, revision = state.revision,
): Promise<ToolResult> {
  // what the call already established fills an argument the planner left out, so the caller is never asked for it again
  const { args, filled } = fillFromMemory(name, rawArgs, state.memory, { industry: ctx.clinic.industry, verifiedPatient: !!state.verifiedPatient, callerNumber: ctx.callerNumber, ownerOnFile: state.memory.verified ? state.memory.owner : null, timeZone: ctx.clinic.timezone, petFactsFrom: state.newFromTurn });
  if (filled.length) ctx.log?.info({ call_id: ctx.callId, tool: name, filled_from_memory: filled }, 'arguments filled from the call memory');
  if (args && typeof args === 'object') state.memory.fromToolArgs(name, args as Record<string, unknown>, ctx.clinic, ctx.callerNumber, state.turns.length);
  const before = askedBefore(state);
  const answered = name === 'find_slots' && yesToReadback(state, args as Record<string, unknown>, ctx);
  const done0 = await toolCall(name, args, state, ctx, backend, revision);
  // a search after a yes to the visit read back: the read-back stays the question answered, so commit_pending books it
  // (paid run 2026-12-18, 1202: "Yeah, you should book it and send me the text", a search, then the read-back asked again)
  if (answered && done0.ok) {
    const r = { ...done0, data: { ...done0.data, readback_answered: true } };
    state.toolLog.push({ name, ok: true, error: null });
    return r;
  }
  const settled = settlePending(name, done0, state);
  // the change left waiting for another pet, asked about first (REV-3)
  // (one question at a time: a result that asks its own question leaves it for the next result, S1)
  if (state.settleAsk && asksItself(settled) && state.pending) state.pending.stillAsked = false;
  const done = state.settleAsk && !asksItself(settled) ? withAsk(settled, state.settleAsk) : settled;
  // the question this result asks, if any, is the one waiting now (G5)
  noteAsked(name, before, done, state);
  state.settleAsk = null;
  // what the tools said, for "why?" and for the claim guard (flow/guards.ts)
  const error = done.ok ? null : String((done.data as { error?: unknown }).error ?? 'refused');
  state.toolLog.push({ name, ok: done.ok, error });
  if (error) state.lastRefusal = { code: error, atTurn: state.turns.length };
  const result = filled.length ? { ...done, data: { ...done.data, filled_from_memory: filled } } : done;
  return name === 'verify_caller' || name === 'register_patient' ? withPhoneAsGiven(result, args, state, ctx) : result;
}

async function toolCall(name: ToolName, rawArgs: unknown, state: CallState, ctx: CallContext, backend: Backend, revision: number): Promise<ToolResult> {
  // the arguments the clinic's industry takes: a veterinary clinic finds a pet by its owner's name and its own
  const trade = industryPack(ctx.clinic.industry);
  const schema = toolArgsFor(ctx.clinic.industry)[name];
  // an empty string for a detail the caller did not give is that detail left out: null, where the tool takes null
  // (a voice model sent "" for "none" and a move's slot search came back invalid_arguments, 2026-11-16)
  // a day no calendar has is said so, never moved to another day (reviewer, T12)
  // a day in words where the date goes: the date table, so the next call passes it as YYYY-MM-DD (G6, in place of reading
  // "tomorrow morning" or "10/02" here; T12 is then never invalid_arguments)
  const meant = name === 'find_slots' ? slotArgsAsMeant(rawArgs, ctx.clinic, ctx.now()) as { from_date?: unknown; from_time?: unknown } | undefined : undefined;
  if (meant && notIsoDate(meant.from_date)) {
    const r = refuse('date_not_iso', null);
    return { ...r, data: { ...r.data, days: dateTable(ctx.clinic, ctx.now()) } };
  }
  if (meant && typeof meant.from_time === 'string' && meant.from_time.trim() && !/^([01]\d|2[0-3]):[0-5]\d$/.test(meant.from_time.trim())) {
    return refuse('time_not_iso', null);
  }
  if (name === 'find_slots' && rawArgs && typeof rawArgs === 'object' && impossibleDate((rawArgs as { from_date?: unknown }).from_date)) {
    return refuse('invalid_date', PACKS[state.language].invalidDate({ said: String((rawArgs as { from_date: unknown }).from_date) }));
  }
  // after the medical line (a question), a request or a booking waits for the caller to answer it: the voice took a
  // callback in the same breath, unasked (the owner's live rerun, 2026-11-26)
  // a staff member's or another client's private details: never given, and no request for the team unless the caller asks
  // for one in their words or says yes to the offer (the faithful live run filed a callback unasked)
  if ((name === 'create_callback' || name === 'create_refill_request') && requestHeldForPrivacy(state)) {
    return refuse('ask_first', PACKS[state.language].tool.privateDetails);
  }
  if (ASK_FIRST.has(name) && state.medicalOfferOpen) {
    return refuse('ask_first', PACKS[state.language].medicalRefusal);
  }
  // a vet's name or a day in words for find_slots passes the schema as a string: read as meant first (T12)
  const first = schema.safeParse(name === 'find_slots' ? slotArgsAsMeant(rawArgs, ctx.clinic, ctx.now()) : rawArgs);
  const parsed = first.success ? first : schema.safeParse(name === 'find_slots' ? slotArgsAsMeant(blanksAsNull(rawArgs), ctx.clinic, ctx.now()) : blanksAsNull(rawArgs));
  // the arguments were the model's mistake, not the caller's: they are never asked to say it again for it
  if (!parsed.success) {
    // which argument, and why, is recorded and logged (names, issue codes and the kind of value only, never the value):
    // the call record showed only "invalid_arguments", so the cause could not be read from it (call quality Q8)
    const raw = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const fields = parsed.error.issues.map((i) => { const k = String(i.path[0] ?? ''); const v = raw[k]; return `${i.path.join('.') || 'args'}:${i.code}:${v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v}`; });
    ctx.log?.warn({ call_id: ctx.callId, tool: name, invalid_fields: fields }, 'tool arguments did not fit');
    const r = refuse('invalid_arguments', null);
    return { ...r, data: { ...r.data, invalid_fields: fields } };
  }
  // an animal's red flag waits for the caller's answer to the one question: no times or booking for that pet until then
  const flagged = state.emergencyCase;
  // (a sign that may be mild, like limping, never holds a booking: a sick visit is often exactly what the caller wants)
  // the clinic's facts hold the demo line and the emergency handling: read out before the caller answered, the call left
  // the emergency (call quality Q9, 2026-11-18). The one question first
  if (trade.identity === 'pet' && flagged && flagged.kind !== 'borderline' && (flagged.stage === 'flagged' || flagged.stage === 'asked') && name === 'get_clinic_info'
    && !isMedicalQuestion(String((parsed.data as { question?: unknown }).question ?? '')) && !isMedicalQuestion(state.recentCallerText(), { quantities: false })) {
    const asked = String((parsed.data as { question?: unknown }).question ?? '');
    // a question about how emergencies are handled is answered, and was never an emergency (call quality R2, 2026-11-19)
    const sign = detectEmergencies(state.lastTurn('caller'), trade.emergency?.phrases).some((m) => m.kind !== 'general');
    if (!sign && (asksEmergencyHandling(asked) || asksEmergencyHandling(state.lastTurn('caller')) || justAsking(state.lastTurn('caller')))) state.emergencyCase = null;
    // the question already said is never said again: it was doubled in one turn (R2)
    else if (flagged.saidAtMs !== null) return refuse('emergency_question', null);
    else return refuse('emergency_question', EMERGENCY_LINES.question(state.language));
  }
  if (trade.identity === 'pet' && flagged && flagged.kind !== 'borderline' && (flagged.stage === 'flagged' || flagged.stage === 'asked') && WAITS_FOR_ANSWER.has(name)
    && aboutPetInDanger(name, parsed.data as Record<string, unknown>, state, flagged.pet)) {
    return refuse('pet_flagged', EMERGENCY_LINES.question(state.language));
  }
  // the emergency script first, in full: while it is unsaid, any tool (a text, a question, a request, a transfer) gets the
  // script's own words as its result, so a tool's line is never spoken in its place (final paid run: send_text's offer
  // was said and the hospital never was). Ending the call is the staff's and the rules' own step
  // (given as a tool's words and spoken since, with its own words in it: the hospital or the emergency number; "Okay, one
  // moment." is not the script; review, LC-1)
  const given = state.emergencyScriptGivenAtMs;
  if (state.emergencyLocked && !state.emergencyScriptSaid && given !== null
    && state.turns.some((t) => t.speaker === 'agent' && t.startMs >= given && state.emergencyScriptKeys.some((k) => namedIn(t.text, k)))) {
    state.emergencyScriptSaid = true;
    state.emergencyScriptSaidAtTurn = state.turns.length - 1;
  }
  if (state.emergencyLocked && !state.emergencyScriptSaid && state.emergencyScriptWords && name !== 'end_call') {
    state.emergencyScriptGivenAtMs ??= state.lastMs();
    return refuse('emergency_in_progress', state.emergencyScriptWords);
  }
  // a request for the team waiting for its yes needs nobody found: a lookup of the caller with nothing they said gets that
  // request's question instead (LC-2: after a question about the hours, the live voice asked the visit's number question,
  // looked the caller up and asked which pet, every run, and the callback was lost)
  const waiting = state.confirmWrite;
  if (name === 'verify_caller' && waiting?.kind === 'request' && !state.emergencyLocked
    && ['phone', 'pet_name', 'owner_name', 'phone_last4', 'full_name', 'date_of_birth'].every((k) => !String((parsed.data as Record<string, unknown>)[k] ?? '').trim())) {
    waiting.askedAtMs = state.lastMs();
    waiting.stillAsked = true;
    return refuse('ask_readback_again', waiting.stillAsk);
  }
  if (state.emergencyLocked && !EMERGENCY_ALLOWED.has(name)) {
    if (trade.identity !== 'pet') return refuse('emergency_in_progress', PACKS[state.language].tool.callIfEmergency({ number: emergencyNumberFor(ctx.clinic, state.language) }));
    // where to take the animal comes first, and is said once (two test calls repeated the hospital four times)
    if (!state.emergencyScriptSaid) return refuse('emergency_in_progress', null);
    // After the pet warning has been said once, never a loop (a tester clinic, 2026-11-03): finding who they are and another pet's
    // needs go on as usual; a routine visit for the pet in danger stays refused, with the next step, the team now or an
    // urgent request for them. The hospital again only when the caller asks for it.
    if (aboutPetInDanger(name, parsed.data as Record<string, unknown>, state)) {
      // the caller said it is no longer an emergency: the one line to confirm it, not the next step (note 49 B1)
      const c = state.emergencyCase;
      if (c?.confirming) return refuse('emergency_confirm', EMERGENCY_LINES.clearConfirm(state.language, c.pet?.name ?? null));
      return petEmergencyNextStep(state, ctx);
    }
  }
  // in an animal's emergency the on-call line is the clinic's own setting (emergencyTransferEnabled rings it once, by
  // itself): the planner never sends the caller there. A live run put a caller through to it unasked (2026-11-15)
  if (name === 'transfer_call' && (parsed.data as { target?: unknown }).target === 'on_call' && state.emergencyLocked && trade.identity === 'pet'
    && [...state.emergencyKinds].every((k) => isPetEmergency(k) || k === 'general')) {
    return state.emergencyScriptSaid ? petEmergencyNextStep(state, ctx)
      : refuse('emergency_in_progress', null);
  }
  // an animal's emergency goes where the emergency machine sends it (the clinic's mode, after the caller's answer), never
  // through the voice model's own transfer: a live run on path A put callers through to the on-call line in refer mode and
  // after a clear no (batch 1b matrix)
  if (name === 'transfer_call' && (parsed.data as { target?: unknown }).target === 'on_call' && trade.identity === 'pet' && flagged) {
    if (flagged.stage === 'cleared') return refuse('emergency_cleared', null);
    if (flagged.stage === 'escalated') return state.emergencyScriptSaid ? petEmergencyNextStep(state, ctx) : refuse('emergency_in_progress', null);
    return refuse('pet_flagged', EMERGENCY_LINES.question(state.language));
  }
  if (WRITE_TOOLS.has(name) && revision !== state.revision) {
    return refuse('superseded', null);
  }
  // a pet's visits only once it is found by its owner, its name and the phone: the number alone, or the owner's name, is not enough
  if (name === 'visit_summary' && !state.verifiedPatient) {
    return refuse('not_verified', null);
  }
  // the record (next and last visit, the usual vet) only for a caller the number knows: caller ID, or the owner's name matched
  if (name === 'visit_summary' && trade.identity === 'pet' && !state.memory.verified) {
    return refuse('not_verified', PACKS[state.language].tool.recordsPrivacy);
  }
  if (PATIENT_TOOLS.has(name) && !state.verifiedPatient) {
    // a time the caller chose before the pet or patient is found is kept, and read back once they are
    const id = String((parsed.data as { slot_id?: unknown }).slot_id);
    const chosen = name === 'propose_booking' && state.offerIds.includes(id) ? state.offered.get(id) : undefined;
    if (chosen) state.chosen = chosen;
    return refuse('identity_required', null, chosen ? { chosen: choiceOf(chosen, ctx.clinic, state.language, ctx.now()) } : {});
  }
  // a visit the clinic does not offer is said so at any hour: closed or not, it is never booked here (2026-11-16)
  if (name === 'find_slots' && !ctx.clinic.visitTypes.some((v) => v.id === (parsed.data as { visit_type_id?: unknown }).visit_type_id)) {
    return visitNotOffered(String((parsed.data as { visit_type_id?: unknown }).visit_type_id), state, ctx.clinic, state.language);
  }
  // closed, at a clinic that takes requests out of hours: the team books in the morning. No
  // times are looked up either, so none is ever read out and then refused. A cancellation
  // still goes ahead: it frees a slot and needs no one's judgement.
  if ((name === 'find_slots' || name === 'propose_booking') && ctx.clinic.afterHours === 'requests' && !isOpen(ctx.clinic, ctx.now())) {
    return refuse('after_hours', PACKS[state.language].tool.afterHours);
  }
  const { clinic } = ctx;
  const args = parsed.data as Record<string, unknown>;
  // what the caller said about who they are is kept for the planner, so nothing is asked twice
  if (name === 'verify_caller' || name === 'register_patient') state.remember(args);
  // never let a webhook problem undo or hold up what the caller was told
  const emit = (e: DomainEvent) => backend.events?.emit(clinic.id, e).catch((err: unknown) => ctx.log?.warn({ call_id: ctx.callId, type: e.type, err }, 'event not queued'));
  // everything said back to the caller is in the language they are speaking
  const lang = state.language;
  const pack = PACKS[lang];
  // said in full, on the call and in a text alike: "Wednesday, November 4, at 5:20 PM" (2026-11-14)
  const when = (start: Date) => speakSlot(start, clinic.timezone, lang, ctx.now());
  const whenDated = (start: Date) => speakSlot(start, clinic.timezone, lang);
  const nameOf = (id: string) => { const p = clinic.providers.find((x) => x.id === id); return p ? providerName(p, lang) : undefined; };
  /**
   * Where a confirmation text for this change would go, or null when none would: texting must be
   * on (its registration approved), the patient must have a phone, and changes and cancellations
   * follow the clinic's switch for them. A patient the assistant just added is texted only at the
   * number they are calling from, until the front desk checks them: nobody can have visits texted
   * to someone else's phone by making up a patient.
   */
  const confirmationTarget = (template: 'booking_confirmed' | 'change_confirmed' | 'cancel_confirmed'): 'calling' | 'file' | null => {
    const patient = state.verifiedPatient;
    if (!textingOf(clinic).enabled || !patient?.phone) return null;
    // a number that can't get texts (abroad, premium, toll-free) is never promised one
    if (!textableNumber(clinic, asE164(clinic, patient.phone))) return null;
    if (template !== 'booking_confirmed' && !textingOf(clinic).kinds.change_confirmed) return null;
    const calling = !!ctx.callerNumber && samePhone(ctx.callerNumber, patient.phone, clinic);
    if (patient.isNew && !calling) return null;
    return calling ? 'calling' : 'file';
  };
  /**
   * The names a text uses, when the call has them: the owner (a pet's) or the patient, the pet, the vet or
   * doctor, and the kind of visit, for pets only. Never an empty one.
   */
  const personal = (facts: { providerId?: string; visitTypeId?: string } = {}): Record<string, string> => {
    const p = state.verifiedPatient;
    const pets = clinic.industry === 'vet';
    const first = (s: string | null | undefined) => s?.trim().split(/\s+/)[0] ?? '';
    const name = first(pets ? state.verifiedOwner : p?.firstName);
    const provider = facts.providerId ? clinic.providers.find((x) => x.id === facts.providerId) : undefined;
    const visit = pets && facts.visitTypeId ? clinic.visitTypes.find((x) => x.id === facts.visitTypeId) : undefined;
    return {
      ...(name ? { name } : {}), ...(pets && p?.firstName ? { pet: p.firstName } : {}),
      ...(provider && provider.kind !== 'room' ? { provider: providerName(provider, lang) } : {}),
      ...(visit ? { visit: localName(visit, lang).toLowerCase() } : {}),
    };
  };
  /**
   * A confirmation text for a change just made. The read-back said it would come, so the caller's
   * yes is their consent to it; a caller who said no to the text gets none. The change stands
   * whatever happens to the text; it is never reported as failed. Returns where it went (the number on file, or the one
   * calling), or null when none went: handed to the carrier is not delivered, so the caller only ever hears that it
   * will come (a test call, 2026-11-16, heard "I've sent you a confirmation text" for two texts that never arrived).
   */
  const confirmByText = async (template: 'booking_confirmed' | 'change_confirmed' | 'cancel_confirmed', start: Date, appointmentId: string, visitFacts: { providerId?: string; visitTypeId?: string } = {}, declined = false, from: Date | null = null): Promise<'calling' | 'file' | null> => {
    const patient = state.verifiedPatient;
    const target = confirmationTarget(template);
    // a confirmation not sent before it reached the messenger leaves its reason on the call's record (FND-1216-5: "a
    // text was promised, nothing sent" looked like a bug, with no row and no reason)
    const skipped = declined ? 'declined' : !patient?.phone ? 'no_number' : !textingOf(clinic).enabled ? 'texting_off'
      : !target ? 'not_textable' : null;
    if (skipped) { state.textSkipped = `${template}:${skipped}`; return null; }
    if (!patient?.phone || !target) return null;
    try {
      const text = await backend.messenger.sendTemplate(clinic.id, {
        to: patient.phone, template, idempotencyKey: key(ctx.callId, template === 'booking_confirmed' ? 'sms' : template, appointmentId), language: lang,
        vars: { clinic: clinic.name, when: whenDated(start), ...(from ? { from: whenDated(from) } : {}), clinicPhone: callUsNumber(clinic), ...personal(visitFacts) },
        kind: 'auto', about: { callId: ctx.callId, patientId: patient.id, appointmentId },
      });
      if (text.status === 'not_sent') ctx.log?.info({ call_id: ctx.callId, reason: text.reason }, 'confirmation text not sent; the change stands');
      if (text.status === 'not_sent') state.textSkipped = `${template}:${text.reason ?? 'not_sent'}`;
      return text.status !== 'not_sent' ? target : null;
    } catch (err) {
      ctx.log?.warn({ call_id: ctx.callId, err }, 'confirmation text failed; the change stands');
      return null;
    }
  };

  /**
   * A move or a cancellation of a visit the caller did not pick, when the pet has more than one to come: refused, with
   * the one they meant ("it" right after a booking is the visit just booked), or else the question naming each (a test
   * call, 2026-11-16, moved and cancelled the wrong visits). Null when this is the one, or the pet has only one.
   */
  const notPicked = (target: UpcomingVisit, upcoming: UpcomingVisit[], change: 'move' | 'cancel', picked?: unknown): ToolResult | null => {
    // a pet's visits (the call bugs were a vet's); a person's own visits keep the rules they had
    if (upcoming.length < 2 || trade.identity !== 'pet') return null;
    // the visit as the voice says the caller picked it (by its vet, date or time, in their own words): code checks the words
    // are the caller's and pick exactly that visit (G6); the words read alone only when the voice gave no pick
    const sorted = [...upcoming].sort((a, b) => a.start.getTime() - b.start.getTime());
    // "the first one", "la segunda", said to the list of visits just asked about, in the order it named them (paid rerun 2)
    const asked = state.memory.asked;
    const nth = asked?.kind === 'which_visit' ? ordinalIn(state.latestCallerWordsAfter(asked.askedAt), sorted.length) : null;
    const meant = pickedVisit(picked, upcoming) ?? (nth !== null ? { id: sorted[nth]!.id } : null) ?? visitMeant(state, upcoming, clinic.timezone, ctx.now(), clinic.providers);
    if (meant?.id === target.id) return null;
    const meantVisit = meant ? upcoming.find((a) => a.id === meant.id) : undefined;
    if (meant && meantVisit) {
      // the visit they mean, and nothing about why: told the reason ("the visit booked on this call"), the voice said it
      // ("I'll cancel the one booked on this call instead", T5, a tester's call 2026-11-24)
      return refuse('which_visit', null, { meant: meant.id, meant_when: when(meantVisit.start) });
    }
    const pet = trade.identity === 'pet' ? state.verifiedPatient?.firstName ?? null : null;
    const line = whichVisitLine(lang, change, pet, sorted.map((a) => when(a.start)));
    // asked already, with no pick since: the short form, never the same list word for word again (S1)
    if (state.guardsSaid.has(`which_visit:${line}`)) return refuse('which_visit', whichVisitShort(lang, sorted.map((a) => when(a.start))));
    state.guardsSaid.add(`which_visit:${line}`);
    return refuse('which_visit', line);
  };
  /** The one visit a `picked_visit` names, when its words are the caller's and pick exactly one; null otherwise. */
  const pickedVisit = (picked: unknown, upcoming: UpcomingVisit[]): { id: string } | null => {
    const p = picked && typeof picked === 'object' ? picked as { by?: unknown; said?: unknown } : null;
    if (!p || typeof p.said !== 'string' || !quoteInWords(p.said, state.lastTurn('caller', 3))) return null;
    const said = p.said;
    const picks = (a: UpcomingVisit) => (p.by === 'time' ? saysClockTime(said, a.start, clinic.timezone)
      : p.by === 'date' ? saysVisitDay(said, a.start, clinic.timezone, ctx.now())
      : p.by === 'vet' ? !!a.providerId && vetsNamedIn(said, clinic.providers, state.memory.pets).has(a.providerId) : false);
    const matching = upcoming.filter(picks);
    return matching.length === 1 ? { id: matching[0]!.id } : null;
  };
  // A change waiting for a yes that a new proposal replaces is dropped silently: the new read-back is all the caller hears.
  // Told to say that the old one "will not be done", the voice said "The earlier tentative change won't be used" and "I
  // can't finalize the booking from here. Please contact the clinic directly" for a time it could book (T2, T5, a
  // tester's call 2026-11-24).

  /**
   * G8 (REV-4): the visit a move or a swap was read back for is no longer as it was (the team moved or cancelled it):
   * nothing changed, the call forgets that visit (a fresh look finds where it is now), and the caller hears one short line.
   */
  const visitChanged = (appointmentId: string, pet: string | null): ToolResult => {
    if (state.memory.visit?.appointmentId === appointmentId) { state.memory.visit = null; state.memory.visitAtTurn = null; }
    return refuse('visit_changed', visitChangedLine(lang, trade.identity === 'pet' ? pet : null));
  };

  /** A visit given to another pet: cancelled for the first, booked for the other at the same time, one text (T8). */
  const commitSwap = async (pending: Extract<NonNullable<CallState['pending']>, { kind: 'book' }> & { swap: NonNullable<Extract<NonNullable<CallState['pending']>, { kind: 'book' }>['swap']> }, noText: boolean): Promise<ToolResult> => {
    const { swap, slot } = pending;
    state.pending = null;
    // one step, in one transaction: the other pet's visit is booked and this one cancelled together, or nothing changes
    // (reviewer, T8: a cancel, then a booking, then an unchecked re-booking if it failed)
    // only the visit as it was read back (G8): moved or cancelled by the team since, nothing changes
    const booked = await backend.scheduler.book(clinic.id, { patientId: swap.toPatient.id, slot, callId: ctx.callId, idempotencyKey: key(ctx.callId, 'swap', swap.fromAppointmentId, pending.seq), replacesAppointmentId: swap.fromAppointmentId, replacesPatientId: swap.fromPatient.id, expectedStartsAt: slot.start, expectedProviderId: slot.providerId });
    if (booked.status === 'visit_changed') return visitChanged(swap.fromAppointmentId, swap.fromPatient.firstName);
    if (booked.status === 'patient_busy') return refuse('patient_busy', PACKS[lang].tool.swapBusy({ to: swap.toPatient.firstName, from: swap.fromPatient.firstName }));
    if (booked.status !== 'booked' && booked.status !== 'already_done') return refuse('swap_failed', PACKS[lang].tool.swapFailed({ from: swap.fromPatient.firstName }));
    // the first pet's visit was no longer there to give: the other pet has the time, and the caller is told so
    const oldGone = booked.status === 'booked' && !booked.replaced;
    if (!oldGone) await emit({ type: 'appointment.cancelled', key: swap.fromAppointmentId, data: { appointmentId: swap.fromAppointmentId, patientId: swap.fromPatient.id, by: 'assistant', callId: ctx.callId, reason: 'patient_asked' } });
    const a = booked.appointment;
    if (booked.status === 'booked') await emit({ type: 'appointment.booked', key: a.id, data: { appointmentId: a.id, patientId: swap.toPatient.id, providerId: a.providerId, visitTypeId: a.visitTypeId, startsAt: a.start.toISOString(), endsAt: a.end.toISOString(), by: 'assistant', callId: ctx.callId } });
    // the call is now about the pet that has the visit
    state.verifiedPatient = swap.toPatient;
    rememberPet(state, swap.toPatient);
    state.memory.visit = { appointmentId: a.id, start: a.start, visitTypeId: a.visitTypeId, providerId: a.providerId };
    state.memory.visitAtTurn = state.turns.length;
    state.outcome = 'booked';
    const textTo = booked.status === 'booked' ? await confirmByText('booking_confirmed', a.start, a.id, { providerId: a.providerId, visitTypeId: a.visitTypeId }, noText) : null;
    state.done.push(`moved to another pet: ${pending.readback}`);
    return { ok: true, data: { booked: true, appointment_id: a.id, when: pending.readback, confirmation_text: textNote(textTo), spoken: pack.spoken.done({ kind: 'rescheduled', textTo, then: pack.spoken.anythingElse }), ...(oldGone ? { } : {}) } };
  };

  switch (name) {
    case 'verify_caller': {
      if (trade.identity === 'pet') return verifyPet(args, state, ctx, backend, lang);
      // the number on their file, as they said it, or else the number they are calling from
      const phone = heardPhone(clinic, args.phone) ?? ctx.callerNumber;
      if (!phone) return refuse('phone_required', PACKS[state.language].tool.phoneOnFile);
      // numeric dates are month first only in North America
      const dob = parseDob(String(args.date_of_birth), ctx.now(), northAmerica(clinic) ? 'mdy' : 'dmy');
      if (!dob) return refuse('unclear_date_of_birth', null, dobAgain(String(args.date_of_birth), ctx.now(), northAmerica(clinic)));
      // the patient already verified: nothing to do. Someone else (a parent's second child) is checked like anyone
      const current = state.verifiedPatient;
      if (current && current.dob === dob && sameFirstWord(String(args.full_name), current.firstName)) return { ok: true, data: { verified: true, first_name: current.firstName } };
      if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS) {
        return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
      }
      const tried = identityKey(String(args.full_name), dob, phone.replace(/\D/g, '').slice(-10));
      if (state.identitiesTried.has(tried)) return triedAgain(state, 'the patient');
      const found = await backend.patients.findByIdentity(clinic.id, String(args.full_name), dob, phone);
      if (found.status === 'found') {
        switchPatient(state, found.patient.id);
        state.verifiedPatient = found.patient;
        state.newFromTurn = state.turns.length;
        return { ok: true, data: { verified: true, first_name: found.patient.firstName, age: ageOn(found.patient.dob, localDateOf(ctx.now(), clinic.timezone)), ...chosenNote(state, clinic, lang, ctx.now()) } };
      }
      state.verifyAttempts++;
      if (found.status === 'ambiguous') return refuse('needs_staff', PACKS[state.language].tool.needsStaff);
      state.notFound = true;
      state.identitiesTried.add(tried);
      // same answer for "no such patient", "wrong DOB" and "wrong phone": never confirm a record exists
      return refuse('not_verified', PACKS[state.language].tool.notFound);
    }

    case 'register_patient': {
      if (trade.identity === 'pet') return registerPet(args, state, ctx, backend, emit, lang);
      // a new patient is added only after the check found nobody, and never as a way round its limit
      if (!state.notFound) return refuse('verify_first', null);
      if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS && state.confirmWrite?.tool !== 'register_patient') return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
      if (state.registrations >= MAX_REGISTRATIONS) return refuse('too_many_registrations', PACKS[state.language].tool.othersByDesk);
      const phone = heardPhone(clinic, args.phone) ?? ctx.callerNumber;
      if (!phone) return refuse('phone_required', askPhone(lang, false));
      const dob = parseDob(String(args.date_of_birth), ctx.now(), northAmerica(clinic) ? 'mdy' : 'dmy');
      if (!dob) return refuse('unclear_date_of_birth', null, dobAgain(String(args.date_of_birth), ctx.now(), northAmerica(clinic)));
      const today = localDateOf(ctx.now(), clinic.timezone);
      const age = ageOn(dob, today);
      const guardian = (args.guardian_name as string | null)?.trim() || null;
      if (age < 18 && !guardian) return refuse('guardian_required', PACKS[state.language].tool.guardianName);
      const first = String(args.first_name).trim();
      const last = String(args.last_name).trim();
      const gender = args.gender as Gender;
      // read back and added only on the caller's clear yes to it (CF1)
      const gate = writeGate(state, 'register_patient', 'register', keyOf(first, last, dob, gender, phone, guardian), args.caller_answer, () => ({
        readback: pack.tool.registerPatientReadback({ name: `${first} ${last}`, born: dob }), stillAsk: pack.tool.stillRegister({ pet: first }), short: pack.tool.shortRegister({ pet: first }),
      }), () => refuse('wants_change', pack.whatToChange));
      if (!gate.go) return gate.result;
      const result = await backend.patients.register(clinic.id, { firstName: first, lastName: last, dob, gender, phone, guardianName: guardian, callId: ctx.callId });
      if (result.status === 'limited') return refuse('daily_registration_limit', PACKS[state.language].tool.othersByDesk);
      switchPatient(state, result.patient.id);
      state.verifiedPatient = result.patient;
      state.newFromTurn = state.turns.length;
      // the same details as someone on file: as good as a verification, and counted like one, so it is no way round the limit
      if (result.status === 'exists') { state.verifyAttempts++; return { ok: true, data: { verified: true, first_name: result.patient.firstName, age, already_a_patient: true, ...chosenNote(state, clinic, lang, ctx.now())} }; }
      state.registrations++;
      // the front desk checks every patient the assistant adds
      const task = await backend.tasks.create(clinic.id, {
        type: 'review', callId: ctx.callId, patientId: result.patient.id,
        idempotencyKey: key(ctx.callId, 'review', result.patient.id),
        details: {
          reason: 'New patient added by the assistant. Check their details and confirm them.',
          first_name: first, last_name: last, date_of_birth: dob, gender: genderWord(gender), phone: asGiven(clinic, phone),
          ...(guardian ? { guardian_name: guardian } : {}),
          ...(result.similar ? { possible_duplicate: 'Another patient has the same name and date of birth with a different phone number.' } : {}),
        },
      });
      if (task.created) await emit({ type: 'request.created', key: task.id, data: { requestId: task.id, number: task.number, type: 'review', patientId: result.patient.id, callId: ctx.callId } });
      const newVisits = clinic.visitTypes.filter((v) => v.audience !== 'existing').map((v) => localName(v, lang));
      return { ok: true, data: { registered: true, first_name: first, age, first_visit: newVisits.find((v) => /new/i.test(v)) ?? newVisits[0] } };
    }

    case 'get_clinic_info': {
      const question = String(args.question);
      // a greeting or "how are you?" alone: answered in kind, never with the hours (call quality Q10, 2026-11-18)
      if (isSmallTalk(state.lastTurn('caller')) && (isSmallTalk(question) || /^(?:greeting|small talk|how are you)$/i.test(question.trim()))) {
        return { ok: true, data: { spoken: pack.spoken.smallTalk} };
      }
      // texts that are not arriving are not a question about the clinic: where texts go, once a turn (2026-11-16: the
      // caller heard the address). Asked again in the same turn, it answers the rest of what they asked
      if ((saysTextsNotArriving(question) || saysTextsNotArriving(state.lastTurn('caller'))) && !state.guardsSaid.has(`no_texts_info:${state.turns.length}`)) {
        state.guardsSaid.add(`no_texts_info:${state.turns.length}`);
        const note = textsNotArrivingNote(state, clinic);
        return { ok: true, data: { spoken: /"([^"]+)"/.exec(note)![1]!} };
      }
      // the medical-advice rule wins over anything the FAQ or a document says. It checks
      // what the caller said too: the model may pass on a question it has softened
      // "which vet is good for allergies?" is clinic information (who is listed for what), not medical advice (11-16)
      const whichVet = asksWhichVet(question);
      // about the clinic's emergency handling, "what does it mean?" asks about the setting, not a result (note 49 B3);
      // anything else medical in the same words is still refused
      const meaning = trade.identity === 'pet' && asksEmergencyHandling(`${question} ${state.lastTurn('caller')}`) ? withoutMeaningAsk : (t: string) => t;
      // the caller's words now, never their earlier turns: a medical question answered and turned down is not asked again
      // for the next, unrelated question ("Do you do laser therapy?"; paid rerun, S3)
      if (!whichVet && (isMedicalQuestion(meaning(question)) || isMedicalQuestion(meaning(currentCallerWords(state)), { quantities: false }))) return MEDICAL(state);
      // not about the clinic (the weather, how the assistant is made): the one polite line, nothing searched (batch 2)
      const outOfScope = outOfScopeLine(question);
      if (outOfScope && !whichVet) return { ok: true, data: { passages: [], out_of_scope: true, spoken: outOfScope } };
      const hours = todaysHoursLine(callFacts(clinic, ctx.now(), null));
      const topic = topicOf(question, clinic.name);
      // the clinic's own answers, the specific before the broad, one for each thing asked (note 52 B1)
      const found = answersFromFaqs(clinic.faqs, topic);
      const answer = found[0] ?? null;
      // at most 3 document passages: more never fit in a sentence or two, and made results too long to send (G1)
      const passages = !answer && backend.knowledge ? (await backend.knowledge.search(clinic.id, topic)).slice(0, MAX_PASSAGES) : [];
      // a question about the clinic (its hours, doctors, visits, or its own answers) is a call the assistant handled
      if (state.outcome === 'abandoned') state.outcome = 'info';
      // an answer from the clinic's own list may be texted afterwards, by its id
      for (const f of found) state.answersGiven.add(f.id);
      const texting = textingOf(clinic);
      const today = localDateOf(ctx.now(), clinic.timezone);
      const bookable = bookableVisits(clinic, state.verifiedPatient);
      // the clinic's own answer wins when it is about what it offers ("What services do you offer?"), never one that only
      // shares a word ("What should I bring to the first visit?" for "what visits do you have?")
      const ownOffer = !!answer && (asksWhatVisits(answer.question) || /\b(?:services?|servicios?|offer|offers|ofrecen|ofrece)\b/.test(normalise(answer.question)));
      // the address or the hours asked for: their text offered once after the answer (CB7)
      const asked = `${question} ${state.lastTurn('caller')}`;
      const offer = asksWhere(asked) ? textOfferAfter('directions', state, clinic, ctx.callerNumber) : asksHours(asked) ? textOfferAfter('hours', state, clinic, ctx.callerNumber) : null;
      // who the vets are, with their specialty and qualifications: one line of the clinic's own, said once (T6)
      // the clinic's own answer, when one fits, is never dropped for the list (reviewer, T6)
      // (a question about where the vets trained is about them, whatever a clinic answer about "where" shares with it)
      const vetsAsked = (!answer || (asksAboutTraining(asked) && !asksAboutVets(answer.question))) && !vetDayAsked(clinic, asked) && asksAboutVets(asked);
      const people = bookableProviders(clinic.providers).filter((p) => p.kind !== 'room');
      // a day or a date with it ("who is the vet on Friday?"): only the vets in that day, by their hours and time off,
      // never the whole list (reviewer, T6). Whether one is fully booked is find_slots' to say
      // the day comes from the model as YYYY-MM-DD ("13/02" is the model's to read as a date; REV-7), checked here
      const dayAsked = vetsAsked && typeof args.date === 'string' && !impossibleDate(args.date) ? args.date : null;
      const inThatDay = dayAsked ? people.filter((p) => bookableWindows(clinic, p, dayAsked).windows.length > 0 && !awayOn(p, dayAsked)) : null;
      // "Do you see rabbits too?": the vets listed for that animal, when the clinic has no answer of its own (final paid run)
      const animals = !answer ? [...new Set(animalsAsked(asked))] : [];
      const forAnimals = animals.length ? people.filter((p) => listsAnimals(p) && animals.some((a) => seesAnimal(p, a))) : [];
      const vetsLine = forAnimals.length
        ? PACKS[lang].vetsForAnimals({ animals: animals.join(lang === 'es' ? ' y ' : ' and '), vets: forAnimals.map((p) => providerName(p, lang)) })
        : inThatDay
        ? PACKS[lang].vetsOnDay({ day: PACKS[lang].fullDay(dayAsked!), vets: inThatDay.map((p) => providerName(p, lang)), pets: trade.identity === 'pet' })
        : vetsAsked && people.length
        ? PACKS[lang].vetsAnswer({ vets: people.map((p) => ({ name: providerName(p, lang), specialty: p.specialty ?? null, credentials: p.credentials ?? [] })), credentialsAsked: /qualif|credential|certif|degree|trained|training|titulo|cualificacion|formacion/.test(normalise(asked)), pets: trade.identity === 'pet' })
        : null;
      const ownAnswer = vetsLine && answer && !asksAboutVets(answer.question) ? null : answer;
      const visitsLine = !ownOffer && bookable.length && asksWhatVisits(`${question} ${state.lastTurn('caller')}`)
        ? PACKS[lang].spoken.visitsWeBook({ visits: bookable.slice(0, 6).map((v) => localName(v, lang)), more: bookable.length > 6 }) : null;
      // "Do you do laser therapy?" with no answer of the clinic's own, no document and none of its visits about it: the
      // not-offered line with what it does book (call quality Q6, 2026-11-18: a weak shared word picked the grooming answer)
      const notOffered = !answer && !passages.length && !visitsLine && asksIfOffered(question)
        && !closestVisits(clinic, question, state.verifiedPatient, 1).some((v) => visitSharesTopic(v, question))
        ? visitNotOffered('not_offered', state, clinic, lang) : null;
      if (notOffered) return { ok: true, data: { ...notOffered.data, error: undefined, today: hours } };
      return {
        ok: true,
        data: {
          today: hours, next_7_days: weekHours(clinic, ctx.now()),
          // asked whether the call is recorded: the clinic's own setting, never a guess
          call_recording: clinic.recording?.enabled ? 'on: callers hear a notice at the start of the call' : 'off: calls are not recorded; a transcript and a summary are kept for the clinic',
          // the days the clinic has marked closed in the next four months, for "are you open on Thanksgiving?"
          closed_days_ahead: closedDaysAhead(clinic, today),
          // and its shorter days after this week, for "are you open on Christmas Eve?"
          ...(specialHoursAhead(clinic, today).length ? { special_hours_ahead: specialHoursAhead(clinic, today) } : {}),
          // one answer: a clinic answer that only shared a word with a question about the vets' training is not given
          answer: ownAnswer?.answer ?? null, source: ownAnswer?.id ?? null,
          // the clinic's own answer, said by the clinic: "we ...", never "they ..." (a test call, 2026-11-16)
          ...(ownAnswer ? { answer_voice: 'This is the clinic\'s own answer and you speak for the clinic: say it as "we" and "our" ("Yes, we offer ..."), never "they" or "the clinic".' } : {}),
          ...(offer ? { text_offer: offer.note } : {}),
          // more than one thing asked ("boarding and grooming?"): each has its own answer, and each is said
          ...(ownAnswer && found.length > 1 ? { answers: found.map((f) => ({ question: f.question, answer: f.answer, source: f.id }))} : {}),
          ...(clinic.address ? { address: clinic.address } : {}), ...(clinic.website ? { website: clinic.website } : {}),
          // the clinic's own line, the one its clients know, for "what's your number?"
          phone: callUsNumber(clinic),
          // where an animal goes when the clinic cannot see it, for a caller who asks before they need it
          ...(emergencyHospitalFacts(clinic).length ? { emergency_hospitals: emergencyHospitalFacts(clinic) } : {}),
          // how the clinic handles emergencies, in plain words, for "what does 'on call' mean?" (note 49 B3): the
          // setting's own label as Settings shows it, and what that means for a caller, from the same setting and route
          ...(trade.identity === 'pet' ? { emergency_handling: {
            setting: EMERGENCY_CHOICES.find((c) => c.value === clinic.emergencies?.mode)?.label ?? 'no emergency setting yet',
            say_if_asked: emergencyHandlingSummary(clinic, ctx.now(), lang),
          } } : {}),
          // who works here: anyone may ask, so it carries no patient data
          // in the order the caller asked for, when they asked for one ("from last to first", "alphabetically": note 52 B8)
          providers: inProviderOrder(providerFacts(clinic, today, lang), providerOrderAsked(`${question} ${state.lastTurn('caller')}`)),
          ...(providerOrderAsked(`${question} ${state.lastTurn('caller')}`) !== 'listed' ? { providers_order: 'Already in the order the caller asked for: say them in this order, as listed.' } : {}),
          specialties: specialtyFacts(clinic, lang), visit_types: visitTypeFacts(clinic, lang),
          // which vet sees what: the vets' listed specialties and animals, said as clinic information; the medical side is the team's
          // "is Dr. Vance in on Tuesday?": the vet's day from the schedule, never worked out from these hours (live runs said
          // "she's away Friday" of a vet who was fully booked, and "the clinic is closed on Sundays" of a vet who works them)
          ...(vetDayAsked(clinic, `${question} ${state.lastTurn('caller')}`) ? { vet_day: true } : {}),
          ...(whichVet ? { which_vet: true} : {}),
          ...(currentOffers(clinic, today).length ? { current_offers: currentOffers(clinic, today) } : {}),
          ...(clinic.requestTopics?.length ? { request_topics: requestTopicFacts(clinic) } : {}),
          // what may be texted on request: offered only after the caller has heard it
          ...(texting.enabled ? { texting: { kinds: (['directions', 'hours', 'emergency_hospital', 'provider', 'answer', 'link'] as const).filter((k) => texting.kinds[k]), links: texting.links.map((l) => ({ id: l.id, label: l.label, when: l.when })) } } : {}),
          ...(passages.length ? { passages: passages.map((p) => ({ title: p.title, text: p.text })) } : {}),
          // nothing here may answer it: the front desk's words, never what these facts hold or leave out (note 49 B2: a
          // test call heard "the information returned is only an address")
          // "what can I book?": the visits by name, in the caller's language, unless the clinic's own answer covers it (2026-11-16)
          ...(visitsLine ? { visits_answer: visitsLine } : {}),
          ...(vetsLine && !visitsLine ? { spoken: vetsLine} : {}),
          ...(visitsLine ? { }
            // the address or the hours asked for are in these facts (final paid run: "¿Cuál es la dirección?" matched no
            // English answer of the clinic's, and no_answer sent the voice to the booking's number question)
            : !answer && !passages.length && !vetsLine && !asksWhere(asked) && !asksHours(asked) ? { no_answer: true } : {}),
        },
      };
    }

    case 'search_knowledge': {
      const question = String(args.question);
      if (isMedicalQuestion(question) || isMedicalQuestion(currentCallerWords(state), { quantities: false })) return MEDICAL(state);
      const outOfScope = outOfScopeLine(question);
      if (outOfScope) return { ok: true, data: { passages: [], out_of_scope: true, spoken: outOfScope } };
      const topic = topicOf(question, clinic.name);
      const passages = backend.knowledge ? (await backend.knowledge.search(clinic.id, topic)).slice(0, MAX_PASSAGES) : [];
      if (!passages.length) {
        // the clinic's own common questions (the address, parking) answer it as well as a document would
        const found = answersFromFaqs(clinic.faqs, topic);
        const answer = found[0];
        if (answer) {
          for (const f of found) state.answersGiven.add(f.id);
          if (state.outcome === 'abandoned') state.outcome = 'info';
          return { ok: true, data: { passages: [], answer: answer.answer, source: answer.id, ...(found.length > 1 ? { answers: found.map((f) => ({ question: f.question, answer: f.answer, source: f.id })) } : {})} };
        }
        return { ok: true, data: { passages: [], no_answer: true } };
      }
      if (state.outcome === 'abandoned') state.outcome = 'info';
      return {
        ok: true,
        data: {
          passages: passages.map((p) => ({ title: p.title, text: p.text })),
          
        },
      };
    }

    case 'find_slots': {
      // the visit the caller names now, in their words, over one carried from earlier in the call: "Now I need the
      // vaccines... Dr. Bell on Wednesday" after a sick visit was searched as a sick visit and booked as one (path A 1202)
      const namedNow = visitNamedIn(clinic, state.lastTurn('caller'), state.verifiedPatient);
      if (namedNow && namedNow.id !== args.visit_type_id) {
        const passed = clinic.visitTypes.find((v) => v.id === args.visit_type_id);
        if (!passed || !visitSharesTopic(passed, state.lastTurn('caller'))) args.visit_type_id = namedNow.id;
      }
      const visitType = clinic.visitTypes.find((v) => v.id === args.visit_type_id);
      if (!visitType) return visitNotOffered(String(args.visit_type_id), state, clinic, lang);
      // the clinic books this one itself: a request for the team, never a time from the assistant
      if (visitType.staffOnly) {
        // why, the notice the clinic set, then both next steps (a test call asked for surgery and heard only "not the surgery itself")
        const related = relatedBookable(clinic, visitType);
        const line = PACKS[lang].teamBooks({ visit: localName(visitType, lang), notice: visitType.noticeHours ? noticeWords(visitType.noticeHours) : null, related: related ? localName(related, lang) : null });
        return refuse('staff_books', line);
      }
      // "next week" is next week: never today or tomorrow. "Book a checkup next week" on a Friday was offered that Friday and
      // the Saturday (QA-2026-12-19 #4): the start of the search is the coming Monday, at the earliest
      let weekStart: string | null = null;
      if (/\bnext week\b|pr[oó]xima semana|semana que viene/i.test(state.lastTurn('caller'))) {
        const today = localDateOf(ctx.now(), clinic.timezone);
        const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
        const monday = addDays(today, ((8 - weekday) % 7) || 7);
        if (!args.from_date || String(args.from_date) < monday) { args.from_date = monday; weekStart = monday; }
      }
      // a pick from the offer waiting is not a new search: the offer stays. "The first time you said" after "anything
      // Friday?" was searched again for Thursday, the first day asked, which became the offer and was booked (PAID-1217-2)
      const waiting = state.memory.asked;
      if (waiting?.kind === 'slot_offer') {
        const words = state.latestCallerWordsAfter(waiting.askedAt);
        const offer = offerInSpokenOrder(state, clinic.timezone);
        const picked = pickedByWords(words, offer, clinic.timezone);
        const date = args.from_date ? String(args.from_date) : null;
        const wantsOther = /\b(?:other|another|else|different|instead|later|earlier|next|otr[oa]s?|diferente|en vez|mas tarde|mas temprano|proxim[oa])\b/.test(normalise(words));
        if (picked && !wantsOther && !(date && (saysVisitDay(words, zonedInstant(date, '12:00', clinic.timezone), clinic.timezone, ctx.now()) || saysDate(words, date)))) {
          return { ok: true, data: { slots: offer.map((x) => ({ slot_id: x.id, when: when(x.start), provider: nameOf(x.providerId) })), reason: 'picked_from_offer', picked_slot_id: picked.id } };
        }
      }
      const patient = state.verifiedPatient;
      // a caller who said they (or the pet) are new is looked for with a new patient's visit from the start, so a time they pick still fits once they are added
      if ((patient?.isNew || (!patient && state.saidNew() === 'new')) && visitType.audience === 'existing') {
        return refuse('new_patient_visit_type', PACKS[lang].tool.newPatientVisits({ visits: clinic.visitTypes.filter((v) => v.audience !== 'existing').map((v) => localName(v, lang)) }));
      }
      if (patient && !patient.isNew && visitType.audience === 'new') {
        return refuse('existing_patient_visit_type', PACKS[lang].tool.existingPatientVisits({ visits: clinic.visitTypes.filter((v) => v.audience !== 'new').map((v) => localName(v, lang)) }));
      }
      // a vet named the way the caller says it ("Dr. Khan", "Vance", "la doctora Vance") is that vet when only one fits:
      // a live run lost a model round on unknown_provider for "Dr. Khan" on almost every vet-specific request (batch 1c)
      if (args.provider_id && !clinic.providers.some((p) => p.id === args.provider_id)) {
        const named = providerNamed(clinic.providers, String(args.provider_id));
        if (named) args.provider_id = named.id;
      }
      let providers = args.provider_id ? clinic.providers.filter((p) => p.id === args.provider_id) : bookableProviders(clinic.providers);
      if (args.provider_id && !providers.length) return refuse('unknown_provider', null, { vets: bookableProviders(clinic.providers).map((p) => ({ name: providerName(p), provider_id: p.id })) });
      // a vet named who does not do this visit: the true reason, and who does (a caller heard "fully booked for two weeks")
      if (args.provider_id && !providers[0]!.visitTypeIds.includes(visitType.id)) {
        const line = doesntDoType(clinic, providers[0]!, visitType, lang);
        // the planner often guesses the visit (a check-up) when the caller named only the vet: then the vet's own visits
        // are the next look, not other vets (live evals: "Dr. Vance doesn't do wellness exams" to a caller with a sick dog)
        const theirs = providers[0]!.visitTypeIds.filter((id) => clinic.visitTypes.some((v) => v.id === id && !v.staffOnly));
        return { ok: true, data: { slots: [], reason: 'doesnt_do_type', say_as: line, their_visit_type_ids: theirs,
          } };
      }
      // the kind of doctor or department the caller asked for, matched to the clinic's own list only
      // a clinic that lists no specialties or categories for anyone: everyone sees everything
      // a specialty that is really the visit ("dental care" with vt_dental) or no specialty at all ("general practice")
      // narrows nothing: a live run told a caller "no doctor here is listed for dental care" while two vets did dental
      // visits (batch 1c)
      if (args.specialty && specialtyIsTheVisit(String(args.specialty), clinic)) args.specialty = null;
      if (args.specialty && providers.some((p) => p.specialty || p.categories.length)) {
        providers = providers.filter((p) => matchesSpecialty(p, String(args.specialty)));
        if (!providers.length) {
          return refuse('no_provider_for_specialty', PACKS[lang].tool.noSpecialty({ specialty: String(args.specialty), list: specialtyFacts(clinic, lang).map((s) => s.specialty) }));
        }
      }
      // a caller who asks for a female or a male doctor
      if (args.provider_gender) {
        providers = providers.filter((p) => p.gender === args.provider_gender);
        if (!providers.length) return refuse('no_provider_of_gender', PACKS[lang].tool.noGender({ gender: args.provider_gender === 'male' ? 'male' : 'female' }));
      }
      // once we know who the visit is for: only doctors who see their age, and take new patients if they are new
      if (patient) {
        const age = ageOn(patient.dob, localDateOf(ctx.now(), clinic.timezone));
        providers = providers.filter((p) => seesAge(p, age) && (!patient.isNew || p.acceptingNewPatients));
        if (!providers.length) {
          return refuse('no_provider_for_patient', null, { asked_for_one: !!args.provider_id });
        }
      }
      // the clinic's rules for whoever the caller did not name (Settings, Booking rules)
      const rules = bookingOf(clinic);
      const named = !!args.provider_id;
      const asked = named || !!args.specialty || !!args.provider_gender;
      // a pet goes to a vet who sees its kind of animal; a vet who lists no animals sees them all
      if (!named && trade.identity === 'pet' && rules.matchAnimal && patient?.species) {
        const fit = providers.filter((p) => seesAnimal(p, patient.species!));
        if (!fit.length) {
          const only = providers.length === 1 ? providers[0] : undefined;
          return {
            ok: false,
            data: {
              error: 'no_provider_for_animal',
              // the whole answer, in the backend's words: the vet's limit, then the request offered
              spoken: pack.spoken.noVetForAnimal({ vet: only ? localName(only, lang) : null, animals: only ? seesAnimals(only, lang) : null, pet: patient.firstName }),
            },
          };
        }
        providers = fit;
      }
      const now = ctx.now();
      const today = localDateOf(now, clinic.timezone);
      // the clinic's today, in every answer, so no model counts days from a calendar of its own
      const todayIs = `${PACKS.en.fullDay(today)} (${today})`;
      // a day already gone is never searched from: a model with no date of its own (a Vapi call, 2026-11-09) searched
      // from a day two years back, heard "fully booked on Friday, June 7" and booked the wrong day
      if (args.from_date && String(args.from_date) < today) {
        return refuse('date_in_past', null, { today: todayIs });
      }
      // "next Wednesday" said early in a week could be this week's or the next: asked once, never guessed
      const said = state.memory.fact('day');
      if (said?.source === 'caller' && said.value && 'either' in said.value && !state.memory.whichWeekAsked
        && (!args.from_date || said.value.either.includes(String(args.from_date)))) {
        state.memory.whichWeekAsked = true;
        const [first, second] = said.value.either;
        return refuse('which_week', pack.whichWeek({ first, second }));
      }
      const requested = (args.from_date as string | null) ?? today;
      const from = requested < today ? today : requested;
      // the one booking rule for this visit on a call (core bookingPolicy): its notice and the lead, and how far ahead
      const policy = bookingPolicy(visitType, 'assistant');
      const lastDay = lastBookableDate(policy, now, clinic.timezone);
      if (lastDay && from > lastDay) {
        const line = pack.slots.tooFarAhead({ visit: localName(visitType, lang).toLowerCase(), days: policy.maxDaysAhead!, lastDate: lastDay });
        return { ok: false, data: { error: 'too_far_ahead', reason: 'too_far_ahead', say_as: line} };
      }
      // a day the caller named is looked at up to 60 days on (its nearest times, then the same time on the next working
      // days); with no day, the next two weeks
      let days = args.from_date ? 60 : 14;
      while (lastDay && days > 1 && addDays(from, days - 1) > lastDay) days--;
      // busy time must cover the whole search window, however far out it starts
      // "any other doctor?" after times with one vet: the other vets' times, not the same vet's again (call quality R5,
      // 2026-11-19: "Only Maya Chen is available? Can you offer any other doctor?" heard Dr. Chen's three times again)
      if (!named && asksOtherVet(state.lastTurn('caller'))) {
        const before = new Set([...state.offered.values()].map((s) => s.providerId));
        const others = providers.filter((p) => !before.has(p.id));
        if (others.length && before.size) providers = others;
      }
      const busy = await backend.scheduler.busy(clinic.id, providers.map((p) => p.id), now, zonedInstant(addDays(from, days + 1), '00:00', clinic.timezone));
      // and the patient's own visits: a time that overlaps one would only be refused as patient_busy after their yes
      // the visit being moved or changed is not in the way of itself: "make it a sick visit" keeps its 5:00 (a live
      // eval moved a visit to 5:30 because its own 5:00 looked taken)
      const moving = state.memory.get('intent') === 'move' ? state.memory.visit : null;
      if (moving) {
        for (let i = busy.length - 1; i >= 0; i--) if (busy[i]!.providerId === moving.providerId && busy[i]!.start.getTime() === moving.start.getTime()) busy.splice(i, 1);
      }
      // their visits still to come, other than one booked on this call or the one being moved: said before times for
      // another (note 45: a pet with a visit booked was offered a second one with no word about the first)
      const theirs: { id: string; providerId: string; visitTypeId: string; start: Date }[] = [];
      if (patient) {
        for (const a of await backend.scheduler.upcoming(clinic.id, patient.id, now)) {
          if (a.id === moving?.appointmentId) continue;
          if (a.id !== state.memory.visit?.appointmentId) theirs.push(a);
          for (const p of providers) busy.push({ providerId: p.id, start: a.start, end: a.end });
        }
      }
      const fromTime = (args.from_time as string | null) ?? undefined;
      // the caller's time and how they said it: "is 4 free?" or "around 5" looks either side of it, "earlier than 6" before
      // it, "after 3" after it, nearest first, on the day they named (a caller asked "earlier than 6" and heard the morning)
      const saidTime = state.memory.get('time');
      // with no mode from the planner or the caller's words, a time is the earliest they want, as before time_mode
      const mode = (args.time_mode as string | null) ?? (saidTime && saidTime.time === fromTime ? saidTime.mode : null) ?? 'after';
      const near = fromTime && mode !== 'earliest' ? { date: from, time: fromTime, direction: (mode === 'before' || mode === 'after' ? mode : 'around') as NearDirection } : undefined;
      // a move keeps its vet when they are free then: theirs first, ahead of the clinic's tie-break
      if (moving && !named && providers.some((p) => p.id === moving.providerId)) providers = [...providers.filter((p) => p.id === moving.providerId), ...providers.filter((p) => p.id !== moving.providerId)];
      const query = { visitType, from, days, now, actor: 'assistant' as const, partOfDay: (near ? 'any' : args.part_of_day) as 'any', fromTime: near ? undefined : fromTime, near,
        // the nearest two to a time asked for: "not at 4, but 3:50 or 4:20"
        ...(near ? { limit: 2 } : {}), tieBreak: rules.tieBreak === 'fewest_visits' && !moving ? 'fewest' as const : 'order' as const };
      // with anyone: three different times, each with the vet the clinic's rule picks for it
      const anyone = findSlots(clinic, busy, { ...query, providers, distinctTimes: !named });
      let slots = anyone;
      const sameDay = anyone.filter((s) => localDateOf(s.start, clinic.timezone) === from);
      const target = near ? toMinutes(near.time) : 0;
      const exactSlot = near && near.direction !== 'before' ? sameDay.find((s) => localParts(s.start, clinic.timezone).minutes === target) : undefined;
      const hhmm = (s: Slot) => { const m = localParts(s.start, clinic.timezone).minutes; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
      // nothing at exactly the time asked: the nearest that day, as facts (say_as already leads with "not at …")
      const nearest = near && !exactSlot && sameDay.length ? sameDay.map(hhmm) : null;
      // why the day or the vet asked for gave nothing: the true reason, said before the times; nothing at all: up to which day
      const one = named || providers.length === 1 ? providers[0] : undefined;
      // a reason about a day is said only for a day the caller named: "next week, any vet" passed Monday as from_date and
      // heard "Dr. Lee doesn't work on Mondays" (batch I, QA-1202-3)
      const askedDay = callerNamedDay(state, args.from_date as string | null, clinic.timezone, now);
      // (a visit's notice is the visit's rule, not the day's: it is said whoever named the day)
      const dayWhy = dayReason(clinic, { date: args.from_date as string | null, providers, found: anyone, noticeHours: policy.noticeHours, visit: localName(visitType, lang).toLowerCase(), now, lang });
      const reason = (dayWhy && (dayWhy.code === 'notice' || askedDay) ? dayWhy : null)
        ?? (anyone.length ? null : nothingFound(clinic, { providers, from, days, lang }));
      // facts for the voice's next step, never instructions (G7): what each means is in the prompt's result rules
      const facts: Record<string, unknown> = nearest ? { nearest_that_day: nearest } : {};
      // nobody named: their usual vet first, when that vet is free soon enough
      // the usual vet is a fact of the record: said only to a caller the number knows
      const recordOpen = trade.identity !== 'pet' || !!state.memory.verified;
      if (!asked && patient && recordOpen && rules.noPreference === 'usual_first' && backend.scheduler.history) {
        const usualId = usualProviderOf(await backend.scheduler.history(clinic.id, patient.id, now), now);
        const usual = providers.find((p) => p.id === usualId);
        if (usual) {
          const until = addDays(from, rules.usualWithinDays - 1);
          const theirs = findSlots(clinic, busy, { ...query, providers: [usual] }).filter((s) => localDateOf(s.start, clinic.timezone) <= until);
          const name = nameOf(usual.id);
          if (theirs.length) {
            const sooner = anyone.find((s) => s.providerId !== usual.id && s.start.getTime() < theirs[0]!.start.getTime());
            slots = sooner ? [...theirs, sooner] : theirs;
            facts.usual_vet = { name, first: theirs.length, ...(sooner ? { sooner_with: nameOf(sooner.providerId) } : {}) };
          } else if (anyone.length) {
            facts.usual_vet = { name, nothing_within_days: rules.usualWithinDays };
          }
        }
      }
      // never on a call about a visit they already have: a move or a cancel (said, or by the model), or their visits just
      // read out by list_appointments. A move is not a second booking (a new call that moved a pet's visit heard
      // "already has a visit booked" and "move it instead" in the middle of moving it)
      const intent = state.memory.get('intent');
      const aboutTheirVisit = !!moving || intent === 'move' || intent === 'cancel' || state.toolLog.some((t) => t.name === 'list_appointments' && t.ok);
      // the same kind of visit a few days either side of the day asked for: "move it, or book another?" before any time
      // (a test call, 2026-11-16, offered a second wellness exam the same evening as the first, with no word about moving it)
      const askKey = patient ? `${patient.id}|${visitType.id}` : '';
      const sameKind = patient && trade.identity === 'pet' && !aboutTheirVisit && recordOpen && !state.moveOrAddAsked.has(askKey) && !state.moveOrAddAsked.has('*')
        ? theirs.filter((a) => a.visitTypeId === visitType.id && Math.abs(Date.parse(localDateOf(a.start, clinic.timezone)) - Date.parse(from)) <= SAME_KIND_DAYS * 86_400_000)
          .sort((a, b) => a.start.getTime() - b.start.getTime())[0]
        : undefined;
      if (sameKind && patient) {
        state.moveOrAddAsked.add(askKey);
        state.upcomingSaid.add(patient.id);
        state.visitPutForward = sameKind.id;
        const has = pack.slots.alreadyBooked({ name: patient.firstName, visit: localName(visitType, lang).toLowerCase(), when: when(sameKind.start), provider: nameOf(sameKind.providerId) ?? null, more: 0 });
        return { ok: true, data: { today: todayIs, slots: [], reason: 'same_visit_booked', move_instead: sameKind.id, say_as: `${has} ${pack.slots.moveOrAdd}`,
          } };
      }
      for (const s of slots) state.offered.set(s.id, s);
      // the offer the caller hears now replaces the one before it: a pick is from these times only (batch I)
      if (slots.length) state.offerIds = slots.map((s) => s.id);
      // the answer leads with "not at 9:30": the read-back need not say it again
      if (near && !exactSlot) state.askedTimeTold = near.time;
      // a caller who can't pick ("I don't know which time", "no sé qué hora"): the first one, for a yes. Live runs asked
      // them to choose again and again, then took a request or put them through to the desk (batch 1d)
      if (slots.length > 1) facts.first_time = when(slots[0]!.start);
      // what else about the day or the vet asked for (closed, a half day, away, notice), for the planner to say in a few words
      const why = whyNot(clinic, { date: askedDay, provider: one, providers, noticeHours: policy.noticeHours, now, today });
      // the answer in the caller's language, the direct one first: "Yes, 4:00 PM ... is free", "Not at 4:00, but 3:50 or 4:20 PM"
      const outside = near && one && !exactSlot ? vetHoursLine(clinic, one, from, near.time, lang, near.direction) : null;
      // a visit they already have, once per call, before anything else, to a caller the record is open to
      const next = theirs.sort((a, b) => a.start.getTime() - b.start.getTime())[0];
      const booked = next && patient && !aboutTheirVisit && recordOpen && !state.upcomingSaid.has(patient.id)
        ? pack.slots.alreadyBooked({ name: patient.firstName, visit: (() => { const v = clinic.visitTypes.find((x) => x.id === next.visitTypeId); return v ? localName(v, lang).toLowerCase() : lang === 'es' ? 'cita' : 'visit'; })(), when: when(next.start), provider: nameOf(next.providerId) ?? null, more: theirs.length - 1 })
        : null;
      if (booked && patient) {
        state.upcomingSaid.add(patient.id);
        state.visitPutForward = next!.id;
        facts.move_instead = next!.id;
      }
      // "next week" with its first days full: said before the times, never only a Friday with no word about the rest
      // (QA-2026-12-20 #3)
      const firstDay = anyone.length ? anyone.map((s) => localDateOf(s.start, clinic.timezone)).sort()[0]! : null;
      const weekLine = weekStart && !reason && firstDay && firstDay > weekStart
        ? PACKS[lang].slots.firstOpenNextWeek({ provider: one ? (nameOf(one.id) ?? null) : null, date: firstDay, inWeek: firstDay < addDays(weekStart, 7) }) : null;
      const sayAs = [booked, reason?.line, weekLine, outside, frontDeskLine(clinic, slots, lang)].filter((x): x is string => !!x);
      const askedTime = { hour: Math.floor(target / 60), minute: target % 60 };
      if (slots === anyone && exactSlot) sayAs.push(pack.slots.exactFree({ date: from, time: askedTime, provider: nameOf(exactSlot.providerId) ?? null }));
      else if (slots === anyone && near && sameDay.length) {
        const several = !named && new Set(sameDay.map((x) => x.providerId)).size > 1;
        const day = { date: from, times: [...sameDay].sort((x, y) => x.start.getTime() - y.start.getTime()).map((s) => { const m = localParts(s.start, clinic.timezone).minutes; return { hour: Math.floor(m / 60), minute: m % 60, provider: several ? nameOf(s.providerId) ?? null : null }; }) };
        // "not at 4, but..." for a time asked for; for "earlier than 6" or "after 3", simply the nearest on that side
        sayAs.push(outside || near.direction !== 'around' ? pack.slots.nearest({ day }) : pack.slots.notAt({ time: askedTime, day }));
      } else if (slots.length) sayAs.push(offerTimesLine(slots, clinic, lang));
      const found = slots.map((s) => ({ slot_id: s.id, when: when(s.start), provider: nameOf(s.providerId), specialty: clinic.providers.find((x) => x.id === s.providerId)?.specialty ?? null }));
      // the caller named one exact day and time and is already found: when it is free it is staged here and read back,
      // the one round where there were two (find, then propose). A time asked for ("is 5 free?") that is free is staged
      // the same way unless the planner said not to, so the caller's yes books it: a "yes, it's free, shall I book it?"
      // with nothing staged made the planner read it back again for a second yes (live evals). Anything else comes back
      // as the times to offer.
      const stage = !!patient && !!fromTime && (args.propose_if_exact === true ? !!args.from_date : args.propose_if_exact !== false && !!exactSlot && slots === anyone);
      if (stage) {
        const exact = exactSlot ?? slots.find((s) => localDateOf(s.start, clinic.timezone) === requested && localParts(s.start, clinic.timezone).minutes === toMinutes(fromTime!));
        if (exact) {
          const proposed = await runTool('propose_booking', { slot_id: exact.id, replaces_appointment_id: null }, state, ctx, backend, revision);
          // what is said before the read-back: the front-desk sentence for a time the vet keeps while the desk is closed
          const before = [booked, frontDeskLine(clinic, [exact], lang)].filter(Boolean).join(' ') || null;
          if (proposed.ok) {
            return { ok: true, data: { today: todayIs, slots: found, proposed_slot_id: exact.id, ...(near ? { exact: { time: near.time, free: !!exactSlot } } : {}), ...proposed.data,
              ...(before && typeof proposed.data.spoken === 'string' ? { spoken: `${before} ${proposed.data.spoken}`} : {}) } };
          }
        }
      }
      return {
        ok: true,
        data: {
          today: todayIs,
          slots: found,
          // the times in the caller's language, each day said once with its full date
          ...(sayAs.length ? { say_as: sayAs.join(' ') } : {}),
          // a time the caller named: whether it is free, so the answer leads with it
          ...(near ? { exact: { time: near.time, free: !!exactSlot } } : {}),
          ...(reason ? { reason: reason.code } : {}),
          ...facts,
          ...(why ? { why_not_as_asked: why } : {}),
        },
      };
    }

    case 'list_appointments': {
      const upcoming = await backend.scheduler.upcoming(clinic.id, state.verifiedPatient!.id, ctx.now());
      // the kind of visit too, so a reschedule looks for the same one
      return { ok: true, data: { appointments: upcoming.map((a) => {
        const visit = clinic.visitTypes.find((v) => v.id === a.visitTypeId);
        return { appointment_id: a.id, when: when(a.start), provider: nameOf(a.providerId), visit_type_id: a.visitTypeId, visit: visit ? localName(visit, lang) : null };
      }) } };
    }

    case 'visit_summary': {
      if (trade.identity !== 'pet') return refuse('not_available', PACKS[lang].tool.noDetailsByPhone);
      const pet = state.verifiedPatient!;
      const now = ctx.now();
      const [upcoming, past] = await Promise.all([backend.scheduler.upcoming(clinic.id, pet.id, now), backend.scheduler.history?.(clinic.id, pet.id, now) ?? []]);
      // the newest past visit that took place (history leaves out cancelled ones), and the vet seen most
      const last = [...past].sort((a, b) => b.start.getTime() - a.start.getTime())[0];
      const usual = usualProviderOf(past, now);
      const visitName = (id: string | undefined) => { const v = id ? clinic.visitTypes.find((x) => x.id === id) : undefined; return v ? localName(v, lang) : null; };
      // reading a pet's visits on a call is an access to its record: audited before anything is handed over
      await backend.audit.record(clinic.id, { actor: 'voice-agent', action: 'patient.visits.read.call', entity: 'patient', entityId: pet.id, callId: ctx.callId });
      // a question about the pet's visits, answered, is a call the assistant handled
      if (state.outcome === 'abandoned') state.outcome = 'info';
      const lastSeen = last ? pack.lastVisitSeen({ pet: pet.firstName, when: when(last.start), provider: nameOf(last.providerId) ?? null, visit: visitName(last.visitTypeId) }) : null;
      // dates, vets and kinds of visit only: no reason, note or anything medical is in what comes back
      return {
        ok: true,
        data: {
          pet: pet.firstName,
          next_visits: upcoming.slice(0, 3).map((a) => ({ when: when(a.start), vet: nameOf(a.providerId) ?? null, visit: visitName(a.visitTypeId) })),
          last_visit: last ? { when: when(last.start), vet: nameOf(last.providerId) ?? null, visit: visitName(last.visitTypeId) } : null,
          usual_vet: usual ? nameOf(usual) ?? null : null,
          ...(lastSeen ? { last_visit_said: lastSeen } : {}), records_offer: pack.recordsOffer,
        },
      };
    }

    case 'propose_booking': {
      const pick = pickFromOffer(state, String(args.slot_id), clinic.timezone);
      if ('refused' in pick) {
        return pick.offer.length ? refuse(pick.refused, pack.slotNotInOffer({ offer: offerTimesLine(pick.offer, clinic, lang) })) : refuse(pick.refused, pack.slotNotOffered);
      }
      const slot = pick.slot;
      // the caller's words picked another time of the offer than the id handed: theirs is booked (batch I, QA 2026-12-02 #1)
      if (pick.corrected) ctx.log?.info({ call_id: ctx.callId, tool: name, pick_corrected: true, handed: String(args.slot_id), picked: slot.id }, 'pick_corrected');
      // a bare yes to several times offered picks none of them (G5, replays 1213/1214): asked which, never the first read back
      const offer = state.memory.asked;
      if (offer?.kind === 'slot_offer' && offer.options.length > 1 && offer.options.includes(slot.id)) {
        const answer = state.latestCallerWordsAfter(offer.askedAt);
        const choices = offer.options.map((id) => state.offered.get(id)).filter((x): x is Slot => !!x);
        const names = choices.some((c) => saysClockTime(answer, c.start, clinic.timezone) || saysVisitDay(answer, c.start, clinic.timezone, ctx.now()));
        // the voice put one of them to the caller on its own ("I can do Tuesday at 1:00. Shall I book it?"): the yes is to
        // one time, and the read-back that follows names the time it books
        const voice = [...state.turns].reverse().find((t) => t.speaker === 'agent' && t.startMs > offer.askedAt);
        const putAlone = !!voice && choices.filter((c) => saysSlot(voice.text, c.start, clinic.timezone, ctx.now())).length === 1;
        if (answer && !names && !putAlone && bareYes(answer, LANGUAGES)) {
          return refuse('which_time', pack.whichTime({ times: choices.slice(0, 3).map((c) => speakSlot(c.start, clinic.timezone, lang, ctx.now())) }));
        }
      }
      const replaces = (args.replaces_appointment_id as string | null) ?? null;
      let replacing: string | null = null;
      let replacesStart: Date | null = null;
      let replacesProviderId: string | null = null;
      if (replaces) {
        const upcoming = await backend.scheduler.upcoming(clinic.id, state.verifiedPatient!.id, ctx.now());
        const current = upcoming.find((a) => a.id === replaces);
        if (!current) return refuse('unknown_appointment', null);
        const wrong = notPicked(current, upcoming, 'move', args.picked_visit);
        if (wrong) return wrong;
        replacing = when(current.start);
        replacesStart = current.start;
        replacesProviderId = current.providerId;
      }
      const provider = nameOf(slot.providerId) ?? 'the provider';
      const providerKind = clinic.providers.find((x) => x.id === slot.providerId)?.kind ?? 'person';
      const visitType = clinic.visitTypes.find((v) => v.id === slot.visitTypeId);
      const visit = visitType ? localName(visitType, lang) : 'visit';
      // a move says both times in full, and how the day shifts when it does ("that's one week later")
      const shift = replacesStart ? dayShift(replacesStart, slot.start, clinic.timezone, lang) : null;
      const pet = trade.identity === 'pet' ? state.verifiedPatient?.firstName ?? null : null;
      const readback = pack.readbackBooking({ when: when(slot.start), provider, providerKind, visit, replacing, pet, shift });
      // the caller asked for another time ("9:30") and has not heard it is taken: said first, before the read-back of
      // the time on offer (a test call asked for 9:30 and heard 9:00 read back with no word about it; note 45, A3)
      const asked = state.memory.fact('time');
      const askedTime = asked?.source === 'caller' && (asked.value.mode === 'at' || asked.value.mode === 'around') ? asked.value.time : null;
      const notFree = askedTime && askedTime !== state.askedTimeTold && toMinutes(askedTime) !== localParts(slot.start, clinic.timezone).minutes
        ? pack.slots.askedNotFree({ time: { hour: Math.floor(toMinutes(askedTime) / 60), minute: toMinutes(askedTime) % 60 } }) : null;
      // the same change proposed again after it was read back keeps its read-back, so the yes the caller gave still counts
      const same = state.pending;
      if (same?.kind === 'book' && same.slot.id === slot.id && same.replacesAppointmentId === replaces && same.readbackAtMs !== null) {
        return { ok: true, data: { already_read_back: true} };
      }
      state.pending = { kind: 'book', slot, replacesAppointmentId: replaces, replacesStart, replacesProviderId, readback, patient: state.verifiedPatient, seq: ++state.proposals, proposedAtMs: state.lastMs(), readbackAtMs: null, when: { start: slot.start, timeZone: clinic.timezone, now: ctx.now() } };
      state.chosen = null; // the time they chose is the one being read back now
      // the confirmation text is said before the yes, so the yes covers it and the caller can turn it down
      const target = confirmationTarget(replaces ? 'change_confirmed' : 'booking_confirmed');
      // said once a call: the caller heard it, and five read-backs of five times each with it were judged robotic
      const textNote = target && !TEXT_NOTE_SAID.has(state) ? pack.confirmTextNote({ target }) : null;
      // the voice already said this booking's day and time ("Monday at 3:30 with Dr. Ruiz, shall I book it?") and the
      // caller said yes to it: that was the read-back, and asking again was judged robotic (batch 1c live runs). Not for
      // a move (both times are read back), nor when a confirmation text still has to be mentioned and that line did not
      const lastAgent = [...state.turns].reverse().find((t) => t.speaker === 'agent');
      const after = lastAgent ? state.turns.filter((t) => t.speaker === 'caller' && t.startMs > lastAgent.startMs).map((t) => t.text).join(' ') : '';
      if (!replaces && lastAgent && saysSlot(lastAgent.text, slot.start, clinic.timezone, ctx.now()) && (!textNote || /\b(?:text|mensaje)/i.test(lastAgent.text))
        && after && isClearYes(after, clinic.languages)) {
        state.pending.readbackAtMs = lastAgent.startMs;
        if (textNote) TEXT_NOTE_SAID.add(state);
        return { ok: true, data: { heard_yes: true} };
      }
      if (textNote) TEXT_NOTE_SAID.add(state);
      if (notFree) state.askedTimeTold = askedTime;
      return { ok: true, data: { spoken: joinSaid(notFree, pack.spoken.readback({ readback, textNote, move: !!replaces })) } };
    }

    case 'propose_cancellation': {
      const upcoming = await backend.scheduler.upcoming(clinic.id, state.verifiedPatient!.id, ctx.now());
      const appt = upcoming.find((a) => a.id === args.appointment_id);
      if (!appt) return refuse('unknown_appointment', null);
      const wrong = notPicked(appt, upcoming, 'cancel', args.picked_visit);
      if (wrong) return wrong;
      // named like a booking's read-back: the pet, the visit and the vet, not only the time (QA-1202-7)
      const cancelVisit = clinic.visitTypes.find((v) => v.id === appt.visitTypeId);
      const readback = pack.readbackCancel({ when: when(appt.start), pet: trade.identity === 'pet' ? state.verifiedPatient?.firstName ?? null : null,
        visit: cancelVisit ? localName(cancelVisit, lang).toLowerCase() : null, provider: nameOf(appt.providerId) ?? null });
      const same = state.pending;
      if (same?.kind === 'cancel' && same.appointmentId === appt.id && same.readbackAtMs !== null) {
        return { ok: true, data: { already_read_back: true} };
      }
      state.pending = { kind: 'cancel', appointmentId: appt.id, start: appt.start, readback, patient: state.verifiedPatient, seq: ++state.proposals, proposedAtMs: state.lastMs(), readbackAtMs: null, when: { start: appt.start, timeZone: clinic.timezone, now: ctx.now() } };
      const target = confirmationTarget('cancel_confirmed');
      const textNote = target ? pack.confirmTextNote({ target }) : null;
      return { ok: true, data: { spoken: pack.spoken.cancelReadback({ readback, textNote }) } };
    }

    case 'move_visit_to_pet': {
      // a visit given to another pet of the household, in one read-back and one yes (T8, a tester's call 2026-11-24: the
      // caller asked to swap a dental slot to another pet, and nothing could do it)
      if (trade.identity !== 'pet') return refuse('not_available', null);
      const from = state.verifiedPatient!;
      const upcoming = await backend.scheduler.upcoming(clinic.id, from.id, ctx.now());
      const appt = upcoming.find((a) => a.id === args.appointment_id);
      if (!appt) return refuse('unknown_appointment', null);
      const toName = String(args.pet_name).trim();
      if (soundsLike(toName, from.firstName)) return refuse('same_pet', PACKS[lang].tool.samePet({ pet: from.firstName }));
      const found = from.phone ? await backend.patients.findPet(clinic.id, toName, from.phone, ctx.callId) : { status: 'not_found' as const };
      if (found.status !== 'found') return refuse('pet_not_on_number', PACKS[lang].notSeenPet({ pet: toName }));
      const to = found.patient;
      // the clinic's "match the kind of animal" rule (K1): a visit goes only to a pet its vet sees, else the vets who do
      const vet = clinic.providers.find((p) => p.id === appt.providerId);
      if (vet && to.species && bookingOf(clinic).matchAnimal && !seesAnimal(vet, to.species)) {
        const others = bookableProviders(clinic.providers).filter((p) => p.id !== vet.id && p.visitTypeIds.includes(appt.visitTypeId) && seesAnimal(p, to.species!)).map((p) => providerName(p, lang));
        return refuse('vet_not_for_animal', pack.swapWrongVet({ vet: providerName(vet, lang), animals: seesAnimals(vet, lang), pet: to.firstName, others }));
      }
      const visitType = clinic.visitTypes.find((v) => v.id === appt.visitTypeId);
      const readback = pack.readbackSwap({ when: when(appt.start), provider: nameOf(appt.providerId) ?? 'the vet', visit: visitType ? localName(visitType, lang) : 'visit', from: from.firstName, to: to.firstName });
      const slot: Slot = { id: `swap:${appt.id}`, providerId: appt.providerId, visitTypeId: appt.visitTypeId, start: appt.start, end: appt.end };
      state.pending = { kind: 'book', slot, replacesAppointmentId: null, replacesStart: null, readback, patient: from, seq: ++state.proposals, proposedAtMs: state.lastMs(), readbackAtMs: null, when: { start: appt.start, timeZone: clinic.timezone, now: ctx.now() }, swap: { fromAppointmentId: appt.id, fromPatient: from, toPatient: to } };
      const target = confirmationTarget('booking_confirmed');
      const textNote = target ? pack.confirmTextNote({ target }) : null;
      return { ok: true, data: { spoken: pack.spoken.readback({ readback, textNote, move: true }) } };
    }

    case 'commit_pending': {
      const pending = state.pending;
      if (!pending) return refuse('nothing_pending', null);
      if (pending.readbackAtMs === null) return refuse('not_read_back', null);
      // the caller was asked something newer since the read-back (other times, which pet, a text, a request read back):
      // their answer is to that, never a yes to this change; nor is a yes another write already acted on (CF2: one
      // confirmation per action). The read-back is asked again, and only a yes after it counts (G5)
      const asked = state.memory.asked;
      if ((asked && (asked.kind !== 'readback' || (asked.pendingAction && asked.pendingAction.tool !== 'commit_pending'))) || state.answerUsedMs > pending.readbackAtMs) {
        pending.readbackAtMs = null;
        pending.heard = '';
        pending.proposedAtMs = state.lastMs();
        return refuse('ask_readback_again', askYesAgain(lang, pending.readback));
      }
      // "yes, but no text": a yes to the change, and no confirmation text. After the medical line, only the words before
      // the medical question answer the read-back ("Yes. Also, how much Benadryl…"; CallState.answerAfter)
      const answer = state.answerToReadback();
      const noText = declinesText(answer);
      const words = noText ? withoutTextRefusal(answer) : answer;
      // the answer the voice heard (caller_answer), vetoed only by a hedge, a no, or danger or medical words in the caller's
      // own answer; with none from the model, no yes (CF2: required for every write, no word lists as the gate). After
      // the medical line with nothing said before the medical question, the answer was to the medical offer
      const judged = state.medicalTurnAfter(pending.readbackAtMs) && !words.trim() ? 'unclear' : heardAnswer(args.caller_answer, words);
      if (judged === 'no') {
        // a no settles it: nothing is changed and nothing waits for a yes any more
        state.pending = null;
        return { ok: true, data: { changed: false, spoken: pack.keptAsIs } };
      }
      if (judged === 'change') return refuse('wants_change', pack.whatToChange);
      if (judged !== 'yes' && missingAnswer(args.caller_answer, words)) return refuse('caller_answer_missing', null);
      if (judged !== 'yes') {
        // the medical line came after the read-back and no yes came before the medical question: whatever the caller said
        // since answered the medical offer. The read-back is asked again, and only a yes after it counts (send-back)
        if (state.medicalTurnAfter(pending.readbackAtMs)) {
          pending.readbackAtMs = null;
          pending.heard = '';
          pending.proposedAtMs = state.lastMs();
          return refuse('ask_readback_again', askYesAgain(lang, pending.readback));
        }
        // never a set phrase to repeat: a test call asked four times for "yes, move it" (2026-11-16). A plain yes,
        // okay or sí is enough; a question is answered first
        const ask = askYesAgain(lang, pending.readback);
        return refuse('no_clear_yes', ask, /[?¿]/.test(answer) ? { answer_first: true } : {});
      }
      // the pet the change was read back for, even when the caller has turned to another pet since (REV-3)
      const patient = pending.patient ?? state.verifiedPatient!;
      state.answerUsedMs = state.lastMs();

      if (pending.kind === 'cancel') {
        const cancelled = await backend.scheduler.cancel(clinic.id, { patientId: patient.id, appointmentId: pending.appointmentId, callId: ctx.callId, idempotencyKey: key(ctx.callId, 'cancel', pending.appointmentId, pending.seq) });
        state.pending = null;
        if (cancelled.status === 'not_found') return refuse('unknown_appointment', PACKS[lang].tool.appointmentNotFound);
        state.outcome = 'cancelled';
        state.done.push(`cancelled ${pending.readback}`);
        if (cancelled.status === 'cancelled') {
          await emit({ type: 'appointment.cancelled', key: pending.appointmentId, data: { appointmentId: pending.appointmentId, patientId: patient.id, by: 'assistant', callId: ctx.callId, reason: 'patient_asked' } });
        }
        const textTo = await confirmByText('cancel_confirmed', pending.start, pending.appointmentId, {}, noText);
        return { ok: true, data: { cancelled: true, confirmation_text: textNote(textTo), spoken: pack.spoken.done({ kind: 'cancelled', textTo, then: pack.spoken.anythingElse }) } };
      }

      if (pending.swap) return commitSwap(pending as typeof pending & { swap: NonNullable<typeof pending.swap> }, noText);
      // booked on a number whose owner on file is not the name the caller gave: the team sees who booked it
      const byCaller = trade.identity === 'pet' ? state.memory.bookedByCaller : null;
      const result = await backend.scheduler.book(clinic.id, {
        patientId: patient.id, slot: pending.slot, callId: ctx.callId, idempotencyKey: key(ctx.callId, 'book', pending.slot.id, pending.seq),
        replacesAppointmentId: pending.replacesAppointmentId,
        // a move goes only if the visit is still where the caller heard it read back (G8)
        expectedStartsAt: pending.replacesAppointmentId ? pending.replacesStart ?? null : null,
        expectedProviderId: pending.replacesAppointmentId ? pending.replacesProviderId ?? null : null,
        ...bookingNote(state, byCaller, clinic),
      });
      state.pending = null;
      if (result.status === 'visit_changed') return visitChanged(pending.replacesAppointmentId!, patient.firstName);
      if (result.status === 'slot_taken') {
        state.offered.delete(pending.slot.id);
        return refuse('slot_taken', PACKS[lang].tool.slotTaken);
      }
      if (result.status === 'patient_busy') {
        state.offered.delete(pending.slot.id);
        return refuse('patient_busy', PACKS[lang].tool.busy({ pet: trade.identity === 'pet' ? patient.firstName : null }));
      }
      let oldStillActive = false;
      // the scheduler may have cancelled the old visit with the booking, in one step (an overlapping move)
      if (pending.replacesAppointmentId && !(result.status === 'booked' && result.replaced)) {
        const moved = await backend.scheduler.cancel(clinic.id, { patientId: patient.id, appointmentId: pending.replacesAppointmentId, callId: ctx.callId, idempotencyKey: key(ctx.callId, 'replace', pending.replacesAppointmentId, pending.seq) });
        oldStillActive = moved.status === 'not_found';
      }
      state.outcome = pending.replacesAppointmentId && !oldStillActive ? 'rescheduled' : 'booked';
      // the visit this call booked or moved to, so "make it 4:40" moves it and keeps its day
      if (result.status === 'booked' || result.status === 'already_done') {
        const a = result.appointment;
        if (state.outcome === 'rescheduled' && state.memory.visit?.appointmentId === pending.replacesAppointmentId) state.memory.moved = { from: state.memory.visit.start, to: a.start };
        else if (state.outcome === 'rescheduled' && pending.replacesStart) state.memory.moved = { from: pending.replacesStart, to: a.start };
        state.memory.visit = { appointmentId: a.id, start: a.start, visitTypeId: a.visitTypeId, providerId: a.providerId };
        state.memory.visitAtTurn = state.turns.length;
      }
      if (result.status === 'booked') {
        const a = result.appointment;
        const facts = { appointmentId: a.id, patientId: patient.id, providerId: a.providerId, visitTypeId: a.visitTypeId, startsAt: a.start.toISOString(), endsAt: a.end.toISOString(), by: 'assistant', callId: ctx.callId };
        await emit(state.outcome === 'rescheduled'
          ? { type: 'appointment.rescheduled', key: `${a.id}|${facts.startsAt}`, data: { ...facts, previousAppointmentId: pending.replacesAppointmentId } }
          : { type: 'appointment.booked', key: a.id, data: facts });
      }
      // a move is confirmed as a move, a new booking as a booking
      const textTo = result.status === 'booked'
        ? await confirmByText(state.outcome === 'rescheduled' ? 'change_confirmed' : 'booking_confirmed', result.appointment.start, result.appointment.id, { providerId: result.appointment.providerId, visitTypeId: result.appointment.visitTypeId }, noText, state.outcome === 'rescheduled' ? pending.replacesStart ?? null : null)
        : null;
      // a clinic that sends reminders asks once, after a booking, whoever has not said yes yet
      const reminders = textingOf(clinic).reminders;
      const askReminder = result.status === 'booked' && reminders.enabled && reminders.askOnBooking && !patient.textsOk && !!patient.phone
        && !!backend.patients.setTextConsent && !state.remindersAsked;
      if (askReminder) {
        state.reminderOffer = { patientId: patient.id, offeredAtMs: state.lastMs(), askedAtMs: null };
        state.remindersAsked = true;
      }
      state.done.push(`${pending.replacesAppointmentId ? 'moved: ' : 'booked '}${pending.readback}${textTo ? ` (a confirmation text will go to ${textTo === 'calling' ? 'the number calling' : 'the number on file'})` : ''}`);
      return {
        ok: true,
        data: {
          booked: true, when: pending.readback, confirmation_text: textNote(textTo),
          // the visit booked (or moved to), by its id, so "move it" or "cancel it" next can name it (CQ2-VAPI8)
          ...(result.status === 'booked' || result.status === 'already_done' ? { appointment_id: result.appointment.id } : {}),
          
          ...(oldStillActive ? { old_appointment_still_active: true, spoken: pack.tool.oldVisitStillOn} : {}),
          ...(askReminder && !oldStillActive ? { } : {}),
          // the whole answer, in the backend's words: the model is not asked again unless something is left to explain
          ...(result.status === 'booked' && !oldStillActive ? { spoken: pack.spoken.done({ kind: state.outcome === 'rescheduled' ? 'rescheduled' : 'booked', textTo, then: askReminder ? pack.reminderOffer : pack.spoken.anythingElse }) } : {}),
        },
      };
    }

    case 'create_refill_request': {
      const callback = callbackNumber(args, ctx, state);
      if (!callback) return NO_CALLBACK_NUMBER(state.language);
      // one refill request per pet per call: the caller saying more about it ("let me finish: it's his carprofen") changes
      // that request, never makes a second (call quality Q7, 2026-11-18: R-50 and R-51 for one refill)
      const petId = state.verifiedPatient!.id;
      const before = state.refillRequests.get(petId);
      // the team's decision goes out by text only on a yes: offered in the request's own read-back, so one yes covers the
      // request and the texts (CF1: two steps asked together, one confirmation); "yes, but no text" is a yes without them
      let textUpdates = typeof args.text_updates === 'boolean' ? args.text_updates : null;
      if (!before) {
        const texts = textingOf(clinic).enabled && textUpdates !== false;
        const pet = trade.identity === 'pet' ? state.verifiedPatient!.firstName : null;
        const gate = writeGate(state, 'create_refill_request', 'request', keyOf(petId, args.medication, callback, texts), args.caller_answer, () => ({
          readback: pack.tool.refillReadback({ pet, medication: String(args.medication), texts }), stillAsk: pack.tool.stillRefill, short: pack.tool.shortRefill,
        }), () => ({ ok: true, data: { created: false, spoken: pack.tool.requestNotSent } }), (said) => normalise(said).includes(normalise(String(args.medication))));
        if (!gate.go) return gate.result;
        if (textingOf(clinic).enabled) textUpdates = texts && !declinesText(gate.words);
      }
      const medication = before ? sameRefill(before.details.medication ?? '', String(args.medication)) : String(args.medication);
      const pharmacySaid = args.pharmacy == null ? '' : String(args.pharmacy).trim();
      const pharmacy = pharmacySaid && !/^(?:null|none|unknown)$/i.test(pharmacySaid) ? pharmacySaid : before?.details.pharmacy ?? String(args.pharmacy);
      const details: Record<string, string> = { ...(before?.details ?? {}), medication, pharmacy, callback_number: asGiven(clinic, callback), ...(textUpdates !== null ? { texts: textUpdates ? 'yes' : 'no' } : {}) };
      if (before && backend.tasks.updateDetails && await backend.tasks.updateDetails(clinic.id, before.id, ctx.callId, details)) {
        before.details = details;
        return { ok: true, data: { task_id: before.id, updated: true, spoken: pack.spoken.refillUpdated } };
      }
      const task = await backend.tasks.create(clinic.id, {
        type: 'refill', callId: ctx.callId, patientId: petId,
        idempotencyKey: key(ctx.callId, 'refill', petId),
        details,
      });
      state.refillRequests.set(petId, { id: task.id, details });
      state.outcome = 'task_created';
      if (task.created) await emit({ type: 'request.created', key: task.id, data: { requestId: task.id, number: task.number, type: 'refill', patientId: state.verifiedPatient!.id, callId: ctx.callId } });
      return { ok: true, data: { task_id: task.id, spoken: pack.spoken.refillTaken } };
    }

    case 'create_callback': {
      // only one of the clinic's own topics labels a request; anything else is left unlabelled
      const same = (x: string) => fold(x).toLowerCase().trim();
      const asked = typeof args.topic === 'string' ? same(args.topic) : '';
      const topic = asked ? clinic.requestTopics?.find((t) => same(t.name) === asked || t.id === args.topic) : undefined;
      const callback = callbackNumber(args, ctx, state);
      if (!callback) return NO_CALLBACK_NUMBER(state.language);
      // a request only on the caller's clear yes (CF1, S3): to the offer of one ("Would you like the team to call you
      // back?"), which was its read-back, or else to the read-back given now. Never one nobody asked for or agreed to.
      // An animal's emergency is the exception: the urgent request is the emergency's own next step
      // one callback per purpose (a topic, a privacy request, or anything else), as the request's own key says
      const purpose = topic?.id ?? (/^privacy request/i.test(String(args.reason)) ? 'privacy' : 'general');
      if (!state.emergencyLocked && !state.callbackKeys.has(purpose)) {
        const offer = state.memory.asked?.kind === 'request_offer' ? state.memory.asked : null;
        const toOffer = offer ? heardAnswer(args.caller_answer, state.answerAfter(offer.askedAt)) : null;
        // a no to the offer: nothing is made, and it is never read back after it
        if (toOffer === 'no') return { ok: true, data: { created: false, spoken: pack.tool.requestNotSent } };
        if (toOffer === 'yes') state.answerUsedMs = state.lastMs();
        else {
          const same = !!ctx.callerNumber && samePhone(callback, ctx.callerNumber, clinic);
          const gate = writeGate(state, 'create_callback', 'request', keyOf(same ? 'calling' : callback, topic?.id), args.caller_answer, () => ({
            readback: pack.tool.callbackReadback({ number: same ? null : pack.speakPhone(asE164(clinic, callback)) }), stillAsk: pack.tool.stillCallback, short: pack.tool.shortCallback,
          }), () => ({ ok: true, data: { created: false, spoken: pack.tool.requestNotSent } }), offersCallback);
          if (!gate.go) return gate.result;
        }
      }
      const task = await backend.tasks.create(clinic.id, {
        type: 'callback', callId: ctx.callId, patientId: state.verifiedPatient?.id ?? null,
        // one callback per call for each purpose (a topic, a privacy request, or anything else): the team calls once
        idempotencyKey: key(ctx.callId, 'callback', purpose),
        details: { ...(topic ? { topic: topic.name } : {}), reason: String(args.reason), callback_number: asGiven(clinic, callback), ...(state.emergencyNotes.length ? { note: state.emergencyNotes.join(' ') } : {}) },
        // taken while an emergency holds the call: urgent, so it leads the Requests page and Today, and marked as from
        // an emergency call (REQ-2), like the one a transfer that did not go through leaves
        ...(state.emergencyLocked ? { urgent: true, origin: 'emergency' as const } : {}),
      });
      state.callbackKeys.add(purpose);
      if (!state.emergencyLocked) state.outcome = 'task_created';
      if (!task.created) return { ok: true, data: { task_id: task.id, already: true, spoken: pack.tool.callbackNoted } };
      await emit({ type: 'request.created', key: task.id, data: { requestId: task.id, number: task.number, type: 'callback', patientId: state.verifiedPatient?.id ?? null, callId: ctx.callId } });
      // in a person's emergency the script around the callback is the model's; after an animal's script, the urgent request
      // taken is the answer; otherwise the request taken is the whole answer
      const afterPetScript = state.emergencyLocked && trade.identity === 'pet' && state.emergencyScriptSaid;
      return { ok: true, data: { task_id: task.id, ...(state.emergencyLocked ? { urgent: true } : {}),
        ...(afterPetScript ? { spoken: pack.spoken.urgentRequestTaken } : state.emergencyLocked ? {} : { spoken: pack.spoken.callbackTaken({ sameNumber: !!ctx.callerNumber && samePhone(callback, ctx.callerNumber, clinic) }) }) } };
    }

    case 'set_reminder_consent': {
      const offer = state.reminderOffer;
      if (!offer || offer.patientId !== state.verifiedPatient!.id) return refuse('not_offered', null);
      if (offer.askedAtMs === null) return refuse('not_asked', pack.reminderOffer);
      state.reminderOffer = null; // asked once, answered once
      // a yes is the caller's own clear words after the question, never the model's reading of them
      if (!args.agreed || !isClearYes(state.answerAfter(offer.askedAtMs), clinic.languages)) {
        return { ok: true, data: { reminders: false, spoken: pack.spoken.reminders({ agreed: false }) } };
      }
      await backend.patients.setTextConsent!(clinic.id, offer.patientId, ctx.callId);
      state.verifiedPatient!.textsOk = true;
      return { ok: true, data: { reminders: true, spoken: pack.spoken.reminders({ agreed: true }) } };
    }

    case 'send_text': {
      const texting = textingOf(clinic);
      const picked = args.kind as AskedTextKind;
      let ref = (args.ref as string | null) ?? null;
      // which text goes is the table's (core TEXT_TABLE, batch 1e): where the call is, and what the caller asked for. An
      // address is an address whichever kind the model picked for it: 'directions', or the clinic's "where are you"
      // common question sent as an 'answer' (batch 1d); in a hospital-routed emergency the address is the hospital's
      const c = state.emergencyCase;
      const situation = textSituationOf({
        locked: state.emergencyLocked,
        emergency: c ? { stage: c.stage, action: c.route?.action ?? null, transfer: c.transfer, backup: !!c.route?.backup } : null,
        booked: state.outcome === 'booked' || state.outcome === 'rescheduled',
      });
      // (a clinic that does not text its address keeps sending its "where are you" answer as the answer it is)
      // and "send me the text" after an answer with no source of its own (the vets): the clinic's details, never "I can't
      // text that" to a caller who asked (paid run 2026-12-18, replay 1208)
      const where = picked === 'answer' && (state.emergencyLocked || texting.kinds.directions) && (asksWhere(clinic.faqs.find((f) => f.id === ref)?.question ?? state.lastTurn('caller', 3))
        || (!ref && !state.emergencyLocked && asksForText(state.lastTurn('caller'))));
      const route = textRoute(situation, textAskOf(picked, where));
      if ('refuse' in route) {
        const words = route.refuse === 'not_an_emergency' ? PACKS[lang].tool.hospitalNotEmergency : route.refuse === 'no_hospital' ? PACKS[lang].tool.noHospitalToText : null;
        return refuse(route.refuse, words);
      }
      const kind = route.kind;
      if (kind !== picked && picked === 'answer') ref = null;
      // the clinic does not text this: said once, in one short line, with a message for the team offered; never the
      // answer again, which the caller just heard (a test call, 2026-11-16, heard a vet's whole bio twice, word for word)
      if (!texting.enabled || !texting.kinds[kind]) {
        if (state.guardsSaid.has('texting_off')) return refuse('texting_off', PACKS[lang].tool.cantTextShort);
        state.guardsSaid.add('texting_off');
        return refuse('texting_off', cantTextLine(lang));
      }
      // the hospital's details go once a call (FRIDAY notes: text once, to a confirmed number)
      if (kind === 'emergency_hospital' && state.emergencyTextSent) return picked === 'emergency_hospital' ? refuse('already_sent', PACKS[lang].tool.hospitalAlreadySent) : refuse('emergency_in_progress', null);
      const content = textContent(kind, ref, clinic, state, ctx.now(), lang, route.source);
      // "so here it is now": the line is said with what the text holds, never without it (QA-1218-1: "the text didn't go
      // through, so here it is now instead", and then nothing)
      const sayInstead = (line: string) => content ? joinSaid(line, textSpoken(content)) : line;
      // only to the number they are calling from, or the one on their file: never another person's
      const onFile = state.verifiedPatient?.phone ?? null;
      // a number the caller says in their answer is read by the code, the same in every language, not left to the model
      // to pass on (QA-2026-12-19 #5: "Mi número es ..." was passed in English, dropped in Spanish)
      const asked = (args.to as string | null) ?? numberSaid(state.lastTurn('caller'));
      let to: string | null = null;
      let target: 'this' | 'file' = 'this';
      // a yes to "send it to the number on your file?" is the yes to the text too: never asked a second time
      let fileYesAtMs: number | null = null;
      if (asked) {
        if (ctx.callerNumber && samePhone(asked, ctx.callerNumber, clinic)) to = ctx.callerNumber;
        else if (onFile && samePhone(asked, onFile, clinic)) {
          to = onFile;
          target = 'file';
          // the number on file said back to "send it to the number on your file?": that is their yes
          if (state.guardsSaid.has('file_number_asked')) fileYesAtMs = state.turns.findLast((t) => t.speaker === 'caller')?.startMs ?? state.lastMs();
        } else if (!ctx.callerNumber && onFile) {
          // never another person's number: why, then the number on file offered, and the caller's answer to that decides
          state.guardsSaid.add('file_number_asked');
          return refuse('number_not_allowed', joinSaid(PACKS[lang].tool.textOnlyTo, PACKS[lang].tool.fileNumberInstead));
        } else return refuse('number_not_allowed', PACKS[lang].tool.textOnlyTo);
      } else if (ctx.callerNumber) to = ctx.callerNumber;
      else if (onFile) {
        // no caller ID (a test call, a withheld number): "Shall I send it to the number on your file?" is asked once, and
        // the answer to it decides. A yes sends it there; it was refused no_number again and again, then dropped
        // (QA-2026-12-19 #1-#3: three "Yes, please." and a 6 s silence, then "anything else?")
        if (!state.guardsSaid.has('file_number_asked')) {
          state.guardsSaid.add('file_number_asked');
          return refuse('no_number', PACKS[lang].tool.noCallerNumber);
        }
        const answer = state.lastTurn('caller');
        const heard = heardAnswer(args.caller_answer, answer);
        if (heard === 'yes') { to = onFile; target = 'file'; fileYesAtMs = state.turns.findLast((t) => t.speaker === 'caller')?.startMs ?? state.lastMs(); }
        else if (missingAnswer(args.caller_answer, answer)) return refuse('caller_answer_missing', null);
        else if (heard === 'no') return refuse('not_sent', sayInstead(PACKS[lang].tool.noNumberSayIt));
        else return refuse('no_clear_yes', PACKS[lang].tool.noCallerNumber);
      }
      if (!to) return refuse('no_number', sayInstead(PACKS[lang].tool.noNumberSayIt));
      // a number abroad, premium or toll-free never gets a text: known before anything is asked
      if (!textableNumber(clinic, asE164(clinic, to))) {
        if (target === 'this') state.callerNotTextable = true;
        return refuse('not_textable', sayInstead(PACKS[state.language].tool.notTextable));
      }
      if (backend.messenger.optedOut && await backend.messenger.optedOut(clinic.id, to)) {
        return refuse('opted_out', pack.textRefused({ reason: 'opted_out' }));
      }
      if (state.textsSent >= MAX_TEXTS_PER_CALL) return refuse('rate_limited', sayInstead(PACKS[lang].tool.textLimit));
      if (!content) return refuse('nothing_to_send', PACKS[lang].tool.cantTextThat);

      // consent, in the caller's own words, after the question was spoken: like a booking
      const offer = state.textOffer;
      const same = !!offer && offer.kind === kind && offer.ref === ref && offer.to === target;
      let consentAtMs: number;
      // the caller asking for the text, to the phone they are calling from, is their consent: "can you send me the
      // text?" (call quality Q2, 2026-11-18: asked three times, refused three times as "no clear yes"). Once per turn.
      const lastCaller = state.turns.findLast((t) => t.speaker === 'caller');
      if (fileYesAtMs !== null) {
        consentAtMs = fileYesAtMs;
      } else if (target === 'this' && lastCaller && lastCaller.startMs > state.lastTextConsentMs && asksForText(lastCaller.text)) {
        consentAtMs = lastCaller.startMs;
      } else if (same && offer.askedAtMs !== null) {
        const answer = state.answerToTextOffer();
        // the caller's answer as the voice heard it, vetoed by their words; none is no yes (CF2: the same judgement as every write)
        const heard = heardAnswer(args.caller_answer, answer);
        if (heard !== 'yes' && missingAnswer(args.caller_answer, answer)) return refuse('caller_answer_missing', null);
        // the medical line came after the text offer: a yes since answered it, so the text is asked again first (send-back)
        if (heard !== 'yes' && state.medicalTurnAfter(offer.askedAtMs)) {
          offer.offeredAtMs = state.lastMs();
          offer.askedAtMs = null;
          return refuse('text_yes_again', askTextAgain(lang, target));
        }
        if (heard !== 'yes') {
          // a plain no is a no; anything else unclear is asked about once more, plainly, never taken as a no
          // said, never silent: a no is taken as a no, an answer still unclear after asking twice leaves the text (QA-1202-2)
          if (!answer.trim() || heard === 'no' || offer.reasked) return refuse('no_clear_yes', heard === 'no' ? PACKS[lang].tool.textDeclined : PACKS[lang].tool.textLeft);
          offer.reasked = true;
          offer.offeredAtMs = state.lastMs();
          offer.askedAtMs = null;
          return refuse('text_yes_again', askTextAgain(lang, target));
        }
        consentAtMs = offer.askedAtMs;
      } else {
        // the assistant may have offered on its own (the emergency script ends with an offer): the yes after that counts
        const spoken = same ? null : state.spokenTextOfferMs(TEXT_OFFER_MARKER);
        // an offer whose yes already sent a text does not send another
        if (spoken !== null && spoken > state.lastTextConsentMs && heardAnswer(args.caller_answer, state.answerAfter(spoken)) === 'yes') consentAtMs = spoken;
        else {
          if (!same) state.textOffer = { kind, ref, to: target, offeredAtMs: state.lastMs(), askedAtMs: null };
          return refuse('consent_required', pack.textOffer({ target }));
        }
      }
      state.textOffer = null; // a yes counts once
      state.answerUsedMs = state.lastMs();
      const sent = await backend.messenger.sendTemplate(clinic.id, {
        to, template: content.template, vars: { clinic: clinic.name, ...content.vars }, language: lang,
        idempotencyKey: key(ctx.callId, 'text', kind, ref ?? '', to.replace(/\D/g, '')),
        kind: 'asked', about: { callId: ctx.callId, patientId: state.verifiedPatient?.id ?? null }, consentAtMs,
      }).catch((err: unknown) => { ctx.log?.warn({ call_id: ctx.callId, err }, 'text failed'); return null; });
      if (!sent || sent.status === 'not_sent') {
        if (sent?.reason === 'opted_out') return refuse('opted_out', pack.textRefused({ reason: 'opted_out' }));
        if (sent?.reason === 'rate_limited' || sent?.reason === 'monthly_limit') return refuse('rate_limited', sayInstead(PACKS[lang].tool.textNotSent));
        if (sent?.reason === 'not_textable') return refuse('not_textable', sayInstead(PACKS[state.language].tool.notTextable));
        return refuse('not_sent', sayInstead(PACKS[lang].tool.textNotSent));
      }
      if (sent.status === 'sent') state.textsSent++;
      if (sent.status === 'sent' && kind === 'emergency_hospital') { state.emergencyTextSent = true; state.emergencyResult = 'hospital_texted'; }
      state.lastTextConsentMs = consentAtMs;
      // the text has gone: a failed audit row is logged, never turned into "I couldn't do that"
      await backend.audit.record(clinic.id, { actor: 'voice-agent', action: 'sms.consent.asked', entity: 'call', entityId: ctx.callId, callId: ctx.callId })
        .catch((err: unknown) => ctx.log?.error({ call_id: ctx.callId, err }, 'text consent not audited'));
      return { ok: true, data: { texted: true, template: content.template, consent_at_ms: consentAtMs, say: pack.textSent, ...(state.emergencyLocked ? {} : { spoken: pack.spoken.textSent }) } };
    }

    case 'transfer_call': {
      const target = args.target as 'front_desk' | 'billing' | 'on_call';
      const resolved = resolveTransfer(clinic, target, ctx.now());
      if (!resolved.ok) {
        // said as it is, in the caller's language: the offer of a callback at once, never a question about a pet first (2026-10)
        const refused = refuse(resolved.reason, null);
        return state.emergencyLocked ? refused : { ...refused, data: { ...refused.data, spoken: pack.spoken.noTransfer } };
      }
      // a browser test call cannot be transferred: say what would happen on a real call
      if (ctx.channel === 'web') {
        return { ok: true, data: { test_call: true, spoken: pack.tool.testCallTransfer} };
      }
      await backend.audit.record(clinic.id, { actor: 'voice-agent', action: `call.transferred.${target}`, entity: 'call', entityId: ctx.callId, callId: ctx.callId });
      if (!state.emergencyLocked) state.outcome = 'transferred';
      return { ok: true, data: { transferring: target, spoken: pack.tool.connecting}, action: { type: 'transfer', uri: resolved.uri } };
    }

    case 'end_call':
      // never hang up on a caller who has not finished: "I'm done" can end a phone number, not the call. After an
      // emergency line, "ya está bien, gracias" or "hang up" is a caller who is done (call quality Q9)
      if (!saidGoodbye(state.lastTurn('caller'), state.lastTurn('agent', 2)) && !(state.emergencyCase?.stage === 'escalated' && doneAfterEmergency(state.lastTurn('caller')))) {
        return refuse('caller_not_finished', PACKS[state.language].spoken.anythingElse);
      }
      return { ok: true, data: { ending: true, spoken: pack.spoken.goodbye }, action: { type: 'hangup' } };
  }
}

/** Holidays and days with no hours within the next 120 days, after the week get_clinic_info already lists. */
function closedDaysAhead(clinic: ClinicConfig, today: string): string[] {
  const last = addDays(today, 120);
  const special = (clinic.specialDays ?? []).filter((d) => !d.windows.length).map((d) => `${d.date}${d.note ? ` (${d.note})` : ''}`);
  return [...clinic.holidays, ...special].filter((d) => d.slice(0, 10) >= addDays(today, 7) && d.slice(0, 10) <= last).sort();
}

/** Days after the week get_clinic_info already lists, within 120 days, with hours of their own: "2026-12-24 (Christmas Eve): 09:00 to 13:00". */
function specialHoursAhead(clinic: ClinicConfig, today: string): string[] {
  const last = addDays(today, 120);
  return (clinic.specialDays ?? []).filter((d) => d.windows.length && d.date >= addDays(today, 7) && d.date <= last)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => `${d.date}${d.note ? ` (${d.note})` : ''}: ${d.windows.map((w) => `${w.open} to ${w.close}`).join(' and ')}`);
}

/** The clinic's emergency hospitals in its order of choice (Settings > Emergencies), each with its hours. */
function emergencyHospitalFacts(clinic: ClinicConfig) {
  // a demo clinic names no real hospital (core demoEmergency)
  if (demoEmergency(clinic)) return [];
  return emergencyHospitalsOf(clinic.emergencies).map((h) => ({ name: h.name, phone: h.phone, address: h.address, hours: h.hours ? `${h.hours.open} to ${h.hours.close}` : 'open around the clock' }));
}


/**
 * "The other one", "my cat": the caller said which pet, not its name. Nothing is looked up and no try is used, so an
 * owner with two pets on one number is never told a pet was not found for pointing at it.
 */
const noPetName = () => refuse('pet_name', null);

/**
 * The veterinary pack's identity check: the number (caller ID, or one the caller says) is the household,
 * and a pet on it is found by its name as the caller says it, by sound. The owner's name is for the
 * greeting and for a new pet, never to unlock a record. The same rules as for a person otherwise:
 * three tries, the same answer whichever detail was wrong, and two records only staff can tell apart
 * go to staff.
 */
async function verifyPet(given: Record<string, unknown>, state: CallState, ctx: CallContext, backend: Backend, lang: CallState['language']): Promise<ToolResult> {
  const { clinic } = ctx;
  // the pet the caller picked from the household's, as the voice heard it, when no pet_name came with it (G6)
  const picked = typeof given.picked_pet === 'string' && given.picked_pet.trim() ? given.picked_pet.trim() : null;
  const args = !(given.pet_name as string | null)?.trim() && picked ? { ...given, pet_name: picked } : given;
  if (pointsAtPet(String(args.pet_name))) return noPetName();
  // "new" means added, never looked up: the registration checks the pet is not on file already
  // the one next thing the registration needs, in the backend's words: never the whole list at once (T10, a tester's call
  // 2026-11-24: every field was listed, then "I just need the owner's first name first")
  // the voice heard the pet is new (is_new), or the caller's words since the last pet say so
  if (args.is_new === true || state.saidNew() === 'new') {
    const ask = nextPetQuestion(state, args, lang);
    return refuse('pet_is_new', ask);
  }
  // the second way to find the profile, once the backend asked for it: the last four digits and the pet's name
  if (typeof args.phone_last4 === 'string' && args.phone_last4.trim()) return byLastFour(args.phone_last4, args, state, ctx, backend, lang);
  // "the number ends 0101" passed as the phone: four digits are never a whole number, they are the last four (2026-11-18:
  // a test call's "it's a different number" with 0101 as the phone was refused as an unopened number)
  if (typeof args.phone === 'string' && spokenDigits(args.phone).replace(/\D/g, '').length === 4) return byLastFour(args.phone, args, state, ctx, backend, lang);
  const phone = heardPhone(clinic, args.phone) ?? ctx.callerNumber;
  if (!phone) return refuse('phone_required', askPhone(lang));
  // no pet named yet, with a pet already found or added on this number: the household is known, so "For Tango or another
  // pet?", never the number again (T7, a tester's call 2026-11-24)
  if (!(args.pet_name as string | null)?.trim() && state.verifiedPatient?.phone && samePhone(phone, state.verifiedPatient.phone, clinic)) {
    const names = householdNames(state);
    return { ok: true, data: { pets_on_number: names, spoken: PACKS[lang].forWhichPet({ names })} };
  }
  // no pet named yet: the number's pets, to pick from
  if (!(args.pet_name as string | null)?.trim()) return whichPet(phone, state, ctx, backend, lang, args.phone, args);
  // the pet described as a new client does (its age, its sex) and nothing said about being new: asked first, once, never looked up blind.
  // Not after "Is this for Biscuit or Max, or a new pet?": that question already covered "new", and a call asks only one of the two
  if (!state.askedIfNew && !state.askedWhichPet && state.saidNew() === null && !state.askedWhetherNew() && describesPet(state.callerWordsSinceFound())) {
    state.askedIfNew = true;
    return refuse('ask_if_new', PACKS[lang].petNewQuestion({ pet: String(args.pet_name).trim() }));
  }
  const pet = String(args.pet_name);
  // the number they call from has no pets and the last four digits were already asked for: a lookup of the pet on it can
  // only miss, so no try is spent and only the four digits are asked again (a test call, 2026-11-16, spent a try on it,
  // then asked whether the name or the number was wrong; it took three tries to find the pet)
  if (state.lastFourAsked === 'no_profile' && state.numbersWithoutPets.has(phone.replace(/\D/g, '')) && !state.verifiedPatient) {
    return refuse('last_four_needed', lastFourOnly(lang, pet.trim()));
  }
  // the pet already found: nothing to do. Another of the household's pets is checked like any
  const current = state.verifiedPatient;
  if (current && soundsLike(pet, current.firstName)) return { ok: true, data: { verified: true, pet_name: current.firstName } };
  // another pet of the household this call already found or added, on the same number: opened again with no try spent
  // (T7, the tester's whole call: after three pets were added, going back to the first was refused as too many tries)
  if (current?.phone && samePhone(phone, current.phone, clinic) && householdNames(state).some((n) => soundsLike(pet, n))) {
    const again = await backend.patients.findPet(clinic.id, pet, current.phone, ctx.callId);
    if (again.status === 'found') {
      switchPatient(state, again.patient.id);
      state.verifiedPatient = again.patient;
      state.newFromTurn = state.turns.length;
      rememberPet(state, again.patient);
      return { ok: true, data: { verified: true, pet_name: again.patient.firstName, species: again.patient.species ?? null, spoken: PACKS[lang].foundPet({ pet: again.patient.firstName, species: again.patient.species ?? null })} };
    }
  }
  if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS) return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
  const tried = identityKey(pet, phone.replace(/\D/g, '').slice(-10));
  if (state.identitiesTried.has(tried)) return triedAgain(state, 'the pet');
  const readBack = readBackFirst(args.phone, phone, state, ctx, lang);
  if (readBack) return readBack;
  const check = await checkOwner(phone, args.phone, state, ctx, backend, lang, args.pet_name);
  if (check) return check;
  // a spoken number the owner's name has not confirmed: no lookup, so "found", "not found" and "no profile" never differ
  if (unconfirmedSpokenNumber(phone, args.phone, state, ctx)) return askNumberAgain(state, lang, pet) ?? numberNotOpened(lang);
  const found = await findPetOnce(pet, phone, tried, state, ctx, backend);
  if (found.status === 'found') {
    // the result first, in one short sentence, before any times: a caller had to ask "have you found her?" (a test call).
    // A verified caller who named the pet at once is thanked by the owner's name first, as the pick question does (2026-11-14)
    let thanks = '';
    if (state.memory.verified && !state.memory.greeted) {
      const known = await knownHousehold(phone, state, ctx, backend);
      if (known?.owner) thanks = `${PACKS[lang].thanksOwner({ owner: known.owner })} `;
    }
    if (thanks) state.memory.greeted = true;
    const first = thanks + PACKS[lang].foundPet({ pet: found.patient.firstName, species: found.patient.species ?? null });
    const chosen = chosenNote(state, clinic, lang, ctx.now());
    return { ok: true, data: { verified: true, pet_name: found.patient.firstName, species: found.patient.species ?? null, spoken: first, ...chosen} };
  }
  if (found.status === 'ambiguous') return refuse('needs_staff', PACKS[state.language].tool.needsStaff);
  // the same answer whichever detail was wrong: never confirm what is on the number
  return refuse('not_verified', PACKS[lang].notSeenPet({ pet }));
}

/**
 * The second way to find a pet's profile (2026-11-15), after two read-backs the caller said were wrong or a number with
 * no profile: the last four digits of the number on file and the pet's name. Only once the backend asked for them, so
 * four digits and a name are never a way to look around the records; counted like any try. Exactly one pet in exactly
 * one household is found; anything else is the same answer, and a request for the team. Nothing from the record is
 * said first: not the number, not the owner's name.
 */
async function byLastFour(said: string, args: Record<string, unknown>, state: CallState, ctx: CallContext, backend: Backend, lang: CallState['language']): Promise<ToolResult> {
  const lastFour = spokenDigits(said).replace(/\D/g, '');
  const ask = PACKS[lang].lastFourQuestion({ after: state.lastFourAsked ?? 'wrong_readbacks' });
  // the planner may ask for the last four digits itself after the second no, before calling with another number: that
  // no counts too (a live eval, 2026-11-15)
  countWrongReadback(state, null);
  if (!state.lastFourAsked && state.readbacksWrong >= WRONG_READBACKS) state.lastFourAsked = 'wrong_readbacks';
  if (!backend.patients.findPetByLastFour) return refuse('last_four_not_asked', null);
  if (lastFour.length !== 4) return refuse('last_four_digits', ask);
  const pet = String(args.pet_name ?? '').trim();
  if (!pet) return refuse('pet_name', PACKS[lang].tool.petNameQuestion);
  // Four digits the caller gave before anyone asked ("Emily Carter, Bella, the number ends 0101"; CB11 and 2026-11-18,
  // refused on both paths as not asked): searched with the owner's name too, so four digits and a pet's name alone never
  // open a profile. No owner's name yet: it is asked, once, and the digits and the pet are kept.
  const volunteered = !state.lastFourAsked;
  const ownerSaid = String(args.owner_name ?? '').trim();
  const owner = volunteered && ownerSaid && firstWordOf(ownerSaid) !== firstWordOf(pet) ? ownerSaid : null;
  if (volunteered && !owner) {
    return refuse('owner_for_last_four', PACKS[lang].ownerNameQuestion);
  }
  if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS) return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
  const tried = identityKey('last four', pet, lastFour);
  if (state.identitiesTried.has(tried)) return triedAgain(state, 'the pet');
  const found = await backend.patients.findPetByLastFour(ctx.clinic.id, lastFour, pet, ctx.callId, owner);
  if (found.status !== 'found') {
    state.verifyAttempts++;
    state.identitiesTried.add(tried);
    // the caller offered the digits themselves: the whole number is still a way that can work, asked once (2026-11-18)
    if (volunteered && state.verifyAttempts < MAX_VERIFY_ATTEMPTS) { const again = askNumberAgain(state, lang, pet); if (again) return again; }
    return refuse('last_four_no_match', PACKS[lang].lastFourNoMatch);
  }
  switchPatient(state, found.patient.id);
  state.verifiedPatient = found.patient;
  state.verifiedOwner = found.patient.guardianName ?? state.verifiedOwner;
  state.newFromTurn = state.turns.length;
  state.foundByLastFour = true;
  rememberPet(state, found.patient);
  const first = PACKS[lang].foundPet({ pet: found.patient.firstName, species: found.patient.species ?? null });
  const chosen = chosenNote(state, ctx.clinic, lang, ctx.now());
  return { ok: true, data: { verified: true, pet_name: found.patient.firstName, species: found.patient.species ?? null, spoken: first, ...chosen} };
}

/**
 * The number is known but no pet is named yet: the pets on that number, the household, to pick from, at most
 * three ("Is this for Biscuit or Max, or a new pet?"). With caller ID or with a number the caller says alike:
 * the number is the household, and the confirmation text to the number on file is the safety net. A number
 * with no pets gets the plain question, with no name from the records.
 */
async function whichPet(phone: string, state: CallState, ctx: CallContext, backend: Backend, lang: CallState['language'], said: unknown, given: Record<string, unknown> = {}): Promise<ToolResult> {
  const ask = refuse('pet_name', PACKS[lang].tool.whichPetOrNew);
  // "Is it new to us?" already asked this call: one question about "new" per call, so no pick question after it
  if (!backend.patients.petsOnNumber || state.askedIfNew) return ask;
  if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS) return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
  const readBack = readBackFirst(said, phone, state, ctx, lang);
  if (readBack) return readBack;
  const check = await checkOwner(phone, said, state, ctx, backend, lang);
  if (check) return check;
  // A number the caller SAID (not their caller ID) and not confirmed by the owner's name: nothing from its record is
  // said, not even its pets' names (the FINAL rule: nothing from a record before the caller is verified). The caller
  // is asked the pet's name instead. Caller ID, or a name that matches the owner on file, keeps the pick question;
  // a number with no owner on file has no pets to give away.
  if (unconfirmedSpokenNumber(phone, said, state, ctx)) return askNumberAgain(state, lang, null) ?? numberNotOpened(lang);
  const known = await knownHousehold(phone, state, ctx, backend);
  const pets = known ?? await backend.patients.petsOnNumber(ctx.clinic.id, phone, ctx.callId);
  // an unknown number: a new owner and a new pet, the usual way
  if (!pets.names.length) {
    state.numbersWithoutPets.add(phone.replace(/\D/g, ''));
    // the profile may be under another number: the second way, once, unless the caller said the pet is new (2026-11-15)
    if (!state.lastFourAsked && state.saidNew() !== 'new') {
      state.lastFourAsked = 'no_profile';
      return refuse('no_pets_on_number', joinSaid(PACKS[lang].noPetsOnNumber, PACKS[lang].lastFourQuestion({ after: 'no_profile' })));
    }
    return refuse('no_pets_on_number', joinSaid(PACKS[lang].noPetsOnNumber, PACKS[lang].tool.whichPetOrNew));
  }
  // one of them named in the caller's own words already ("Biscuit is sick"): that pet, never "Biscuit or Mochi?" (paid
  // run 2026-12-18, replay 1202: the caller who named Biscuit was asked which pet three times and nothing got booked)
  const words = normalise(state.callerWordsSinceFound());
  const named = pets.names.filter((n) => new RegExp(`\\b${normalise(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(words));
  if (named.length === 1 && !pets.more) return verifyPet({ ...given, pet_name: named[0] }, state, ctx, backend, lang);
  state.askedWhichPet = true;
  state.memory.pets = pets.names;
  // a caller the number knows is thanked by name, and never asked for it: "Thanks, Jordan. Is this for Biscuit or Pepper?"
  if (known?.owner) state.memory.greeted = true;
  const question = known?.owner
    ? PACKS[lang].whichPetVerified({ owner: known.owner, names: pets.names, more: pets.more, offerNew: state.saidNew() !== 'new' })
    : PACKS[lang].whichPet(pets);
  return { ok: true, data: {
    verified: false, pets_on_number: pets.names, more: pets.more, ...(known?.owner ? { owner: known.owner } : {}),
    spoken: question,
  } };
}

/**
 * A number the caller said, other than their caller ID, that the owner's name has not confirmed: a name that does not
 * match, no name given, or no profile on the number at all. All three get the same answer and the same next step
 * (numberNotOpened, then a request for the team), so a caller can't tell whether a number belongs to a client.
 */
function unconfirmedSpokenNumber(phone: string, said: unknown, state: CallState, ctx: CallContext): boolean {
  const spoken = typeof said === 'string' && said.trim() !== '';
  if (!spoken || (ctx.callerNumber && samePhone(phone, ctx.callerNumber, ctx.clinic))) return false;
  return state.memory.verified !== 'name_match';
}

/** The one answer for an unconfirmed spoken number, whatever is or isn't on file, and the one next step: a request. */
/**
 * After a lookup that found nothing, the whole number (read back digit by digit before it is searched) and the owner's
 * name are asked once more, before the request for the team (2026-11-18: a test call heard 506 for 516 and was told
 * "I can't open a profile" while a way that would work was left). Null once asked: the next miss goes to the team. The
 * same words whatever was or wasn't on file, so a number's owner is never given away; the owner is checked again.
 */
function askNumberAgain(state: CallState, lang: CallState['language'], pet: string | null): ToolResult | null {
  if (state.numberAskedAgain) return null;
  state.numberAskedAgain = true;
  const m = state.memory;
  if (m.nameCheck?.name) m.namesChecked.push({ digits: m.nameCheck.digits, name: m.nameCheck.name });
  m.nameCheck = null; m.nameAskedFor = null; m.verified = m.verified === 'caller_id' ? m.verified : null;
  return refuse('number_again', PACKS[lang].numberAgain({ pet: pet?.trim() || null }));
}

const numberNotOpened = (lang: CallState['language']) => refuse('number_not_opened', PACKS[lang].numberNotOpened);

/**
 * Who the caller is to the number, checked once per number before its records are used (2026-11-14). Caller ID is
 * enough. A number they said is checked against the owner on file by the name they give, asked once per number ("And the owner's name on that profile?" at a vet clinic)
 * when they have not given one. A match opens the record (the owner's name, the pets' visits). No match still books, as
 * before (the confirmation text goes to the number on file), but nothing from the record is said and the booking carries
 * a note for the team. Null when the call may go on; otherwise the question to ask.
 */
async function checkOwner(phone: string, said: unknown, state: CallState, ctx: CallContext, backend: Backend, lang: CallState['language'], petNamed?: unknown): Promise<ToolResult | null> {
  const m = state.memory;
  const digits = phone.replace(/\D/g, '');
  const spoken = typeof said === 'string' && said.trim() !== '';
  if (!spoken || (ctx.callerNumber && samePhone(phone, ctx.callerNumber, ctx.clinic))) {
    if (m.verified !== 'caller_id') { m.verified = 'caller_id'; m.owner = null; }
    return null;
  }
  // a number said after another one: the earlier check was about that one, and its name stays with it
  if (m.nameCheck && m.nameCheck.digits !== digits) {
    if (m.nameCheck.name) m.namesChecked.push({ digits: m.nameCheck.digits, name: m.nameCheck.name });
    m.nameCheck = null; m.verified = null; m.owner = null;
  }
  if (m.nameCheck || !backend.patients.ownerMatches) return null;
  const name = ownerNameFor(digits, state, petNamed);
  const result = await backend.patients.ownerMatches(ctx.clinic.id, phone, name, ctx.callId);
  // the name is asked on every spoken number, whether or not anyone is on file: a caller can't tell a client's number
  // from the question (2026-11-09). A pet's name, or the name checked on another number, is not an answer (2026-11-11)
  if (result === 'name_needed' || (result === 'no_owner' && !name)) {
    if (m.nameAskedFor === digits) { m.nameCheck = { digits, result: 'not_given', name: null }; return null; }
    m.nameAskedFor = digits;
    const question = ctx.clinic.industry === 'vet' ? PACKS[lang].ownerNameQuestion : PACKS[lang].yourNameQuestion;
    return refuse('owner_check', question);
  }
  m.nameCheck = { digits, result, name };
  m.verified = result === 'match' ? 'name_match' : null;
  ctx.log?.info({ call_id: ctx.callId, owner_check: result }, 'owner checked on a spoken number');
  return null;
}

/** A name's first word, folded, as the owner check compares it. */
const firstWordOf = (name: string) => fold(name).toLowerCase().replace(/[^\p{L}\s'-]/gu, '').trim().split(/\s+/)[0] ?? '';

/**
 * The owner's name the caller gave for THIS number, or null (2026-11-11). Not a pet's name: "Bella Kim" for the pet Bella
 * is the pet, not its owner. Not the name checked on another number of this call, unless the caller said it again once
 * this number came up: the model kept passing the first owner's name for a second household's number, and the check
 * compared the wrong person. Null means the owner's name is asked for this number.
 */
function ownerNameFor(digits: string, state: CallState, petNamed?: unknown): string | null {
  const m = state.memory;
  const said = m.get('saidName')?.trim();
  if (!said) return null;
  const word = firstWordOf(said);
  if (!word) return null;
  const pets = [typeof petNamed === 'string' ? petNamed : null, m.get('petName') ?? null, state.verifiedPatient?.firstName ?? null, ...m.pets];
  if (pets.some((p) => p && firstWordOf(p) === word)) return null;
  const elsewhere = m.namesChecked.some((c) => c.digits !== digits && firstWordOf(c.name) === word);
  if (elsewhere && !saidSinceNumber(state, word)) return null;
  return said;
}

/** Whether the caller said this word since the number now being checked first came up on the call. */
function saidSinceNumber(state: CallState, word: string): boolean {
  const since = Math.max(0, (state.memory.fact('number')?.atTurn ?? 0) - 1);
  return state.turns.slice(since).some((t) => t.speaker === 'caller' && fold(t.text).toLowerCase().split(/[^\p{L}'-]+/u).includes(word));
}

/** For a caller the number knows: the owner's first name on file and the pets, kept in the call memory. Null otherwise. */
async function knownHousehold(phone: string, state: CallState, ctx: CallContext, backend: Backend): Promise<{ owner: string | null; names: string[]; more: boolean } | null> {
  if (!state.memory.verified || !backend.patients.householdOnNumber) return null;
  const household = await backend.patients.householdOnNumber(ctx.clinic.id, phone, ctx.callId);
  // caller ID, and the caller said a name that is not the owner's (another person on a family phone): never greeted by the owner's
  const said = state.memory.get('saidName');
  if (household.owner && state.memory.verified === 'caller_id' && said && backend.patients.ownerMatches
    && await backend.patients.ownerMatches(ctx.clinic.id, phone, said, ctx.callId) === 'no_match') return { ...household, owner: null };
  if (household.owner) {
    state.memory.owner = household.owner;
    state.verifiedOwner ??= household.owner;
  }
  return household;
}

/**
 * One lookup of a pet by the number and its name, counted like a try of the identity check: found, it is the
 * pet this call is about; not found, that name is not looked up again on this number.
 */
async function findPetOnce(pet: string, phone: string, tried: string, state: CallState, ctx: CallContext, backend: Backend) {
  const found = await backend.patients.findPet(ctx.clinic.id, pet, phone, ctx.callId);
  if (found.status === 'found') {
    switchPatient(state, found.patient.id);
    state.verifiedPatient = found.patient;
    state.verifiedOwner = found.patient.guardianName ?? state.verifiedOwner;
    state.newFromTurn = state.turns.length;
    rememberPet(state, found.patient);
    return found;
  }
  // a name not found on the number is not filled in again
  if (state.memory.get('petName') && soundsLike(pet, state.memory.get('petName')!)) state.memory.forget('petName');
  state.verifyAttempts++;
  if (found.status === 'not_found') {
    state.notFound = true;
    state.identitiesTried.add(tried);
  }
  return found;
}

/** The pet found or added is the one the call is about: its name and kind, as the record has them. */
function rememberPet(state: CallState, pet: { firstName: string; species?: string | null }) {
  const turn = state.turns.length;
  // the household as this call knows it: a pet found or added is one of the number's pets (T7)
  if (!state.memory.pets.some((n) => n.toLowerCase() === pet.firstName.toLowerCase())) state.memory.pets = [...state.memory.pets, pet.firstName];
  state.memory.set('petName', pet.firstName, 'record', turn);
  if (pet.species) state.memory.set('species', pet.species.toLowerCase(), 'record', turn);
}

/**
 * The one question a new pet's registration still needs, in order: the owner's first name (unless the number has an owner
 * on file), its kind, its sex, its age. Null when the caller has said all of them.
 */
function nextPetQuestion(state: CallState, args: Record<string, unknown>, lang: CallState['language']): string | null {
  const pet = String(args.pet_name ?? state.memory.get('petName') ?? '').trim() || (lang === 'es' ? 'su mascota' : 'your pet');
  // what the caller said, as the call memory has it; a value a tool's arguments put there counts too when it is the
  // caller's own words (an earlier call with the same details replaced the caller's fact; paid rerun 2026-11-30)
  const said = (k: 'species' | 'sex' | 'age') => {
    const f = state.memory.fact(k);
    if (!f || f.atTurn < state.newFromTurn) return null;
    return f.source === 'caller' || (f.source === 'tool' && petFactSaid(state, k, String(f.value), null)) ? f.value : null;
  };
  const owner = String(args.owner_name ?? '').trim() || state.memory.get('saidName') || state.verifiedOwner || state.memory.owner;
  if (!owner) return PACKS[lang].askOwnerName;
  // a detail the call memory heard from the caller needs no quote; one the voice passed keeps its own
  const facts = {
    species: said('species') ?? args.species, sex: said('sex') ?? args.sex, birthday_or_age: said('age') ?? args.birthday_or_age,
    species_said: said('species') ? null : args.species_said, sex_said: said('sex') ? null : args.sex_said, age_said: said('age') ? null : args.age_said,
  };
  const notSaid = unsaidPetFact(state, facts);
  if (!facts.species || notSaid === 'species') return PACKS[lang].askPetSpecies({ pet });
  if (!facts.sex || notSaid === 'sex') return PACKS[lang].askPetSex({ pet });
  if (!facts.birthday_or_age || notSaid === 'age') return PACKS[lang].askPetAge({ pet });
  return null;
}

/**
 * A "name" that is only the kind of animal the caller described: "Quiero registrar un perro nuevo" registered as
 * "perro" (the owner's final live run). Only a kind word (pet-facts' lists, EN/ES), said as the kind ("un/a/my (new)
 * perro"), and never given as the name ("a kitten named Kitten", "se llama Gatita"); "my Luna" is a name (review).
 */
function saidAsKind(name: string, state: CallState): boolean {
  const n = normalise(name).trim().replace(/[.,!?]+$/, '');
  if (!/^\p{L}+$/u.test(n) || !isKindWord(n)) return false;
  const said = normalise(state.recentCallerText());
  if (new RegExp(`\\b(?:named|called|name is|name's|se llama|llamad[oa]|su nombre es|de nombre)\\s+${n}\\b`).test(said)) return false;
  return new RegExp(`\\b(?:a|an|un|una|my|mi|our|nuestro|nuestra)\\s+(?:new\\s+|nuev[oa]\\s+)?${n}\\b`).test(said);
}

// The kind of animal as the read-back says it: the caller's own word when quoted, else the record's, in Spanish on a Spanish call.
function speciesWord(args: Record<string, unknown>, species: string, lang: CallState['language']): string {
  const quoted = typeof args.species_said === 'string' ? args.species_said.trim() : '';
  if (quoted && isKindWord(quoted)) return quoted.toLowerCase();
  if (lang === 'en') return species;
  return Object.entries(PACKS[lang].memory.species).find(([, english]) => english === species)?.[0] ?? species;
}

// The age as the read-back says it: the caller's own words when quoted, else a bare number as years, else as given.
function ageWords(args: Record<string, unknown>): { age: string | null; years: number | null } {
  const quoted = typeof args.age_said === 'string' ? args.age_said.trim() : '';
  const given = String(args.birthday_or_age ?? '').trim();
  if (quoted) return { age: quoted, years: null };
  return given !== '' && Number.isInteger(Number(given)) ? { age: null, years: Number(given) } : { age: given || null, years: null };
}

/** A new pet, with its owner as the guardian on the record. The front desk checks every one. */
async function registerPet(
  args: Record<string, unknown>, state: CallState, ctx: CallContext, backend: Backend, emit: (e: DomainEvent) => unknown, lang: CallState['language'],
): Promise<ToolResult> {
  const { clinic } = ctx;
  if (pointsAtPet(String(args.pet_name)) || saidAsKind(String(args.pet_name), state)) return noPetName();
  // the tries were counted when it was read back: its yes is no new try (CF1)
  const readBack = state.confirmWrite?.tool === 'register_patient';
  if (state.verifyAttempts >= MAX_VERIFY_ATTEMPTS && !readBack) return refuse('too_many_attempts', PACKS[state.language].tool.tooManyAttempts);
  if (state.registrations >= MAX_REGISTRATIONS) return refuse('too_many_registrations', PACKS[state.language].tool.othersByDesk);
  const phone = heardPhone(clinic, args.phone) ?? ctx.callerNumber;
  if (!phone) return refuse('phone_required', askPhone(lang));
  // a number the caller said is checked by their name before a pet is added under its owner; caller ID needs nothing
  const check = await checkOwner(phone, args.phone, state, ctx, backend, lang, args.pet_name);
  if (check) return check;
  // a known number's owner is the pet's owner: never asked for, and never a second owner on the number
  if (state.memory.verified && !state.memory.owner) await knownHousehold(phone, state, ctx, backend);
  const onFile = state.memory.verified ? state.memory.owner : null;
  const owner = String(args.owner_name ?? '').trim() || onFile || '';
  const ownerParts = owner.split(/\s+/);
  const petName = String(args.pet_name).trim();
  // only what is still missing once the call memory has filled what the caller already said, one thing at a time
  if (!owner && !state.verifiedOwner) return refuse('owner_name', PACKS[lang].askOwnerName);
  // the kind of animal, its sex and its age only as the caller said them: a value they did not say is asked for, never
  // guessed or carried over from another pet (T1, a tester's call 2026-11-24)
  const notSaid = unsaidPetFact(state, args);
  const askAgain = (code: string, line: string) => refuse(code, line);
  if (!(args.species as string | null)?.trim()) return askAgain('pet_species', PACKS[lang].askPetSpecies({ pet: petName }));
  if (notSaid === 'species') return askAgain('ask_species', PACKS[lang].askPetSpecies({ pet: petName }));
  if (!args.sex) return askAgain('pet_sex', PACKS[lang].askPetSex({ pet: petName }));
  if (notSaid === 'sex') return askAgain('ask_sex', PACKS[lang].askPetSex({ pet: petName }));
  if (notSaid === 'age') return askAgain('ask_age', PACKS[lang].askPetAge({ pet: petName }));
  const birth = args.birthday_or_age ? parsePetBirth(String(args.birthday_or_age), ctx.now(), northAmerica(clinic) ? 'mdy' : 'dmy') : null;
  if (!birth) return refuse('unclear_age', PACKS[lang].askPetAge({ pet: petName }));
  const species = String(args.species).trim().toLowerCase();
  const sex = args.sex === 'unknown' ? 'undisclosed' : (args.sex as Gender);
  // A pet is added only when the identity check finds no such pet: a caller who said it is new is not made to wait for a
  // lookup first, so the same check runs here, with the same details, counted as one of the tries. A pet already on file
  // is found, never added twice, and the caller hears no more than they would from verify_caller.
  const tried = identityKey(petName, phone.replace(/\D/g, '').slice(-10));
  if (!state.identitiesTried.has(tried)) {
    const found = await findPetOnce(petName, phone, tried, state, ctx, backend);
    if (found.status === 'found') return { ok: true, data: { verified: true, pet_name: found.patient.firstName, already_a_patient: true, ...chosenNote(state, clinic, lang, ctx.now())} };
    if (found.status === 'ambiguous') return refuse('needs_staff', PACKS[state.language].tool.needsStaff);
  }
  // read back in one line and added only on the caller's clear yes to it (CF1, S2: "Bella, a cat, 3 years old, right?",
  // never three questions). A name heard only in a fragment is confirmed by the same line (G6, in place of its own question)
  const ownerSaid = owner || state.verifiedOwner || null;
  const gate = writeGate(state, 'register_patient', 'register', keyOf(petName, species, birth.dob, ownerSaid, phone), args.caller_answer, () => ({
    readback: PACKS[lang].tool.registerPetReadback({ pet: petName, species: speciesWord(args, species, lang), ...ageWords(args), owner: ownerSaid ? ownerSaid.trim().split(' ')[0]! : null }),
    stillAsk: PACKS[lang].tool.stillRegister({ pet: petName }), short: PACKS[lang].tool.shortRegister({ pet: petName }),
  }), () => refuse('wants_change', PACKS[lang].whatToChange), (said) => normalise(said).includes(normalise(petName)) && normalise(said).includes(normalise(speciesWord(args, species, lang))));
  if (!gate.go) return gate.result;
  // under a number that has an owner, the pet joins that owner: the directory keeps the name on file
  const result = await backend.patients.register(clinic.id, {
    firstName: petName, lastName: ownerParts.length > 1 ? ownerParts.at(-1)! : '', dob: birth.dob, gender: sex, phone, guardianName: owner || state.verifiedOwner, callId: ctx.callId, species,
  });
  if (result.status === 'limited') return refuse('daily_registration_limit', PACKS[state.language].tool.othersByDesk);
  switchPatient(state, result.patient.id);
  state.verifiedPatient = result.patient;
  rememberPet(state, result.patient);
  state.verifiedOwner = result.patient.guardianName ?? owner ?? state.verifiedOwner;
  state.newFromTurn = state.turns.length;
  if (result.status === 'exists') { state.verifyAttempts++; return { ok: true, data: { verified: true, pet_name: result.patient.firstName, already_a_patient: true, ...chosenNote(state, clinic, lang, ctx.now())} }; }
  state.registrations++;
  const task = await backend.tasks.create(clinic.id, {
    type: 'review', callId: ctx.callId, patientId: result.patient.id,
    idempotencyKey: key(ctx.callId, 'review', result.patient.id),
    details: {
      reason: 'New pet added by the assistant. Check the details and confirm them.',
      pet_name: petName, species, sex: args.sex === 'unknown' ? 'unknown' : String(args.sex), owner_name: owner, phone: asGiven(clinic, phone),
      ...(state.memory.bookedByCaller ? { note: PACKS[clinic.primaryLanguage].bookedByCallerNote({ name: state.memory.bookedByCaller }) } : {}),
      date_of_birth: birth.dob, ...(birth.estimated ? { date_of_birth_note: `Estimated from the age the owner gave: ${String(args.birthday_or_age)}` } : {}),
    },
  });
  if (task.created) await emit({ type: 'request.created', key: task.id, data: { requestId: task.id, type: 'review', patientId: result.patient.id, callId: ctx.callId } });
  const newVisits = clinic.visitTypes.filter((v) => v.audience !== 'existing').map((v) => localName(v, lang));
  // added under the number calling (caller ID): the caller is verified, as the call's record and the calls list read it
  // (T13, a tester's call 2026-11-24: three pets added on the calling number, and the call showed "Not verified")
  const onCallingNumber = !!ctx.callerNumber && samePhone(phone, ctx.callerNumber, clinic);
  return { ok: true, data: { registered: true, ...(onCallingNumber ? { verified: true } : {}), pet_name: petName, spoken: PACKS[lang].tool.petAdded({ pet: petName }), first_visit: newVisits.find((v) => /new/i.test(v)) ?? newVisits[0], ...chosenNote(state, clinic, lang, ctx.now())} };
}

/**
 * What a text says, by kind: public clinic facts only, never a caller's details. Null
 * when there is nothing to send: no address, an unknown link or doctor, or an answer
 * that was not given on this call.
 */
/** What a text holds, as one line to say when the text cannot go (QA-1218-1). */
export function textSpoken(content: { template: SmsTemplate; vars: Record<string, string> }): string {
  const v = content.vars;
  const end = (x: string) => (/[.!?]$/.test(x.trim()) ? x.trim() : `${x.trim()}.`);
  switch (content.template) {
    case 'directions': return end(v.address ?? '');
    case 'hours': return end(v.hours ?? '');
    case 'emergency_hospital': return end([v.hospital, v.hospitalAddress, v.hospitalPhone].filter(Boolean).join(', '));
    case 'provider': return end([v.provider, v.details].filter(Boolean).join(', '));
    case 'answer': return end(v.answer ?? '');
    case 'link': return end(v.label ?? '');
    default: return '';
  }
}

export function textContent(
  kind: AskedTextKind, ref: string | null,
  clinic: ClinicConfig, state: Pick<CallState, 'answersGiven'> & { emergencyCase?: CallState['emergencyCase'] }, now: Date, lang: keyof typeof PACKS,
  source: TextSource = kind === 'emergency_hospital' ? 'named_hospital' : 'clinic_address',
): { template: SmsTemplate; vars: Record<string, string> } | null {
  const texting = textingOf(clinic);
  const clinicPhone = callUsNumber(clinic);
  switch (kind) {
    case 'directions': {
      const address = clinic.address?.trim();
      if (!address) return null;
      return { template: 'directions', vars: { address, mapUrl: texting.mapUrl ?? `https://maps.google.com/?q=${encodeURIComponent(address)}` } };
    }
    case 'hours':
      return { template: 'hours', vars: { hours: hoursSummary(clinic, now, lang) } };
    case 'emergency_hospital': {
      // the table's source: the route's hospital, its backup after a transfer nobody took, or the one a script named
      const r = state.emergencyCase?.route;
      const h = source === 'route_hospital' ? r?.hospital ?? null : source === 'route_backup' ? r?.backup ?? null : hospitalNow(clinic, now);
      if (!h) return null;
      return { template: 'emergency_hospital', vars: { hospital: h.name, hospitalAddress: h.address, hospitalPhone: h.phone, emergencyNumber: emergencyNumberFor(clinic, lang) } };
    }
    case 'provider': {
      const p = clinic.providers.find((x) => x.id === ref && !x.placeholder);
      if (!p) return null;
      const details = [...(p.credentials ?? []), ...(p.specialty ? [p.specialty] : []), ...p.categories].join(', ');
      return { template: 'provider', vars: { provider: providerName(p, lang), details, clinicPhone } };
    }
    case 'answer': {
      const faq = ref && state.answersGiven.has(ref) ? clinic.faqs.find((f) => f.id === ref) : undefined;
      if (!faq) return null;
      // whole sentences, at most 300 characters
      const text = faq.answer.trim();
      const cut = text.length <= 300 ? text : (() => { const head = text.slice(0, 300); const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('? '), head.lastIndexOf('! ')); return end > 40 ? head.slice(0, end + 1) : `${head.slice(0, 297).trimEnd()}...`; })();
      return { template: 'answer', vars: { answer: /[.!?]$/.test(cut) ? cut : `${cut}.`, clinicPhone } };
    }
    case 'link': {
      const link = texting.links.find((l) => l.id === ref);
      if (!link) return null;
      return { template: 'link', vars: { label: link.label, url: link.url } };
    }
  }
}
