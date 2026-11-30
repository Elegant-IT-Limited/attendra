import { describe, expect, it } from 'vitest';
import { capItem, cleanEvent, ITEM_BUDGET_BYTES, itemTooLarge, itemTooLargeOf, trimToBytes } from '../src';

// G1: the one cap on what goes to a voice model (realtime API and Vapi). Made-up text only.
const bytes = (s: string) => new TextEncoder().encode(s).length;
/**
 * The fastest of `runs` timed calls, after one call to warm the code up. One sample on a busy shared CI runner can be
 * cut off by the scheduler for longer than the budget (56 ms against 50 in CI, FLK-15); the fastest run still shows
 * the old one-field-per-step version, which took seconds.
 */
const fastest = <T>(fn: () => T, runs = 5): { ms: number; result: T } => {
  let result = fn();
  let ms = Infinity;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    result = fn();
    ms = Math.min(ms, performance.now() - t0);
  }
  return { ms, result };
};

describe('G1: capItem', () => {
  it('G1: leaves an item under the budget as it is', () => {
    const text = JSON.stringify({ ok: true, say: 'Fine.' });
    expect(capItem(text)).toEqual({ text, bytes: bytes(text), cut: false });
  });

  it('G1: keeps code and say first in valid JSON, trims the largest other fields, and says it was cut', () => {
    const src = { data: { passages: Array.from({ length: 6 }, (_, i) => ({ title: `Part ${i}`, text: 'x'.repeat(3000) })), today: 'Open 8 to 6' }, say: 'Answer from these.', ok: true, code: 'info', spoken: 'We open at 8.' };
    const out = capItem(JSON.stringify(src));
    expect(out.cut).toBe(true);
    expect(bytes(out.text)).toBeLessThanOrEqual(ITEM_BUDGET_BYTES);
    const parsed = JSON.parse(out.text) as Record<string, unknown>;
    expect(Object.keys(parsed).slice(0, 4)).toEqual(['ok', 'code', 'say', 'spoken']);
    expect(parsed).toMatchObject({ ok: true, code: 'info', say: 'Answer from these.', spoken: 'We open at 8.', truncated: true, data: { today: 'Open 8 to 6' } });
  });

  it('G1: cuts even a say longer than the budget, and plain text keeps its start, never split inside a character', () => {
    const long = capItem(JSON.stringify({ ok: false, say: 'ñ'.repeat(5000) }));
    expect(bytes(long.text)).toBeLessThanOrEqual(ITEM_BUDGET_BYTES);
    expect(JSON.parse(long.text)).toMatchObject({ ok: false, truncated: true });
    const note = capItem(`Call state: ${'😀'.repeat(4000)}`);
    expect(note.cut).toBe(true);
    expect(bytes(note.text)).toBeLessThanOrEqual(ITEM_BUDGET_BYTES);
    expect(note.text.startsWith('Call state: 😀')).toBe(true);
    expect(note.text.endsWith('😀…')).toBe(true);
    expect(trimToBytes('abc', 10)).toBe('abc');
  });

  it('G1: an item_too_large event keeps its tool, size and budget in the id columns, and reads back', () => {
    const row = cleanEvent(itemTooLarge('get_clinic_info', 40_211, ITEM_BUDGET_BYTES));
    expect(row).toEqual({ type: 'item_too_large', itemId: 'get_clinic_info', responseId: 'bytes.40211:budget.6144', errorCode: null, errorType: null });
    expect(itemTooLargeOf({ type: row.type, itemId: row.itemId ?? null, responseId: row.responseId ?? null })).toEqual({ tool: 'get_clinic_info', bytes: 40_211, budget: 6144 });
    expect(itemTooLargeOf({ type: 'error', itemId: null, responseId: null })).toBeNull();
  });
});

