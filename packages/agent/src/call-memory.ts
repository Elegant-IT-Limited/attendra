// SPDX-License-Identifier: AGPL-3.0-only
import { type ClinicConfig, extractFacts, type Language, localDateOf, localName, PACKS, providerName, type SaidDay, type SaidTime, soundsLike, heardNumber, normalise, weekdayOf } from '@attendra/core';

/** Where a fact came from: the caller's own words, a tool's arguments, the clinic's records, or the planner model's reading of the call (the intent). */
export type FactSource = 'caller' | 'tool' | 'record' | 'model';
export interface Fact<T> { value: T; source: FactSource; atTurn: number }

/** The facts the call memory holds, by name. */
export interface MemoryFacts {
  /** The number the pet's profile is under: its digits, whether it was read back and said yes to, whether it is the caller ID. */
  number: { digits: string; readBack: boolean; callerId: boolean };
  /** The name the caller gave for themselves. Never compared or revealed here: the backend does that (item 2). */
  saidName: string;
  petName: string;
  species: string;
  sex: 'female' | 'male';
  age: string;
  intent: 'book' | 'move' | 'cancel' | 'question';
  visitType: string;
  vet: string;
  /** null: the caller said any day is fine. */
  day: SaidDay | null;
  time: SaidTime;
}

/**
 * The kinds of question a tool result asks the caller (G5): a read-back of a change, which pet, which visit, which of the
 * times offered, a text or a request offered, a number read back, whether the pet is new, one of a new pet's details,
 * which week, a name heard in a fragment, the reminder texts.
 */
export type AskKind = 'readback' | 'which_pet' | 'which_visit' | 'slot_offer' | 'text_offer' | 'request_offer' | 'number_readback' | 'is_new' | 'pet_detail' | 'which_week' | 'confirm_name' | 'reminder_offer';

/** The action a yes to the question would do, and the tool that does it: the read-back's change, the text, the request. */
export interface PendingAction {
  tool: string;
  kind: 'book' | 'move' | 'cancel' | 'swap' | 'text' | 'request' | 'reminder' | 'register';
  /** The read-back's proposal number (CallState.pending.seq): a yes answers that proposal only. */
  seq?: number;
  /** The read-back as the caller heard it. */
  readback?: string;
  /** The pet or patient the change is for. */
  patientId?: string;
}

/**
 * The question the caller was asked last, as the tool result that asked it set it (G5, foundation 2026-11-29 1.1): rules
 * read this, never the transcript or the assistant's own sentence. A newer question replaces it; an answer that settles
 * it (the change made, the offer taken or turned down) clears it.
 */
export interface AskedQuestion {
  kind: AskKind;
  /** What the caller can pick from: slot ids, pet names, visit ids, the text's kind, the digits read back. */
  options: string[];
  /** The call's clock (ms) when the result that asked it came back: the caller's answer is what they say after it. */
  askedAt: number;
  /** The call's turn count then. */
  atTurn: number;
  pendingAction: PendingAction | null;
  /** The tool whose result asked it. */
  tool: string;
}

/**
 * What this call has established, so nothing is asked twice (2026-11-14): filled from the caller's own words (by closed
 * word lists, in memory-words), from the arguments the tools were given, and from what the records said. A later value
 * replaces an earlier one: a correction ("no, it's a cat") wins at once. The planner reads it every turn (memoryLine) and
 * the tools fill a missing argument from it (fillFromMemory).
 */
export class CallMemory {
  private readonly facts = new Map<keyof MemoryFacts, Fact<unknown>>();
  /** How the caller is known: by caller ID, or by a spoken number whose owner on file matched the name they gave. */
  verified: 'caller_id' | 'name_match' | null = null;
  /** The owner's first name on file: set only once verified, and never printed before. */
  owner: string | null = null;
  /**
   * The one name check on a number the caller said (its digits): matched, not matched (they may still book; nothing from
   * the record is said, and the booking carries a note for the team), no owner on file, or not given after "And the owner's name on that profile?" (vet).
   */
  nameCheck: { digits: string; result: 'match' | 'no_match' | 'no_owner' | 'not_given'; name?: string | null } | null = null;
  /** The names checked on the call's earlier numbers: a name checked on one number is never taken for another. */
  namesChecked: { digits: string; name: string }[] = [];
  /** "This Wednesday, November 4, or Wednesday, November 11?" was asked: once per call. */
  whichWeekAsked = false;
  /** The caller's day was a bare weekday ("Thursday", "el viernes"): no month, date, holiday or week count with it. */
  dayBare = false;
  /** The number the name question was asked for: asked once per number. */
  nameAskedFor: string | null = null;
  /** The caller was thanked by the owner's name on file: once a call (the pick question or the pet found). */
  greeted = false;
  /** The first names of the pets on the number, as the records list them. */
  pets: string[] = [];
  /** The visit booked (or moved to) on this call, for a time-only move ("make it 4:40") that keeps its day. */
  visit: { appointmentId: string; start: Date; visitTypeId: string; providerId: string } | null = null;
  /** The call's turn count when that visit was booked or moved to: "it" after it means that visit (flow/visit-pick.ts). */
  visitAtTurn: number | null = null;
  moved: { from: Date; to: Date } | null = null;
  /** The question the caller was asked last, and what a yes to it would do (G5). Null when nothing waits for an answer. */
  asked: AskedQuestion | null = null;

