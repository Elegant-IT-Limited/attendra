// SPDX-License-Identifier: AGPL-3.0-only
import { STALL_MS } from './call-markers';

/**
 * The reply-trigger table (H5, foundation 2026-11-29 item 5): who may start a reply to the caller, who may hold one back,
 * and for how long. One table, read by the realtime engine (packages/voice-engine realtime.ts) and the agent's turn
 * budget (packages/agent delegation.ts), so a wait is changed in one place and every path agrees.
 *
 * - `starts`: this trigger starts a reply (`by` says who: the engine, the runner, the agent, the clinic's rules or staff).
 * - `holds`: this trigger holds a reply back; `ms` is the longest it may (the reply then goes anyway).
 * - `ms`: the trigger's time; null where nothing is timed. `afterMs` on caller_talking: the cap after the caller stops.
 *
 * Path A (gpt-realtime, tools) uses every row; the planner path the turn budget and the hold lines; on Vapi, Vapi starts
 * and holds its own replies (its start-speaking plan), and our table only bounds the tools' answers there.
 */
export const REPLY_TRIGGERS = {
  greeting: { role: 'starts', by: 'engine', ms: null, what: 'the first reply, as the call\'s socket opens; never merged with another' },
  caller_turn_end: { role: 'starts', by: 'engine', ms: null, what: 'the caller\'s turn is committed (semantic VAD): its reply goes, or waits for one of the holds below' },
  tool_results: { role: 'starts', by: 'engine', ms: null, what: 'every tool result of a reply is back: the model goes on with them in the conversation' },
  tool_line: { role: 'starts', by: 'engine', ms: null, what: 'a tool\'s own question or refusal line, said as written, with no tools' },
  instructions: { role: 'starts', by: 'rules or staff', ms: null, what: 'an emergency script, a staff note or a nudge: cuts off what is being said and replies now' },
  acknowledgement: { role: 'starts', by: 'engine', ms: 600, what: 'a turn waiting for its lookup: a one-to-three word acknowledgement this long after the turn ended, once' },
  tool_hold_line: { role: 'starts', by: 'engine', ms: 1800, what: 'tools out and the caller has heard nothing this long (since their words, or the last words said to them, across every tool round of the turn): "One moment.", once a turn' },
  tool_hold_again: { role: 'starts', by: 'engine', ms: 10_000, what: 'tools out and the caller has heard nothing this long, on the same clock: "Thanks for waiting.", once a turn' },
  turn_budget: { role: 'starts', by: 'agent', ms: 5000, what: 'a request still running this long has the caller hear, once, that it is still being checked (planner path, and GPT-Live\'s delegation)' },
  nudge: { role: 'starts', by: 'runner', ms: STALL_MS, what: 'no reply started this long after the caller stopped: the runner nudges the voice (a stall; a second nudge at 12 s)' },
  go: { role: 'holds', by: 'runner', ms: 1200, what: 'manual replies (lookup-ahead): the reply waits for the runner\'s go; with none this long after the turn, it goes by itself' },
  first_words: { role: 'holds', by: 'engine', ms: 2500, what: 'before the caller\'s first words are in, a turn is answered only once its transcript says something, at most this long' },
  short_turn: { role: 'holds', by: 'engine', ms: 1500, what: 'a turn shorter than short_turn_length may be a voice in the room: answered once its words are in, at most this long' },
  short_turn_length: { role: 'holds', by: 'engine', ms: 2500, what: 'how short a turn is short (a threshold, not a wait)' },
  transcript: { role: 'holds', by: 'engine', ms: 3000, what: 'a reply\'s words and its hand-off wait for the caller\'s words before it to be transcribed, at most this long' },
  tools_out: { role: 'holds', by: 'engine', ms: 20_000, what: 'a reply asked for while tool results are out waits for them, at most this long (a hold line may still go)' },
  /**
   * The caller is talking (speech started, not stopped): no reply goes over them, however long they talk. Once their
   * speech stops, a reply held meanwhile goes at most `afterMs` later, whatever else waits. `ms` is only for a stop event
   * that never comes: from the start of speech, the longest a hold may last.
   */
  caller_talking: { role: 'holds', by: 'engine', ms: 15_000, afterMs: 7000, what: 'the caller is speaking: replies wait until they stop, then go within afterMs; ms only bounds a lost stop event' },
} as const satisfies Record<string, { role: 'starts' | 'holds'; by: string; ms: number | null; afterMs?: number; what: string }>;

export type ReplyTrigger = keyof typeof REPLY_TRIGGERS;
