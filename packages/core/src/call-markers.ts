// SPDX-License-Identifier: AGPL-3.0-only
import { redactSensitive } from './security';
/**
 * Two markers of how a call felt to the caller, worked out from its turns when it closes (CALL-3, batch 4b) and kept on
 * the call row (migration 0055): the longest wait after they spoke, and how often the assistant asked something again.
 * The scripted evals fail a run on the same repeat rule (no_repeated_questions), so a call and an eval count alike.
 */

/**
 * A wait this long after the caller spoke reads as long on the call page: past a natural pause, short of the 5 s that
 * counts as a stall (the runner's first nudge).
 */
export const LONG_WAIT_MS = 3_000;

/**
 * A caller who stopped speaking and heard no reply start for this long was left in silence: a stall. The runner's first
 * nudge comes at this point (SILENCE_NUDGE_MS) and counts the call's stalls by it; the event log's daily numbers count
 * stalls by the same 5 s.
 */
export const STALL_MS = 5_000;

/** One turn of a call, on the call's own timeline; a caller's piece may carry how many words it had (no words kept). */
export interface MarkedTurn { speaker: 'caller' | 'agent'; text: string; startMs: number; endMs: number; words?: number }

/**
 * The longest the caller waited in silence after speaking: from the end of a caller's words to the start of the
 * assistant's next words, or, when the caller broke a silence of a stall or more themselves ("Can you hear me?"), that
 * silence: the assistant owed a reply by then. A pause of the caller's own between sentences, shorter than a stall, is
 * no wait (reviewer, T4).
 * Given each piece of speech on its own (CallState.speech), a silence the caller broke is counted; given whole turns,
 * a caller's pieces were joined into one and the silence between them was lost (T4, a tester's call 2026-11-24: 13, 17
 * and 20 s silences showed as "Longest wait 2.6 s"). Null when no caller turn was answered. A reply that started before
 * the caller finished (they talked over it) is no wait.
 */
export function maxGapMs(turns: readonly MarkedTurn[]): number | null {
  let max: number | null = null;
  let answered = false;
  for (let i = 1; i < turns.length; i++) {
    const [before, next] = [turns[i - 1]!, turns[i]!];
    if (before.speaker !== 'caller') continue;
    if (next.speaker === 'agent') answered = true;
    const gap = Math.round(next.startMs - before.endMs);
    if (next.speaker === 'caller' && gap < STALL_MS) continue;
    if (gap >= 0 && (max === null || gap > max)) max = gap;
  }
  return answered ? max : null;
}

/** How long a caller's words take, at most, before the turn detector should have ended the turn: 1 s a word, plus 1 s. */
export const WORD_MS = 1000;
export const TURN_END_GRACE_MS = 1000;
/** Only a turn kept open past its words by more than this is a late turn end: ordinary slow talk stays under it. */
export const LATE_TURN_END_MS = 4000;

/**
 * How many words a caller's piece had, for the late turn end: each digit and each spelled letter is a word
 * ("720-555-0162" is ten, "B-E-L-L-A, Bella." six). Undefined for a piece whose words were not kept as said: a card or
 * social security number (redacted on the call), a "[... removed]" marker or the not-understood placeholder.
 */
/**
 * A "[… removed]" redaction marker or the not-understood placeholder, by plain search: the regex for it ran in polynomial
 * time on many '[' (CodeQL js/polynomial-redos).
 */
function hasMarker(said: string): boolean {
  const t = said.toLowerCase();
  if (t.includes('(not understood)')) return true;
  // each "removed]" with its "[" at most 60 characters before it and no "]" between: bounded work per occurrence
  for (let end = t.indexOf('removed]'); end >= 0; end = t.indexOf('removed]', end + 1)) {
    const before = t.slice(Math.max(0, end - 60), end);
    const open = before.lastIndexOf('[');
    if (open >= 0 && !before.slice(open).includes(']')) return true;
  }
  return false;
}

export function spokenWords(said: string): number | undefined {
  if (hasMarker(said) || redactSensitive(said) !== said) return undefined;
  const parts = said.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  const words = parts.reduce((n, part) => n + (/^\d+$/.test(part) ? part.length : 1), 0);
  return words || undefined;
}

const lateBy = (p: MarkedTurn) => (p.speaker === 'caller' && p.words ? Math.round(p.endMs - p.startMs - p.words * WORD_MS - TURN_END_GRACE_MS) : 0);

