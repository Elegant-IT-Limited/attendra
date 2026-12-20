// SPDX-License-Identifier: AGPL-3.0-only
import { voiceToolDefinitions } from '@attendra/agent';
import { callFacts, type CallEventInput, capItem, FILLER_PREAMBLE_LIST, ITEM_BUDGET_BYTES, itemTooLarge, REPLY_TRIGGERS, type ClinicConfig, DEFAULT_VOICE, fragmentKey, industryPack, type Language, languageAfterTurn, PACKS, providerEvent, REALTIME_VOICES, strayFragment, type VoiceFlow } from '@attendra/core';

/**
 * What a caller's line becomes when the transcriber wrote it in a script none of the clinic's languages is written in
 * (2026-11-10: Korean and Japanese lines on an English-only browser test call, the language set to English): kept on
 * the record as not understood, and never read by the rules that check a yes or an emergency.
 */
export const NOT_UNDERSTOOD = '(not understood)';

/** True when most of a line's letters are not Latin, the script every language Attendra speaks (English, Spanish) is written in. */
export function inAnotherScript(text: string): boolean {
  const letters = [...text].filter((ch) => /\p{L}/u.test(ch));
  if (!letters.length) return false;
  return letters.filter((ch) => /\p{Script=Latin}/u.test(ch)).length / letters.length < 0.5;
}
import OpenAI from 'openai';
import { OpenAIRealtimeWS } from 'openai/realtime/ws';
import type { CallOptions, Sideband, SidebandCommand, SidebandEvent, VoiceEngine } from './engine';
import { conversationPrompt, openingInstruction } from './prompt';
import { callFactsNote, toolsVoiceStaticPrompt } from './tools-prompt';

/**
 * The one tool the Realtime model has: ask our backend. It is the same hand-off GPT-Live
 * makes with client delegation, so the backend (identity checks, booking rules,
 * confirmations, texts, transfers) is exactly the same whichever engine answers.
 */
export const ASK_BACKEND = {
  type: 'function' as const,
  name: 'ask_backend',
  description: 'Hand the caller\'s request to the clinic\'s backend, which checks records, finds times, books, texts, transfers and ends calls. Use it for anything about appointments, the caller\'s identity, refills, callbacks, transfers, the clinic\'s staff or facts, texts, or ending the call. Then say what it returns, in your own words, and nothing it did not return.',
  parameters: { type: 'object', properties: { request: { type: 'string', description: 'What the caller wants, in a few words.' } }, required: ['request'], additionalProperties: false },
};

/** What the Realtime model is told on top of the conversation prompt both engines share. */
const REALTIME_LINES = [
  'Whenever the instructions say to delegate to the backend or to wait for the backend, call ask_backend and wait for its result.',
  'You know nothing about this clinic, its staff, its times or its callers except what these instructions say and what ask_backend returns. Never invent a time, a name, a price or a fact.',
  'ask_backend is part of you, not someone else: never mention a backend or a system, never say you are asking or checking with anyone, and never say someone could not hear the caller. Say "let me check", then give what it returns as your own words. A callback from the clinic\'s team is fine to offer.',
];

/** On the tools path the model calls our tools itself: what it is told on top of the tools prompt. */
export const REALTIME_TOOLS_LINES = [
  'Your tools are part of you, not someone else: never mention a tool, a backend or a system, and never say you are asking or checking with anyone.',
];

/**
 * The tools that only read (times, the clinic's facts and documents, a pet's visits, the clock): on the tools path they
 * run the moment the model calls them, without waiting for the caller's words to be transcribed (up to 3 s), since
 * nothing in them depends on those words. Everything else waits, so a yes or an emergency is heard before any write.
 */
const READS = new Set(['find_slots', 'get_clinic_info', 'search_knowledge', 'list_appointments', 'visit_summary', 'clinic_now']);

/**
 * The longest tool descriptions, said shorter for the voice of a vet clinic on path A (batch 1d, cost per call): every
 * rule is kept, only the wording is tighter. The planner path, which every clinic runs on, keeps the full wording.
 */
export const VET_VOICE_DESCRIPTIONS: Record<string, string> = {
  verify_caller: 'Find the pet before booking, changing or reading anything of theirs: the owner\'s first name (full if given), the pet\'s name, the phone number on file (null: the number they are calling from), and species if they said it ("my cat Mango"), else null. Call it again to switch pets. Owner known but not the pet: pet_name null (with caller ID it may return pets_on_number, the names to ask about). phone_last4: when the caller gives only the last four digits of the number on file ("it ends 0172"), or a tool asked for them: those digits as said, with pet_name, owner_name, and phone null; else null.',
  register_patient: 'Add a new pet, when the caller says it is new (no lookup first: this checks it is not on file) or verify_caller found nothing and they say it is new. pet_name; owner_name only as they said it, else null (a tool asks for a name only when the number has none); species (dog, cat, rabbit...); sex (female, male or unknown); birthday_or_age as the owner said it, never with a year they did not say (a day and month alone is not a birthday: ask the age); phone (null: the number they are calling from). The pet is then found and can book.',
  get_clinic_info: 'Hours today and for 7 days, the vets (animals and services they see, weekly hours, time off, new patients, details such as qualifications), visit types, emergency hospitals, how the clinic handles emergencies (plain words, for a caller who asks), the clinic FAQ, and document passages when the FAQ has no answer. No identity needed.',
  find_slots: 'Up to 3 open slots, optionally with one vet (provider_id) or the vets for a kind of animal or service from get_clinic_info (specialty). No identity needed ("who is free Monday" before asking who they are). from_date: the first day asked for ("next week" is the coming Monday); null is today. from_time: the time named ("after 3" is 15:00, "at 10:30" is 10:30), else null; time_mode as said: at ("is 4 free?"), around ("around 5"), before ("earlier than 6"), after ("after 3") or earliest; the answer leads with that exact time, then the nearest on that side. propose_if_exact: true only for one exact day and time ("Thursday at 2:30") for a new booking by a caller already found: if free it is staged and its read-back spoken, so no propose_booking; if not, the nearest times come back. Never for a move; null before the pet is found.',
  send_text: 'Text the caller something they just heard: directions, hours, emergency_hospital, provider (ref: provider id), answer (ref: its source id) or link (ref: link id from get_clinic_info). Only when they asked for it or said yes to your offer: the first call gives the exact question; after a clear yes, call it again the same way. to: null for the number they are calling from.',
  clinic_now: 'The clinic\'s time, date and zone, whether it is open, when it closes or next opens, and whether a visit is booked now or taken as a request. Call it before saying anything about the time, the day, today\'s hours, or good morning/afternoon/evening after the greeting. Never say the clinic is open or closed without it.',
};

/** Our tools as the Realtime API takes them: function tools without `strict`, which it does not use, and compact schemas. */
export const realtimeTools = (clinic: ClinicConfig) => {
  const short = industryPack(clinic.industry).identity === 'pet' ? VET_VOICE_DESCRIPTIONS : {};
  return voiceToolDefinitions(clinic).map(({ type, name, description, parameters }) => ({ type, name, description: short[name] ?? description, parameters: compactSchema(parameters) as Record<string, unknown> }));
};

/**
 * A tool's JSON schema as the voice model reads it, without what only a validator needs: `$schema`, defaults and
 * length limits go, and a nullable string is one `type` list instead of an `anyOf`. Enums, patterns and descriptions
 * stay. The backend checks every call's arguments against the full schema anyway (runTool). About a third of the tool
 * definitions' tokens, on every reply of a call (batch 1d, cost per call).
 */
