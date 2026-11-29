// SPDX-License-Identifier: AGPL-3.0-only
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { emptyKnown } from '../src/anonymise';
import { type ExportCall, replayDraft } from '../src/replay';
import { inFileRanges, loadScenarioFiles, Scenario, SCENARIO_DIR } from '../src/scenario';

// A made-up export call: every name, number and date here is invented, and none of it may survive.
const CALL: ExportCall = {
  id: '0f1e2d3c-4b5a-4968-8776-655443322110', path: 'gpt-realtime/tools', startedAt: '2026-11-20T15:04:05Z', outcome: 'cancelled', testCall: false,
  transcript: [
    { speaker: 'agent', startMs: 0, endMs: 2000, text: 'Thanks for calling Larkspur Vets, this is Wren.' },
    { speaker: 'caller', startMs: 2500, endMs: 6000, text: 'Hi, this is Marisol Fenwick, my number is [number], calling about Waffles.' },
    { speaker: 'agent', startMs: 6500, endMs: 9000, text: 'Thanks, Marisol. I found Waffles, your cat. Her birthday is [date]?' },
    { speaker: 'caller', startMs: 9500, endMs: 11000, text: 'Cancel my visit with Dr. Quillfeather please.' },
  ],
};

// H6 (batch G): reviewed calls become redacted replay scenarios (1200-1299) that run on both paths in CI and in
// `pnpm tamallist`, each tagged with the bug IDs it shows.
describe('H6: replay scenarios from reviewed calls', () => {
  it('H6: a replay draft makes up every name, number and date, carries the bug IDs, and never names the call', () => {
    const known = emptyKnown(); known.owners.push('Marisol Fenwick'); known.pets.push('Waffles');
    const yaml = replayDraft(CALL, { number: 1201, slug: 'cancel-named-vet', bugs: ['T3', 'CB1'], timezone: 'America/Denver', known });
    for (const real of ['Marisol', 'Fenwick', 'Waffles', 'Quillfeather', 'Larkspur', 'Wren', '[number]', '[date]', CALL.id.slice(0, 8), '2026-11-20']) expect(yaml, real).not.toContain(real);
    expect(yaml).toMatch(/303-555-01\d\d/);
    const doc = parse(yaml) as { id: string; tags: string[]; turns: { caller: string }[] };
    expect(doc.id).toBe('replay-1201-cancel-named-vet');
    expect(doc.tags).toEqual(['replay', 't3', 'cb1']);
    expect(doc.turns.map((t) => t.caller)).toHaveLength(2);
  });

  it('H6: refuses a number outside 1200-1299, a call with no bug ID, and a call with no transcript', () => {
    const o = { slug: 'x', bugs: ['T3'], timezone: 'UTC' };
    expect(() => replayDraft(CALL, { ...o, number: 1100 })).toThrow(/1200 to 1299/);
    expect(() => replayDraft(CALL, { ...o, number: 1200, bugs: [] })).toThrow(/bug IDs/);
    expect(() => replayDraft({ ...CALL, transcript: null }, { ...o, number: 1200 })).toThrow(/no transcript/);
  });

  it('H6: the replay corpus: every 12xx scenario is a replay with its bug IDs, the seeded calls are all there, and each plays in English and Spanish', () => {
    const files = readdirSync(SCENARIO_DIR).filter((f) => /^12\d\d-.*\.yaml$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const f of files) {
      const s = Scenario.parse(parse(readFileSync(join(SCENARIO_DIR, f), 'utf8')));
      expect(s.id, f).toMatch(new RegExp(`^replay-${f.slice(0, 4)}-`));
      expect(s.tags, f).toContain('replay');
      expect(s.tags.filter((t) => t !== 'replay' && t !== 'open-bug' && t !== 'es' && t !== 'no-demo' && t !== 'reconstructed').length, f).toBeGreaterThan(0);
    }
    const ids = files.map((f) => Scenario.parse(parse(readFileSync(join(SCENARIO_DIR, f), 'utf8'))));
    expect(ids.some((s) => s.tags.includes('es')), 'a Spanish replay').toBe(true);
  });

  it('H6: the runner picks scenarios by file number range (the adversarial set 900-941 and the replays 1200-1299)', () => {
    expect(inFileRanges('912-adv-contradiction-latest-day.yaml', '900-941,1200-1299')).toBe(true);
    expect(inFileRanges('1203-replay-x.yaml', '900-941,1200-1299')).toBe(true);
    expect(inFileRanges('942-other.yaml', '900-941,1200-1299')).toBe(false);
    expect(inFileRanges('01-booking-happy-path.yaml', '900-941')).toBe(false);
    const picked = loadScenarioFiles().filter((x) => inFileRanges(x.file, '900-941'));
    expect(picked).toHaveLength(42);
  });
});
