#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
/* global process, console, URL */
// TamalList (H6, batch G): the permanent regression gate, one named script. It runs, in order, and fails on any failure:
//   1. every bug-ID test (a test whose name starts with its bug ID, like "G4: ..." or "CQ2-R7: ...") across the repo;
//   2. the adversarial set (scenarios 900-941, and 1300-1399 for batch I's stale and never-offered picks, English and
//      Spanish) and the replay corpus (1200-1299, reviewed calls made
//      up) on the scripted path, then
//   3. the same scenarios on the Vapi path.
// A replay tagged open-bug (its fix not merged yet) is played and reported, never counted; once it passes it fails the
// run until the tag is dropped (evals/src/scenario.ts, openBugTally). No model, no key, no network:
// the scenarios run on an in-process Postgres. CI runs it (ci.yml) and the deploy runs it in the new engine image before
// touching production (the cloud's deploy.sh), and neither has an override.
//   pnpm tamallist            run it
//   pnpm tamallist --plan     print the steps only
//   pnpm tamallist --file=<test file>   only that file's bug-ID tests, alone (one worker): the deploy gate's rerun of a
//                             file whose failures were all timeouts (the cloud's deploy.sh)
// A failed bug-ID test is printed as one line for the deploy gate: TAMALLIST-TEST-FAILED <tab> timeout|error <tab> file
// <tab> test name ("timeout": vitest's "Test timed out" or "Hook timed out", nothing else).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A bug ID at the start of a test's name (vitest matches against "describe test"): G4:, T12-live:, FND-1115-9:, REV-4: */
export const BUG_ID_PATTERN = '(?:^|\\s)(?:[A-Z]{1,4}\\d*[-.]?)+[A-Za-z0-9-]*:\\s';
export const SCENARIO_FILES = '900-941,1200-1299,1300-1399';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const UNHANDLED_REPORTER = fileURLToPath(new URL('./tamallist-unhandled-reporter.mjs', import.meta.url));
const workers = process.env.TAMALLIST_MAX_WORKERS || '4';
/**
 * The tests that read git itself (the version endpoint in a checkout, the images workflow's build number). A release
 * image is built without .git (.dockerignore), so the deploy's run of this gate in the new image leaves them out; CI,
 * with the checkout, runs them.
 */
export const NEEDS_GIT = ['apps/api/test/version.test.ts', 'scripts/test/images-version.test.ts'];
const noGit = !existsSync(`${ROOT}.git`);
const fileArg = process.argv.find((a) => a.startsWith('--file='))?.slice(7);
if (fileArg !== undefined && (!/^[A-Za-z0-9_./-]+\.test\.tsx?$/.test(fileArg) || fileArg.split('/').includes('..') || fileArg.startsWith('/'))) {
  console.error('--file takes a test file inside the repository, like packages/core/test/item-cap.test.ts');
  process.exit(2);
}
// vitest's own entry with this node (no pnpm shim in between: one less thing that can be broken on a laptop)
const bugIdStep = (maxWorkers, files) => ({ name: 'bug-id tests', cwd: ROOT, cmd: 'node', report: true, args: ['node_modules/vitest/vitest.mjs', 'run', `--maxWorkers=${maxWorkers}`, ...(noGit ? NEEDS_GIT.flatMap((f) => ['--exclude', f]) : []), '-t', BUG_ID_PATTERN, ...files] });
export const STEPS = fileArg ? [bugIdStep(1, [fileArg])] : [
  bugIdStep(workers, []),
  { name: 'scripted path', cwd: `${ROOT}evals`, cmd: 'node', args: ['--import', 'tsx', 'src/run.ts', `--files=${SCENARIO_FILES}`] },
  { name: 'vapi path', cwd: `${ROOT}evals`, cmd: 'node', args: ['--import', 'tsx', 'src/run.ts', '--vapi', `--files=${SCENARIO_FILES}`] },
];

/**
 * The failed tests in a vitest JSON report, each with its file (relative to the repository) and whether it only timed out.
 * A file that failed with no failed test (it did not load) and a missing report are errors, never timeouts. So are the
 * run's unhandled errors (tamallist-unhandled-reporter.mjs: the JSON report has no row for them), and a failed run whose
 * report shows fewer failed tests than it counted: file "unhandled", so the deploy gate fails at once, with no rerun.
 */
