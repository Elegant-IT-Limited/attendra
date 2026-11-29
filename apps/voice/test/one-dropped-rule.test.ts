import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// RPT-batch-11-07-5-3: the dropped-call rule lived twice (the voice service's call_dropped alert and the daily digest);
// now the voice service imports the digest's one rule (core isDropped), and nothing else in the voice service or the packages repeats it.
const ROOT = join(import.meta.dirname, '../../..');
const sources = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'node_modules' ? [] : sources(p)) : p.endsWith('.ts') ? [p] : [];
});

describe('RPT-batch-11-07-5-3: one isDropped rule', () => {
  it('RPT-batch-11-07-5-3: the voice service uses core isDropped, and only core spells the rule out', () => {
    const runtime = readFileSync(join(ROOT, 'apps/voice/src/runtime.ts'), 'utf8');
    expect(runtime).toMatch(/import \{[^}]*\bisDropped\b[^}]*\} from '@attendra\/core'/);
    // the voice service and the packages (the worker's summariser is another area's: listed in the batch report)
    const spelled = [...sources(join(ROOT, 'apps/voice')), ...sources(join(ROOT, 'packages'))]
      .filter((p) => p.includes('/src/') && readFileSync(p, 'utf8').includes("startsWith('socket closed')"))
      .map((p) => p.slice(ROOT.length + 1));
    expect(spelled).toEqual(['packages/core/src/call-health.ts']);
  });
});
