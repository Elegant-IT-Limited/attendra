// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startApi } from '../../apps/api/test/helpers';

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

/** The `run: |` block of the images workflow's "build and push" step, as GitHub hands it to bash. */
function buildStepScript(): string {
  const lines = read('.github/workflows/images.yml').split('\n');
  const step = lines.findIndex((l) => /^\s+- name: build and push\s*$/.test(l));
  expect(step, 'images.yml has a "build and push" step').toBeGreaterThan(-1);
  const run = lines.findIndex((l, i) => i > step && /^\s+run: \|\s*$/.test(l));
  const indent = /^(\s*)/.exec(lines[run + 1]!)![1]!.length;
  const body: string[] = [];
  for (const l of lines.slice(run + 1)) {
    if (l.trim() && /^(\s*)/.exec(l)![1]!.length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join('\n');
}

/** Runs that block with a stand-in docker that writes down its arguments: what the image would be built with. */
function buildArgsFor(image: string, dockerfile: string, buildArg: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'images-yml-'));
  try {
    const log = join(dir, 'docker.log');
    writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(log)}.$1\n`);
    chmodSync(join(dir, 'docker'), 0o755);
    // macOS's bash 3.2 calls an empty array unbound under `set -u` (GitHub's bash 5 does not): the same expansion, written so both take it
    writeFileSync(join(dir, 'step.sh'), buildStepScript().replaceAll('"${args[@]}"', '${args[@]+"${args[@]}"}'));
    execFileSync('bash', [join(dir, 'step.sh')], {
      cwd: ROOT,
      env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_SHA: git('rev-parse', 'HEAD'), IMAGE: image, DOCKERFILE: dockerfile, BUILD_ARG: buildArg, REF_TYPE: 'branch', REF_NAME: 'main', REPO_URL: 'https://github.example/attendra', GITHUB_STEP_SUMMARY: join(dir, 'summary') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const argv = readFileSync(`${log}.buildx`, 'utf8').split('\n');
    const out: Record<string, string> = {};
    argv.forEach((a, i) => { if (a === '--build-arg') { const [k, ...v] = argv[i + 1]!.split('='); out[k!] = v.join('='); } });
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The environment a Dockerfile gives its containers from its build args: every `ENV NAME=$ARG` whose ARG is declared. */
function imageEnv(dockerfile: string, args: Record<string, string>): Record<string, string> {
  const text = read(dockerfile);
  const declared = new Map<string, string>();
  for (const m of text.matchAll(/^ARG (\w+)(?:=(.*))?$/gm)) declared.set(m[1]!, m[2] ?? '');
  const env: Record<string, string> = {};
  for (const m of text.matchAll(/^ENV (.+)$/gm)) {
    for (const pair of m[1]!.split(/\s+/)) {
      const [name, value] = pair.split('=') as [string, string | undefined];
      const ref = /^\$\{?(\w+)\}?$/.exec(value ?? '')?.[1];
      if (ref && declared.has(ref)) env[name] = args[ref] ?? declared.get(ref)!;
    }
  }
  return env;
}

// H1 (batch G): production pulls the images CI pushes instead of building on the server. A pulled image must still say
// which build it is: CI bakes the commit, the build number (commits up to it) and dirty=false into the engine image as
// build args, the Dockerfile turns them into the environment, and GET /api/v1/version answers them. No env file on the
// server (build-versions.env) is needed any more.
describe('H1: the images CI pushes say which build they are', () => {
  const saved = { ATTENDRA_COMMIT: process.env.ATTENDRA_COMMIT, ATTENDRA_BUILD: process.env.ATTENDRA_BUILD, ATTENDRA_DIRTY: process.env.ATTENDRA_DIRTY };
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('H1: images.yml checks out the whole history, so the build number is the real commit count', () => {
    const wf = read('.github/workflows/images.yml');
    expect(wf).toMatch(/uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with: \{[^}]*fetch-depth: 0/);
  });

  it('H1: the engine image is built with the commit, the build number and dirty=false, and GET /api/v1/version answers them', async () => {
    const sha = git('rev-parse', 'HEAD');
    const args = buildArgsFor('ghcr.io/elegant-it-limited/attendra-engine', 'infra/Dockerfile', '');
    expect(args).toMatchObject({ ATTENDRA_COMMIT: sha, ATTENDRA_BUILD: git('rev-list', '--count', 'HEAD'), ATTENDRA_DIRTY: 'false' });
    const env = imageEnv('infra/Dockerfile', args);
    expect(env).toMatchObject({ ATTENDRA_COMMIT: sha, ATTENDRA_BUILD: args.ATTENDRA_BUILD, ATTENDRA_DIRTY: 'false' });
    // the API as it starts inside that image: the environment the image gives it, whatever git says
    Object.assign(process.env, { ATTENDRA_COMMIT: env.ATTENDRA_COMMIT, ATTENDRA_BUILD: env.ATTENDRA_BUILD, ATTENDRA_DIRTY: env.ATTENDRA_DIRTY });
    const api = await startApi({ demoMode: false });
    try {
      const res = await api.request('GET', '/api/v1/version', { origin: null });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ commit: sha.slice(0, 8), build: Number(args.ATTENDRA_BUILD), dirty: false });
    } finally {
      await api.app.close();
    }
  });

  it('H1: the dashboard image builds with its API address as before (the version args are the engine image\'s own)', () => {
    const args = buildArgsFor('ghcr.io/elegant-it-limited/attendra-web', 'infra/web.Dockerfile', 'API_URL=http://api:8081');
    expect(args.API_URL).toBe('http://api:8081');
  });
});
