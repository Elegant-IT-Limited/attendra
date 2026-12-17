// SPDX-License-Identifier: AGPL-3.0-only
import { callPath, type CallEvent } from './call-events';
import { STALL_MS } from './call-markers';
import { dailyNumbers, type DayMetric, type NumbersCall, type ReplyTimes } from './call-numbers';

/**
 * How a call sounded to the caller, as numbers the voice service measures and the call
 * row keeps (migration 0044): when they first heard the assistant, how often they waited
 * in silence, and how often an answer ran past its limit. No words, no numbers.
 */
export interface CallQuality {
  /** Milliseconds from the answer to the assistant's first audio; null when the caller never heard it. */
  firstAudioMs: number | null;
  /** Caller turns met by 5 s of silence with nothing coming back. */
  stalls: number;
  /** Answers past the 60 s limit, apologised for. */
  answerTimeouts: number;
  /** The longest the caller waited after speaking for the reply to start (call-markers maxGapMs); null when none. Set at close. */
  maxGapMs?: number | null;
  /** Questions the assistant asked again after they were answered (call-markers repeatedQuestions). Set at close. */
  repeatedQuestions?: number;
}

/**
 * Every outcome a call is recorded with: what the assistant's call state ended as (packages/agent CallState.outcome),
 * and `no_audio` for a call the caller never heard (recordedOutcome). The one list the API's filters, the agent's state
 * and the dashboard's labels are checked against.
 */
export const CALL_OUTCOMES = ['booked', 'rescheduled', 'cancelled', 'task_created', 'transferred', 'info', 'emergency', 'abandoned', 'no_audio'] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

/**
 * How an animal's emergency on a call ended (batch 1b, migration 0050), set by the emergency state machine
 * (packages/agent flow/emergency.ts): put through to the team, the hospital said (and texted), an urgent request when
 * nobody could be put through, or cleared by the caller. On a demo clinic (core demo-clinic.ts) the caller only hears the
 * demo line, which names no hospital and puts nobody through: `demo_line` (migration 0064), never "sent to hospital".
 */
export const EMERGENCY_RESULTS = ['transferred', 'hospital_said', 'hospital_texted', 'urgent_request', 'cleared', 'demo_line'] as const;
export type EmergencyResult = (typeof EMERGENCY_RESULTS)[number];

/**
 * The outcome a call is recorded with. A call the caller never heard the assistant on is
 * `no_audio`, whatever else it would have been called: before 0044 those were "No action",
 * and nobody could tell an empty line from a caller who simply hung up.
 */
export function recordedOutcome(outcome: string, q: Pick<CallQuality, 'firstAudioMs'>): string {
  return q.firstAudioMs === null && outcome === 'abandoned' ? 'no_audio' : outcome;
}

/**
 * A line with nothing on it worth an alert: the caller hung up before a greeting could have
 * reached them. Longer than this with no audio, the line was empty and somebody heard nothing.
 */
export const EMPTY_CALL_MIN_MS = 4000;

/** One call as the daily digest sees it. */
export interface DigestCall {
  clinicId: string;
  channel: 'phone' | 'web';
  outcome: string | null;
  closeReason: string | null;
  firstAudioMs: number | null;
  stalls: number | null;
  answerTimeouts: number | null;
  ended: boolean;
  /** engine/flow (core callPath): gpt-realtime/tools, vapi/tools... Absent on an older reader: `unknown/planner`. */
  path?: string;
  /** The call's event log (call_events), in order; empty when it has none (older, past 7 days, or the log failed). */
  events?: DigestEvent[];
  /** The tool refusals on the call (call_actions with an error code), in order; absent when they were not read. */
  refusals?: { tool: string; code: string }[];
  /** The assistant's lines, read in memory only; null when the transcript is gone (retention). */
  agentLines?: string[] | null;
  /** The longest wait after the caller spoke, counting a turn held open past its words (calls.max_gap_ms); null when not recorded. */
  maxGapMs?: number | null;
  /** Whether the call got its readable number (C-12, v65); false when the counter was busy and it was written without one. */
  numbered?: boolean;
}

