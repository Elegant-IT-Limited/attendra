import { describe, expect, it } from 'vitest';
import { answerVeto, judgeAnswer } from '../src/caller-answer';

// Review pass 2 of the confirm rule (CF2, S3): what the code veto makes of a yes the voice claims. Made-up data.
describe('CF2: a fragment or filler is never a yes', () => {
  it.each(['Mm, the...', 'Um.', 'Perdón', 'Uh, hmm', 'Eh...', 'Mmm, la...'])('CF2: "%s" with a model yes is unclear', (said) => {
    expect(answerVeto(said)).not.toBeNull();
    expect(judgeAnswer('yes', said, () => false).answer).toBe('unclear');
  });
});

describe('CF2: a common yes with "no" or "not" in it is a yes', () => {
  it.each(['Yes, no problem.', 'Sí, no hay problema.', 'Sure, why not.', 'No problem, go ahead.', 'Claro, cómo no.', 'Sí, por qué no.', 'Yes please, no worries.'])('CF2: "%s" is a yes', (said) => {
    expect(answerVeto(said)).toBeNull();
    expect(judgeAnswer('yes', said, () => false).answer).toBe('yes');
  });
  it.each([['Yes, but make it the second one.', 'hedge'], ['Sí, pero mejor la segunda.', 'hedge'], ['No.', 'no'], ['No, not that one.', 'no'], ['No, gracias.', 'no']] as const)('CF2: "%s" is still not a yes (%s)', (said, veto) => {
    expect(answerVeto(said)).toBe(veto);
  });
});

describe('S3: a goodbye is never a yes to an offer', () => {
  it.each(['Okay, bye.', 'Vale, adiós.', 'Thanks, goodbye.', 'Gracias, hasta luego.'])('S3: "%s" with a model yes is unclear', (said) => {
    expect(judgeAnswer('yes', said, () => false).answer).not.toBe('yes');
  });
  it.each(['Yes, thanks, bye.', 'Sí, gracias, adiós.'])('S3: "%s" still says yes', (said) => {
    expect(judgeAnswer('yes', said, () => false).answer).toBe('yes');
  });
});
