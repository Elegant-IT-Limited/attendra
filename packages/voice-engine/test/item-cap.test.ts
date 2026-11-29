import { type CallEventInput, RIVERBEND_CLINIC, zonedInstant } from '@attendra/core';
import { describe, expect, it, vi } from 'vitest';
import { GptLiveEngine, RealtimeEngine, type RealtimeSocket, type SidebandSocket } from '../src';

// G1 (foundation 2026-11-29, item 6): nothing capped what went to the realtime API. A test call's event log had
// `invalid_request_error/string_above_max_length` six times: the API refused an item, so the model never saw the tool
// result it was waiting for and answered without it. Made-up clinic data only.
const NOW = zonedInstant('2026-09-28', '10:00', RIVERBEND_CLINIC.timezone);
const vet = { ...RIVERBEND_CLINIC, voiceFlow: 'tools' as const };
/** The budget every item is cut to (about 6 KB). */
const BUDGET = 6 * 1024;
/**
 * The realtime API's own limit on one item's text, as the fake below applies it. The real figure is not published (the
 * error's message names it, and the event log keeps only the code); any limit above the budget behaves the same here.
 */
const FAKE_API_LIMIT = 10_240;

/** The text fields of an item the API checks for length: a function call's output, a message's text parts. */
const textsOf = (e: Record<string, unknown>): string[] => {
  const item = e.item as { output?: unknown; content?: { text?: unknown }[] } | undefined;
  if (!item) return [];
  return [item.output, ...(item.content ?? []).map((c) => c.text)].filter((t): t is string => typeof t === 'string');
};

/**
 * A realtime call socket that behaves like the API did on that call: an item with a text over the limit is refused
 * with an error event and never enters the conversation. What was accepted is in `items`.
 */
function strictSocket() {
  const sent: Record<string, unknown>[] = [];
  const items: Record<string, unknown>[] = [];
  const handlers: Record<string, ((x: never) => void)[]> = {};
  const play = (e: Record<string, unknown>) => handlers.event?.forEach((h) => h(e as never));
  const ws: RealtimeSocket = {
    send: (e) => {
      sent.push(e);
      if (e.type !== 'conversation.item.create') return;
      if (textsOf(e).some((t) => t.length > FAKE_API_LIMIT)) {
        play({ type: 'error', event_id: `err_${sent.length}`, error: { type: 'invalid_request_error', code: 'string_above_max_length', message: 'string too long' } });
        return;
      }
      items.push(e.item as Record<string, unknown>);
    },
    on: ((event: string, h: (x: never) => void) => { (handlers[event] ??= []).push(h); }) as RealtimeSocket['on'],
    close: vi.fn(),
    socket: { readyState: 1, on: () => undefined } as RealtimeSocket['socket'],
  };
  return { ws, sent, items, play };
}

async function call(id: string) {
  const s = strictSocket();
  const e = new RealtimeEngine({ realtime: { calls: { accept: vi.fn(async () => {}) } } } as never, 'gpt-realtime-2.1', () => s.ws);
  await e.accept(id, vet, NOW, undefined, { flow: 'tools' });
  const sideband = e.attach(id);
  const traced: CallEventInput[] = [];
  sideband.onTrace?.((t) => traced.push(t));
  const errors: unknown[] = [];
  sideband.onEvent((ev) => { if (ev.type === 'error') errors.push(ev); });
  s.play({ type: 'response.done', event_id: `${id}_g` }); // the greeting's reply is over
  return { s, sideband, traced, errors };
}

/** A clinic-info result the size of a long FAQ and document answer: about 40 KB, with its words to say. */
const bigResult = () => JSON.stringify({
  ok: true, outcome: 'ok', stage: 'open', code: 'clinic_info', say: 'Answer from one of these facts in a sentence or two.', spoken: 'We are open until 6 today.',
  data: {
    today: 'Open 8 AM to 6 PM', providers: Array.from({ length: 12 }, (_, i) => ({ name: `Dr. Example ${i}`, specialty: 'general practice', hours: 'Mon-Fri 8-6' })),
    passages: Array.from({ length: 8 }, (_, i) => ({ title: `Handbook part ${i}`, text: 'Lorem ipsum dolor sit amet. '.repeat(170) })),
  },
});

