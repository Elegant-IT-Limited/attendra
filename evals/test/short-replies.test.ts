import { describe, expect, it } from 'vitest';
import { Scenario } from '../src/scenario';
import { runScenario, shortReplies } from '../src/simulator';

// S1 (BATCH-2026-11-29 step 3): short replies, measured on every run, scripted and live: the median words per assistant
// turn must stay at 25 or under, and no R7 preamble may be said.
const call = (reply: string) => Scenario.parse({
  id: 's1-short-replies', title: 'S1 short replies', clinic: 'riverbend', local_time: '10:00', tags: ['no-demo'],
  turns: [{ caller: 'Is Dr. Ruiz in today?', reply, delegate: [{ get_clinic_info: { question: 'Is Dr. Ruiz in today?' } }] }],
  expect: { outcome: 'info' },
});

describe('S1: the short-reply measure', () => {
  it('S1: the median words per turn and the preambles over a run: over 25 words, or any preamble, fails it', () => {
    expect(shortReplies([{ turnWords: [8, 12, 30], preambles: 0 }])).toMatchObject({ turns: 3, median: 12, max: 30, preambles: 0, passed: true });
    expect(shortReplies([{ turnWords: [26, 30, 12], preambles: 0 }]).passed).toBe(false);
    expect(shortReplies([{ turnWords: [5, 6], preambles: 1 }]).passed).toBe(false);
    expect(shortReplies([{ turnWords: [20, 26], preambles: 0 }])).toMatchObject({ median: 23, passed: true });
  });

  it('S1: each scripted call reports its turns\' words and its preambles for the run', async () => {
    const short = await runScenario(call('Yes, Dr. Ruiz is in today until 5.'));
    expect(short.turnWords).toContain(8);
    expect(short.preambles).toBe(0);
    const long = await runScenario(call('Let me check that for you. Dr. Ruiz is in today, and she sees dogs, cats and rabbits, and she is in the clinic from eight in the morning until five in the afternoon, so any time then works.'));
    expect(long.preambles).toBe(1);
    expect(Math.max(...long.turnWords)).toBeGreaterThan(25);
  }, 60_000);
});
