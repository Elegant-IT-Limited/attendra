// SPDX-License-Identifier: AGPL-3.0-only
import { LANGUAGES, normalise, PACKS, quoteForm, quoteInWords, spokenDigits } from '@attendra/core';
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
/** The English kind kept on the record for a word in any language ("perra" and "dog": dog), or null. */
const kindOf = (word: string): string | null => { const w = normalise(word).trim(); return KINDS[w] ?? (Object.values(KINDS).includes(w) ? w : null); };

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
  // an age said in words ("four", "cuatro") is the same age as the digits the voice passes ("4", "4 years"): every number
  // in it is one the caller said. The one-line read-back puts it to them before anything is added (S2)
  const numbers = (t: string) => quoteForm(spokenDigits(t)).trim().split(' ').filter((x) => x !== '' && Number.isInteger(Number(x)));
  const said = new Set(numbers(words));
  const inWords = (q: string) => quoteInWords(q, words) || (fact === 'age' && numbers(q).length > 0 && numbers(q).every((n) => said.has(n)));
  // the call memory heard the caller say this same value ("a girl" for female): said, whatever words the voice quoted
  const heard = state.memory.fact(MEMORY_KEY[fact]);
  // a kind is the same kind in any word for it: "perra", "perro" and "dog" (paid rerun 3: Mía was asked her kind again)
  const same = (a: string, b: string) => normalise(a) === normalise(b) || (fact === 'species' && !!kindOf(a) && kindOf(a) === kindOf(b));
  const heardSame = !!heard && heard.source === 'caller' && heard.atTurn >= state.newFromTurn && same(String(heard.value), value);
  if (typeof quote === 'string' && quote.trim()) {
    if (!inWords(quote)) return heardSame;
    const years = quote.match(/\b(?:19|20)\d{2}\b/g);
    return !iso || !years || years.includes(iso[1]!);
  }
  if (iso) return false;
  if (inWords(value)) return true;
  // the caller said a word for the same kind ("mi perra" for "perro"; paid rerun 3)
  if (fact === 'species' && kindOf(value) && quoteForm(words).split(' ').some((w) => kindOf(w) === kindOf(value))) return true;
  return heardSame;
}

/** The first of a new pet's details the voice passed that the caller did not say, or null when every one was said. */
export function unsaidPetFact(state: CallState, args: Record<string, unknown>): PetFact | null {
  if (!petFactSaid(state, 'species', args.species, args.species_said)) return 'species';
  if (!petFactSaid(state, 'sex', args.sex, args.sex_said)) return 'sex';
  if (!petFactSaid(state, 'age', args.birthday_or_age, args.age_said)) return 'age';
  return null;
}
