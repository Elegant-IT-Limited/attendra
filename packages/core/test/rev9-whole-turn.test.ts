import { describe, expect, it } from 'vitest';
import { answerVeto, isMedicalQuestion } from '../src';

// REV-9 (review 2026-11-26): a pet's own medicine named in a refill exempted the WHOLE turn, so dosing advice asked next
// to it slipped past the medical check. The exemption now covers only the question it answers; the rest of the turn is
// still read, by the medical check and by the veto on a yes (G6).
describe('REV-9: the medical check reads the whole caller turn', () => {
  it.each([
    'What meds should I give him? His heart pill refill ran out and he is coughing, what else can I give?',
    '¿Qué medicamento le doy? Se le acabó la receta de su pastilla del corazón y está tosiendo, ¿qué más le puedo dar?',
  ])('REV-9: "%s" is medical, and vetoes a yes said with it', (t) => {
    expect(isMedicalQuestion(t)).toBe(true);
    expect(isMedicalQuestion(t, { quantities: false })).toBe(true);
    expect(answerVeto(`Yes. ${t}`)).toBe('medical');
  });

  it('REV-9: the pet\'s own medicine alone is still a refill, not advice (EN/ES)', () => {
    for (const t of ['What medicine do we give Bella every day? I need a refill of it.', '¿Qué medicamento le doy? Necesito la receta de nuevo.', "What medicine do I give her, the one she's on? I need more."]) expect(isMedicalQuestion(t), t).toBe(false);
  });
});