export function compactSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (!node || typeof node !== 'object') return node;
  const o = node as Record<string, unknown>;
  // { anyOf: [{ type: 'string', ... }, { type: 'null' }] } -> { type: ['string', 'null'], ... }
  if (Array.isArray(o.anyOf) && o.anyOf.length === 2 && o.anyOf.some((x) => (x as { type?: unknown }).type === 'null')) {
    const other = o.anyOf.find((x) => (x as { type?: unknown }).type !== 'null') as Record<string, unknown>;
    if (other && typeof other.type === 'string' && !other.anyOf) {
      const rest = Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'anyOf'));
      // an enum lists null too, or null is not allowed after all: a nullable enum collapsed without it left the model no
      // way to say "none" for provider_gender or time_mode, and a move's find_slots came back invalid_arguments (2026-11-16)
      return compactSchema({ ...rest, ...other, type: [other.type, 'null'], ...(Array.isArray(other.enum) ? { enum: [...(other.enum as unknown[]), null] } : {}) });
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === '$schema' || k === 'default' || k === 'minLength' || k === 'maxLength' || k === 'minItems' || k === 'maxItems') continue;
    out[k] = compactSchema(v);
  }
  return out;
}

/**
 * How long the tools path's conversation may grow before its oldest turns go (after the instructions and tools): a
 * phone call of a few minutes stays under it; a long one drops back to 70%, so it is cut now and then, not on every
 * turn, and the prompt cache holds in between. What the call has done lives in the backend and in the call-state notes,
 * which are recent, so nothing the call needs is lost (batch 1d, cost per call).
 */
export const TOOLS_TRUNCATION = { type: 'retention_ratio' as const, retention_ratio: 0.7, token_limits: { post_instructions: 12_000 } };

/**
 * Manual replies (the tools path, once a pet is found): after a caller's turn the model waits for our go, so a lookup
 * their words ask for is run first and handed to it. If no go comes this long after the turn ended (the transcript
 * failed, say), it replies by itself: a caller is never left waiting on us.
 */
/** The model that writes down the caller's words on these calls. */
const TRANSCRIBE_MODEL = 'gpt-4o-transcribe';

/**
 * How the caller's words are written down: in the clinic's own languages only. Left to guess, the transcription of an
 * English speaker drifted into five other languages on a test call (note 45, A2), and our rules read
 * those words: "yes" was heard as "Ja, ok" and the booking never got its clear yes. One language is fixed; a clinic that
 * also speaks Spanish gets both named (the transcriber takes one language code, so the two go in its prompt).
 */
export function transcriptionFor(clinic: Pick<ClinicConfig, 'languages'>): { model: string; language?: string; prompt?: string } {
  const langs = [...new Set(clinic.languages)];
  if (langs.length === 1) return { model: TRANSCRIBE_MODEL, language: langs[0] };
  return { model: TRANSCRIBE_MODEL, prompt: `A phone call to a clinic. The caller speaks ${langs.map((l) => PACKS[l].name).join(' or ')}, nothing else.` };
}

const LANG_NAME = '(?:english|spanish|ingl[eé]s|espa[nñ]ol)';
const PROMPT_ECHOES = [
  /\ba phone call to a clinic\.?/gi,
  new RegExp(`\\bthe caller speaks ${LANG_NAME}(?:,? or ${LANG_NAME})*,? nothing else\\.?`, 'gi'),
  new RegExp(`\\b(?:la persona que llama|el que llama|quien llama|el llamante) habla ${LANG_NAME}(?:,? (?:o|u) ${LANG_NAME})*,? nada m[aá]s\\.?`, 'gi'),
  /\buna llamada(?: telef[oó]nica)? a una cl[ií]nica\.?/gi,
];

/**
 * A caller's line without what the transcriber echoed from its own prompt: on a quiet stretch it can write the prompt's
 * first words ("A phone call to a clinic."), or the same words in Spanish, as if the caller said them (two test
 * calls, 2026-11-16). That sentence goes, and a line that is nothing but it is no line at all; the caller's own words
 * around it stay.
 */
export function withoutPromptEcho(transcript: string): string {
  // any sentence of the prompt, in English or as the transcriber may put it in Spanish (call quality Q5, 2026-11-18: "The
  // caller speaks English or Spanish, nothing else." was a caller turn)
  const rest = PROMPT_ECHOES.reduce((t, p) => t.replace(p, ' '), transcript).replace(/\s+/g, ' ').trim();
  return /^(?:a phone call|(?:una )?llamada(?: (?:telefonica|telefónica))?(?: a una cl[ií]nica)?)[.!?]*$/i.test(rest) ? '' : rest;
}

/** A Realtime reply's usage, as response.done reports it. */
interface RealtimeUsage {
  input_token_details?: { audio_tokens?: number; text_tokens?: number; cached_tokens_details?: { audio_tokens?: number; text_tokens?: number } };
  output_token_details?: { audio_tokens?: number; text_tokens?: number };
}

/** One reply's tokens, per modality (`<model>:audio`, `<model>:text`), for the call's cost. None when nothing was reported. */
export function replyUsage(model: string, u: RealtimeUsage | undefined): { model: string; input: number; cached: number; output: number }[] {
  if (!u) return [];
  const i = u.input_token_details ?? {};
  const c = i.cached_tokens_details ?? {};
  const o = u.output_token_details ?? {};
  return ([['audio', i.audio_tokens, c.audio_tokens, o.audio_tokens], ['text', i.text_tokens, c.text_tokens, o.text_tokens]] as const)
    .filter(([, input, , output]) => (input ?? 0) + (output ?? 0) > 0)
    .map(([kind, input, cached, output]) => ({ model: `${model}:${kind}`, input: input ?? 0, cached: cached ?? 0, output: output ?? 0 }));
}

/**
 * After each caller turn on the tools path: what to do with it. The voice says only what a tool gives it (batch 1b):
 * no words before a tool call ("let me check...", "one moment"), and no question of its own ("Is Clover new to us?").
 * The same short note every turn, added after the caller's words and never removed: removing the last one moved every
 * item after it, so the prompt cache missed the rest of the call on each turn (batch 1d). The date is in the call
 * facts, once.
 */
/** The words while a lookup is slow: a front desk's, never what is being done or why (note 49 B2: "it's still running in the background"). */
export const HOLD_LINE = 'Say only "One moment." in the caller\'s language, and nothing about what is happening or why. Do not answer the question yet.';
/**
 * A wait that goes on, after "One moment." was said: a thank-you, never the same line again. Asked for "One moment."
 * twice, a test call's voice varied it into "I'm still waiting on that lookup to finish" (note 52 B4).
 */
export const HOLD_AGAIN_LINE = 'Say only "Thanks for waiting." in the caller\'s language, and nothing about what is happening or why. Do not answer the question yet.';
// call quality R7 (2026-11-19): most replies still opened with a preamble ("Let me check which vets are available and then
// we can go from there", "Okay, sounds good, let me set that up and confirm the details for you"), and calls ran long
// call speed (2026-11-19): with no words before a tool call, a turn that needed a lookup was silent for two model rounds
// (path A p90 2.6-3.0 s before the first word): a 1 to 3 word acknowledgement may now go first, in the same reply
export const TURN_NOTE = `Reply now. When you need a tool, you may first say one acknowledgement of one to three words ("Sure.", "Okay.", "One moment."), then call the tool in the same reply. Never a longer preamble: not ${FILLER_PREAMBLE_LIST}. No acknowledgement when you already have the answer, or when a result for the caller's words is already in the conversation: answer from it. Then say what the tool gives you, in the caller's language. Ask only what a tool result asks for, or a detail a tool needs.`;
/** The same note for a clinic that turned acknowledgements off (talk.acknowledgements false): a tool is called first, with no words before it. */
export const TURN_NOTE_NO_ACK = `Reply now. A tool you need is called first, with no words before it. Never open with a preamble: not ${FILLER_PREAMBLE_LIST}. Then say what the tool gives you, in the caller's language. Ask only what a tool result asks for, or a detail a tool needs.`;
/**
 * While a lookup run ahead of the reply has not answered yet (the turn waits for the caller's words, then the lookup):
 * a short acknowledgement, so the caller hears something within about a second. Never what is happening, never the answer.
 */
export const ACK_LINE = 'Say only a short acknowledgement of one to three words in the caller\'s language, such as "Sure.", "Okay." or "Got it.", and nothing else: nothing about what is happening, and not the answer yet.';
/** How long after a waiting turn ended the acknowledgement goes, if the reply has not started by then. */
export const ACK_AFTER_MS = REPLY_TRIGGERS.acknowledgement.ms;
/**
 * The note before a turn's reply once its acknowledgement was said: the reply's own "One moment." after the
 * acknowledgement's was heard as "One moment. One moment." (T9, a tester's call 2026-11-24).
 */
