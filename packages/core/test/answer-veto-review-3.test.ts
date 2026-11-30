import { describe, expect, it } from 'vitest';
import { answerVeto } from '../src';
// Review pass 3 of the yes veto (CF2): common yeses stay yeses, fillers and goodbyes alone are not. Made-up data only.
const YES = ['Yes please, thank you, bye.', 'Yes, that works, thanks.', 'Sí, perfecto, gracias.', 'Yeah go ahead.', 'Sí, está bien, adiós.', 'Okay, sounds good.', 'Uh, yes.', 'Mm-hm, yes.', 'Sí, claro que sí.', 'Yes, not a problem.', 'Of course.', 'Sí, cómo no.'];
const NOT = ['Mm.', 'Uh...', 'Perdón', 'Bye.', 'Okay, bye.', 'Adiós.', 'Hmm, let me think.', 'Sorry?', 'Eh'];
describe('CF2: the yes veto, review pass 3', () => {
  for (const y of YES) it(`CF2: "${y}" stays a yes`, () => { expect(answerVeto(y)).toBeNull(); });
  for (const n of NOT) it(`CF2: "${n}" is not a yes`, () => { expect(answerVeto(n)).not.toBeNull(); });
});