/** One event of a call's log as the digest reads it: its type, when, how many were folded into it, and an error's code. */
export type DigestEvent = Pick<CallEvent, 'type' | 'atMs'> & Partial<Pick<CallEvent, 'n' | 'errorCode' | 'errorType'>>;

/** A call that dropped instead of ending: the same test as the voice service's call_dropped alert (and the load test's). */
export const isDropped = (r: string | null) => !!r && (r === 'connection_lost' || r === 'error' || r.startsWith('socket closed'));

function percentile(sorted: number[], p: number) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

const secs = (ms: number | null) => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);

/**
 * The daily digest for the people who run Attendra: one Slack message with the last day's
 * calls and their trouble, counts and clinic names only. Empty lines, stalls, answers past the
 * limit and dropped calls each get a count and the clinics they happened at; a quiet day says so.
 */
export function dailyDigest(calls: DigestCall[], hours = 24, names: ReadonlyMap<string, string> = new Map()): string {
  const phone = calls.filter((c) => c.channel === 'phone').length;
  const web = calls.length - phone;
  const ended = calls.filter((c) => c.ended);
  const noAudio = ended.filter((c) => c.outcome === 'no_audio');
  const stalled = ended.filter((c) => (c.stalls ?? 0) > 0);
  const stalls = stalled.reduce((n, c) => n + (c.stalls ?? 0), 0);
  const timedOut = ended.filter((c) => (c.answerTimeouts ?? 0) > 0);
  const timeouts = timedOut.reduce((n, c) => n + (c.answerTimeouts ?? 0), 0);
  const dropped = ended.filter((c) => isDropped(c.closeReason));
  const firstAudio = ended.map((c) => c.firstAudioMs).filter((v): v is number => v !== null).sort((a, b) => a - b);
  const where = (list: DigestCall[]) => {
    const by = new Map<string, number>();
    for (const c of list) by.set(c.clinicId, (by.get(c.clinicId) ?? 0) + 1);
    // by name, as the team knows the clinic; its id when it has none
    return [...by.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => `${names.get(id) ?? id}: ${n}`).join(', ');
  };
  const lines = [
    `Daily digest, last ${hours} h: ${calls.length} call${calls.length === 1 ? '' : 's'} (${phone} phone, ${web} browser test), ${calls.length - ended.length} still open.`,
  ];
  if (!calls.length) return `${lines[0]} Nothing to report.`;
  lines.push(`First audio: median ${secs(percentile(firstAudio, 50))}, p90 ${secs(percentile(firstAudio, 90))} (${firstAudio.length} calls measured).`);
  const trouble: [string, DigestCall[]][] = [
    [`No audio (the caller heard nothing): ${noAudio.length}`, noAudio],
    [`Stalls (5 s of silence after the caller spoke): ${stalls} in ${stalled.length} call${stalled.length === 1 ? '' : 's'}`, stalled],
    [`Answers past the 60 s limit: ${timeouts} in ${timedOut.length} call${timedOut.length === 1 ? '' : 's'}`, timedOut],
    [`Dropped before the end: ${dropped.length}`, dropped],
  ];
  for (const [text, list] of trouble) lines.push(list.length ? `${text} (${where(list)}).` : `${text}.`);
  if (!noAudio.length && !stalled.length && !timedOut.length && !dropped.length) lines.push('No empty lines, stalls, timeouts or drops.');
  // a call written without its readable number (the counter was busy past 150 ms): rare, never hidden (FND-1216-9)
  const numberless = calls.filter((c) => c.numbered === false);
  if (numberless.length) lines.push(`Calls saved without a number (C-…): ${numberless.length} (${where(numberless)}).`);
  lines.push(...eventLines(ended));
  return lines.join('\n');
}

const NOT_MEASURED = 'not measured';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const callsN = (n: number) => plural(n, 'call');
// a measured nothing says "none" with what it was read from, so a 0 is never mistaken for a number nobody read
const metric = (m: DayMetric, unit: (n: number) => string = String) => (m.status === 'measured' ? `${m.value ? unit(m.value) : 'none'} (${callsN(m.callsMeasured)})` : NOT_MEASURED);
const reply = (r: ReplyTimes) => (r.status === 'measured' ? `p50 ${secs(r.p50)}, p90 ${secs(r.p90)} (${plural(r.n, 'turn')} in ${callsN(r.callsMeasured)})` : NOT_MEASURED);
const eventCount = (events: readonly DigestEvent[], type: string) => events.reduce((n, e) => n + (e.type === type ? (e.n ?? 1) : 0), 0);