export function failuresOf(report, root, unhandled = []) {
  if (!report || !Array.isArray(report.testResults)) return [{ kind: 'error', file: '?', name: '(no test report)' }];
  const timedOut = (m) => /^(?:\w*Error: )?(?:Test|Hook) timed out in \d+ms/.test(String(m).trim());
  const out = [];
  for (const f of report.testResults) {
    if (f.status !== 'failed') continue;
    const file = String(f.name).startsWith(root) ? String(f.name).slice(root.length) : String(f.name);
    const failed = (f.assertionResults ?? []).filter((a) => a.status === 'failed');
    if (!failed.length) { out.push({ kind: timedOut(f.message) ? 'timeout' : 'error', file, name: '(the file did not run)' }); continue; }
    for (const a of failed) {
      const msgs = a.failureMessages ?? [];
      out.push({ kind: msgs.length && msgs.every(timedOut) ? 'timeout' : 'error', file, name: String(a.fullName ?? a.title) });
    }
  }
  for (const e of unhandled) out.push({ kind: 'error', file: 'unhandled', name: String(e?.message ?? 'unhandled error') });
  const shown = out.filter((f) => f.file !== 'unhandled' && f.name !== '(the file did not run)').length;
  if (report.success === false && !out.length) out.push({ kind: 'error', file: 'unhandled', name: '(the run failed with no failed test)' });
  else if (typeof report.numFailedTests === 'number' && report.numFailedTests > shown) out.push({ kind: 'error', file: 'unhandled', name: `(${report.numFailedTests} failed tests counted, ${shown} shown)` });
  return out;
}

const oneLine = (x) => String(x).replace(/[\t\r\n]+/g, ' ');

const stepLine = (s) => `STEP ${s.name}: cd ${s.cwd.replace(ROOT, './') || '.'} && ${s.cmd} ${s.args.map((a) => (/[\s'"()|\\]/.test(a) ? `'${a}'` : a)).join(' ')}`;

/**
 * Runs the steps in order and returns the names of the failed ones. A crash by signal (V8 under the in-process Postgres,
 * ci.yml) is tried once more, with the same environment; a failed test is not.
 */
export function runSteps(steps, spawn = spawnSync, log = console.log) {
  const failed = [];
  const env = { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '0' };
  for (const s of steps) {
    log(stepLine(s));
    // a bug-ID run also writes vitest's JSON report, read for the failed tests' lines
    const reportFile = s.report ? join(tmpdir(), `tamallist-${process.pid}-${Date.now()}.json`) : null;
    // and the run's unhandled errors, which that report leaves out
    const unhandledFile = reportFile ? reportFile.replace(/\.json$/, '-unhandled.json') : null;
    const args = reportFile ? [...s.args, '--reporter=default', '--reporter=json', `--outputFile.json=${reportFile}`, `--reporter=${UNHANDLED_REPORTER}`] : s.args;
    const stepEnv = unhandledFile ? { ...env, TAMALLIST_UNHANDLED_FILE: unhandledFile } : env;
    const r = spawn(s.cmd, args, { cwd: s.cwd, stdio: 'inherit', env: stepEnv });
    const code = r.status ?? 128;
    if (code >= 128) {
      log(`RETRY ${s.name}: crashed (exit ${code}), once more`);
      const again = spawn(s.cmd, args, { cwd: s.cwd, stdio: 'inherit', env: stepEnv });
      if (again.status !== 0) failed.push(s.name);
    } else if (code !== 0) failed.push(s.name);
    if (reportFile) {
      if (failed.includes(s.name)) {
        let report = null;
        try { report = JSON.parse(readFileSync(reportFile, 'utf8')); } catch { /* no report: an error, below */ }
        let unhandled = [];
        try { unhandled = JSON.parse(readFileSync(unhandledFile, 'utf8')); } catch { /* none written: none caught */ }
        for (const f of failuresOf(report, ROOT, unhandled)) log(`TAMALLIST-TEST-FAILED\t${f.kind}\t${oneLine(f.file)}\t${oneLine(f.name)}`);
      }
      rmSync(reportFile, { force: true });
      rmSync(unhandledFile, { force: true });
    }
    log(`${failed.includes(s.name) ? 'FAILED' : 'OK'} ${s.name}`);
  }
  return failed;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--plan')) {
    for (const s of STEPS) console.log(stepLine(s));
    process.exit(0);
  }
  const failed = runSteps(STEPS);
  console.log(failed.length ? `TAMALLIST-FAILED ${failed.join(', ')}` : 'TAMALLIST-OK');
  process.exit(failed.length ? 1 : 0);
}
