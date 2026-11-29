import { describe, expect, it } from 'vitest';
import { Scenario } from '../src/scenario';
import { runScenario, runScenarioSafely } from '../src/simulator';

// CF3 (paid live check, 2026-11-30): an exact tool line a live voice may never ask a tool for is checked on scripted runs
// only (returned_scripted), and a voice line only a scripted run says is marked scripted_only. Made-up data only.
const call = (returned: string[]) => Scenario.parse({
  id: 'cf3-returned-scripted', title: 'CF3 returned_scripted', clinic: 'riverbend', local_time: '10:00', tags: ['no-demo'],
  turns: [{ assistant: 'Hello there.', scripted_only: true }, { caller: 'What are your hours on Saturday?', reply: 'We are open from 9 to 1.', delegate: [{ get_clinic_info: { question: 'Saturday hours' } }] }],
  expect: { outcome: 'info', returned_scripted: returned },
});

describe('CF3: scenario checks a live voice cannot always meet are scripted-only', () => {
  it('CF3: returned_scripted is checked on a scripted run, and a scripted_only voice line is still said there', async () => {
    const missing = await runScenario(call(['a line no tool gives']));
    expect(missing.failures).toContain('no tool result gave "a line no tool gives"');
    const fine = await runScenario(call([]));
    expect(fine.passed).toBe(true);
    expect(fine.transcript.some((l) => l.speaker === 'assistant' && l.text === 'Hello there.')).toBe(true);
  }, 60_000);
});

describe('a scenario that throws is its own failure, never the end of the run', () => {
  it('FINAL-GATE: a staff change with no visit waiting throws inside the call: that scenario fails with the error, and the next one still runs', async () => {
    const broken = Scenario.parse({
      id: 'gate-broken-staff', title: 'a staff change with nothing waiting', clinic: 'riverbend', local_time: '10:00', tags: ['no-demo'],
      turns: [{ caller: 'Yes.', staff: 'move_visit', reply: 'Done.' }], expect: { outcome: 'abandoned' },
    });
    const r = await runScenarioSafely(broken);
    expect(r.passed).toBe(false);
    expect(r.failures[0]).toContain('error: staff: no visit is waiting for a yes to change');
    expect((await runScenarioSafely(call([]))).passed).toBe(true);
  }, 60_000);
});
