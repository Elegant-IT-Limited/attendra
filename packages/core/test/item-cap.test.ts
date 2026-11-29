import { describe, expect, it } from 'vitest';
import { capItem, cleanEvent, ITEM_BUDGET_BYTES, itemTooLarge, itemTooLargeOf, trimToBytes } from '../src';

// G1: the one cap on what goes to a voice model (realtime API and Vapi). Made-up text only.
const bytes = (s: string) => new TextEncoder().encode(s).length;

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
