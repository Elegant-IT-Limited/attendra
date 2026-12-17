// SPDX-License-Identifier: AGPL-3.0-only
import { answerAcrossPieces, type CallOutcome, type CallPatient, isClearYes, isMedicalQuestion, type Language, LANGUAGES, newToClinic, normalise, redactSensitive, saysSlot, type Slot, spacedSentences, spokenWords } from '@attendra/core';
import { CallMemory } from './call-memory';
import type { EmergencyCase, EmergencyResult } from './flow/emergency';

export interface Turn { speaker: 'caller' | 'agent'; text: string; startMs: number; endMs: number }

interface PendingBase {
  readback: string;
  seq: number; // one per proposal, so rebooking the same slot later in a call gets a fresh idempotency key
  proposedAtMs: number;
  /** When the read-back was said: the assistant's words after the proposal carried its day and time. Null until then. */
  readbackAtMs: number | null;
  /** The caller was asked once more whether they still want it, after the call moved on to something else (R4). */
  stillAsked?: boolean;
  /** The slot as the read-back must say it (its start, in the clinic's time zone, "today" as of the proposal). */
  when?: { start: Date; timeZone: string; now: Date };
  /** What the assistant has said since the proposal, until the read-back is heard in it. */
  heard?: string;
  /**
   * The pet or patient the change is for, as found when it was proposed: a change read back for one pet stays theirs when
   * the caller turns to another pet, and a yes makes it for the first (REV-3).
   */
  patient?: CallPatient | null;
}

/** A text the assistant offered: what, and where, and when the question was spoken. */
export interface TextOffer { kind: string; ref: string | null; to: 'this' | 'file'; offeredAtMs: number; askedAtMs: number | null; /** An unclear answer was asked about once more (call quality Q2). */ reasked?: boolean }

/** The details a caller gives about who they are, by the names the tools take them in, and how the state line says each. */
const DETAILS: Record<string, string> = {
  owner_name: 'owner\'s name', pet_name: 'pet\'s name', species: 'kind of animal', sex: 'pet\'s sex', birthday_or_age: 'pet\'s age or birthday',
  full_name: 'name', first_name: 'first name', last_name: 'last name', date_of_birth: 'date of birth', gender: 'gender', guardian_name: 'parent or guardian', phone: 'phone',
};
/** The assistant asked whether the pet (or the caller) is new: "Is Biscuit new to us?", "¿Es la primera vez que Biscuit viene?". */
const ASKED_IF_NEW = /\b(new|nuev[oa]s?|primera vez)\b[^.!]*\?/;
/** "Is this for Juniper, or a new pet?" ("¿Es para Juniper, o para una mascota nueva?"): new is one of the choices, so a yes is not it. */
// with or without its comma: Vapi writes the line it said with no comma ("Is this for Rocky or a new pet?"), and a "Yeah.
// Rocky." to it was read as "new", so a pet registered on an earlier call was asked for again (call quality R1, 2026-11-19)
const NEW_AS_CHOICE = /,?\s+(?:or|o|u)\s+(?:a\s+|para\s+una?\s+)?(?:mascota\s+)?(?:new|nuev[oa])\b[^.!]*\?/;

/** The assistant asked whether the animal is in danger now: "Is Ginger in danger right now?", "¿Está en peligro ahora mismo?". */
const ASKED_DANGER = /\b(in danger|danger right now|en peligro|trouble breathing|le cuesta respirar)\b/;
/** A no to it, first: "no", "nope", "she's fine", "not right now", "no, gracias, está bien". */
const DANGER_NO = /^(?:no(?! (?:se|estoy segur[oa]|lo se)\b)|nope|nah|not (?:really|now|right now|at all)|(?:oh )?no(?:,| ) ?(?:she|he|it|they)|(?:she|he|it|they)(?:'?s| is| are|'?re) (?:fine|ok|okay|alright|all right|safe|not in danger|doing (?:fine|well|ok|okay))|para nada|esta bien|(?:el|ella) esta bien)\b/;
/** A yes: "yes", "yeah, she is", "I think so", "sí, ahora mismo". */
const DANGER_YES = /^(?:yes|yeah|yep|yup|i think so|it is|(?:she|he|it|they) (?:is|are)|right now|si|claro|creo que si|ahora mismo)\b/;

