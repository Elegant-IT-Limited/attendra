import { describe, expect, it } from 'vitest';
import { loadScenarios } from '../src/scenario';
import { runScenario } from '../src/simulator';

// The eval suite is part of `pnpm test`, so a change that breaks a safety rule fails CI.
// A replay of a bug that is still open on this path (tag open-bug or open-bug-scripted, H6) is skipped here and reported by `pnpm tamallist` instead; it
// gates here too once its fix lands and the tag is dropped.
describe('conversation scenarios (scripted planner)', () => {
  for (const scenario of loadScenarios()) {
    const open = scenario.tags.includes('open-bug') || scenario.tags.includes('open-bug-scripted');
    it.skipIf(open)(`${scenario.id}: ${scenario.title}${open ? ' (open-bug: not gated until its fix lands)' : ''}`, async () => {
      const result = await runScenario(scenario);
      expect(result.failures).toEqual([]);
    }, 60_000); // each scenario opens its own database: a loaded machine needs more than the default
  }
});