export const ACK_SAID_NOTE = 'You already said a short acknowledgement for this turn. Do not say another one ("One moment.", "Sure.", "Okay."): answer, or call the tool, straight away.';
/**
 * Tools whose results are slow: one hold line after this long, and a thank-you after the second (T4, a tester's call
 * 2026-11-24: 20 s of silence while replies waited for the tools; nothing was said until the 20 s wait ran out).
 */
export const TOOLS_HOLD_AFTER_MS = REPLY_TRIGGERS.tool_hold_line.ms;
export const TOOLS_HOLD_AGAIN_MS = REPLY_TRIGGERS.tool_hold_again.ms;
/**
 * A tool's own words that end in a question ("Dr. Rahman and Dr. Khan do dental care. Shall I look with them?", a
 * read-back's "Shall I book it?"): the next reply says them as written, and nothing else, then waits for the caller.
 * Left to the model, a live run paraphrased the offer and dropped the question (batch 1c).
 */
export function toolQuestion(output: string): string | null {
  try {
    const o = JSON.parse(output) as { ok?: unknown; say?: unknown };
    return o.ok !== false && typeof o.say === 'string' && /\?\s*$/.test(o.say) ? o.say.trim() : null;
  } catch { return null; }
}
export const sayToolQuestion = (line: string) => `Say exactly this to the caller next, word for word, in the language it is written in, with nothing before or after it: "${line}" Then stop and wait for their answer.`;

/** The slot search's reasons whose line is the answer: why the day or the vet asked for has nothing, in the backend's words. */
const REFUSAL_REASONS = new Set(['not_working_that_day', 'fully_booked', 'clinic_closed', 'notice', 'too_far_ahead']);
/**
 * A tool's refusal line, the answer in the backend's own words ("Dra. Mara Vance no trabaja los martes. Atiende los
 * viernes y los domingos."), from the result as the voice gets it (shapeForVoice: the words are `say`, the reason is in
 * `data`): the slot search's words when they carry one of those reasons, or any refusal's words (G7). Left to the model,
 * a live run paraphrased it (batch 1d).
 */
export function toolRefusalLine(output: string): string | null {
  try {
    const o = JSON.parse(output) as { ok?: unknown; say?: unknown; data?: { reason?: unknown } };
    // a refusal's words (G7: {code, say}), or the slot search's words when they carry one of those reasons
    if (typeof o.say !== 'string' || !o.say.trim()) return null;
    return o.ok === false || (typeof o.data?.reason === 'string' && REFUSAL_REASONS.has(o.data.reason)) ? o.say.trim() : null;
  } catch { return null; }
}
export const sayToolLine = (line: string) => `In your next reply, say this line to the caller word for word, in the language it is written in: "${line}" Anything another tool result asked you to say first (the pet found, for one) comes before it; after it you may ask one short question for the next step (which time suits them, or another day or vet). Do not change its words, and call no tools in this reply.`;

/** What the next reply must say from the tools' results, if anything: a tool's own question wins over a refusal line. */
export function toolReplyInstructions(question: string | null, line: string | null): string | null {
  return question ? sayToolQuestion(question) : line ? sayToolLine(line) : null;
}

/** How the greeting is said, with the short instructions of the first reply (the session's tone lines are not in them). */
const GREETING_VOICE = 'Speak warmly and naturally, at an easy pace, like a friendly receptionist answering the phone.';
export const GO_WAIT_MS = REPLY_TRIGGERS.go.ms;
/** How long a turn before the caller's first words waits for its transcript before it is answered anyway. */
export const FIRST_WORDS_WAIT_MS = REPLY_TRIGGERS.first_words.ms;
/**
 * Turn detection on the tools path: the engine starts each reply itself (at once, or after our go once replies are
 * manual), so nothing about the session changes mid-call. The caller talking over a reply still stops it. Auto
 * eagerness, the server's default (T4, 2026-11-26): at low, a test call's event log showed the server keeping caller
 * turns of a few words open 11 to 18 s after the words ended, and every reply went within a millisecond of the turn's
 * end, so those silences were the turn detector's, not ours; the Q4 report also measured that low eagerness did not cut
 * early answers (the caller-talking hold did). Semantic VAD's longest wait at auto is about half of low's.
 */
export const TOOLS_TURNS = { type: 'semantic_vad' as const, eagerness: 'auto' as const, create_response: false, interrupt_response: true };
/** Phone audio is a handset close to the mouth: near-field noise reduction takes out the room before turn detection (Q5). */
export const NOISE_REDUCTION = { type: 'near_field' as const };

/** A caller turn shorter than this is answered only once its words are in: it may be a voice in the room (Q5). */
export const SHORT_TURN_MS = REPLY_TRIGGERS.short_turn_length.ms;
/** The longest such a turn waits for its words before it is answered anyway. */
export const SHORT_TURN_WAIT_MS = REPLY_TRIGGERS.short_turn.ms;
/**
 * The caller-talking hold (H5, the reply-trigger table): while the caller speaks (a start of speech, no stop yet) no
 * reply goes over them, however long they talk. Once their speech stops, their committed turn's own reply answers with
 * everything; if no turn follows the stop, a reply held meanwhile goes CALLER_STOPPED_CAP_MS after it (it waited 15 s from
 * the start of speech before, and a caller talking longer was answered over). CALLER_TALKING_MAX_MS is only
 * for a LOST stop event: that long after the start of speech, the caller's latest words are answered. A reply held
 * meanwhile is kept, never dropped (T4, a tester's call 2026-11-24: dropped, its loss left 13 to 20 s silences).
 */
export const CALLER_TALKING_MAX_MS = REPLY_TRIGGERS.caller_talking.ms;
export const CALLER_STOPPED_CAP_MS = REPLY_TRIGGERS.caller_talking.afterMs;
/** The note for tool results that came while the caller was still talking (R3). */
export const CALLER_WENT_ON_NOTE = 'The caller went on talking before these results could be said. When they finish, answer what they said, using these results only if they still fit: call the tool again with any detail they just added (a number, the last four digits, a name). Never say a lookup failed if they have since given more.';
/** The longest a reply waits for the caller's words before it, when transcription is slow. */
export const TRANSCRIPT_WAIT_MS = REPLY_TRIGGERS.transcript.ms;
/** The longest replies wait for the tools' results before they go anyway (a tool that never answers never holds the call). */
export const TOOL_RESULT_WAIT_MS = REPLY_TRIGGERS.tools_out.ms;

/**
 * What a reply request is, for the turn gate: the greeting (never merged), a reply that may call tools, a reply that
 * says a tool's words with no tools (`say`), or a hold line ("One moment."). When two wait at once they merge: one reply
 * goes, and one that may call tools wins over one that may not (a hold line or a `say` never replaces it).
 */
export type ReplyKind = 'greeting' | 'reply' | 'say' | 'hold';
const RANK: Record<Exclude<ReplyKind, 'greeting'>, number> = { hold: 0, say: 1, reply: 2 };

/**
 * The Realtime error that means our response.create was refused because a response is already running (one the
 * server's turn detection started, or ours raced it): that response's end lets ours go, so ours waits for it.
 */
export const ACTIVE_RESPONSE_ERROR = 'conversation_already_has_active_response';
/** Errors that answer a command other than a response.create (our cancel, sent when nothing was running): never a failed create. */
const NOT_A_CREATE = new Set(['response_cancel_not_active']);

/**
 * The turn gate: one response at a time. A request while one is in flight waits in a small ordered queue (merged as
 * ReplyKind says) and goes when that response is done. An error clears the gate only when it means no response is
 * running: our create was refused before any response.created came. "Already has an active response" puts our request
 * back at the front to go when the running one is done. An error while a response really is running changes nothing.
 * Every decision is traced (gate.sent.*, gate.queued.*, gate.merged.*, gate.requeued, gate.cleared_on_error,
 * gate.kept_on_error) so a stall can be proven from the call's event log.
 */
