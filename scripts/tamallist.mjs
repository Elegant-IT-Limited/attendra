#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/* global process, console, URL */
// TamalList (H6, batch G): the permanent regression gate, one named script. It runs, in order, and fails on any failure:
//   1. every bug-ID test (a test whose name starts with its bug ID, like "G4: ..." or "CQ2-R7: ...") across the repo;
//   2. the adversarial set (scenarios 900-941, English and Spanish) and the replay corpus (1200-1299, reviewed calls made
//      up) on the scripted path, then
//   3. the same scenarios on the Vapi path.
// A replay tagged open-bug (its fix not merged yet) is played and reported, never counted. No model, no key, no network:
// the scenarios run on an in-process Postgres. CI runs it (ci.yml) and the deploy runs it in the new engine image before
// touching production (the cloud's deploy.sh), and neither has an override.
//   pnpm tamallist            run it
//   pnpm tamallist --plan     print the steps only
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** A bug ID at the start of a test's name (vitest matches against "describe test"): G4:, T12-live:, FND-1115-9:, REV-4: */
export const BUG_ID_PATTERN = '(?:^|\\s)(?:[A-Z]{1,4}\\d*[-.]?)+[A-Za-z0-9-]*:\\s';
export const SCENARIO_FILES = '900-941,1200-1299';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const workers = process.env.TAMALLIST_MAX_WORKERS || '4';
/**
 * The tests that read git itself (the version endpoint in a checkout, the images workflow's build number). A release
 * image is built without .git (.dockerignore), so the deploy's run of this gate in the new image leaves them out; CI,
 * with the checkout, runs them.
 */
export const NEEDS_GIT = ['apps/api/test/version.test.ts', 'scripts/test/images-version.test.ts'];
const noGit = !existsSync(`${ROOT}.git`);
export const STEPS = [
  // vitest's own entry with this node (no pnpm shim in between: one less thing that can be broken on a laptop)
  { name: 'bug-id tests', cwd: ROOT, cmd: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', `--maxWorkers=${workers}`, ...(noGit ? NEEDS_GIT.flatMap((f) => ['--exclude', f]) : []), '-t', BUG_ID_PATTERN] },
  { name: 'scripted path', cwd: `${ROOT}evals`, cmd: 'node', args: ['--import', 'tsx', 'src/run.ts', `--files=${SCENARIO_FILES}`] },
  { name: 'vapi path', cwd: `${ROOT}evals`, cmd: 'node', args: ['--import', 'tsx', 'src/run.ts', '--vapi', `--files=${SCENARIO_FILES}`] },
];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const plan = process.argv.includes('--plan');
  const failed = [];
  for (const s of STEPS) {
    console.log(`STEP ${s.name}: cd ${s.cwd.replace(ROOT, './') || '.'} && ${s.cmd} ${s.args.map((a) => (/[\s'"()|\\]/.test(a) ? `'${a}'` : a)).join(' ')}`);
    if (plan) continue;
    const r = spawnSync(s.cmd, s.args, { cwd: s.cwd, stdio: 'inherit', env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '0' } });
    // a crash by signal (V8 under the in-process Postgres, ci.yml) is tried once more; a failed test is not
    const code = r.status ?? 128;
    if (code >= 128) {
      console.log(`RETRY ${s.name}: crashed (exit ${code}), once more`);
      const again = spawnSync(s.cmd, s.args, { cwd: s.cwd, stdio: 'inherit' });
      if (again.status !== 0) failed.push(s.name);
    } else if (code !== 0) failed.push(s.name);
    console.log(`${failed.includes(s.name) ? 'FAILED' : 'OK'} ${s.name}`);
  }
  if (plan) process.exit(0);
  console.log(failed.length ? `TAMALLIST-FAILED ${failed.join(', ')}` : 'TAMALLIST-OK');
  process.exit(failed.length ? 1 : 0);
}
