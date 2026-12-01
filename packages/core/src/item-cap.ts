// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The size cap on what goes to a voice model (G1, foundation 2026-11-29 item 6): every tool result and every system note
 * sent to the realtime API, and every result and message sent to Vapi, goes through capItem. Nothing capped them before:
 * a test call's event log had `string_above_max_length` six times, an item the API refused, so the model never saw the
 * tool result it waited for and answered without it ("contact the clinic", or silence).
 *
 * The budget is about 6 KB, far below the API's own limit and still room for any answer a caller needs in a sentence or
 * two. A JSON result stays valid JSON: the fields that say what happened and what to say (`ok`, `code`, `outcome`,
 * `say`, `spoken`, `stage`, `next`) go first and are kept; the largest other fields are trimmed or dropped until it fits,
 * in one pass, and `truncated: true` says so. A JSON list keeps its first items. Plain text (a note) keeps its start.
 */

/** The most bytes (UTF-8) one item may carry to a voice model. */
export const ITEM_BUDGET_BYTES = 6 * 1024;

/** The fields a result is about, in the order they go first: never trimmed while anything else can be. */
export const ITEM_KEEP_FIRST = ['ok', 'code', 'outcome', 'say', 'spoken', 'stage', 'next'] as const;
const KEEP = new Set<string>(ITEM_KEEP_FIRST);

/** What capItem did: the text to send, its size before, and whether it was cut. */
export interface CappedItem { text: string; bytes: number; cut: boolean }

const encoder = new TextEncoder();
/**
 * UTF-8 bytes of a text: a short one counted without encoding it (the cap measures thousands of small values in one
 * item), a long one by the encoder.
 */
function byteLength(s: string): number {
  if (s.length > 256) return encoder.encode(s).length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { n += 4; i++; }
    else n += 3; // the rest of the basic plane, and a lone surrogate (sent as U+FFFD, 3 bytes)
  }
  return n;
}

/** The start of a text that fits in `max` bytes, ending in "…" when it was cut, never split inside a character. */
export function trimToBytes(text: string, max: number): string {
  if (byteLength(text) <= max) return text;
  const room = Math.max(0, max - byteLength('…'));
  // a code point at a time from a first guess: bytes per character are 1 to 4
  let end = Math.min(text.length, room);
  while (end > 0 && byteLength(text.slice(0, end)) > room) end = Math.floor(end * 0.9);
  // never between the two halves of a character outside the basic plane
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  let out = text.slice(0, end);
  for (const ch of [...text.slice(end)]) { if (byteLength(out + ch) > room) break; out += ch; }
  return `${out}…`;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const size = (v: Json) => byteLength(JSON.stringify(v));
/** The bytes of `"key":` in an object. */
const keyBytes = (k: string) => byteLength(JSON.stringify(k)) + 1;

/** A text value cut to fit in `room` bytes as JSON (quotes and escapes counted), or undefined when there is no room. */
function fitString(value: string, room: number): string | undefined {
  let target = room - 2;
  for (let i = 0; i < 30 && target > 0; i++) {
    const cut = trimToBytes(value, target);
    if (size(cut) <= room) return cut;
    target = Math.floor(target * 0.9);
  }
  return undefined;
}

/**
 * `value` made to fit in `room` bytes, or undefined when it cannot. Linear in the value's size (the cap runs on the
 * call's event loop: G1 review, thousands of small fields took seconds one key at a time). An object keeps the keys in
 * `keep` and drops or shrinks the others largest first, in one pass; a list keeps its first items that fit, the next one
 * made smaller if it can be; a long text is cut. Inside a large object (a result's data) its own `say` is kept too.
 */
function fit(value: Json, room: number, keep: ReadonlySet<string>): Json | undefined {
  if (room <= 0) return undefined;
  const bytes = size(value);
  if (bytes <= room) return value;
  if (typeof value === 'string') return value.length > 80 ? fitString(value, room) : undefined;
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    const out: Json[] = [];
    let used = 2;
    for (const item of value) {
      const sep = out.length ? 1 : 0;
      const s = size(item);
      if (used + sep + s <= room) { out.push(item); used += sep + s; continue; }
      const smaller = fit(item, room - used - sep, KEEP);
      if (smaller !== undefined) out.push(smaller);
      break;
    }
    return out;
  }
  const entries = Object.entries(value);
  const parts = entries.map(([k, v]) => ({ k, v, s: keyBytes(k) + size(v), kept: keep.has(k) || k === 'truncated' }));
  let count = parts.length;
  let total = 2 + parts.reduce((a, p) => a + p.s, 0) + Math.max(0, count - 1);
  const next = new Map<string, Json | undefined>();
  for (const p of parts.filter((x) => !x.kept).sort((a, b) => b.s - a.s)) {
    if (total <= room) break;
    const over = total - room;
    const valueRoom = p.s - keyBytes(p.k) - over;
    const shrinkable = typeof p.v === 'string' ? p.v.length > 80 : p.v !== null && typeof p.v === 'object' && p.s > 200;
    const smaller = shrinkable && valueRoom >= 40 ? fit(p.v, valueRoom, KEEP) : undefined;
    if (smaller !== undefined) {
      total -= p.s - (keyBytes(p.k) + size(smaller));
      next.set(p.k, smaller);
    } else {
      total -= p.s + (count > 1 ? 1 : 0);
      count--;
      next.set(p.k, undefined);
    }
  }
  if (total > room) return undefined;
  const out: { [k: string]: Json } = {};
  for (const p of parts) {
    if (!next.has(p.k)) out[p.k] = p.v;
    else if (next.get(p.k) !== undefined) out[p.k] = next.get(p.k)!;
  }
  return out;
}

/**
 * A text for a voice model, at most `budget` bytes: unchanged when it fits. JSON stays valid JSON: an object with the
 * fields in ITEM_KEEP_FIRST first and `truncated: true`, a list with its first items; anything else keeps its start and
 * ends in "…".
 */
export function capItem(text: string, budget = ITEM_BUDGET_BYTES): CappedItem {
  const bytes = byteLength(text);
  if (bytes <= budget) return { text, bytes, cut: false };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (Array.isArray(parsed)) return { text: JSON.stringify(fit(parsed as Json[], budget, KEEP) ?? []), bytes, cut: true };
  if (!parsed || typeof parsed !== 'object') return { text: trimToBytes(text, budget), bytes, cut: true };
  const src = parsed as { [k: string]: Json };
  // the fields the result is about first, then the rest as it had them, then the flag
  const out: { [k: string]: Json } = {};
  for (const k of ITEM_KEEP_FIRST) if (k in src) out[k] = src[k]!;
  for (const [k, v] of Object.entries(src)) if (!(k in out)) out[k] = v;
  out.truncated = true;
  const fitted = fit(out, budget, KEEP);
  if (fitted !== undefined && size(fitted) <= budget) return { text: JSON.stringify(fitted), bytes, cut: true };
  // even the kept fields are over (a say longer than the budget): what is left is what happened and what to say, the say
  // cut to the room there is
  const last: { [k: string]: Json } = { ok: typeof src.ok === 'boolean' ? src.ok : false };
  if (typeof src.code === 'string') last.code = trimToBytes(src.code, 200);
  last.truncated = true;
  if (typeof src.say === 'string') {
    const say = fitString(src.say, budget - size({ ...last, say: '' }) + 2);
    if (say !== undefined) last.say = say;
  }
  return { text: JSON.stringify(last), bytes, cut: true };
}
