// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { P0_KINDS, runbookLink } from '../../packages/observability/src/paging';

const ROOT = new URL('../../', import.meta.url).pathname;
const RUNBOOK = 'https://github.com/Elegant-IT-Limited/attendra/blob/main/docs/runbook.md';
/** GitHub's anchor for a heading: lower case, spaces to hyphens, punctuation dropped. */
const anchorOf = (heading: string) => heading.trim().toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');

// H3 (batch G): every page links to its section of one runbook page in the engine repo (ATTENDRA_RUNBOOK_URL), with an
// anchor that stays put: the provider-ended call, quota, stalls, a failed deploy smoke call, backup and restore failures.
describe('H3: the runbook every page links to', () => {
  const text = readFileSync(join(ROOT, 'docs/runbook.md'), 'utf8');
  const anchors = new Set([...text.matchAll(/^## (.+)$/gm)].map((m) => anchorOf(m[1]!)));

  it('H3: docs/runbook.md has a section for every P0 kind the engine pages for, and for the server\'s own pages', () => {
    for (const rule of Object.values(P0_KINDS)) expect(anchors, rule.runbook).toContain(rule.runbook);
    for (const a of ['provider-ended-call', 'openai-quota', 'stalls', 'deploy-smoke-failed', 'backup-failed', 'restore-failed', 'database-down', 'api-down', 'voice-down', 'disk-full', 'health-check-failed', 'not-answering']) expect(anchors, a).toContain(a);
  });

  it('H3: each section says what it means and who to tell', () => {
    const sections = text.split(/^## /m).slice(1);
    for (const s of sections) {
      const name = s.split('\n')[0]!;
      expect(s, name).toMatch(/\*\*What it means\.\*\*/);
      expect(s, name).toMatch(/\*\*Who to tell\.\*\*/);
    }
  });

  it('H3: a runbook address that is one page links to the alert\'s section; a folder still links to <runbook>.md', () => {
    expect(runbookLink(RUNBOOK, 'openai_quota')).toBe(`${RUNBOOK}#openai-quota`);
    expect(runbookLink(`${RUNBOOK}#old-anchor`, 'call_failed')).toBe(`${RUNBOOK}#calls-failing`);
    expect(runbookLink('https://runbooks.example/attendra/', 'call_failed')).toBe('https://runbooks.example/attendra/calls-failing.md');
    expect(runbookLink('http://runbooks.example/runbook.md', 'call_failed')).toBeUndefined();
  });

  it('H3: .env.example names the runbook page', () => {
    expect(readFileSync(join(ROOT, '.env.example'), 'utf8')).toMatch(/^# .*runbook\.md#/m);
  });
});