export class TurnGate {
  /** A response is in flight (sent by us and not done) or running (the server's own). */
  active = false;
  private inflight: { kind: ReplyKind; event: Record<string, unknown> } | null = null;
  /** A response.created came since our request went out. */
  private created = false;
  readonly queue: { kind: ReplyKind; event: Record<string, unknown> }[] = [];
  /**
   * The model called tools whose results are not in yet. A reply asked for meanwhile (the caller said more) waits for
   * them and goes once, with the results in the conversation (call quality Q3, 2026-11-18: a reply to "Excelente" went
   * out 180 ms before commit_pending's result, and the model, seeing a call with no result, said "I'm still waiting for
   * that to complete, and I can't cancel it again until it finishes"). A hold line may still go.
   */
  private toolsOut = false;

  constructor(private readonly sendRaw: (e: Record<string, unknown>) => void, private readonly trace: (e: CallEventInput) => void = () => {}) {}

  request(event: Record<string, unknown>, kind: ReplyKind) {
    if (!this.active && !this.queue.length && !(this.toolsOut && kind !== 'hold')) return this.go({ kind, event });
    if (kind === 'greeting') { this.queue.push({ kind, event }); this.trace({ type: 'gate.queued.greeting' }); return; }
    const i = this.queue.findIndex((w) => w.kind !== 'greeting');
    if (i < 0) { this.queue.push({ kind, event }); this.trace({ type: `gate.queued.${kind}` }); return; }
    const queued = this.queue[i]!;
    // the same reply asked for twice is one; one that may call tools takes the place of one that may not
    if (RANK[kind] > RANK[queued.kind as Exclude<ReplyKind, 'greeting'>]) this.queue[i] = { kind, event };
    this.trace({ type: `gate.merged.${kind}` });
  }

  /** Tools were called and their results are not in yet: replies wait (a hold line may go). */
  waitForTools() { this.toolsOut = true; }

  /** Every tool result is in: what waited goes, once. */
  toolsDone() {
    if (!this.toolsOut) return;
    this.toolsOut = false;
    if (!this.active) this.next();
  }

  /** A response started: ours, or one the server's turn detection started itself. */
  started() { this.active = true; if (this.inflight) this.created = true; }

  /** The running response ended (done, cancelled or failed): the next request goes. */
  done() {
    this.active = false;
    this.inflight = null;
    this.created = false;
    this.next();
  }

  /** A provider error, by its code. */
  error(code: string | undefined) {
    if (code === ACTIVE_RESPONSE_ERROR) {
      // a response is running: ours goes again, first, when it is done (that response's response.done frees the gate)
      if (this.inflight) { this.queue.unshift(this.inflight); this.inflight = null; this.active = true; this.trace({ type: 'gate.requeued' }); }
      return;
    }
    if (this.inflight && !this.created && !(code && NOT_A_CREATE.has(code))) {
      // our create was refused before any response started: nothing is running, so nothing would speak until a nudge
      this.trace({ type: 'gate.cleared_on_error' });
      this.active = false;
      this.inflight = null;
      this.next();
      return;
    }
    if (this.active) this.trace({ type: 'gate.kept_on_error' });
  }

  private next() {
    const i = this.toolsOut ? this.queue.findIndex((q) => q.kind === 'hold') : 0;
    if (i < 0 || !this.queue.length) { if (this.toolsOut && this.queue.length) this.trace({ type: 'gate.held_for_tools' }); return; }
    const [w] = this.queue.splice(i, 1);
    if (w) this.go(w);
  }

  private go(w: { kind: ReplyKind; event: Record<string, unknown> }) {
    this.active = true;
    this.inflight = w;
    this.created = false;
    this.trace({ type: `gate.sent.${w.kind}` });
    this.sendRaw(w.event);
  }
}

/** The part of the SDK's call socket the engine uses; tests pass a fake. */
export interface RealtimeSocket {
  send(event: Record<string, unknown>): void;
  on(event: 'event', handler: (e: { type: string; event_id?: string } & Record<string, unknown>) => void): unknown;
  on(event: 'error', handler: (err: Error) => void): unknown;
  close(): void;
  /** The underlying WebSocket: 1 is open. Sends before it opens are queued here, not lost. */
  socket: { readyState?: number; on(event: 'close', handler: (code: number) => void): unknown; on(event: 'open', handler: () => void): unknown };
}

/** A voice GPT-Live has that the Realtime models may not: the clinic's own if it is one of both, else a warm default. */
const voiceFor = (voice: string) => ((REALTIME_VOICES as readonly string[]).includes(voice) ? voice : DEFAULT_VOICE);

/**
 * OpenAI's Realtime models (gpt-realtime-2.1 by default), for phone calls over SIP and
 * test calls from the dashboard over WebRTC. The call runner, the agent and the backend
 * are the same as for GPT-Live: this engine turns the Realtime API's events into the
 * events the runner reads (transcripts, hand-offs, the end of the call) and the
 * runner's commands into Realtime ones. Nothing is stored on OpenAI's side beyond the call.
 */
export class RealtimeEngine implements VoiceEngine {
  readonly name = 'gpt-realtime';
  private readonly browser = new Set<string>();
  /** The voice each call was created with: set once, never changed in the call. */
  private readonly voices = new Map<string, string>();
  /** What each call says first (the clinic's greeting, or a VIP's or a paused clinic's opening), for its first reply. */
  private readonly openings = new Map<string, string>();

  constructor(
    private readonly client: OpenAI,
    private readonly model = 'gpt-realtime-2.1',
    private readonly openSocket: (callId: string) => RealtimeSocket = (id) => new OpenAIRealtimeWS({ callID: id }, client) as unknown as RealtimeSocket,
  ) {}

  /** How each call's turns are answered: the planner behind ask_backend, or our tools called by the model itself. */
  private readonly flows = new Map<string, VoiceFlow>();
  /** Each call's own facts (the clinic's date by the call's clock, the caller ID), said once at the start on the tools path. */
  private readonly facts = new Map<string, string>();
  /** Each call's clinic languages: a caller's line in another script is not passed on as words. */
  private readonly languages = new Map<string, readonly string[]>();
  /** Each call's first language: the one the fragment filter starts from. */
  private readonly primaries = new Map<string, string>();
  /** Whether each call's clinic wants short acknowledgements (talk.acknowledgements, on unless turned off). */
  private readonly acks = new Map<string, boolean>();

  /**
   * The planner path: the conversation prompt and one tool, ask_backend. The tools path (batch 1a): the tools prompt
   * (tone and how to work, no clinic policy) and our tools as the model's own function tools, answered by the tools API.
   */
  private session(clinic: ClinicConfig, now: Date, opts: CallOptions = {}) {
    const tools = opts.flow === 'tools';
    return {
      type: 'realtime' as const,
      // a clinic on a trial of another model has it here (batch 1d); everyone else, the deployment's
      model: this.modelFor(clinic),
      // the tools path: the same instructions and tools on every call of the clinic (the call's own facts go in the
      // conversation), so they stay in the prompt cache
      instructions: tools ? [toolsVoiceStaticPrompt(clinic), ...REALTIME_TOOLS_LINES].join('\n') : [conversationPrompt(clinic, now), ...REALTIME_LINES].join('\n'),
      audio: {
        // on the tools path the engine starts each reply once semantic_vad says the caller has finished (TOOLS_TURNS); the
        // room's noise is taken out first, so background voices end and start fewer turns
        input: { transcription: transcriptionFor(clinic), noise_reduction: NOISE_REDUCTION, turn_detection: tools ? TOOLS_TURNS : { type: 'semantic_vad' as const } },
        output: { voice: voiceFor(clinic.voice) },
      },
      tools: tools ? realtimeTools(clinic) : [ASK_BACKEND],
      tool_choice: 'auto' as const,
      ...(tools ? { truncation: TOOLS_TRUNCATION } : {}),
    };
  }

  /** The model a clinic's calls run on: its own trial choice, or the deployment's. */
  private modelFor(clinic: ClinicConfig): string { return clinic.realtimeModel ?? this.model; }
  /** Each call's model, so its tokens are priced as that model's. */
  private readonly models = new Map<string, string>();