describe('G1: what goes to the realtime API is capped', () => {
  it('G1: a 40 KB tool result reaches the model capped (valid JSON, code and say kept) instead of being refused with string_above_max_length', async () => {
    const { s, sideband, traced, errors } = await call('rtc_g1_tool');
    s.play({ type: 'response.created', event_id: 'g1_rc' });
    s.play({ type: 'response.function_call_arguments.done', event_id: 'g1_f', call_id: 'call_g1', name: 'get_clinic_info', arguments: '{"question":"hours"}' });
    const output = bigResult();
    expect(output.length).toBeGreaterThan(FAKE_API_LIMIT);
    sideband.send({ type: 'tool.result', event_id: 'tool_call_g1', call_id: 'call_g1', output });
    // no item was refused: the model has the result it waited for
    expect(errors).toEqual([]);
    const result = s.items.find((i) => i.type === 'function_call_output' && i.call_id === 'call_g1') as { output: string } | undefined;
    expect(result).toBeDefined();
    expect(Buffer.byteLength(result!.output, 'utf8')).toBeLessThanOrEqual(BUDGET);
    const parsed = JSON.parse(result!.output) as Record<string, unknown>;
    expect(parsed).toMatchObject({ ok: true, code: 'clinic_info', say: 'Answer from one of these facts in a sentence or two.', spoken: 'We are open until 6 today.', truncated: true });
    // the cut is on the call's event log, with the tool's name and the sizes
    expect(traced).toContainEqual(expect.objectContaining({ type: 'item_too_large', data: { tool: 'get_clinic_info', bytes: Buffer.byteLength(output, 'utf8'), budget: BUDGET } }));
  });

  it('G1: a lookup handed over ahead of the reply, and a long system note, are capped too', async () => {
    const { s, sideband, traced, errors } = await call('rtc_g1_note');
    s.play({ type: 'input_audio_buffer.committed', event_id: 'g1n_c', item_id: 'item_g1n' });
    sideband.send({ type: 'turns.manual', event_id: 'm1', on: true });
    s.play({ type: 'input_audio_buffer.committed', event_id: 'g1n_c2', item_id: 'item_g1n2' });
    sideband.send({ type: 'tool.inject', event_id: 'inj', call_id: 'spec_g1', name: 'search_knowledge', arguments: '{}', output: bigResult() });
    sideband.send({ type: 'context.note', event_id: 'n1', content: `Call state: ${'a long line of state. '.repeat(900)}` });
    sideband.send({ type: 'session.instructions.append', event_id: 'i1', delegation_id: null, content: `New instructions: ${'say this. '.repeat(2000)}` } as never);
    expect(errors).toEqual([]);
    expect(s.items.find((i) => i.type === 'function_call_output' && i.call_id === 'spec_g1')).toBeDefined();
    for (const e of s.sent.filter((x) => x.type === 'conversation.item.create')) for (const t of textsOf(e)) expect(Buffer.byteLength(t, 'utf8')).toBeLessThanOrEqual(BUDGET);
    expect(traced.filter((t) => t.type === 'item_too_large').map((t) => (t as { data?: { tool?: string } }).data?.tool)).toEqual(['search_knowledge', 'context.note', 'instructions']);
  });

  it('G1: a small result goes as it was, with no event', async () => {
    const { s, sideband, traced } = await call('rtc_g1_small');
    s.play({ type: 'response.created', event_id: 'g1s_rc' });
    s.play({ type: 'response.function_call_arguments.done', event_id: 'g1s_f', call_id: 'call_g1s', name: 'clinic_now', arguments: '{}' });
    const output = JSON.stringify({ ok: true, outcome: 'ok', data: { open: true } });
    sideband.send({ type: 'tool.result', event_id: 'tool_call_g1s', call_id: 'call_g1s', output });
    expect((s.items.find((i) => i.call_id === 'call_g1s') as { output: string }).output).toBe(output);
    expect(traced.some((t) => t.type === 'item_too_large')).toBe(false);
  });
});

/** A GPT-Live sideband that refuses an over-long item the way the realtime API does, and keeps what it accepted. */
function strictLiveSocket() {
  const sent: Record<string, unknown>[] = [];
  const handlers: Record<string, ((x: never) => void)[]> = {};
  const play = (e: Record<string, unknown>) => handlers.event?.forEach((h) => h(e as never));
  const errors: unknown[] = [];
  const ws = {
    send: (e: Record<string, unknown>) => {
      const texts = [...textsOf(e), ...(typeof e.content === 'string' ? [e.content] : [])];
      if (texts.some((t) => t.length > FAKE_API_LIMIT)) { errors.push({ code: 'string_above_max_length' }); return; }
      sent.push(e);
    },
    on: (event: string, h: (x: never) => void) => { (handlers[event] ??= []).push(h); return ws; },
    close: vi.fn(),
    socket: { readyState: 1, on: () => undefined },
  } as unknown as SidebandSocket;
  return { ws, sent, play, errors };
}

