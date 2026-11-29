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
 * and `truncated: true` says so. Plain text (a note) keeps its start.
 */

/** The most bytes (UTF-8) one item may carry to a voice model. */
export const ITEM_BUDGET_BYTES = 6 * 1024;

/** The fields a result is about, in the order they go first: never trimmed while anything else can be. */
export const ITEM_KEEP_FIRST = ['ok', 'code', 'outcome', 'say', 'spoken', 'stage', 'next'] as const;
const KEEP = new Set<string>(ITEM_KEEP_FIRST);

/** What capItem did: the text to send, its size before, and whether it was cut. */
export interface CappedItem { text: string; bytes: number; cut: boolean }

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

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

/**
 * One step smaller: the largest part of `node` that may be cut is halved (a long text, a list) or dropped (anything
 * else). Keys in `keep` at this level are left while anything else is left. False when nothing here can shrink.
 */
function shrink(node: { [k: string]: Json } | Json[], keep: ReadonlySet<string>): boolean {
  const entries: [string | number, Json][] = Array.isArray(node) ? node.map((v, i) => [i, v]) : Object.entries(node).filter(([k]) => !keep.has(k) && k !== 'truncated');
  if (!entries.length) return false;
  const [key, value] = entries.reduce((a, b) => (size(b[1]) > size(a[1]) ? b : a));
  const drop = () => { if (Array.isArray(node)) node.splice(key as number, 1); else delete node[key as string]; };
  if (typeof value === 'string' && value.length > 80) { (node as Record<string | number, Json>)[key] = trimToBytes(value, Math.floor(byteLength(value) / 2)); return true; }
  if (Array.isArray(value) && value.length > 1) { value.splice(Math.ceil(value.length / 2)); return true; }
  if (value && typeof value === 'object' && (Array.isArray(value) ? value.length : Object.keys(value).length) && size(value) > 200) {
    // inside a large object (a result's data), its own `say` is kept as long as anything else there can go
    if (shrink(value, KEEP)) return true;
  }
  drop();
  return true;
}

/**
 * A text for a voice model, at most `budget` bytes: unchanged when it fits. JSON (an object) stays valid JSON with the
 * fields in ITEM_KEEP_FIRST first and `truncated: true`; anything else keeps its start and ends in "…".
 */
export function capItem(text: string, budget = ITEM_BUDGET_BYTES): CappedItem {
  const bytes = byteLength(text);
  if (bytes <= budget) return { text, bytes, cut: false };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { text: trimToBytes(text, budget), bytes, cut: true };
  const src = parsed as { [k: string]: Json };
  // the fields the result is about first, then the rest as it had them, then the flag
  const out: { [k: string]: Json } = {};
  for (const k of ITEM_KEEP_FIRST) if (k in src) out[k] = src[k]!;
  for (const [k, v] of Object.entries(src)) if (!(k in out)) out[k] = v;
  out.truncated = true;
  // each step at least halves or drops the largest part: a few dozen steps at most for any result a tool makes
  for (let i = 0; i < 500 && size(out) > budget; i++) if (!shrink(out, KEEP)) break;
  // still over with only the kept fields (a say longer than the budget): their texts are cut too, longest first
  for (let i = 0; i < 50 && size(out) > budget; i++) {
    const longest = Object.entries(out).filter(([, v]) => typeof v === 'string').sort((a, b) => (b[1] as string).length - (a[1] as string).length)[0];
    if (!longest || (longest[1] as string).length <= 1) break;
    out[longest[0]] = trimToBytes(longest[1] as string, Math.floor(byteLength(longest[1] as string) / 2));
  }
  const json = JSON.stringify(out);
  return { text: byteLength(json) <= budget ? json : JSON.stringify({ ok: out.ok ?? false, truncated: true }), bytes, cut: true };
}