  async accept(callId: string, clinic: ClinicConfig, now: Date, opening?: string, opts: CallOptions = {}) {
    this.models.set(callId, this.modelFor(clinic));
    await this.client.realtime.calls.accept(callId, this.session(clinic, now, opts));
    this.openings.set(callId, opening ?? openingInstruction(clinic));
    this.voices.set(callId, voiceFor(clinic.voice));
    this.flows.set(callId, opts.flow ?? 'planner');
    this.languages.set(callId, clinic.languages);
    this.primaries.set(callId, clinic.primaryLanguage ?? clinic.languages[0] ?? 'en');
    this.acks.set(callId, clinic.talk?.acknowledgements ?? true);
    if (opts.flow === 'tools') this.facts.set(callId, callFactsNote(clinic, callFacts(clinic, now, opts.callerNumber)));
  }

  sessionInfo(callId: string) {
    const voice = this.voices.get(callId);
    return voice ? { engine: this.name, voice } : null;
  }

  async startBrowserCall(clinic: ClinicConfig, sdpOffer: string, now: Date, opts: CallOptions = {}) {
    const session = this.session(clinic, now, opts);
    // no retries: a retried create would be a second, billed call
    const res = await this.client.realtime.calls.create({ sdp: sdpOffer, session }, { timeout: 10_000, maxRetries: 0 });
    // the call's id is the last part of the Location header: /v1/realtime/calls/{call_id}
    const callId = res.headers.get('location')?.split('/').filter(Boolean).at(-1);
    if (!callId) throw new Error('realtime call created without a call id');
    this.browser.add(callId);
    this.models.set(callId, this.modelFor(clinic));
    this.openings.set(callId, openingInstruction(clinic));
    this.voices.set(callId, voiceFor(clinic.voice));
    this.flows.set(callId, opts.flow ?? 'planner');
    this.languages.set(callId, clinic.languages);
    this.primaries.set(callId, clinic.primaryLanguage ?? clinic.languages[0] ?? 'en');
    this.acks.set(callId, clinic.talk?.acknowledgements ?? true);
    if (opts.flow === 'tools') this.facts.set(callId, callFactsNote(clinic, callFacts(clinic, now, opts.callerNumber)));
    return { sessionId: callId, sdpAnswer: await res.text() };
  }

  async reject(callId: string, sipStatus: number) {
    await this.client.realtime.calls.reject(callId, { status_code: sipStatus });
  }

  async transfer(callId: string, targetUri: string) {
    if (this.browser.has(callId)) throw new Error('a browser test call cannot be transferred');
    await this.client.realtime.calls.refer(callId, { target_uri: targetUri });
  }

  async hangup(callId: string) {
    await this.client.realtime.calls.hangup(callId);
  }

  release(callId: string) {
    this.browser.delete(callId);
    this.voices.delete(callId);
    this.flows.delete(callId);
    this.languages.delete(callId);
    this.acks.delete(callId);
    this.facts.delete(callId);
    this.models.delete(callId);
    this.openings.delete(callId);
  }


