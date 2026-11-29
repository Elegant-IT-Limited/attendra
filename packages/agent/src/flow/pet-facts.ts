// SPDX-License-Identifier: AGPL-3.0-only
import { LANGUAGES, normalise, PACKS, quoteInWords } from '@attendra/core';
import type { CallState } from '../call-state';

/**
 * A new pet's kind, sex and age are written to its record only as the caller said them (T1, a tester's call
 * 2026-11-24): "Can you hear me?" was registered as "a cat", "Perdón" as "a dog", and "Sí, eso" as an age nobody gave.
 * Since G6 (foundation 2026-11-29 1.2) the voice quotes the caller's own words for each detail (`species_said`,
 * `sex_said`, `age_said`) and code checks the quote is in what the caller said since the last pet was found or added: a
 * normalised substring, never a word list in each language. Without a quote, the value itself must be in their words, or
 * be what the call memory heard them say. A detail none of these carries is asked for again, never guessed.
 */
export type PetFact = 'species' | 'sex' | 'age';

/** Every word for a kind of animal, in every language, to the English name kept on the record. */
const KINDS: Record<string, string> = Object.assign({}, ...LANGUAGES.map((l) => PACKS[l].memory.species));
/** Whether a word is a kind of animal in any language ("perro", "puppy", "gatito", "pet"): never a pet's name on its own. */
export const isKindWord = (word: string) => { const w = normalise(word).trim(); return w in KINDS || w === 'pet' || w === 'mascota'; };

const MEMORY_KEY = { species: 'species', sex: 'sex', age: 'age' } as const;

/**
 * Whether the caller said this detail of a new pet: its quote (or, with none, the value) is in their words since the last
 * pet was found or added, or the call memory heard the same value from them in that time. A birthday given as a date
 * (YYYY-MM-DD) needs its quote, and a year in the quote must be the date's ("March the 3rd, 2023" for 2023-03-03; REV-5).
 */
export function petFactSaid(state: CallState, fact: PetFact, value: unknown, quote: unknown): boolean {
  if (typeof value !== 'string' || !value.trim()) return true;
  if (fact === 'sex' && value === 'unknown') return true; // invents nothing: the record says the owner did not say
  const words = state.callerWordsSinceFound();
  const iso = fact === 'age' ? /^(\d{4})-\d{2}-\d{2}$/.exec(value.trim()) : null;
  if (typeof quote === 'string' && quote.trim()) {
    if (!quoteInWords(quote, words)) return false;
    const years = quote.match(/\b(?:19|20)\d{2}\b/g);
    return !iso || !years || years.includes(iso[1]!);
  }
  if (iso) return false;
  if (quoteInWords(value, words)) return true;
  const heard = state.memory.fact(MEMORY_KEY[fact]);
  return !!heard && heard.source === 'caller' && heard.atTurn >= state.newFromTurn && normalise(String(heard.value)) === normalise(value);
}

/** The first of a new pet's details the voice passed that the caller did not say, or null when every one was said. */
export function unsaidPetFact(state: CallState, args: Record<string, unknown>): PetFact | null {
  if (!petFactSaid(state, 'species', args.species, args.species_said)) return 'species';
  if (!petFactSaid(state, 'sex', args.sex, args.sex_said)) return 'sex';
  if (!petFactSaid(state, 'age', args.birthday_or_age, args.age_said)) return 'age';
  return null;
}