// The writes read back by their own tool (a visit change goes through propose_* and commit_pending instead).
export type ConfirmTool = 'register_patient' | 'create_callback' | 'create_refill_request';

// A write read back and waiting for the caller's yes: what it is, the details it was read back with, and when.
export interface ConfirmWrite {
  tool: ConfirmTool;
  kind: 'register' | 'request';
  // One number per read-back (CallState.proposals): a yes answers that read-back only.
  seq: number;
  // The details as read back: the same tool called with other details is a change, and is read back anew.
  key: string;
  // The read-back as the caller heard it.
  readback: string;
  // The read-back once more, shorter, after an answer that was not a yes.
  short: string;
  // "And do you still want me to …?": asked once when the call turned to something else before the answer (R4).
  stillAsk: string;
  // The call's clock when it was read back: the caller's answer is what they say after it.
  askedAtMs: number;
  stillAsked?: boolean;
}

export type PendingChange =
  | (PendingBase & { kind: 'book'; slot: Slot; replacesAppointmentId: string | null; replacesStart?: Date | null;
    /** The vet of the visit a move replaces, as read back (G8: the team may give it to another vet meanwhile). */
    replacesProviderId?: string | null;
    /** A visit given to another pet of the household: cancelled for one, booked for the other, at once (T8). */
    swap?: { fromAppointmentId: string; fromPatient: CallPatient; toPatient: CallPatient } })
  | (PendingBase & { kind: 'cancel'; appointmentId: string; start: Date });

/**
 * Everything the backend knows about one call. GPT-Live keeps the conversation;
 * this keeps the facts that decide what is allowed: who the caller is, what was
 * offered, what is waiting for a yes, and which request is current.
 */