  attach(callId: string): Sideband {
    const ws = this.openSocket(callId);
    const toolsPath = this.flows.get(callId) === 'tools';
    // the tool calls of a response still waiting for their results: the model goes on once all of them are back
    const outstanding = new Set<string>();
    let toolsTimer: NodeJS.Timeout | null = null;
    let holdTimer: NodeJS.Timeout | null = null;
    let holdAgainTimer: NodeJS.Timeout | null = null;
    /** The hold lines said this turn while tools ran: never the same one twice. */
    let held_ = 0;
    const clearHoldTimers = () => { if (holdTimer) clearTimeout(holdTimer); if (holdAgainTimer) clearTimeout(holdAgainTimer); holdTimer = null; holdAgainTimer = null; };
    // One silence clock per caller turn, as the caller hears it (QA-2026-12-20 #1): from the end of their words, or of
    // the last words said to them, while nothing plays. The hold lines are timed on it, not on each tool round: two
    // rounds of tools, each under the hold time, were 5.2 s of silence with nothing said. null while audio plays.
    let quietSince: number | null = null;
    let holdRearms = 0;
    const quietFor = () => (quietSince === null ? 0 : ms() - quietSince);
    const armHold = () => {
      holdTimer ??= setTimeout(() => holdForTools(1), Math.max(0, TOOLS_HOLD_AFTER_MS - quietFor()));
      holdAgainTimer ??= setTimeout(() => holdForTools(2), Math.max(0, TOOLS_HOLD_AGAIN_MS - quietFor()));
    };
    // each outstanding tool call's name, by its call id
    const toolNames = new Map<string, string>();
    // the last tool question among the results of one response, said once all of them are back
    let question: string | null = null;
    // and the last refusal line among them (a question wins over it)
    let refusal: string | null = null;
    // the call's state, changed by those calls: added after their results
    let stateNote: string | null = null;
    // manual replies: whether the model waits for our go, and whether a turn that ended is waiting for it now
    let manual = false;
    let goDue = false;
    // Until the caller's first words are in, a turn is answered only once its transcript says something: a cough or
    // background noise right after the greeting was answered with a second introduction or a second "how can I help?"
    // (two test calls, 2026-11-16). After that, replies start at the end of the turn, as before. Never waits long.
    let callerHeard = false;
    const firstTurns = new Map<string, NodeJS.Timeout>();
    const answerFirst = (itemId: string, words: boolean) => {
      const t = firstTurns.get(itemId);
      if (!t) return;
      clearTimeout(t);
      firstTurns.delete(itemId);
      if (words) respond();
      else { trace({ type: 'gate.no_words' }); releaseDeferred('no_words'); }
    };
    // A short turn waits for its transcript too (call quality Q5, 2026-11-18): one or two words from the room in another
    // language ("Excelente", "Quiero" on an English call) were answered and acted on. Such a fragment is set aside: never
    // answered, never passed on, and taken out of the conversation; said again, it is the caller's. Background voices on
    // a phone line, filtered for every call (with the provider's noise reduction, see session()).
    const offered = (this.languages.get(callId) ?? ['en']) as readonly Language[];
    let callLanguage = (this.primaries.get(callId) ?? 'en') as Language;
    let setAside: string | null = null;
    let goTimer: NodeJS.Timeout | null = null;
    // manual replies (lookup-ahead): a turn that must have words before it is answered (the first, or a short one), and
    // the acknowledgement while its lookup runs
    let wordsFor: string | null = null;
    let ackTimer: NodeJS.Timeout | null = null;
    const acks = this.acks.get(callId) ?? true;
    const clearTurnTimers = () => { if (goTimer) clearTimeout(goTimer); goTimer = null; if (ackTimer) clearTimeout(ackTimer); ackTimer = null; wordsFor = null; };
    // the turn's acknowledgement went: its reply is told not to say another (T9)
    let acked = false;
    const go = () => { clearTurnTimers(); if (!goDue) return; goDue = false; if (acked && open) note(ACK_SAID_NOTE); respond(); };
    // the turn's own reply was started another way (an emergency script, a staff note): no go after it, never two replies
    const noGo = () => { if (!goDue) return; goDue = false; clearTurnTimers(); trace({ type: 'gate.go_dropped' }); };
    const started = Date.now();
    const ms = () => Date.now() - started;
    let n = 0;
    const id = (e: { event_id?: string }) => e.event_id ?? `rt_${callId}_${++n}`;
    const handlers: ((e: SidebandEvent) => void)[] = [];
    const emit = (e: SidebandEvent) => { for (const h of handlers) h(e); };

    // The socket is still connecting when the runner first speaks (a VIP's line, say): what is
    // sent before it opens waits, and on open the assistant greets the caller, with anything
    // queued as context for that first answer. Realtime models wait for the caller otherwise.
    let open = ws.socket.readyState === 1;
    let queue: Record<string, unknown>[] = [];
    // the call's event log: every provider event and the gate's decisions, types and ids only (never content)
    // (what comes before the log is attached, the greeting's request, waits for it: a few events at most)
    const traces: ((e: CallEventInput) => void)[] = [];
    const early: CallEventInput[] = [];
    const trace = (e: CallEventInput) => {
      if (!traces.length) { if (early.length < 50) early.push({ ...e, atMs: ms() }); return; }
      for (const h of traces) { try { h(e); } catch { /* the log never fails the call */ } }
    };
    // one response at a time: a new one waits for the one in progress to finish (or be cancelled), see TurnGate
    const gate = new TurnGate((e) => ws.send(e), trace);
    const raw = (e: Record<string, unknown>) => (open ? ws.send(e) : queue.push(e));
    // The caller is speaking (speech started, not stopped yet): no reply goes out over them. Their turn's end answers
    // everything at once (call quality R3, 2026-11-19: "Emily Carter, my pet is Bella", a pause, then "and my number ends
    // 0101"; a reply went out 0.35 s into the second part, and its failed lookup was said over the caller). A start with
    // no stop for CALLER_TALKING_MAX_MS (a lost stop event) no longer holds anything back.
    let callerTalkingSince: number | null = null;
    // the VAD's own state: a start of speech with no stop yet is a caller still talking (input transcripts only come
    // after the turn is committed, so they say nothing mid-speech: reviewer, T4)
    const callerTalking = () => callerTalkingSince !== null && Date.now() - callerTalkingSince < CALLER_TALKING_MAX_MS;
    // end_call went through: its goodbye is said once, and a caller's "bye" or "muy bien" after it is not answered again
    // (call quality R10, 2026-11-19: "Take care, goodbye!" then "Goodbye, take care.")
    let ending = false;
    // A reply asked for while the caller seems to be talking waits here, never dropped (T4, a tester's call 2026-11-24):
    // dropped, it was lost when the "talking" was a noise that ended with no words, or a start with no stop, and the caller
    // heard nothing until a nudge. It goes when that turn ends with no words, or at the cap (CALLER_STOPPED_CAP_MS after
    // their speech stops; CALLER_TALKING_MAX_MS after it started only when no stop ever comes); a reply the caller's turn
    // asks for takes its place (it answers with everything).
    let deferred: { e: Record<string, unknown>; kind: ReplyKind } | null = null;
    let talkCap: NodeJS.Timeout | null = null;
    const clearTalkCap = () => { if (talkCap) clearTimeout(talkCap); talkCap = null; };
    const releaseDeferred = (why: 'no_words' | 'cap') => {
      clearTalkCap();
      if (!deferred) return;
      const d = deferred;
      deferred = null;
      trace({ type: `gate.released_${why}` });
      // after the cap the held line is stale: the caller's latest words are answered, with everything in the conversation
      if (why === 'cap') respond(); else respond(d.e, d.kind);
    };
    const respond = (e: Record<string, unknown> = { type: 'response.create' }, kind: ReplyKind = 'reply') => {
      if (!open) return; // the greeting on open answers for it
      if (ending) { trace({ type: 'gate.call_ending' }); return; }
      if (toolsPath && kind !== 'greeting' && kind !== 'hold' && callerTalking()) {
        trace({ type: 'gate.held_caller_talking' });
        if (!deferred || RANK[kind] >= RANK[deferred.kind as Exclude<ReplyKind, 'greeting'>]) deferred = { e, kind };
        talkCap ??= setTimeout(() => { talkCap = null; releaseDeferred('cap'); }, Math.max(0, CALLER_TALKING_MAX_MS - (Date.now() - (callerTalkingSince ?? Date.now()))));
        return;
      }
      if (deferred && kind !== 'hold' && kind !== 'greeting') {
        // the held reply and this one are one reply: the one that may call tools wins
        const d = deferred;
        deferred = null;
        clearTalkCap();
        if (RANK[d.kind as Exclude<ReplyKind, 'greeting'>] > RANK[kind]) { gate.request(d.e, d.kind); return; }
      }
      gate.request(e, kind);
    };
    const interrupt = () => { if (open && gate.active) ws.send({ type: 'response.cancel' }); };
    // the line's own audio, playing now (output_audio_buffer.started until stopped or cleared): what a cut must also stop
    let audioPlaying = false;
    // FND-1108-5: a reply that claimed an action no tool did is cut off at once, words and audio, before the correction
    const cut = () => {
      if (!open) return;
      if (gate.active) ws.send({ type: 'response.cancel' });
      if (audioPlaying) { ws.send({ type: 'output_audio_buffer.clear' }); audioPlaying = false; }
      trace({ type: 'reply.cut' });
    };
    // the words of the reply in progress (or the last one): a hold line never repeats what it just said
    let replyText = '';
    const holdForTools = (nth: 1 | 2) => {
      if (nth === 1) holdTimer = null; else holdAgainTimer = null;
      if (!outstanding.size || ending || callerTalking() || held_ >= nth) return;
      // words are playing (an acknowledgement before the tool call): the clock starts again when they end
      // (a few times at most: a lost stop event never keeps a hold line from going)
      if (audioPlaying && holdRearms++ < 3) { armHold(); return; }
      // "One moment." once a turn: after the reply's own or the acknowledgement's, a thank-you instead (T9)
      const said = held_ > 0 || acked || /\b(?:one moment|un momento)\b/i.test(replyText);
      held_ = nth;
      trace({ type: 'turn.hold_for_tools' });
      respond({ type: 'response.create', response: { instructions: said ? HOLD_AGAIN_LINE : HOLD_LINE, tool_choice: 'none' } }, 'hold');
    };
    // a note for the model at the end of the conversation (never removed: removing one moves everything after it, and
    // the prompt cache misses from there)
    // Every tool result and note goes to the API through this cap (G1): an item over the API's limit is refused
    // (string_above_max_length) and the model never sees it. A cut one is on the event log with its tool's name.
    const capped = (text: string, tool: string) => {
      const c = capItem(text);
      if (c.cut) trace(itemTooLarge(tool, c.bytes, ITEM_BUDGET_BYTES));
      return c.text;
    };
    const systemItem = (text: string, tool: string) => ({ type: 'conversation.item.create', item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: capped(text, tool) }] } });
    const note = (text: string, tool = 'note') => ws.send(systemItem(text, tool));
    const turnNote = () => { if (open) note(acks ? TURN_NOTE : TURN_NOTE_NO_ACK); };
    // the tools path: the call's own facts, once, before anything else in the conversation
    const facts = this.facts.get(callId);
    // words a tool gave that the next reply says as written: a note, then a reply with no tools. Not the reply's own
    // instructions, which replace the session's for that reply, so the prompt cache missed the whole call each time
    const sayNext = (instructions: string) => { note(instructions); respond({ type: 'response.create', response: { tool_choice: 'none' } }, 'say'); };
    // The greeting is the first reply, with its own short instructions: only what to say, and no tools. With the whole
    // session prompt (the clinic, the tools and their rules) the model first read all of it, and the caller waited
    // (path A, 2026-11-07: first audio 5.3 s on a browser call). Anything queued before the socket opened (a note for the
    // first answer) is context the greeting must see: then the reply is the usual one.
    const opening = this.openings.get(callId);
    const greet = (queued: boolean) => respond(opening && !queued ? { type: 'response.create', response: { instructions: `${opening} ${GREETING_VOICE}`, tool_choice: 'none' } } : { type: 'response.create' }, 'greeting');
    ws.socket.on('open', () => {
      open = true;
      if (facts) note(facts);
      const items = queue.filter((e) => e.type === 'conversation.item.create');
      queue = [];
      for (const e of items) ws.send(e);
      greet(items.length > 0);
    });
    if (open) { if (facts) note(facts); greet(false); }

    // the model's words come in pieces smaller than a word ("Bisc", "uit"): they are passed on
    // a word at a time, so the record and the live captions read as said
    let words = '';
    const spoken = (e: { event_id?: string }, final = false) => {
      const cut = final ? words.length : Math.max(words.lastIndexOf(' '), words.lastIndexOf('\n')) + 1;
      if (cut <= 0) return;
      const delta = words.slice(0, cut);
      words = words.slice(cut);
      reply({ type: 'session.output_transcript.delta', event_id: id(e), delta, start_ms: ms(), end_ms: ms() });
    };

    // The model answers as soon as the caller stops; their words are transcribed after, and
    // can arrive seconds later. Until they do, the reply's words and its hand-off wait, so
    // the record reads in order and the backend plans with what the caller just said.
    const awaiting = new Set<string>();
    let held: SidebandEvent[] = [];
    let timer: NodeJS.Timeout | null = null;
    const release = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      awaiting.clear();
      const out = held;
      held = [];
      for (const e of out) emit(e);
    };
    const reply = (e: SidebandEvent) => {
      if (!awaiting.size) return emit(e);
      held.push(e);
      timer ??= setTimeout(release, TRANSCRIPT_WAIT_MS);
    };
    const heard = (itemId: unknown) => {
      if (typeof itemId === 'string') awaiting.delete(itemId);
      if (!awaiting.size) release();
    };

    // when each caller turn was spoken, by our clock: its line is placed and timed by that, not by when its transcript
    // arrived (often after the reply had started, which put the caller's words a turn late in the record and made the
    // wait for an answer look shorter than it was)
    const spokenAt = new Map<string, { start: number; end: number | null }>();
    /** A turn short enough to be a stray fragment: its reply waits for its words. */
    const shortTurn = (itemId: string) => { const at = spokenAt.get(itemId); return !!at && at.end !== null && at.end - at.start < SHORT_TURN_MS; };
    ws.on('event', (e) => {
      trace(providerEvent(e));
      switch (e.type) {
        case 'input_audio_buffer.speech_started':
          if (typeof e.item_id === 'string') spokenAt.set(e.item_id, { start: ms(), end: null });
          callerTalkingSince = Date.now();
          return;
        case 'input_audio_buffer.speech_stopped':
          callerTalkingSince = null;
          // their speech stopped: a reply held while they talked goes within the cap (H5), unless their committed turn's
          // own reply takes it first (the commit clears this cap)
          if (deferred) { clearTalkCap(); talkCap = setTimeout(() => { talkCap = null; releaseDeferred('cap'); }, CALLER_STOPPED_CAP_MS); }
          if (typeof e.item_id === 'string') { const at = spokenAt.get(e.item_id); spokenAt.set(e.item_id, { start: at?.start ?? ms(), end: ms() }); }
          // the runner times a wait for an answer from here (2026-11-11: timed from the transcript, which can come after
          // the answer, the nudge talked over a reply already given)
          emit({ type: 'session.input_speech.stopped', event_id: `${id(e)}_stopped` });
          return;
        case 'input_audio_buffer.committed':
          if (typeof e.item_id === 'string') awaiting.add(e.item_id);
          // a new turn: its own reply (or its lack of words) decides what a reply held meanwhile does, not the cap
          clearTalkCap();
          acked = false;
          held_ = 0;
          quietSince = ms();
          holdRearms = 0;
          // the tools path: the turn's note right after the caller's words, where the model weighs it most (batch 1b:
          // a rule in the session prompt alone still let it say "let me check..." before most tool calls)
          if (toolsPath) turnNote();
          // the tools path starts its own replies: at once, or (manual) after the go, or by itself in a moment without one
          if (toolsPath && !manual && !callerHeard && typeof e.item_id === 'string') {
            const item = e.item_id;
            firstTurns.set(item, setTimeout(() => answerFirst(item, true), FIRST_WORDS_WAIT_MS));
          } else if (toolsPath && !manual && typeof e.item_id === 'string' && shortTurn(e.item_id)) {
            const item = e.item_id;
            firstTurns.set(item, setTimeout(() => answerFirst(item, true), SHORT_TURN_WAIT_MS));
          } else if (toolsPath && !manual) respond();
          else if (manual && typeof e.item_id === 'string') {
            // the reply waits for our go: the caller's words, then the lookup they ask for (lookup-ahead). A turn that
            // must have words first (the first one, or a short one) is answered only once they are in, as above
            clearTurnTimers();
            goDue = true;
            const needsWords = !callerHeard || shortTurn(e.item_id);
            if (needsWords) wordsFor = e.item_id;
            goTimer = setTimeout(go, needsWords ? (callerHeard ? SHORT_TURN_WAIT_MS : FIRST_WORDS_WAIT_MS) : GO_WAIT_MS);
            // a turn that is surely words: if the reply has not started in a moment, a short acknowledgement first
            if (!needsWords && acks) {
              ackTimer = setTimeout(() => {
                ackTimer = null;
                if (!goDue || callerTalking() || gate.active) return;
                trace({ type: 'turn.ack' });
                acked = true;
                respond({ type: 'response.create', response: { instructions: ACK_LINE, tool_choice: 'none' } }, 'hold');
              }, ACK_AFTER_MS);
            }
          }
          return;
        // the caller's turn, whole, once it is transcribed
        case 'conversation.item.input_audio_transcription.completed':
          if ((e.usage as { type?: string } | undefined)?.type === 'tokens') {
            const u = e.usage as { input_tokens?: number; output_tokens?: number };
            emit({ type: 'session.model_usage', event_id: `${id(e)}_usage`, model: TRANSCRIBE_MODEL, input: u.input_tokens ?? 0, cached: 0, output: u.output_tokens ?? 0 });
          }
          if (typeof e.item_id === 'string' && wordsFor === e.item_id) {
            // a waiting turn (manual replies): no words, or a stray fragment, is never answered; words wait for our go
            const said = typeof e.transcript === 'string' ? withoutPromptEcho(e.transcript) : '';
            wordsFor = null;
            if (!said || strayFragment(said, callLanguage, setAside)) {
              goDue = false;
              clearTurnTimers();
              if (said) {
                setAside = fragmentKey(said);
                trace({ type: 'turn.stray_fragment' });
                ws.send({ type: 'conversation.item.delete', item_id: e.item_id });
                spokenAt.delete(e.item_id);
                releaseDeferred('no_words');
                return heard(e.item_id);
              }
              trace({ type: 'gate.no_words' });
              releaseDeferred('no_words');
            } else callerHeard = true;
          }
          if (typeof e.item_id === 'string' && firstTurns.has(e.item_id)) {
            const said = typeof e.transcript === 'string' ? withoutPromptEcho(e.transcript) : '';
            if (said && strayFragment(said, callLanguage, setAside)) {
              setAside = fragmentKey(said);
              trace({ type: 'turn.stray_fragment' });
              releaseDeferred('no_words');
              firstTurns.delete(e.item_id);
              ws.send({ type: 'conversation.item.delete', item_id: e.item_id });
              if (typeof e.item_id === 'string') spokenAt.delete(e.item_id);
              return heard(e.item_id);
            }
            if (said) callerHeard = true;
            answerFirst(e.item_id, !!said);
          }
          if (typeof e.transcript === 'string' && withoutPromptEcho(e.transcript)) {
            callerHeard = true;
            const at = typeof e.item_id === 'string' ? spokenAt.get(e.item_id) : undefined;
            if (typeof e.item_id === 'string') spokenAt.delete(e.item_id);
            const said = withoutPromptEcho(e.transcript);
            // the clinic's languages are all written in Latin letters: a line in another script is the transcriber's, not
            // words the rules may read (the language lock asks for English; the transcriber can still write another script)
            const foreign = this.languages.has(callId) && inAnotherScript(said);
            if (!foreign) callLanguage = languageAfterTurn(said, offered, callLanguage);
            setAside = null;
            emit({ type: 'session.input_transcript.delta', event_id: id(e), delta: foreign ? NOT_UNDERSTOOD : said, start_ms: at?.start ?? ms(), end_ms: at?.end ?? ms() });
          }
          return heard(e.item_id);
        case 'conversation.item.input_audio_transcription.failed':
          // words that could not be written down are still words: answered, as before
          if (typeof e.item_id === 'string') answerFirst(e.item_id, true);
          if (typeof e.item_id === 'string' && wordsFor === e.item_id) go();
          return heard(e.item_id);
        case 'response.output_audio_transcript.delta':
          if (typeof e.delta === 'string' && e.delta) { words += e.delta; replyText = `${replyText}${e.delta}`.slice(-200); spoken(e); }
          return;
        case 'response.output_audio_transcript.done':
          return spoken(e, true);
        case 'response.created':
          gate.started();
          replyText = '';
          return;
        // the caller's line starts playing the assistant's audio (WebRTC and phone calls): the runner's first audio
        case 'output_audio_buffer.started':
          audioPlaying = true;
          quietSince = null;
          emit({ type: 'session.output_audio.delta', event_id: id(e), delta: '' });
          return;
        case 'output_audio_buffer.stopped':
        case 'output_audio_buffer.cleared':
          audioPlaying = false;
          quietSince = ms();
          return;
        case 'response.done': {
          spoken(e, true);
          // a reply with words: the silence clock starts again from its end (audio buffer events refine it when they come;
          // without them, "Sure." said and then a hold line was "One moment.Sure." on path A, 2026-12-20)
          if (replyText.trim() && !audioPlaying) {
            quietSince = ms();
            // a hold timed before these words were in is timed again from their end
            if (outstanding.size && (holdTimer || holdAgainTimer)) { clearHoldTimers(); armHold(); }
          }
          // what the reply cost: audio and text tokens, each with its cached part, priced per modality (call_costs)
          // each with its own event id: the runner drops an event id it has seen (the reply's own words carry this one)
          for (const u of replyUsage(this.models.get(callId) ?? this.model, (e as { response?: { usage?: RealtimeUsage } }).response?.usage)) emit({ type: 'session.model_usage', event_id: `${id(e)}_usage_${u.model}`, ...u });
          gate.done();
          return;
        }
        // the model hands the caller's request to the backend: the runner answers it like a GPT-Live delegation
        case 'response.function_call_arguments.done':
          if (typeof e.call_id !== 'string') return;
          if (e.name === ASK_BACKEND.name) reply({ type: 'session.delegation.created', event_id: id(e), delegation: { id: e.call_id, target: 'client' } });
          // the tools path: one of our tools, answered by the tools API; held like a hand-off until the caller's words are in
          else if (toolsPath && typeof e.name === 'string') {
            outstanding.add(e.call_id);
            toolNames.set(e.call_id, e.name);
            gate.waitForTools();
            toolsTimer ??= setTimeout(() => { toolsTimer = null; gate.toolsDone(); }, TOOL_RESULT_WAIT_MS);
            // slow results are never silence: a hold line, then a thank-you, each once (T4)
            armHold();
            const call: SidebandEvent = { type: 'session.tool_call', event_id: id(e), call_id: e.call_id, name: e.name, arguments: typeof e.arguments === 'string' ? e.arguments : '{}' };
            // a lookup reads nothing the caller just said, so it runs at once; anything that may act on their words (a
            // yes to a read-back, a booking, a text, a transfer) waits for their words to be transcribed, as before
            if (READS.has(e.name)) emit(call); else reply(call);
          }
          return;
        case 'error': {
          const error = (e.error ?? undefined) as { code?: string; message?: string } | undefined;
          emit({ type: 'error', event_id: id(e), error });
          // an error that means no response is running lets the next request go; one while a response runs changes nothing
          gate.error(typeof error?.code === 'string' ? error.code : undefined);
          return;
        }
        default:
      }
    });

    const send = (event: SidebandCommand) => {
      if (event.type === 'turns.manual') {
        if (!toolsPath || event.on === manual) return;
        manual = event.on;
        if (!manual) go();
        return;
      }
      if (event.type === 'tool.inject') {
        // the lookup the caller's words asked for, as if the model had called it: it answers from it in one reply.
        // Only while the turn waits for the go; once it has replied by itself, the model asks for what it needs
        if (!goDue) return;
        raw({ type: 'conversation.item.create', item: { type: 'function_call', call_id: event.call_id, name: event.name, arguments: event.arguments } });
        raw({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: event.call_id, output: capped(event.output, event.name) } });
        return;
      }
      if (event.type === 'reply.go') return go();
      if (event.type === 'reply.cut') return cut();
      // caller ID's context: a note, on either path; it starts no reply and cuts nothing off (call quality Q11)
      if (event.type === 'context.caller') {
        if (outstanding.size) stateNote = stateNote ? `${stateNote}\n${event.content}` : event.content;
        else raw(systemItem(event.content, 'context.caller'));
        return;
      }
      if (event.type === 'context.note') {
        if (!toolsPath) return;
        // while the model waits on its tool calls, the note goes after their results (a call and its output stay together)
        if (outstanding.size) stateNote = event.content;
        else raw(systemItem(event.content, 'context.note'));
        return;
      }
      if (event.type === 'tool.result') {
        // a tool's result: the function call's output, and once every call of the response has its result, the model goes on
        raw({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: event.call_id, output: capped(event.output, toolNames.get(event.call_id) ?? 'tool') } });
        outstanding.delete(event.call_id);
        const endsCall = toolNames.get(event.call_id) === 'end_call' && /"ok":\s*true/.test(event.output);
        toolNames.delete(event.call_id);
        question = toolQuestion(event.output) ?? question;
        refusal = toolRefusalLine(event.output) ?? refusal;
        if (!outstanding.size) {
          if (stateNote) { note(stateNote, 'context.note'); stateNote = null; }
          // the tool's own question, or its refusal line, said as written (no tools in that reply: it waits for the caller)
          let instructions = toolReplyInstructions(question, refusal);
          question = null;
          refusal = null;
          // the caller went on talking while the tools ran: what they say now may change the answer ("and my number ends
          // 0101"), so the line is not said; their turn's reply answers with everything (R3)
          if (callerTalking()) { note(CALLER_WENT_ON_NOTE); instructions = null; }
          // asked while the gate still waits for the tools: it merges with a reply the caller's words asked for meanwhile
          // a hold line went this turn: the answer says no "Sure." or "One moment." of its own (path A 1202, 2026-12-20)
          if (held_ > 0 && !instructions) note(ACK_SAID_NOTE);
          if (instructions) sayNext(instructions);
          else respond();
          if (endsCall) ending = true;
          if (toolsTimer) { clearTimeout(toolsTimer); toolsTimer = null; }
          clearHoldTimers();
          gate.toolsDone();
        }
        return;
      }
      const c = event as { type: string; delegation_id: string | null; content: string };
      if (c.type === 'session.commentary.append' && c.delegation_id) {
        // the backend's answer to the hand-off: the tool's result, then the model says it
        raw({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: c.delegation_id, output: capped(c.content, ASK_BACKEND.name) } });
        respond();
      } else if (c.type === 'session.thinking.append') {
        // GPT-Live hears progress notes as context; here only "still working" is said, the rest is silent
        // the first note of a wait is "One moment."; a later one (told not to say it again) a thank-you
        if (/^Still working/.test(c.content)) respond({ type: 'response.create', response: { instructions: /Do not say again|still checking or still working/.test(c.content) ? HOLD_AGAIN_LINE : HOLD_LINE, tool_choice: 'none' } }, 'hold');
      } else {
        // new instructions (an emergency script, a staff note, a nudge): a system message in
        // the conversation, so it stays in context without becoming a standing rule, acted on
        // now, cutting off whatever the assistant was saying
        raw(systemItem(c.content, 'instructions'));
        interrupt();
        noGo();
        respond();
      }
    };

    return {
      send,
      onEvent: (handler) => { handlers.push(handler); },
      onError: (handler) => { ws.on('error', handler); },
      onConnection: (handler) => { if (open) handler({ state: 'open' }); else ws.socket.on('open', () => handler({ state: 'open' })); },
      onTrace: (handler) => {
        traces.push(handler);
        for (const e of early.splice(0)) { try { handler(e); } catch { /* never into the call */ } }
      },
      // a Realtime call has no closing event: a clean close of the call's socket is the end
      // of the call; any other close is a dropped connection, and the runner records it so
      onClose: (handler) => {
        ws.socket.on('close', (code: number) => {
          clearTurnTimers();
          clearHoldTimers();
          clearTalkCap();
          for (const t of firstTurns.values()) clearTimeout(t);
          firstTurns.clear();
          release();
          if (code === 1000) emit({ type: 'session.closed', event_id: `rt_${callId}_closed`, reason: 'call_ended', usage: { seconds: Math.round(ms() / 1000) } });
          handler(code);
        });
      },
      close: () => ws.close(),
    };
  }
}