  set<K extends keyof MemoryFacts>(key: K, value: MemoryFacts[K], source: FactSource, atTurn = 0) {
    this.facts.set(key, { value, source, atTurn });
  }

  get<K extends keyof MemoryFacts>(key: K): MemoryFacts[K] | undefined {
    return this.facts.get(key)?.value as MemoryFacts[K] | undefined;
  }

  fact<K extends keyof MemoryFacts>(key: K): Fact<MemoryFacts[K]> | undefined {
    return this.facts.get(key) as Fact<MemoryFacts[K]> | undefined;
  }

  has(key: keyof MemoryFacts): boolean {
    return this.facts.has(key);
  }

  forget(key: keyof MemoryFacts) {
    this.facts.delete(key);
  }

  /** The caller's latest turn, read by the closed word lists of the call's language: the facts it says replace older ones. */
  fromCaller(text: string, lang: Language, clinic: ClinicConfig, today: string, atTurn: number) {
    const animals = clinic.providers.flatMap((p) => p.categories);
    const said = extractFacts(text, lang, { today, animals });
    if (said.species) this.set('species', said.species, 'caller', atTurn);
    if (said.sex) this.set('sex', said.sex, 'caller', atTurn);
    if (said.age) this.set('age', said.age, 'caller', atTurn);
    // the planner model's reading of the intent wins; the word lists are the fallback when it gave none (a timeout)
    if (said.intent && this.fact('intent')?.source !== 'model') this.set('intent', said.intent, 'caller', atTurn);
    if (said.day !== undefined) {
      this.set('day', said.day, 'caller', atTurn);
      this.dayBare = !QUALIFIED_DAY.test(normalise(text));
    }
    if (said.time) this.set('time', said.time, 'caller', atTurn);
    const vet = vetNamed(text, clinic);
    if (vet) this.set('vet', vet, 'caller', atTurn);
    else if (said.anyVet) this.forget('vet');
  }

  /** What the caller wants from this call, as the planner model read the conversation on a request it planned. */
  fromModel(intent: MemoryFacts['intent'], atTurn: number) {
    this.set('intent', intent, 'model', atTurn);
  }

  /** What a tool was given: the planner passes what the caller said, so those are facts of the call too. */
  fromToolArgs(name: string, args: Record<string, unknown>, clinic: ClinicConfig, callerNumber: string | null, atTurn: number) {
    const text = (k: string) => (typeof args[k] === 'string' && (args[k] as string).trim() ? (args[k] as string).trim() : null);
    if (name === 'verify_caller' || name === 'register_patient') {
      const owner = text('owner_name') ?? text('full_name');
      if (owner) this.set('saidName', owner, 'tool', atTurn);
      const pet = text('pet_name');
      if (pet) this.set('petName', pet, 'tool', atTurn);
      // a value the memory filled in is the caller's own still: passed back, it keeps who said it
      const keep = <K extends 'species' | 'sex' | 'age'>(k: K, v: MemoryFacts[K]) => { if (this.get(k) !== v) this.set(k, v, 'tool', atTurn); };
      const species = text('species');
      if (species) keep('species', species.toLowerCase());
      const sex = text('sex');
      if (sex === 'female' || sex === 'male') keep('sex', sex);
      const age = text('birthday_or_age');
      if (age) keep('age', age);
      const phone = text('phone');
      if (phone) {
        const digits = heardNumber(clinic, phone).replace(/\D/g, '');
        const current = this.get('number');
        if (current?.digits !== digits) this.set('number', { digits, readBack: false, callerId: !!callerNumber && callerNumber.replace(/\D/g, '') === digits }, 'tool', atTurn);
      } else if (callerNumber && !this.has('number')) {
        this.set('number', { digits: callerNumber.replace(/\D/g, ''), readBack: false, callerId: true }, 'tool', atTurn);
      }
    }
    if (name === 'find_slots') {
      // only a visit the clinic has: one it does not offer (grooming, not_offered) is never filled into the next search
      const visit = text('visit_type_id');
      if (visit && clinic.visitTypes.some((v) => v.id === visit)) this.set('visitType', visit, 'tool', atTurn);
      const vet = text('provider_id');
      if (vet) this.set('vet', vet, 'tool', atTurn);
      const day = text('from_date');
      // "next Wednesday" that could be either week stays the caller's until it has been asked about
      const either = this.fact('day');
      const unasked = either?.source === 'caller' && !!either.value && 'either' in either.value && !this.whichWeekAsked;
      if (day && !unasked) this.set('day', { date: day }, 'tool', atTurn);
      const time = text('from_time');
      const mode = text('time_mode');
      // a time the planner passed keeps the caller's own reading of it ("after 3" or "at 3"), or the planner's (after, with none)
      if (time && this.get('time')?.time !== time) this.set('time', { time, mode: mode === 'before' || mode === 'around' || mode === 'at' ? mode : 'after' }, 'tool', atTurn);
    }
  }