describe('G1: what goes to GPT-Live is capped too', () => {
  it('G1: a 40 KB tool result on the GPT-Live tools path reaches the model capped, with code and say kept, and an item_too_large event', async () => {
    const s = strictLiveSocket();
    const e = new GptLiveEngine({ live: { sessions: { accept: vi.fn(async () => {}) } } } as never, 'gpt-live-1', () => s.ws);
    await e.accept('live_g1', vet, NOW, undefined, { flow: 'tools' });
    const sideband = e.attach('live_g1');
    const traced: CallEventInput[] = [];
    sideband.onTrace?.((t) => traced.push(t));
    s.play({ type: 'response.event', event_id: 'g1l_f', delegation_id: 'd1', event: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_g1l', name: 'get_clinic_info', arguments: '{}' } } });
    const output = bigResult();
    sideband.send({ type: 'tool.result', event_id: 't_g1l', call_id: 'call_g1l', output });
    sideband.send({ type: 'context.caller', event_id: 'cc_g1l', content: `About the number calling: ${'it called before. '.repeat(900)}` });
    expect(s.errors).toEqual([]);
    const item = s.sent.find((x) => x.type === 'response.item.create') as { item: { output: string } } | undefined;
    expect(item).toBeDefined();
    expect(Buffer.byteLength(item!.item.output, 'utf8')).toBeLessThanOrEqual(BUDGET);
    expect(JSON.parse(item!.item.output)).toMatchObject({ ok: true, code: 'clinic_info', say: 'Answer from one of these facts in a sentence or two.', truncated: true });
    const append = s.sent.find((x) => x.type === 'session.instructions.append') as { content: string } | undefined;
    expect(Buffer.byteLength(append!.content, 'utf8')).toBeLessThanOrEqual(BUDGET);
    expect(traced.filter((t) => t.type === 'item_too_large').map((t) => (t as { data?: { tool?: string } }).data?.tool)).toEqual(['get_clinic_info', 'context.caller']);
  });

  it('G1: on the planner path a long backend answer (commentary), a long instructions append and a long thinking note reach the model capped (REVIEW-G1g)', async () => {
    const s = strictLiveSocket();
    const e = new GptLiveEngine({ live: { sessions: { accept: vi.fn(async () => {}) } } } as never, 'gpt-live-1', () => s.ws);
    await e.accept('live_g1r', { ...RIVERBEND_CLINIC, voiceFlow: 'planner' as const }, NOW, undefined, { flow: 'planner' });
    const sideband = e.attach('live_g1r');
    const traced: CallEventInput[] = [];
    sideband.onTrace?.((t) => traced.push(t));
    sideband.send({ type: 'session.commentary.append', event_id: 'c1', delegation_id: 'd1', content: `From the clinic's documents: ${'a long passage of text. '.repeat(1500)}` } as never);
    sideband.send({ type: 'session.instructions.append', event_id: 'i1', delegation_id: 'd1', content: `New instructions: ${'say this. '.repeat(2000)}` } as never);
    sideband.send({ type: 'session.thinking.append', event_id: 'th1', delegation_id: 'd1', content: `Still looking: ${'checking the schedule. '.repeat(1000)}` } as never);
    expect(s.errors).toEqual([]);
    const contents = s.sent.filter((x) => typeof x.content === 'string');
    expect(contents.map((x) => x.type)).toEqual(['session.commentary.append', 'session.instructions.append', 'session.thinking.append']);
    for (const x of contents) expect(Buffer.byteLength(x.content as string, 'utf8')).toBeLessThanOrEqual(BUDGET);
    expect((contents[0]!.content as string).startsWith("From the clinic's documents: a long passage")).toBe(true);
    expect(contents[0]).toMatchObject({ event_id: 'c1', delegation_id: 'd1' });
    expect(traced.filter((t) => t.type === 'item_too_large').map((t) => (t as { data?: { tool?: string } }).data?.tool)).toEqual(['session.commentary.append', 'session.instructions.append', 'session.thinking.append']);
  });
});
