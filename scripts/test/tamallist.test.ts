// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    expect(steps[1]).toMatch(/^STEP scripted path: .*src\/run\.ts --files=900-941,1200-1299,1300-1399$/);
    expect(steps[2]).toMatch(/^STEP vapi path: .*src\/run\.ts --vapi --files=900-941,1200-1299,1300-1399$/);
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

  it('H6: a step that crashed is run once more with the same environment as the first run', async () => {
    // @ts-expect-error a plain .mjs script, with no types of its own
    const { runSteps } = await import('../tamallist.mjs') as { runSteps: (steps: unknown[], spawn: unknown, log?: (l: string) => void) => string[] };
    const seen: { env?: Record<string, string> }[] = [];
    let n = 0;
    // a made-up spawn: the first run is killed by a signal (exit 134), the retry passes
    const spawn = (_cmd: string, _args: string[], o: { env?: Record<string, string> }) => { seen.push(o); return { status: n++ === 0 ? 134 : 0 }; };
    const failed = runSteps([{ name: 'bug-id tests', cwd: '.', cmd: 'node', args: [] }], spawn, () => {});
    expect(failed).toEqual([]);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.env).toBeDefined();
    expect(seen[1]!.env).toEqual(seen[0]!.env);
    expect(seen[1]!.env!.FORCE_COLOR).toBe(process.env.FORCE_COLOR ?? '0');
  });

  it('H6: each failed bug-ID test is named with its file and whether it only timed out, for the deploy gate', async () => {
    // @ts-expect-error a plain .mjs script, with no types of its own
    const { failuresOf } = await import('../tamallist.mjs') as { failuresOf: (report: unknown, root: string) => { kind: string; file: string; name: string }[] };
    const report = {
      testResults: [
        { name: '/app/packages/a/test/slow.test.ts', status: 'failed', message: '', assertionResults: [
          { fullName: 'G1: caps a big answer', status: 'failed', failureMessages: ['Error: Test timed out in 5000ms.\nIf this is a long-running test...'] },
          { fullName: 'G1: keeps say', status: 'passed', failureMessages: [] },
        ] },
        { name: '/app/packages/b/test/hook.test.ts', status: 'failed', message: '', assertionResults: [
          { fullName: 'D3: numbers', status: 'failed', failureMessages: ['Error: Hook timed out in 10000ms.'] },
        ] },
        { name: '/app/packages/c/test/wrong.test.ts', status: 'failed', message: '', assertionResults: [
          { fullName: 'H5: backstop', status: 'failed', failureMessages: ['AssertionError: expected 7000 to be 15000'] },
        ] },
        { name: '/app/packages/d/test/broken.test.ts', status: 'failed', message: 'SyntaxError: Unexpected token', assertionResults: [] },
        { name: '/app/packages/e/test/fine.test.ts', status: 'passed', message: '', assertionResults: [{ fullName: 'T1: x', status: 'passed', failureMessages: [] }] },
      ],
    };
    expect(failuresOf(report, '/app/')).toEqual([
      { kind: 'timeout', file: 'packages/a/test/slow.test.ts', name: 'G1: caps a big answer' },
      { kind: 'timeout', file: 'packages/b/test/hook.test.ts', name: 'D3: numbers' },
      { kind: 'error', file: 'packages/c/test/wrong.test.ts', name: 'H5: backstop' },
      { kind: 'error', file: 'packages/d/test/broken.test.ts', name: '(the file did not run)' },
    ]);
    // no report at all is never taken for a timeout
    expect(failuresOf(null, '/app/')).toEqual([{ kind: 'error', file: '?', name: '(no test report)' }]);
  });

  it('H6: --file=<test file> runs that one file\'s bug-ID tests alone (the deploy gate\'s rerun)', () => {
    const plan = execFileSync('node', ['scripts/tamallist.mjs', '--plan', '--file=packages/a/test/slow.test.ts'], { cwd: ROOT, encoding: 'utf8' });
    const steps = plan.trim().split('\n').filter((l) => l.startsWith('STEP '));
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatch(/^STEP bug-id tests: .*vitest\.mjs run --maxWorkers=1 .*-t .* packages\/a\/test\/slow\.test\.ts$/);
    expect(() => execFileSync('node', ['scripts/tamallist.mjs', '--plan', '--file=../etc/passwd'], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' })).toThrow();
  });

  it('H6: an unhandled error, or a failed run with no failed test to show for it, is an error line, never only a timeout', async () => {
    // @ts-expect-error a plain .mjs script, with no types of its own
    const { failuresOf } = await import('../tamallist.mjs') as { failuresOf: (report: unknown, root: string, unhandled?: { message?: string }[]) => { kind: string; file: string; name: string }[] };
    const timedOut = { name: '/app/packages/a/test/slow.test.ts', status: 'failed', message: '', assertionResults: [{ fullName: 'G1: slow', status: 'failed', failureMessages: ['Error: Test timed out in 5000ms.'] }] };
    const passed = { name: '/app/packages/b/test/ok.test.ts', status: 'passed', message: '', assertionResults: [{ fullName: 'G2: ok', status: 'passed', failureMessages: [] }] };
    // a timeout, and an unhandled rejection the report has no row for
    expect(failuresOf({ success: false, numFailedTests: 1, testResults: [timedOut, passed] }, '/app/', [{ message: 'real bug: unhandled' }])).toEqual([
      { kind: 'timeout', file: 'packages/a/test/slow.test.ts', name: 'G1: slow' },
      { kind: 'error', file: 'unhandled', name: 'real bug: unhandled' },
    ]);
    // a failed run that names no failed test at all
    expect(failuresOf({ success: false, numFailedTests: 0, testResults: [passed] }, '/app/')).toEqual([{ kind: 'error', file: 'unhandled', name: '(the run failed with no failed test)' }]);
    // more failed tests counted than the report shows
    expect(failuresOf({ success: false, numFailedTests: 2, testResults: [timedOut] }, '/app/')).toContainEqual({ kind: 'error', file: 'unhandled', name: '(2 failed tests counted, 1 shown)' });
  });

  it('H6: on a real run, a timeout next to an unhandled rejection elsewhere prints an error line, so the deploy gate never reruns it away', async () => {
    // @ts-expect-error a plain .mjs script, with no types of its own
    const { runSteps } = await import('../tamallist.mjs') as { runSteps: (steps: unknown[], spawn?: unknown, log?: (l: string) => void) => string[] };
    const tag = `${process.pid}-${Date.now()}`;
    const files = [`scripts/test/zz-h6-timeout-${tag}.test.ts`, `scripts/test/zz-h6-unhandled-${tag}.test.ts`];
    writeFileSync(join(ROOT, files[0]!), "import { it } from 'vitest';\nit('waits too long', async () => { await new Promise((r) => setTimeout(r, 3000)); }, 200);\n");
    writeFileSync(join(ROOT, files[1]!), "import { expect, it } from 'vitest';\nit('passes but leaves an unhandled rejection', async () => { setTimeout(() => { void Promise.reject(new Error('made-up unhandled error')); }, 5); await new Promise((r) => setTimeout(r, 50)); expect(1).toBe(1); });\n");
    try {
      const lines: string[] = [];
      const failed = runSteps([{ name: 'bug-id tests', cwd: ROOT, cmd: 'node', report: true, args: ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', ...files] }], undefined, (l) => lines.push(l));
      expect(failed).toEqual(['bug-id tests']);
      const tests = lines.filter((l) => l.startsWith('TAMALLIST-TEST-FAILED\t'));
      expect(tests).toContainEqual(`TAMALLIST-TEST-FAILED\ttimeout\t${files[0]}\twaits too long`);
      expect(tests.some((l) => /^TAMALLIST-TEST-FAILED\terror\tunhandled\t.*made-up unhandled error/.test(l))).toBe(true);
    } finally {
      for (const f of files) rmSync(join(ROOT, f), { force: true });
    }
  }, 120_000);
});