/**
 * The longest a caller turn stayed open after its words, as the turn detector kept it (T4, 2026-11-26: a test call's
 * event log showed "can you hear me?" held open 11 s, and two turns of a few words 16 and 18 s; every reply went within
 * a millisecond of the turn's end, so the call page's wait from the turn's end showed none of it). For each caller
 * piece with a word count: its length less 1 s a word and 1 s, counted only above 4 s. Null when no piece ran over.
 */
export function lateTurnEndMs(pieces: readonly MarkedTurn[]): number | null {
  let max: number | null = null;
  for (const p of pieces) {
    const excess = lateBy(p);
    if (excess > LATE_TURN_END_MS && (max === null || excess > max)) max = excess;
  }
  return max;
}

/** The caller turns kept open past their words by more than LATE_TURN_END_MS. */
export const lateTurnEnds = (pieces: readonly MarkedTurn[]) => pieces.filter((p) => lateBy(p) > LATE_TURN_END_MS).length;

/**
 * The call's longest wait, the one number the call page shows: the longest silence after the caller's words (maxGapMs)
 * or the longest a turn was kept open after them (lateTurnEndMs), whichever is longer. Null when there is neither.
 */
export function longestWaitMs(pieces: readonly MarkedTurn[]): number | null {
  const gap = maxGapMs(pieces);
  const late = lateTurnEndMs(pieces);
  return gap === null && late === null ? null : Math.max(gap ?? 0, late ?? 0);
}

/** The questions in a line: each sentence that ends with a question mark. */
export function questionsIn(line: string): string[] {
  return line.split(/(?<=[.!?])\s+/).map((q) => q.trim()).filter((q) => q.endsWith('?'));
}

/** Two questions are the same question when they are the same words (case, punctuation and accents aside); a confirmation asked once per change is not. */
export function sameQuestion(a: string, b: string): boolean {
  const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’']/g, '\'').split(/[^\p{L}\p{N}']+/u).filter(Boolean).join(' ');
  // the closing and confirming questions, and "how can I help?" once at the greeting and once after finding the caller, are no repeat
  const closing = /anything else|is that right|shall i book|is that correct|book (it|that)\?|how can i help|en qu[eé] (le )?puedo ayudar|algo m[aá]s|le reservo la cita|es correcto/i;
  if (closing.test(a) && closing.test(b)) return false;
  const [x, y] = [norm(a), norm(b)];
  return x.length >= 12 && x === y;
}

/**
 * The caller asked to hear it again ("say that again", "sorry, what?", "perdón, ¿qué?"): a question asked again after that
 * is no repeat. ("what?" ends the line: no word boundary after its "?", paid rerun 3.)
 */
const ASKED_TO_REPEAT = /\b(?:again|repeat|repet\w*|pardon|didn't catch|did not catch|say that|otra vez|perd[oó]n|no (?:le |lo |la )?(?:entend|o[ií]))|(?:\bwhat|\bsorry|(?<!por )qu[eé]|c[oó]mo)\?/;

/**
 * Each time the assistant asked a question it had already asked, with the caller speaking in between: the first asking
 * and the repeat. Not a repeat: a question asked again because the caller asked to hear it again, or the same question
 * after a new offer ("Which time works for you?" after a new set of times: the reply around it differs). Each repeat
 * is listed once, with the first earlier question it repeats. Lines of any other speaker (an eval's instructions) are
 * neither a question nor an answer.
 */
export function repeatedQuestions(lines: readonly { speaker: 'caller' | 'agent' | (string & {}); text: string }[]): { first: string; again: string }[] {
  const asked: { q: string; at: number }[] = [];
  lines.forEach((l, at) => { if (l.speaker === 'agent') for (const q of questionsIn(l.text)) asked.push({ q, at }); });
  const around = (at: number, q: string) => lines[at]!.text.replace(q, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const repeats: { first: string; again: string }[] = [];
  for (let j = 1; j < asked.length; j++) {
    for (let i = 0; i < j; i++) {
      const between = lines.slice(asked[i]!.at + 1, asked[j]!.at).filter((l) => l.speaker === 'caller').map((l) => l.text.toLowerCase());
      const askedToRepeat = between.some((t) => ASKED_TO_REPEAT.test(t));
      const newOffer = around(asked[i]!.at, asked[i]!.q) !== around(asked[j]!.at, asked[j]!.q) && around(asked[j]!.at, asked[j]!.q).length > 12;
      if (between.length && !askedToRepeat && !newOffer && sameQuestion(asked[i]!.q, asked[j]!.q)) {
        repeats.push({ first: asked[i]!.q, again: asked[j]!.q });
        break;
      }
    }
  }
  return repeats;
}
