import { instructionProse, PACKS, TOOL_CODES, VOICE_STEP_CODES } from '@attendra/core';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Batch I (foundation 2026-12-16 1.2, QA-1202-2): every refusal carries the words the caller hears, in their language,
// unless its code is a step the voice takes on its own (VOICE_STEP_CODES), which TOOL_CODES tells it once. A refusal with
// nothing to say left the voice to invent a reason or skip the request: "Could you text me the clinic's address?" was
// answered with "Is there anything else I can help you with?".
const source = readFileSync(new URL('../src/tools.ts', import.meta.url), 'utf8');
const silent = [...source.matchAll(/refuse\('([a-z_]+)', null\b/g)].map((m) => m[1]!);
const every = [...new Set([...source.matchAll(/refuse\('([a-z_]+)'/g)].map((m) => m[1]!))];

describe('batch I: refusals always say why', () => {
  it('QA-1202-2: a refusal with no words is only ever a step the voice takes on its own', () => {
    expect(silent.length).toBeGreaterThan(0);
    expect(silent.filter((c) => !VOICE_STEP_CODES.has(c))).toEqual([]);
  });

  it('QA-1202-2: refuse() has no optional words: each call says its words, or null on purpose', () => {
    expect(source).toMatch(/const refuse = \(code: string, say: string \| null,/);
    expect([...source.matchAll(/refuse\('[a-z_]+'\)/g)]).toEqual([]);
  });

  it('QA-1202-2: every refusal code the tools return is explained to the voice, once, in TOOL_CODES', () => {
    expect(every.filter((c) => !TOOL_CODES[c])).toEqual([]);
    for (const c of VOICE_STEP_CODES) expect(TOOL_CODES[c], c).toBeTruthy();
  });

  it('QA-1202-2: the new refusal words exist in English and Spanish and are words for the caller, not instructions', () => {
    for (const lang of ['en', 'es'] as const) {
      const t = PACKS[lang].tool;
      for (const line of [t.textDeclined, t.textLeft, t.hospitalNotEmergency, t.noHospitalToText, t.hospitalAlreadySent, t.cantTextShort, PACKS[lang].slotNotOffered]) {
        expect(line.trim()).not.toBe('');
        expect(instructionProse(line)).toBeNull();
      }
      const again = PACKS[lang].slotNotInOffer({ offer: 'X.' });
      expect(again).toContain('X.');
      expect(instructionProse(again)).toBeNull();
    }
  });
});