/**
 * G3 (batch G): the digest's per-path numbers from the event log (call_events), the call rows and the refusals, by the
 * same rules as the QA export's daily numbers (core dailyNumbers). A number with nothing to read it from says "not
 * measured", never 0: no event log on the path, no transcript left, no wait recorded, no turn gate on the path (Vapi),
 * and item_too_large until the first one is logged (the event is new in batch G, so its absence proves nothing yet).
 * Counts, codes and times only: no caller, no words.
 */
function eventLines(ended: readonly DigestCall[]): string[] {
  if (!ended.length) return [];
  const pathOf = (c: DigestCall) => c.path ?? callPath(null, null);
  const asNumbers = (c: DigestCall, i: number): NumbersCall => ({
    id: String(i), path: pathOf(c), testCall: c.channel === 'web', runnerStalls: c.stalls, events: c.events ?? [], refusals: c.refusals ?? [], agentLines: c.agentLines ?? null,
  });
  const numbers = dailyNumbers(ended.map(asNumbers));
  const out = ['Per call path, from the event log:'];
  for (const p of numbers) {
    const list = ended.filter((c) => pathOf(c) === p.path);
    const logged = list.filter((c) => c.events?.length);
    const events = logged.flatMap((c) => c.events!);
    const withLog = `(${callsN(logged.length)} with a log)`;
    const waits = list.filter((c) => c.maxGapMs !== null && c.maxGapMs !== undefined);
    const long = waits.filter((c) => c.maxGapMs! > STALL_MS);
    const errors = new Map<string, number>();
    for (const e of events) if (e.type === 'error') errors.set(e.errorCode ?? e.errorType ?? 'no code', (errors.get(e.errorCode ?? e.errorType ?? 'no code') ?? 0) + (e.n ?? 1));
    const errorTotal = [...errors.values()].reduce((a, b) => a + b, 0);
    const gated = events.some((e) => e.type.startsWith('gate.'));
    const held = eventCount(events, 'gate.held_caller_talking');
    const tooLarge = eventCount(events, 'item_too_large');
    const loops = p.refusalLoops;
    out.push(
      `- ${p.path}: ${callsN(p.calls)}, ${p.callsWithEventLog} with an event log.`,
      `  Reply: ${reply(p.replyMs)}.`,
      `  Stalls (no reply within ${STALL_MS / 1000} s): ${metric(p.stalls)}.`,
      `  Waits over ${STALL_MS / 1000} s, counting turns held open past the words: ${waits.length ? (long.length ? `${callsN(long.length)}, longest ${secs(Math.max(...long.map((c) => c.maxGapMs!)))}` : `none (${callsN(waits.length)})`) : NOT_MEASURED}.`,
      `  Refusal loops (one tool refusing 3 times or more): ${list.some((c) => c.refusals) && loops.status === 'measured' ? `${loops.value ? callsN(loops.value) : `none (${callsN(loops.callsMeasured)})`}${loops.loops?.length ? ` (${loops.loops.map((l) => `${l.tool}/${l.code} in ${l.calls}`).join(', ')})` : ''}` : NOT_MEASURED}.`,
      `  Internal talk: ${metric(p.internalTalk, (n) => plural(n, 'line'))}.`,
      `  Provider errors: ${logged.length ? (errorTotal ? `${errorTotal} (${[...errors].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([code, n]) => `${code}: ${n}`).join(', ')})` : `none ${withLog}`) : NOT_MEASURED}.`,
      `  Replies held while the caller talked (held_caller_talking): ${gated ? (held ? String(held) : `none ${withLog}`) : NOT_MEASURED}.`,
      `  Answers too large for the model (item_too_large): ${tooLarge ? String(tooLarge) : NOT_MEASURED}.`,
    );
  }
  return out;
}