export class CallState {
  readonly turns: Turn[] = [];
  /** The patient this call is about: the caller, or the child or relative they are calling for. */
  verifiedPatient: CallPatient | null = null;
  /** For a pet: the owner's name as the caller gave it when the pet was found. */
  verifiedOwner: string | null = null;
  verifyAttempts = 0;
  /** Details already looked up and not found: the same ones again are not another try, and not another lookup. */
  readonly identitiesTried = new Set<string>();
  /** New patients added on this call: a parent may add two children, nobody adds ten. */
  registrations = 0;
  /** The identity check has found nobody on this call: only then may the assistant add a new patient. */
  notFound = false;
  /**
   * What the caller has said about who they are (the owner's and the pet's names, the kind of animal, its sex and age,
   * the phone), as the latest identity check or registration passed it: asked once, and a correction replaces it.
   */
  readonly known = new Map<string, string>();
  /** Everything the call has established, from the caller's words, the tools and the records: never asked twice (2026-11-14). */
  readonly memory = new CallMemory();
  /** The turn from which the caller's words about being new count: after a pet or patient is found or added, it is about the next one. */
  newFromTurn = 0;
  /** The caller was asked whether the pet is new before any lookup, because they described it (its age, its sex): asked once. */
  askedIfNew = false;
  /** The owner was asked which of their pets on the number the call is for, "or a new pet": "Is it new to us?" is then never asked. */
  askedWhichPet = false;
  /**
   * A number the caller said, read back before it is searched ("That's 303-555-0130?"): its digits, when the read-back
   * was handed to the voice, and when it was said. Their yes confirms it; the digits confirmed are searched from then on.
   */
  phoneReadback: { digits: string; atMs: number; askedAtMs: number | null } | null = null;
  readonly phonesConfirmed = new Set<string>();
  /** Read-backs of a said number that the caller said were wrong: after two, the second way to find the profile. */
  readbacksWrong = 0;
  /**
   * The caller was asked for the last four digits of the number on file and the pet's name (2026-11-15), and why: two
   * wrong read-backs, or a number with no profile. Asked once; only then may verify_caller search by them.
   */
  lastFourAsked: 'wrong_readbacks' | 'no_profile' | null = null;
  /** The numbers (digits) the call found no pets on: a pet is never looked up on one again (CB11, 2026-11-17). */
  readonly numbersWithoutPets = new Set<string>();
  /** After a lookup that found nothing, the whole number was asked for once more (2026-11-18); a second miss goes to the team. */
  numberAskedAgain = false;
  /** The refill request this call made for each pet, and what it says: a follow-up changes it (call quality Q7). */
  readonly refillRequests = new Map<string, { id: string; details: Record<string, string> }>();
  /** The pet was found by the last four digits and its name: the booking tells the team so. */
  foundByLastFour = false;
  /** The digits of a number the caller gave that is not a whole one for the clinic's country: read back once, then kept as given. */
  phoneAsGiven: string | null = null;
  /** A time the caller chose before the pet or patient was found: kept, then read back and booked on a yes once they are. */
  chosen: Slot | null = null;
  /** The number they are calling from can't get texts (abroad, premium, toll-free): no text is offered again. */
  callerNotTextable = false;
  /** Slots the caller has actually been offered. A booking can only use one of these. */
  readonly offered = new Map<string, Slot>();
  /** The latest offer: the slot ids of the last find_slots that offered times. A booking uses one of these only (batch I). */
  offerIds: string[] = [];
  /** A confirmation text this tool call did not send, as `template:reason`, for the call's action record; taken once. */
  textSkipped: string | null = null;
  pending: PendingChange | null = null;
  // A new pet or patient, or a request for the team, read back and waiting for the caller's yes (CF1, in confirm.ts).
  confirmWrite: ConfirmWrite | null = null;
  /**
   * The call's clock at the caller's answer a write last acted on (a request, a pet added, a text): that yes is spent, and
   * never also a yes to a visit change read back before it (CF2: one confirmation per action).
   */
  answerUsedMs = -1;
  // The purposes of the callbacks already taken on this call: asked for again, the caller hears it is noted, with no read-back.
  readonly callbackKeys = new Set<string>();
  /**
   * The plain question about a change still waiting, to go with the result of the tool that just ran: set when the caller
   * turned to another pet with a change read back for the first (REV-3), cleared once it is added. Never call state.
   */
  settleAsk: string | null = null;
  /** The time the caller asked for (HH:MM) that the caller has already heard is not free; null until then (note 45, A3). */
  askedTimeTold: string | null = null;
  /** Patients the caller has heard already have a visit booked, before times for another (once each per call). */
  upcomingSaid = new Set<string>();
  /**
   * The visit the assistant put forward to move instead of booking another ("already has a wellness exam ... move that
   * one, or book another?"): the one a "move it" means when nothing was booked on the call since (flow/visit-pick.ts).
   */
  visitPutForward: string | null = null;
  /**
   * Pets and visits the caller was asked about "move that one, or book another?" (pet id and visit type): once each per
   * call. '*' stands for every one: a replay of many calls into one shared calendar (the demo) never asks it.
   */
  readonly moveOrAddAsked = new Set<string>();
  proposals = 0;
  /** Requests the planner has taken on this call: the first one says "One moment." when it has nothing to say after a second. */
  requestsPlanned = 0;
  /** Bumped on every delegation. Work finishing under an old revision is discarded. */
  revision = 0;
  emergency: { kind: string; atMs: number } | null = null;
  /**
   * The caller said the animal is safe after hearing the emergency script, so the call
   * may go on (a booking for a check-up, say). The emergency stays on the record. Never
   * set for a person in danger; a new emergency later in the call locks it again.
   */
  emergencyCleared = false;
  /** The assistant has said the emergency script (its hospital or number is in the captions): it is never said again unasked. */
  emergencyScriptSaid = false;
  /** The turn that said it: the caller's turns after it are what the backend answers next. */
  emergencyScriptSaidAtTurn: number | null = null;
  /**
   * At a clinic for animals, the bare word "emergency" gets one short question: "Is Ginger in danger right now?". The
   * caller's next words answer it: a yes holds the call as an emergency, a no lets it go on. Asked once per call. (A
   * caller still asking for something after an animal's script gets the next step instead: the team, or an urgent request.)
   */
  dangerQuestion: { atMs: number; askedAtMs: number | null; answered: boolean } | null = null;
  /** An emergency is holding the call: only the script, a transfer, a callback or the end. */
  get emergencyLocked() { return !!this.emergency && !this.emergencyCleared; }
  /**
   * The animal an emergency is about, as far as the call knows it (its name, its kind): after the script, a routine
   * visit for it is still refused, while another pet's needs are answered as usual (2026-11-15).
   */
  emergencyPet: { name: string | null; species: string | null } | null = null;
  /** The on-call transfer an emergency asks for has been queued: it rings once per call. */
  emergencyTransferSent = false;
  /**
   * An animal's emergency, as the state machine has it (flow/emergency.ts, batch 1b): flagged, asked, escalated or cleared.
   * Null until a red flag. While it is flagged or asked, a routine visit for that pet waits for the caller's answer.
   */
  emergencyCase: EmergencyCase | null = null;
  /** Notes for the team from an emergency the caller cleared ("Owner reported ... earlier on this call."): on the booking and the request. */
  emergencyNotes: string[] = [];
  /** How the call's emergency ended, for the Calls page. */
  emergencyResult: EmergencyResult | null = null;
  // The words of the emergency script the voice was given, still to be said: every tool's result is these words until
  // they are said (final paid run: a tool's own line was spoken in place of the hospital).
  emergencyScriptWords: string | null = null;
  // When a tool was refused with those words as its only words (the call's clock): once the voice has spoken after it, it
  // has given the script, in whatever words the captions hold (review, LC-1)
  emergencyScriptGivenAtMs: number | null = null;
  // What carries that script when the voice says it: the hospitals' names and the emergency number (review, LC-1)
  emergencyScriptKeys: string[] = [];
  /** The hospital's details were texted on this call: once only. */
  emergencyTextSent = false;
  /** The last tool refusal (its reason code): what "why?" is answered with (flow/guards.ts). */
  lastRefusal: { code: string; atTurn: number } | null = null;
  /** Every tool's result on this call, by name and code: what the assistant may say happened (the claim guard). */
  toolLog: { name: string; ok: boolean; error: string | null }[] = [];
  /** Lines the guards say once a call: a claim corrected, side talk, the recording answer. */
  readonly guardsSaid = new Set<string>();
  /**
   * The turn at which the medical line (a question: a visit or a call back?) was due, or null. Until a caller turn
   * after it, a callback, a refill request or a booking is not taken (the owner's live rerun, 2026-11-26).
   */
  medicalOfferAt: number | null = null;
  markMedicalOffer() { this.medicalOfferAt = this.turns.length - 1; }
  /** The caller turn that brought the medical line, when it began after `at`: its answer is the medical offer's. */
  medicalTurnAfter(at: number | null): Turn | null {
    const m = this.medicalOfferAt;
    if (at === null || m === null) return null;
    const turn = this.turns.slice(0, m + 1).reverse().find((t) => t.speaker === 'caller');
    return turn && turn.startMs > at ? turn : null;
  }
  /**
   * The caller's answer to a question asked at `at` (a read-back, a text offer, the reminder offer). Once the medical line
   * came after it, only the words said before the medical question in that turn answer it ("Yes." of "Yes. Also, how
   * much Benadryl can I give her?"); every later yes answers the medical offer, never the earlier question (send-back,
   * 2026-11-26: "Sure." to the medical offer booked the read-back).
   */
  answerAfter(at: number | null): string {
    const turn = this.medicalTurnAfter(at);
    if (!turn) return this.latestCallerWordsAfter(at);
    const parts = turn.text.split(/(?<=[.!?,;])\s+/);
    const lead: string[] = [];
    for (const part of parts) { if (isMedicalQuestion(part, { quantities: false })) break; lead.push(part); }
    return lead.length === parts.length ? '' : lead.join(' ').trim();
  }
  get medicalOfferOpen() { const at = this.medicalOfferAt; return at !== null && !this.turns.slice(at + 1).some((t) => t.speaker === 'caller'); }
  /** Staff pressed End call: the record says so, not that the assistant hung up on its own. */
  endedByStaff = false;
  /** Answers that ran past the 60 s limit and were apologised for: counted on the call row (migration 0044). */
  answerTimeouts = 0;
  /** The call is being ended for the caller's language: the goodbye has been said and nothing is planned after it. */
  endedForAbuse = false;
  /** The clinic's assistant is paused (its plan): the caller hears a short line and goes to the team, or the call ends. */
  answeringPaused = false;
  /** A request for the team (a callback, a refill) was made on this call. */
  requestMade = false;
  /** How often the assistant was told to make the callback it had promised. */
  promiseNudges = 0;
  /** The caller said they are returning a call from this number: told once that it may not have come from the clinic. */
  returnedCall = false;
  /** The caller turn last checked for a push on the rules, and how many reminders the call has had. */
  securityTurn = -1;
  securityNotes = 0;
  /** Nothing more is planned once the call is being ended, by staff, for abuse, or because the assistant is paused. */
  get ending(): boolean { return this.endedByStaff || this.endedForAbuse || this.answeringPaused; }
  /** Every emergency kind already answered, so a new kind (bleeding after chest pain) is answered too. */
  readonly emergencyKinds = new Set<string>();
  /**
   * The language the caller is being answered in: the clinic's primary language until
   * the caller's own words say otherwise. Read-backs, texts and the emergency script
   * follow it.
   */
  language: Language = 'en';
  /** A text waiting for the caller's yes. A new offer replaces it; an emergency clears it. */
  textOffer: TextOffer | null = null;
  /** What this call has changed so far, in the words read back ("booked ...", "cancelled ..."), so the backend never looks for it again or doubts it. */
  readonly done: string[] = [];
  /** The FAQ answers given on this call, by id: only those may be texted. */
  readonly answersGiven = new Set<string>();
  /** Texts sent on this call after a yes; confirmations do not count. */
  textsSent = 0;
  /** Where on the call the last yes to a text was asked: an offer counts once. */
  lastTextConsentMs = -1;
  /** After a booking, the question about reminder texts: asked once, answered once. */
  reminderOffer: { patientId: string; offeredAtMs: number; askedAtMs: number | null } | null = null;
  remindersAsked = false;
  /** When the caller last heard "still checking" on this call (wall clock), so a wait soon after does not say it again. */
  heldAtMs: number | null = null;
  /** How many times the assistant had to be told to answer a caller left waiting in silence. */
  silenceNudges = 0;
  /** Caller turns with insults or threats in them, and the last such turn (each counts once). */
  abuse = 0;
  abuseTurn = -1;
  /** Every value but no_audio, which only the recorder sets (core CALL_OUTCOMES, recordedOutcome). */
  outcome: Exclude<CallOutcome, 'no_audio'> = 'abandoned';
  /**
   * How an answer to a read-back or a number question is read: from the caller's latest piece (false, the planner path
   * today), or from every piece since the question, the latest that decides (true: the tools path, batch 1a). A yes
   * followed by "hello, are you there?" then counts.
   */
  answersAcrossPieces = false;
  /** Tokens each text model used on this call (the planner's rounds, a delegated Responses model), for its cost row. */
  readonly modelTokens: Record<string, { input: number; cached: number; output: number }> = {};
  /** A text model ran with priority processing on this call: its tokens cost twice the list price. */
  fastTier = false;

