// SPDX-License-Identifier: AGPL-3.0-only
import { CALLER_ANSWERS, type CallerAnswer, declinesText, judgeAnswer, quoteForm, withoutTextRefusal } from '@attendra/core';
import type { PendingAction } from '../call-memory';
import type { CallState, ConfirmTool, ConfirmWrite } from '../call-state';

/**
 * One rule for every action (CF1, CF2; the owner's confirm rule of 26 Nov 2026): before anything that changes something
 * (a visit booked, moved, cancelled or given to another pet; a pet or patient added; a request for the team; a text) the
 * caller hears it read back and says a clear yes, and only then does the tool act. Enforced here, in the server, for both
 * call paths alike: path A, GPT-Live and Vapi all call the same tools with the same `caller_answer`.
 *
 * The yes is the voice's `caller_answer` (it heard the audio), vetoed only by the caller's own words (a no, a hedge,
 * danger or medical words; core judgeAnswer). With no answer from the voice, nothing is done: the per-language yes lists
 * are no longer the gate for any write (phase B left them as the fallback until this was required).
 */

// The caller's answer to the question a write acts on, as one judgement for every write: no answer is never a yes.
export function heardAnswer(claimed: unknown, callerWords: string): CallerAnswer {
  const answer = typeof claimed === 'string' && (CALLER_ANSWERS as readonly string[]).includes(claimed) ? claimed as CallerAnswer : null;
  // nothing said since the question (or only the words of another question, like the medical one): never a yes
  if (answer === 'yes' && !callerWords.trim()) return 'unclear';
  // "yes, but no text" is a yes to the action (without the text), never a hedge
  return judgeAnswer(answer, declinesText(callerWords) ? withoutTextRefusal(callerWords) : callerWords, () => false).answer;
}

export type { ConfirmTool, ConfirmWrite };


// What a write may do now with the details it was given.
export type WriteStep =
  | { step: 'read_back' }
  | { step: 'ask_again' }
  | { step: 'answered'; answer: CallerAnswer; words: string };

/**
 * Where a write stands: never read back with these details (read it back), read back but the question waiting is another
 * one (ask it again: an answer to another question is never a yes to this), or answered (the caller's answer, judged).
 */
export function writeStep(state: CallState, tool: ConfirmTool, key: string, claimed: unknown): WriteStep {
  const w = state.confirmWrite;
  if (!w || w.tool !== tool || w.key !== key) return { step: 'read_back' };
  const asked = state.memory.asked;
  if (asked?.kind !== 'readback' || asked.pendingAction?.tool !== tool || asked.pendingAction.seq !== w.seq) return { step: 'ask_again' };
  const words = state.answerAfter(w.askedAtMs);
  return { step: 'answered', answer: heardAnswer(claimed, words), words };
}

// Puts a write to the caller: it waits, read back, for their yes.
export function stageWrite(state: CallState, w: Omit<ConfirmWrite, 'seq' | 'askedAtMs'>): ConfirmWrite {
  const staged: ConfirmWrite = { ...w, seq: ++state.proposals, askedAtMs: state.lastMs() };
  state.confirmWrite = staged;
  return staged;
}

// The question waiting as a write's read-back: the action a yes to it does.
export const writeAction = (w: ConfirmWrite): PendingAction => ({ tool: w.tool, kind: w.kind, seq: w.seq, readback: w.readback });

// Normalised details for a write's key: case, accents and spacing aside.
export const keyOf = (...parts: unknown[]) => parts.map((p) => quoteForm(p === null || p === undefined ? '' : String(p)).trim()).join('|');
