// SPDX-License-Identifier: AGPL-3.0-only
/**
 * H6 (batch G): a reviewed call becomes a replay scenario. The source is the QA export (docs/qa-export.md: one clinic day,
 * read-only, digits already masked as [number], dates as [date]), saved outside the repository. This makes a draft from
 * one of its calls: every name, number, pet, address and date made up by the anonymiser (anonymise.ts, which fails
 * closed), the caller's lines as turns, the assistant's as comments, tagged `replay` and with the bug IDs the call showed.
 * The draft never names the call: no call id, no clinic id, no date of the call. A person then writes its tool steps and
 * expectations (playable on both paths: the scripted planner and the Vapi route) and it becomes evals/scenarios/12xx-*.yaml.
 *
 *   pnpm --filter @attendra/evals exec tsx src/replay.ts --export <export.json> --call <id prefix> --number 1200 \
 *     --slug invented-species --bugs T1,T11 [--known <known.json>] [--out <file>]
 *
 * --known: a KnownEntities file (anonymise.ts) of the clinic's real names, kept with the export, never in the repository,
 * so the same real name always gets the same made-up one. Without it every unknown capitalised word is still replaced.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emptyKnown, type KnownEntities } from './anonymise';
import { type CallForDraft, draftScenario } from './draft-from-call';

/** One call of the QA export, as much of it as a replay needs. */
export interface ExportCall {
  id: string;
  path: string | null;
  startedAt: string;
  outcome: string | null;
  testCall: boolean;
  transcript: { speaker: string; startMs: number; endMs: number; text: string }[] | null;
}

export interface ReplayOptions {
  /** The scenario's number, 1200 to 1299 (ops/replay range). */
  number: number;
  /** A few words for the file and id, lower case with hyphens. */
  slug: string;
  /** The bug IDs the call showed (BUGS.md), at least one: the scenario carries them as tags and in its title. */
  bugs: string[];
  timezone: string;
  known?: KnownEntities;
  language?: 'en' | 'es';
}

const BUG_ID = /^(?:[A-Z]{1,4}\d*[-.]?)+[A-Za-z0-9-]*$/;

/** The export's masks as values the anonymiser turns into made-up ones: a [number] a 555 number of its own, a [date] a date. */
function unmask(text: string, i: { n: number }): string {
  return text
    .replace(/\[number\]/g, () => `720555${String(100 + (i.n++ % 100)).padStart(4, '0')}`)
    .replace(/\[date\]/g, 'January 1, 2020')
    .replace(/\[email\]/g, 'someone@example.com');
}

/** The replay draft's YAML. Throws when the call has no transcript (older than its retention) or the options are wrong. */
export function replayDraft(call: ExportCall, o: ReplayOptions): string {
  if (!Number.isInteger(o.number) || o.number < 1200 || o.number > 1299) throw new Error('a replay scenario is numbered 1200 to 1299');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(o.slug)) throw new Error('the slug is lower case words with hyphens');
  if (!o.bugs.length || o.bugs.some((b) => !BUG_ID.test(b))) throw new Error('give the bug IDs the call showed (BUGS.md), like T1,CB2');
  if (!call.transcript?.length) throw new Error('the call has no transcript in the export (kept 7 days, or never recorded)');
  const i = { n: 0 };
  const forDraft: CallForDraft = {
    callId: call.id, startedAt: new Date(call.startedAt), timezone: o.timezone, industry: 'vet',
    channel: call.testCall ? 'web' : 'phone', outcome: call.outcome, language: o.language ?? null, callerNumber: null,
    segments: call.transcript.map((t) => ({ speaker: t.speaker === 'caller' ? 'caller' as const : 'agent' as const, text: unmask(t.text, i), startMs: t.startMs, endMs: t.endMs })),
    actions: [], known: o.known ?? emptyKnown(),
  };
  const id = `replay-${o.number}-${o.slug}`;
  const draft = draftScenario(forDraft).split('\n');
  const head = [
    `# A REPLAY DRAFT (H6), anonymised by evals/src/anonymise.ts from a reviewed call. Read every line before it becomes`,
    `# evals/scenarios/${o.number}-${o.slug}.yaml: replace anything real that is left, write the tool steps and the`,
    `# expectations. Bugs it shows: ${o.bugs.join(', ')}.`,
    `id: ${id}`,
    `title: "Replay (${o.bugs.join(', ')}): TODO what this call shows, in one sentence"`,
    `tags: [replay, ${o.bugs.map((b) => b.toLowerCase()).join(', ')}]`,
  ];
  // the draft's own first lines name the call (its id); they are replaced, and nothing else may name it
  const body = draft.filter((l) => !/^# A DRAFT from call|^# replace anything real|^id: |^title: |^tags: /.test(l));
  const out = [...head, ...body].join('\n');
  if (out.includes(call.id) || out.includes(call.id.slice(0, 8))) throw new Error('the draft still names the call');
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const flag = (name: string) => { const k = args.indexOf(name); return k >= 0 ? args[k + 1] : undefined; };
  const file = flag('--export'); const prefix = flag('--call');
  if (!file || !prefix) { console.error('usage: replay.ts --export <export.json> --call <id prefix> --number 12xx --slug <words> --bugs ID,ID [--known <known.json>] [--lang es] [--out <file>]'); process.exit(2); }
  const exp = JSON.parse(readFileSync(file, 'utf8')) as { timezone: string; calls: ExportCall[] };
  const matches = exp.calls.filter((c) => c.id.startsWith(prefix));
  if (matches.length !== 1) { console.error(`${matches.length} calls start with that prefix in the export`); process.exit(2); }
  const yaml = replayDraft(matches[0]!, {
    number: Number(flag('--number')), slug: flag('--slug') ?? '', bugs: (flag('--bugs') ?? '').split(',').filter(Boolean), timezone: exp.timezone,
    known: flag('--known') ? JSON.parse(readFileSync(flag('--known')!, 'utf8')) as KnownEntities : undefined, language: flag('--lang') === 'es' ? 'es' : undefined,
  });
  const out = flag('--out');
  if (out) { writeFileSync(out, yaml, { mode: 0o600 }); console.error(`written: ${out}`); } else process.stdout.write(yaml);
}