// G1 (review): the cap's worst cases. Each finishes fast, keeps the say, and stays valid JSON. Made-up text only.
describe('G1: capItem, worst cases', () => {
  const BUDGET = ITEM_BUDGET_BYTES;
  it('G1: a result whose data has thousands of small fields keeps its say, within budget, in under 50 ms at its fastest of 5 runs (REVIEW-G1a, FLK-15)', () => {
    const data: Record<string, string> = {};
    for (let i = 0; i < 6000; i++) data[`faq_${i}`] = `answer number ${i}`;
    const text = JSON.stringify({ ok: true, code: 'clinic_info', say: 'Answer from one of these facts.', data });
    const { ms, result: c } = fastest(() => capItem(text));
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    const out = JSON.parse(c.text);
    expect(out).toMatchObject({ ok: true, code: 'clinic_info', say: 'Answer from one of these facts.', truncated: true });
    expect(Object.keys(out.data).length).toBeGreaterThan(0);
    expect(ms).toBeLessThan(50);
  });
  it('G1: thousands of small top-level fields keep say, in under 50 ms at its fastest of 5 runs (REVIEW-G1b, FLK-15)', () => {
    const o: Record<string, unknown> = { ok: true, say: 'Keep me.' };
    for (let i = 0; i < 6000; i++) o[`k${i}`] = `v${i}`;
    const text = JSON.stringify(o);
    const { ms, result: c } = fastest(() => capItem(text));
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    expect(JSON.parse(c.text).say).toBe('Keep me.');
    expect(ms).toBeLessThan(50);
  });
  it('G1: deeply nested JSON with a huge leaf stays valid JSON within budget (REVIEW-G1c)', () => {
    let node: unknown = { text: 'x'.repeat(50_000) };
    for (let i = 0; i < 300; i++) node = { level: i, child: node };
    const c = capItem(JSON.stringify({ ok: true, say: 'Nested.', data: node }));
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    expect(JSON.parse(c.text).say).toBe('Nested.');
  });
  it('G1: a top-level JSON array is cut to valid JSON (REVIEW-G1d)', () => {
    const arr = Array.from({ length: 2000 }, (_, i) => ({ q: `question ${i}`, a: 'an answer '.repeat(5) }));
    const c = capItem(JSON.stringify(arr));
    expect(c.cut).toBe(true);
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    const out = JSON.parse(c.text) as unknown[];
    expect(Array.isArray(out) && out.length > 0).toBe(true);
    expect(out[0]).toEqual(arr[0]);
  });
  it('G1: emoji and accents at the cut never split a character (REVIEW-G1e)', () => {
    const say = 'Sí, señora 🐶 '.repeat(2000);
    const c = capItem(JSON.stringify({ ok: true, say }));
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    const out = JSON.parse(c.text);
    expect(out.say).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(out.say.endsWith('…')).toBe(true);
  });
  it('G1: a large array of large FAQ objects keeps code, say and some answers (REVIEW-G1f)', () => {
    const faqs = Array.from({ length: 60 }, (_, i) => ({ id: `f${i}`, question: `Question ${i}?`, answer: `Answer ${i}. `.repeat(200) }));
    const c = capItem(JSON.stringify({ ok: true, code: 'clinic_info', say: 'Answer from these.', data: { faqs } }));
    const out = JSON.parse(c.text);
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    expect(out).toMatchObject({ ok: true, code: 'clinic_info', say: 'Answer from these.', truncated: true });
    expect(out.data.faqs.length).toBeGreaterThan(0);
  });
  it('G1: when even the kept fields are over, the say and code are what is left, cut to fit', () => {
    const c = capItem(JSON.stringify({ ok: false, code: 'too_long', say: 'Lo siento. '.repeat(1500), spoken: 'b'.repeat(9000), data: { x: 'y'.repeat(9000) } }));
    expect(bytes(c.text)).toBeLessThanOrEqual(BUDGET);
    const out = JSON.parse(c.text);
    expect(out).toMatchObject({ ok: false, code: 'too_long', truncated: true });
    expect(out.say.startsWith('Lo siento.')).toBe(true);
  });
});
