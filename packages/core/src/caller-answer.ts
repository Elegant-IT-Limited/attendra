// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { asksToConfirm, withoutDoneCheck } from './confirmation';
import { detectEmergencies } from './emergency';
import { LANGUAGES, normalise, PACKS } from './locales';
import { isMedicalQuestion } from './medical';

/**
 * Structured answers with a code veto (G6, foundation 2026-11-29 1.2). The voice model heard the caller (the audio, not
 * only the transcript) and says what their answer was: `caller_answer` yes, no, change or unclear. Code never turns that
 * into a yes by word lists; it can only veto a yes, and only for three things it can check in the caller's own words:
 * a hedge ("wait", "maybe", "espere", a question), a no, or danger or medical words (an emergency, a dose). Anything
 * else the model heard is taken as it heard it (FND-1108-4: a yes the transcriber wrote as "Jess" was refused in loops).
 */
export const CALLER_ANSWERS = ['yes', 'no', 'change', 'unclear'] as const;
export type CallerAnswer = (typeof CALLER_ANSWERS)[number];
export const CallerAnswerArg = z.enum(CALLER_ANSWERS).nullable().default(null)
  .describe('The caller\'s answer to the question this acts on, as you heard it: yes, no, change (they want something else), or unclear. An action is done only on yes to its read-back; null when nothing was asked yet.');

/** Why code vetoed a yes: the caller's words hedge, say no, or name danger or a medical question. */
export type AnswerVeto = 'hedge' | 'no' | 'danger' | 'medical';

/** A no at the start of the answer, in any language: "no", "nope", "nah", "no, déjela". */
const SAYS_NO = /^(?:no|nope|nah)\b/;

/**
 * The code veto on a yes, read on the caller's whole answer: a no first, then danger or medical words, then a hedge.
 * Null when nothing in their words stops it. A check that the change is done ("is it booked now?") is no doubt.
 */
export function answerVeto(callerAnswer: string): AnswerVeto | null {
  const t = withoutDoneCheck(normalise(callerAnswer)).trim();
  if (!t) return null;
  const words = quoteForm(t).trim().split(' ').filter(Boolean);
  // only sounds and little words ("Mm, the...", "Um.", "Perdón"): no answer at all (review pass 2, CF2)
  if (words.length && words.every((w) => FILLER.has(w))) return 'hedge';
  // a goodbye and nothing else ("Okay, bye."): never a yes to what was offered (review pass 2, S3)
  if (words.some((w) => BYE.has(w)) && words.every((w) => CLOSING.has(w))) return 'hedge';
  // a yes said with a no in it ("Yes, no problem.", "Sí, no hay problema.", "Sure, why not.") is read without it
  let plain = ` ${words.join(' ')} `;
  for (const phrase of NO_IN_A_YES) plain = plain.split(` ${phrase} `).join(' ');
  const benign = plain !== ` ${words.join(' ')} `;
  plain = plain.trim();
  if (SAYS_NO.test(plain)) return 'no';
  if (detectEmergencies(callerAnswer).some((m) => m.kind !== 'general')) return 'danger';
  if (isMedicalQuestion(callerAnswer, { quantities: false })) return 'medical';
  const hedged = LANGUAGES.some((l) => PACKS[l].hedge.test(benign ? plain : t));
  if (hedged && !asksToConfirm(callerAnswer)) return 'hedge';
  return null;
}

// Phrases that say yes with a "no" in them, as normalised words.
const NO_IN_A_YES = ['no problem', 'not a problem', 'no worries', 'why not', 'no hay problema', 'no hay problem', 'como no', 'por que no', 'no te preocupes', 'no se preocupe'];
// Sounds and little words that answer nothing, as normalised words.
const FILLER = new Set(['mm', 'mmm', 'hmm', 'hm', 'um', 'umm', 'uh', 'uhh', 'uhm', 'er', 'erm', 'eh', 'ah', 'the', 'a', 'an', 'so', 'well', 'la', 'el', 'lo', 'perdon', 'perdone', 'este', 'pues', 'sorry']);
// A goodbye: one of BYE, with nothing but these around it.
const BYE = new Set(['bye', 'goodbye', 'adios', 'chao', 'luego']);
const CLOSING = new Set([...BYE, 'okay', 'ok', 'alright', 'vale', 'bueno', 'thanks', 'thank', 'you', 'gracias', 'muchas', 'hasta', 'pronto', 'then', 'entonces', 'have', 'a', 'good', 'nice', 'day', 'buen', 'dia']);

/**
 * The answer that counts: the model's, unless it is a yes the caller's words veto (a no stays a no; danger, medical words
 * or a hedge make it unclear, and the question is asked again). With no answer from the model (an older model run, a
 * scripted plan that leaves it out), `fallback` decides: the read-back's own check on the words, until phase C makes the
 * answer required for every write.
 */
export function judgeAnswer(claimed: CallerAnswer | null | undefined, callerAnswer: string, fallback: () => boolean): { answer: CallerAnswer; veto: AnswerVeto | null; from: 'model' | 'words' } {
  if (claimed === null || claimed === undefined) return { answer: fallback() ? 'yes' : 'unclear', veto: null, from: 'words' };
  if (claimed !== 'yes') return { answer: claimed, veto: null, from: 'model' };
  const veto = answerVeto(callerAnswer);
  return { answer: veto === 'no' ? 'no' : veto ? 'unclear' : 'yes', veto, from: 'model' };
}

/** Text as a quote is compared: accents folded, lower case, punctuation as spaces, one space between words. */
export const quoteForm = (text: string) => ` ${normalise(text).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

/**
 * Whether a quote the model passed (`species_said`, `age_said`, `name_said`) is the caller's own words: a normalised
 * substring of what they said, never a word list. An empty quote is no quote.
 */
export function quoteInWords(quote: unknown, callerWords: string): boolean {
  if (typeof quote !== 'string') return false;
  const q = quoteForm(quote);
  return q.trim() !== '' && quoteForm(callerWords).includes(q);
}