  /** The name the caller gave when it did not match the owner on file, for the team's note on a booking; null otherwise. */
  get bookedByCaller(): string | null {
    return this.nameCheck?.result === 'no_match' ? this.get('saidName')?.split(/\s+/)[0] ?? null : null;
  }

  /** The digits read back and said yes to. */
  confirmNumber(digits: string) {
    const n = this.fact('number');
    if (n && n.value.digits === digits && !n.value.readBack) this.set('number', { ...n.value, readBack: true }, n.source, n.atTurn);
  }
}

/** A vet the caller named ("with Dr. Ruiz", "la doctora Patel"), matched by sound to the clinic's own; null when none. */
function vetNamed(text: string, clinic: ClinicConfig): string | null {
  const t = normalise(text);
  let found: string | null = null;
  for (const m of t.matchAll(/\b(?:dr\.?|doctor|doctora|dra\.?)\s+([\p{L}'-]{2,})/gu)) {
    const said = m[1]!;
    const vet = clinic.providers.find((p) => p.kind !== 'room' && normalise(p.name).split(/\s+/).some((part) => part.length > 1 && soundsLike(said, part)));
    if (vet) found = vet.id;
  }
  return found;
}

/**
 * A missing or null argument the call memory has is filled from it, before the arguments are checked: the planner
 * never has to ask again for what the caller already said. A value the planner passed is never replaced. Returns the
 * arguments and the names of those filled (logged, never their values).
 */
/**
 * A weekday said with more than itself: a month or a date ("Friday the 27th", "el viernes 2 de octubre"), a holiday
 * ("the Friday after Thanksgiving"), a week count ("Friday after next", "in two weeks"). Its date may be weeks out, so
 * the model's date for it is not corrected to the nearest one.
 */
const QUALIFIED_DAY = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre|thanksgiving|christmas|easter|holiday|new year|accion de gracias|navidad|feriado|after next|weeks?|semanas?|month|mes|the \d{1,2}(?:st|nd|rd|th)?(?![:\d])|\d{1,2}(?:st|nd|rd|th)|el \d{1,2}(?![:\d]))\b/;

export function fillFromMemory(name: string, rawArgs: unknown, memory: CallMemory, opts: { industry: string; verifiedPatient: boolean; callerNumber: string | null; ownerOnFile?: string | null; timeZone?: string; petFactsFrom?: number }): { args: unknown; filled: string[] } {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return { args: rawArgs, filled: [] };
  const args = { ...(rawArgs as Record<string, unknown>) };
  const filled: string[] = [];
  const empty = (k: string) => args[k] === null || args[k] === undefined || (typeof args[k] === 'string' && !(args[k] as string).trim());
  const fill = (k: string, value: unknown) => { if (value !== undefined && value !== null && empty(k)) { args[k] = value; filled.push(k); } };
  const pets = opts.industry === 'vet';
  const number = memory.get('number');
  // a number the caller said (never the caller ID: phone null already means that one)
  const spoken = number && !number.callerId ? `+${number.digits}` : undefined;
  if (name === 'register_patient' && pets) {
    // a new pet's kind, sex and age only as the caller said them since the last pet was found or added: never the pet
    // before it (its record's kind, or what was passed for it), so a second pet is never registered with the first's
    // details (T1, a tester's call 2026-11-24: "Perdón" and "Sí, eso" became "a dog" and an age)
    const said = <K extends 'species' | 'sex' | 'age'>(k: K) => { const f = memory.fact(k); return f?.source === 'caller' && f.atTurn >= (opts.petFactsFrom ?? 0) ? f.value : undefined; };
    fill('species', said('species'));
    fill('sex', said('sex'));
    fill('birthday_or_age', said('age'));
    // the owner on file of a known number, else the name the caller gave
    fill('owner_name', opts.ownerOnFile ?? memory.get('saidName'));
    fill('phone', spoken);
  }
  if (name === 'verify_caller' && pets) {
    fill('phone', spoken);
    fill('species', memory.get('species'));
    // never the pet's name: pet_name null asks for the pets on the number, and a name the caller gave is passed by the planner
  }
  if (name === 'find_slots') {
    // only what the caller said: a day or a vet the planner passed before and leaves out now is one it no longer means
    const said = <K extends 'day' | 'time' | 'vet'>(k: K) => { const f = memory.fact(k); return f?.source === 'caller' ? f.value : undefined; };
    // "make it 4:40" after a booking or a move on this call: a time with no new day keeps the visit's day
    const time = memory.fact('time');
    const dayFact = memory.fact('day');
    const timeOnly = time?.source === 'caller' && (!dayFact || dayFact.source !== 'caller' || dayFact.atTurn < time.atTurn);
    if (memory.get('intent') === 'move' && memory.visit && timeOnly && opts.timeZone) fill('from_date', localDateOf(memory.visit.start, opts.timeZone));
    const day = said('day');
    if (day && 'date' in day) fill('from_date', day.date);
    // the caller's "Thursday" is the clinic clock's Thursday: a date on that weekday in another week is the model's own
    // calendar, never the caller's (live runs booked Thursday, November 12 for "Thursday" on Monday, September 28)
    const passed = typeof args.from_date === 'string' ? args.from_date : null;
    if (day && 'date' in day && memory.dayBare && passed && /^\d{4}-\d{2}-\d{2}$/.test(passed) && passed !== day.date && weekdayOf(passed) === weekdayOf(day.date)) {
      args.from_date = day.date;
      filled.push('from_date');
    }
    fill('from_time', said('time')?.time);
    fill('visit_type_id', memory.get('visitType'));
    fill('provider_id', said('vet'));
  }
  if (name === 'propose_booking' && memory.get('intent') === 'move' && memory.visit) fill('replaces_appointment_id', memory.visit.appointmentId);
  return { args, filled };
}

/** Each fact said once, for the planner: what the call memory holds, without the owner's name until the caller is verified. */
export function memoryLine(memory: CallMemory, clinic: ClinicConfig, lang: Language = 'en'): string | null {
  const parts: string[] = [];
  const number = memory.get('number');
  if (number) parts.push(`number ending ${number.digits.slice(-4)}${number.callerId ? ' (caller ID)' : number.readBack ? ' (read back, yes)' : ''}`);
  if (memory.verified) parts.push(memory.verified === 'caller_id' ? 'verified by caller ID' : 'verified: the name they gave matches the owner on file');
  if (memory.verified && memory.owner) parts.push(`owner ${memory.owner}`);
  else if (memory.get('saidName')) parts.push(`the caller said their name is ${memory.get('saidName')}`);
  if (memory.pets.length) parts.push(`pets on this number: ${memory.pets.join(', ')}`);
  const pet = [memory.get('petName'), memory.get('species'), memory.get('sex'), memory.get('age')].filter(Boolean);
  if (pet.length) parts.push(`this call is about: ${pet.join(', ')}`);
  const intent = memory.get('intent');
  const visitType = clinic.visitTypes.find((v) => v.id === memory.get('visitType'));
  const want = [
    intent && intent !== 'question' ? ({ book: 'book', move: 'move a visit', cancel: 'cancel a visit' } as const)[intent] : null,
    visitType ? `a ${localName(visitType, 'en').toLowerCase()}` : null,
  ].filter(Boolean).join(' ');
  const day = memory.get('day');
  const time = memory.get('time');
  const vet = clinic.providers.find((p) => p.id === memory.get('vet'));
  const when = [
    day === null ? 'any day' : day && 'date' in day ? PACKS.en.fullDay(day.date) : day ? `either ${PACKS.en.fullDay(day.either[0])} or ${PACKS.en.fullDay(day.either[1])} (ask which, once)` : null,
    time ? `${time.mode === 'after' ? 'after' : time.mode === 'before' ? 'before' : 'around'} ${time.time}` : null,
    vet ? `with ${providerName(vet, lang)}` : null,
  ].filter(Boolean).join(', ');
  if (want || when) parts.push(`wants: ${[want, when].filter(Boolean).join(', ')}`);
  if (memory.moved) parts.push(`moved on this call: ${PACKS.en.fullWhen(memory.moved.from, clinic.timezone)} to ${PACKS.en.fullWhen(memory.moved.to, clinic.timezone)}`);
  else if (memory.visit) parts.push(`booked on this call: ${PACKS.en.fullWhen(memory.visit.start, clinic.timezone)}`);
  return parts.length ? `call memory (never ask for any of these again; a correction replaces one): ${parts.join('; ')}` : null;
}
