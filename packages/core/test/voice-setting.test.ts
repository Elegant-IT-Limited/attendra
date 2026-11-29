import { describe, expect, it } from 'vitest';
import { voiceProblem } from '../src';

// D1 (batch G, field standard "Still open"): the Settings voice was any string on the server, while the browser offers a
// fixed list. A save may keep the voice already stored (a clinic set up before the list), or pick a built-in voice.
describe('D1: the voice a Settings save may set', () => {
  it('D1: refuses a voice that is not a built-in voice, and keeps one already stored', () => {
    expect(voiceProblem('cedar', 'marin')).toBeNull();
    expect(voiceProblem('marin', 'marin')).toBeNull();
    expect(voiceProblem('robot-9000', 'marin')).toEqual({ path: 'voice', message: 'Pick a voice from the list.' });
    // a clinic whose stored voice predates the list keeps it on every save
    expect(voiceProblem('legacy-voice', 'legacy-voice')).toBeNull();
  });
});
