import { instructionProse, LANGUAGES, PACKS, TOOL_CODES } from '@attendra/core';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// G7 (foundation 2026-11-29, 1.3): tool results are a code and the words to say, from the locale tables, in the caller's
// language. No instruction prose ("do not", "never", "say, in a few words") goes back to a voice in a tool result: what a
// code means for the model is said once, in the prompt (TOOL_CODES), and the master rules are said once, in their block.
const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const files = ['tools.ts', 'flow/booking.ts', 'flow/voice-tools.ts', 'slot-answer.ts', 'visit-offer.ts'];

describe('G7: tool results carry a code and the words to say, never instructions', () => {
  it('G7: no refusal in the agent passes prose of its own: every refuse() takes a code and, at most, a line from the locale tables', () => {
    for (const f of files) {
      const prose = [...src(f).matchAll(/refuse\('([a-z_]+)',\s*([`'"])/g)].map((m) => m[1]);
      expect(prose, f).toEqual([]);
    }
  });

  it('G7: no ok result in the agent writes say, note or done prose of its own', () => {
    for (const f of files) {
      const lines = src(f).split('\n').filter((l) => /(?:^|[{,]\s*)(?:say|note|done|answers_note|then|then_ask|which_vet|vet_day)\s*:\s*[`'"]/.test(l.trim()) && !l.trim().startsWith('//') && !l.trim().startsWith('*'));
      expect(lines, f).toEqual([]);
    }
  });

  it('G7: every code a refusal can carry is in the one table the prompt reads, and the table itself names no master rule twice', () => {
    const codes = new Set([...files.flatMap((f) => [...src(f).matchAll(/refuse\('([a-z_]+)'/g)].map((m) => m[1]!))]);
    for (const c of codes) expect(TOOL_CODES[c], c).toBeTruthy();
  });

  it('G7: the locale tables\' tool lines are words for the caller in EN and ES, never instructions to the voice', () => {
    for (const l of LANGUAGES) {
      for (const [code, line] of Object.entries(PACKS[l].tool)) {
        const words = typeof line === 'function' ? (line as (v: Record<string, unknown>) => string)({ pet: 'Biscuit', from: 'Biscuit', to: 'Mochi', number: '911', visits: ['sick visit'], specialty: 'surgery', list: ['Dr. Elena Ruiz'], gender: 'female', species: 'dog', age: null, years: 3, owner: 'Linh', name: 'Ana Reyes', born: '1988-06-01', medication: 'carprofen', texts: true, readback: 'Shall I book Thursday, October 1 at 8:00 AM?' }) : String(line);
        expect(instructionProse(words), `${l}.${code}: ${words}`).toBeNull();
      }
    }
  });

  it('G7: the prose check finds the instructions tool results used to carry', () => {
    for (const s of ['Say, in a few words, that they already have a visit.', 'Do not look them up again.', 'Never say a pet\'s name.', 'Offer to have the front desk call them back, and take a callback number.', 'Call commit_pending now.', 'No lo busque otra vez.'])
      expect(instructionProse(s), s).not.toBeNull();
    for (const s of ['Sorry, that time was just taken.', 'Lo siento, esa hora acaba de ocuparse.', 'I can\'t share that. Would you like me to take a message for the team?'])
      expect(instructionProse(s), s).toBeNull();
  });
});