  /** Keeps what a caller said about who they are, from an identity check's or a registration's arguments. */
  remember(args: Record<string, unknown>) {
    for (const [key, label] of Object.entries(DETAILS)) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) this.known.set(label, value.trim());
    }
  }

  /**
   * Whether the caller has said the pet (or they) are new to the clinic, by their own words since the last pet or patient
   * was found or added: 'new' ("she's new", yes to "Is Hazel new?", or "a new one" when asked which pet), 'on_file' when they said it may be on file after
   * all, the latest of those, or null.
   */
  saidNew(): 'new' | 'on_file' | null {
    for (let i = this.turns.length - 1; i >= this.newFromTurn; i--) {
      const turn = this.turns[i]!;
      if (turn.speaker !== 'caller') continue;
      const said = newToClinic(turn.text);
      if (said) return said;
      const asked = normalise(this.turns.slice(0, i).reverse().find((t) => t.speaker === 'agent')?.text ?? '');
      // asked which pet, "or a new pet": a yes picks the pet named, and "a new one" ("una nueva") is new
      if (NEW_AS_CHOICE.test(asked)) { if (/\b(new|nuev[oa])\b/.test(normalise(turn.text))) return 'new'; continue; }
      // a yes that names a pet on the number ("Yeah, Rocky") picks that pet: it is never "new"
      const words = new Set(normalise(turn.text).split(/[^\p{L}\p{N}]+/u).filter(Boolean));
      if (this.memory.pets.some((p) => { const w = normalise(p).split(/[^\p{L}\p{N}]+/u).filter(Boolean); return w.length > 0 && w.every((x) => words.has(x)); })) continue;
      if (ASKED_IF_NEW.test(asked) && isClearYes(turn.text, LANGUAGES)) return 'new';
    }
    return null;
  }

  /** Whether the assistant has asked if the pet (or they) are new since the last one was found or added. */
  askedWhetherNew(): boolean {
    return this.turns.slice(this.newFromTurn).some((t) => t.speaker === 'agent' && ASKED_IF_NEW.test(normalise(t.text)));
  }

  /** What the caller has said since the last pet or patient was found or added. */
  callerWordsSinceFound(): string {
    return this.turns.slice(this.newFromTurn).filter((t) => t.speaker === 'caller').map((t) => t.text).join(' ');
  }

  /**
   * Each piece of speech on the call's timeline, for the longest wait (core maxGapMs): every caller piece on its own,
   * the assistant's words joined while it keeps talking. The turns join a speaker's pieces, which hid a silence the
   * caller broke themselves ("Can you hear me?"; T4, a tester's call 2026-11-24). No words are kept here.
   */
  readonly speech: { speaker: Turn['speaker']; text: string; startMs: number; endMs: number; words?: number }[] = [];

  /** Transcript deltas arrive in fragments; consecutive fragments from one speaker join into one turn. */
  addTranscript(speaker: Turn['speaker'], delta: string, startMs: number, endMs: number) {
    const piece = this.speech.at(-1);
    if (speaker === 'agent' && piece?.speaker === 'agent') piece.endMs = Math.max(piece.endMs, endMs);
    // a caller's piece keeps how many words it had (never the words), for a turn kept open past them (T4)
    else this.speech.push({ speaker, text: '', startMs, endMs, ...(speaker === 'caller' ? { words: spokenWords(delta) } : {}) });
    const last = this.turns.at(-1);
    // The read-back is said when the assistant's words since the proposal carry the slot's day and time, across
    // fragments and turns (batch 1c): "I found Biscuit" after a proposal is not a read-back, and a yes to it books nothing
    if (speaker === 'agent' && this.pending && this.pending.readbackAtMs === null && endMs > this.pending.proposedAtMs) {
      const p = this.pending;
      p.heard = `${p.heard ?? ''} ${delta}`.slice(-800);
      if (!p.when || saysSlot(p.heard, p.when.start, p.when.timeZone, p.when.now)) p.readbackAtMs = Math.max(startMs, p.proposedAtMs);
    }
    // an emergency line (the question, the route, the sign question): the caller's answer is what comes after it is said
    const c = this.emergencyCase;
    if (speaker === 'agent' && c && c.saidAtMs === null && endMs > c.sentAtMs) {
      c.saidAtMs = Math.max(startMs, c.sentAtMs);
      if (c.stage === 'flagged') c.stage = 'asked';
    }
    // the same for a text offer: the question is the first thing said after it
    if (speaker === 'agent' && this.textOffer && this.textOffer.askedAtMs === null && endMs > this.textOffer.offeredAtMs) {
      this.textOffer.askedAtMs = Math.max(startMs, this.textOffer.offeredAtMs);
    }
    if (speaker === 'agent' && this.reminderOffer && this.reminderOffer.askedAtMs === null && endMs > this.reminderOffer.offeredAtMs) {
      this.reminderOffer.askedAtMs = Math.max(startMs, this.reminderOffer.offeredAtMs);
    }
    if (last && last.speaker === speaker) {
      last.text = `${last.text}${delta.startsWith(' ') || last.text.endsWith(' ') ? '' : ' '}${delta}`.replace(/\s+/g, ' ');
      last.endMs = endMs;
    } else {
      this.turns.push({ speaker, text: delta.trim(), startMs, endMs });
    }
    // the assistant's sentences, one space apart, as they were said ("smoothly.This demo call ends", T9)
    if (speaker === 'agent') this.turns.at(-1)!.text = spacedSentences(this.turns.at(-1)!.text);
    // a card or social security number is never kept, shown or sent on, by either side
    const turn = this.turns.at(-1)!;
    turn.text = redactSensitive(turn.text);
    if (speaker === 'agent' && this.phoneReadback && this.phoneReadback.askedAtMs === null && endMs > this.phoneReadback.atMs) {
      this.phoneReadback.askedAtMs = Math.max(startMs, this.phoneReadback.atMs);
    }
    // the danger question counts as asked once the assistant's words actually ask it, not on any reply after the note
    const q = this.dangerQuestion;
    if (speaker === 'agent' && q && q.askedAtMs === null && endMs > q.atMs && ASKED_DANGER.test(normalise(turn.text))) q.askedAtMs = Math.max(startMs, q.atMs);
  }

  /** Whether the caller said yes to the read-back of these digits since it was said. */
  confirmedReadback(digits: string): boolean {
    const r = this.phoneReadback;
    if (!r || r.digits !== digits || r.askedAtMs === null) return false;
    return isClearYes(this.latestCallerWordsAfter(r.askedAtMs), LANGUAGES);
  }

  /** The caller's answer to the danger question, once: yes (in danger), no, or something else (they moved on). Null until they answer. */
  answerToDangerQuestion(): 'yes' | 'no' | 'other' | null {
    const q = this.dangerQuestion;
    if (!q || q.askedAtMs === null || q.answered) return null;
    const said = normalise(this.latestCallerWordsAfter(q.askedAtMs));
    if (!said) return null;
    q.answered = true;
    // only an answer to that question: when the assistant has said something else since ("Is it the number you're
    // calling from?"), a "yes" is about that, never about danger (a test run locked a booking on it)
    const lastAgent = [...this.turns].reverse().find((t) => t.speaker === 'agent');
    // the last question the assistant asked, not anything earlier in the same breath
    const questions = normalise(lastAgent?.text ?? '').match(/[^.!?]*\?/g) ?? [];
    if (!ASKED_DANGER.test(questions.at(-1) ?? '')) return 'other';
    if (DANGER_NO.test(said)) return 'no';
    if (DANGER_YES.test(said)) return 'yes';
    return 'other';
  }

  /**
   * The caller's latest words after the read-back began, for the confirmation check.
   * Only the latest: "hmm, maybe" followed later by a clear "yes" is a yes, and a
   * "yeah" said before the read-back never counts. Sounds the transcriber marks in
   * brackets ([breath], [clear throat]) are not words, so they change nothing.
   */
  answerToReadback(): string {
    const at = this.pending?.readbackAtMs;
    if (at === null || at === undefined) return '';
    if (this.medicalTurnAfter(at)) return this.answerAfter(at);
    const said = this.turns
      .filter((t) => t.speaker === 'caller' && t.startMs > at)
      .map((t) => t.text.replace(/\[[^\]]*(\]|$)/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return this.answersAcrossPieces ? answerAcrossPieces(said, LANGUAGES) : said.at(-1) ?? '';
  }

  /** The caller's latest words since the text offer was asked, like answerToReadback. */
  answerToTextOffer(): string {
    return this.answerAfter(this.textOffer?.askedAtMs ?? null);
  }

  /**
   * When the assistant offered a text on its own (the emergency script ends with one),
   * before any send_text: the start of its latest turn that mentions a text, among its
   * last two, or null. The caller's answer after it is the consent.
   */
  spokenTextOfferMs(marker: RegExp): number | null {
    const agent = this.turns.filter((t) => t.speaker === 'agent').slice(-2).reverse();
    return agent.find((t) => marker.test(t.text))?.startMs ?? null;
  }

  /**
   * The caller's words in turns still going when `at` came: an answer they started over the question, just before it was
   * said ("está vomitando" began 1.3 s before "¿Sigue siendo una emergencia?" and ran on after it; call quality Q9).
   */
  callerWordsEndingAfter(at: number | null): string {
    if (at === null) return '';
    const said = this.turns.filter((t) => t.speaker === 'caller' && t.endMs > at)
      .map((t) => t.text.replace(/\[[^\]]*(\]|$)/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
    return this.answersAcrossPieces ? answerAcrossPieces(said, LANGUAGES) : said.at(-1) ?? '';
  }

  latestCallerWordsAfter(at: number | null): string {
    if (at === null) return '';
    const said = this.turns
      .filter((t) => t.speaker === 'caller' && t.startMs > at)
      .map((t) => t.text.replace(/\[[^\]]*(\]|$)/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    return this.answersAcrossPieces ? answerAcrossPieces(said, LANGUAGES) : said.at(-1) ?? '';
  }

  /** What one side said in its last few turns. */
  lastTurn(speaker: 'caller' | 'agent', count = 1): string {
    return this.turns.filter((t) => t.speaker === speaker).slice(-count).map((t) => t.text).join(' ');
  }

  /** The last stretch of caller speech, for the emergency guardrail's rolling window. */
  recentCallerText(chars = 240): string {
    const text = this.turns.filter((t) => t.speaker === 'caller').slice(-3).map((t) => t.text).join(' ');
    return text.slice(-chars);
  }

  lastMs(): number {
    return this.turns.at(-1)?.endMs ?? 0;
  }

  /**
   * The whole state as one JSON document (batch 1a): every field, with its Maps, Sets and dates kept, so a call can be
   * handed to another process, persisted per turn, or answered by a stateless engine (Vapi's tool calls) from the same
   * object. `fromJSON` gives back an equal state.
   */
  toJSON(): CallStateDocument {
    return { v: 1, state: encode(this) as Record<string, unknown> };
  }

  static fromJSON(doc: CallStateDocument): CallState {
    if (doc?.v !== 1) throw new Error('unknown call state version');
    const state = new CallState();
    for (const [k, v] of Object.entries(doc.state)) (state as unknown as Record<string, unknown>)[k] = decode(v);
    return state;
  }
}

/** A call state as JSON: version 1. */
export interface CallStateDocument { v: 1; state: Record<string, unknown> }

/** Maps, Sets, dates and the call memory, as JSON that `decode` turns back into the same objects. */
function encode(v: unknown): unknown {
  if (v instanceof Date) return { $date: v.toISOString() };
  if (v instanceof Map) return { $map: [...v].map(([k, x]) => [encode(k), encode(x)]) };
  if (v instanceof Set) return { $set: [...v].map(encode) };
  if (v instanceof CallMemory) return { $memory: encodeFields(v) };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') return encodeFields(v);
  return v;
}
const encodeFields = (o: object) => Object.fromEntries(Object.entries(o).map(([k, x]) => [k, encode(x)]));
function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  if (typeof o.$date === 'string') return new Date(o.$date);
  if (Array.isArray(o.$map)) return new Map((o.$map as [unknown, unknown][]).map(([k, x]) => [decode(k), decode(x)]));
  if (Array.isArray(o.$set)) return new Set((o.$set as unknown[]).map(decode));
  if (o.$memory && typeof o.$memory === 'object') {
    const memory = new CallMemory();
    for (const [k, x] of Object.entries(o.$memory as Record<string, unknown>)) (memory as unknown as Record<string, unknown>)[k] = decode(x);
    return memory;
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, decode(x)]));
}
