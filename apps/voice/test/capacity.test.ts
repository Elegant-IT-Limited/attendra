import { describe, expect, it } from 'vitest';
import { watchCapacity } from '../src/capacity';

// FND-1216-12 (foundation 2026-12-16 §7): no capacity line per box and no alert before it is reached. With the load
// test's number, 70% of it is heard once, and its end is said.
describe('FND-1216-12: the capacity line', () => {
  it('FND-1216-12: alerts once at 70% of the measured capacity, says when it is back under, and watches nothing without a number', () => {
    const said: string[] = [];
    let live = 0;
    const alerts = { alert: (k: string, t: string) => { said.push(`${k}: ${t}`); }, resolved: (k: string, t: string) => { said.push(`ok ${k}: ${t}`); } };
    const w = watchCapacity({ capacity: 20, liveCalls: () => live, alerts, pollMs: 60_000 });
    live = 13; expect(w.check()).toBe(false);
    live = 14; expect(w.check()).toBe(true);
    live = 16; w.check();
    expect(said).toEqual(['capacity_high: 14 calls at once: 70% of the 20 this box held in its load test.']);
    live = 9; expect(w.check()).toBe(false);
    expect(said.at(-1)).toBe('ok capacity_high: 9 calls at once, under 14.');
    w.stop();
    const none = watchCapacity({ capacity: undefined, liveCalls: () => 999, alerts });
    expect(none.check()).toBe(false);
    expect(said).toHaveLength(2);
  });
});
