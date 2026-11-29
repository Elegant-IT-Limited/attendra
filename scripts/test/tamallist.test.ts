// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../', import.meta.url).pathname;

// H6 (batch G): TamalList as one named script: the bug-ID tests, the replay corpus and the adversarial set, in English
// and Spanish, on both paths; CI and the deploy run it and block on any failure.
describe('H6: pnpm tamallist', () => {
  it('H6: the root package.json names it', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.tamallist).toBe('node scripts/tamallist.mjs');
  });

  it('H6: its plan runs the bug-ID tests, then the adversarial set and the replays on the scripted path and on the Vapi path', () => {
    const plan = execFileSync('node', ['scripts/tamallist.mjs', '--plan'], { cwd: ROOT, encoding: 'utf8' });
    const steps = plan.trim().split('\n').filter((l) => l.startsWith('STEP '));
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatch(/^STEP bug-id tests: .*vitest\.mjs run --maxWorkers=\d+ .*-t /);
    expect(steps[1]).toMatch(/^STEP scripted path: .*src\/run\.ts --files=900-941,1200-1299$/);
    expect(steps[2]).toMatch(/^STEP vapi path: .*src\/run\.ts --vapi --files=900-941,1200-1299$/);
  });

  it('H6: the bug-ID pattern takes an ID at the start of a test name and nothing else', async () => {
    // @ts-expect-error a plain .mjs script, with no types of its own
    const { BUG_ID_PATTERN } = await import('../tamallist.mjs') as { BUG_ID_PATTERN: string };
    const re = new RegExp(BUG_ID_PATTERN);
    for (const name of ['G4: the smoke call', 'H6 pnpm tamallist H6: names it', 'CQ2-R7: x', 'FND-1115-9: x', 'REV-4: swap', 'T12-live: tomorrow', 'VERSION: the build']) expect(re.test(name), name).toBe(true);
    for (const name of ['the privacy check lets 555 numbers through', 'returns 200 when asked', 'a: b']) expect(re.test(name), name).toBe(false);
  });

  it('H6: CI runs it on every push and pull request', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toMatch(/run: pnpm tamallist/);
  });
});
