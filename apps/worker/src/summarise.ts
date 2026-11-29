// SPDX-License-Identifier: AGPL-3.0-only
import { detectLanguage, LANGUAGES, PACKS } from '@attendra/core';
import { type CallForSummary, type CallSummary, INTENTS, SENTIMENTS } from '@attendra/db';
import { isOpenAiQuotaError } from '@attendra/observability';
import type OpenAI from 'openai';
import { z } from 'zod';

/** An error whose message is a code, safe to log and to keep with a failed job: never content. */
export class JobError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'JobError'; }
}

/**
 * The model's answer was cut off (its output ceiling, reasoning included). The same call gives the same length every
 * time, so it is never retried: the job saves the summary from the call's facts instead (a long browser test call,
 * 2026-11-11, failed six times and was left with no summary).
 */
export class SummaryCutOff extends JobError {
  constructor() { super('summary_model_incomplete'); this.name = 'SummaryCutOff'; }
}

/**
 * OpenAI refused the summary because the credit or quota is used up (RPT-slack-alerts-2): it pages as openai_quota, like
 * a call the voice service could not start, and the job is still retried, so it is done once there is credit again.
 */
export class SummaryQuotaUsedUp extends JobError {
  /** The code the job fails with, which its dead letter reads back (REV-1). */
  static readonly CODE = 'openai_quota';
  constructor() { super(SummaryQuotaUsedUp.CODE); this.name = 'SummaryQuotaUsedUp'; }
}

/** What the model must return. The shape is checked again here, whatever the model says it did. */
export const SummaryOutput = z.object({
  summary: z.string().min(1).max(600),
  intent: z.enum(INTENTS),
  sentiment: z.enum(SENTIMENTS),
  needsReview: z.boolean(),
  reviewReason: z.string().min(1).max(200).nullable(),
  followUp: z.string().min(1).max(200).nullable(),
}).strict().refine((s) => !s.needsReview || s.reviewReason, 'a call that needs review says why');

// Strict structured output takes the shape without length limits; the limits are checked after.
const SHAPE = z.object({
  summary: z.string(), intent: z.enum(INTENTS), sentiment: z.enum(SENTIMENTS),
  needsReview: z.boolean(), reviewReason: z.string().nullable(), followUp: z.string().nullable(),
}).strict();
const JSON_SCHEMA = z.toJSONSchema(SHAPE) as Record<string, unknown>;
delete JSON_SCHEMA.$schema;

export interface Summariser {
  /** Recorded with each summary: the model's name, or "local". */
  readonly model: string;
  summarise(call: CallForSummary): Promise<CallSummary>;
}

export const SUMMARY_INSTRUCTIONS = [
  'You summarise one phone call to a medical clinic for the clinic\'s staff.',
  'Summarise only what was said and done on the call. Do not add medical advice, diagnoses, guesses about symptoms, or anything the caller did not say.',
  'Write in English, for staff, even when the call was in another language. Two or three plain sentences. Name no one except by their role (the caller, the assistant).',
  'intent is what the caller mainly wanted. sentiment is how the caller came across: calm, frustrated or distressed.',
  'Set needsReview when staff should look at the call: emergency language, a caller who could not be verified, an upset caller, or something the caller wanted that was left unfinished with no request created for staff. Give the reason in one short sentence.',
  'Do not set needsReview only because the caller hung up early or said little, or because a request for staff was created (staff already see the request).',
  'followUp is one short action for staff, such as "Call the patient back about the refill", or null when nothing is needed.',
  'When the assistant offered a callback and the caller said no, say so in the summary ("The caller said no to a callback."), and set followUp to null unless something else needs staff.',
  'When the assistant put the caller straight through to the team at the start (a caller on the clinic\'s VIP list), the team took the call: say so, and do not set needsReview or followUp only because the caller\'s request was not heard.',
].join('\n');

function callText(call: CallForSummary, maxChars: number): string {
  const facts = [
    `Channel: ${call.channel}. Outcome: ${call.outcome ?? 'none'}. Emergency language: ${call.emergency ? 'yes' : 'no'}. Ended: ${call.closeReason ?? 'unknown'}.`,
    `Tools: ${call.actions.map((a) => `${a.tool}(${Object.entries(a.result).map(([k, v]) => `${k}=${String(v)}`).join(', ')})`).join('; ') || 'none'}.`,
    `Requests created for staff: ${call.tasks.map((t) => t.type).join(', ') || 'none'}.`,
  ].join('\n');
  let transcript = call.transcript.map((t) => `${t.speaker === 'caller' ? 'Caller' : 'Assistant'}: ${t.text}`).join('\n');
  // a cost ceiling on the input: a very long call keeps its start and its end
  if (transcript.length > maxChars) transcript = `${transcript.slice(0, maxChars / 2)}\n[...]\n${transcript.slice(-maxChars / 2)}`;
  return `${facts}\n\nTranscript:\n${transcript}`;
}

const said = (call: CallForSummary, code: string) => call.actions.some((a) => a.result.error === code);
const ran = (call: CallForSummary, tool: string) => call.actions.some((a) => a.tool === tool);
/** A new patient or pet added on the call: who they are is then known, and the team checks them. */
const registered = (call: CallForSummary) => call.actions.some((a) => a.tool === 'register_patient' && !a.result.error);
const endedOnError = (call: CallForSummary) => call.closeReason === 'error' || call.closeReason === 'connection_lost' || !!call.closeReason?.startsWith('socket closed');

/**
 * The calls staff must look at, decided from the call's facts and never by the
 * model: a caller cannot talk it out of a flag. The first reason that applies, or null.
 */
export function requiredReview(call: CallForSummary): { reason: string; followUp: string } | null {
  if (call.emergency) return { reason: 'Emergency language on the call.', followUp: 'Check the call and whether anyone should contact the caller.' };
  if (call.actions.some((a) => a.tool === 'security_probe' && a.result.step === 'card')) return { reason: 'The caller read out a card or social security number. It was cut from the record.', followUp: 'If they still need to pay, tell them how at their next visit.' };
  if (ran(call, 'security_probe') || ran(call, 'security_leak')) return { reason: 'The caller tried to change the assistant\'s rules or get private information, or the assistant said how it works.', followUp: 'Check the call: what was asked and what was said.' };
  if (ran(call, 'abusive_caller')) return { reason: 'The caller used insulting or threatening language.', followUp: 'Decide whether anyone should contact the caller.' };
  if (said(call, 'needs_staff')) return { reason: 'Two patient records share the caller\'s name and date of birth.', followUp: 'Confirm which patient called and call them back.' };
  if (said(call, 'too_many_attempts')) return { reason: 'The caller could not be verified after three tries.', followUp: 'Call the caller back to confirm who they are.' };
  if (ran(call, 'verify_caller') && !call.actions.some((a) => a.result.verified === true) && !registered(call)) return { reason: 'The caller could not be verified.', followUp: 'Call the caller back to confirm who they are.' };
  if (endedOnError(call)) return { reason: 'The call ended on an error.', followUp: 'Check whether the caller needs a call back.' };
  return null;
}

/** Fewer caller words than this, all told, is a caller who hung up before saying what they wanted. */
export const FEW_CALLER_WORDS = 4;

/**
 * Why the model's own flag is not kept on a call no fixed rule flags, or null to keep it. One clinic's Quality page said
 * "Flagged for review 100%" (2026-11-08): 55 of its 61 flagged calls had no fixed rule, and 32 of those were hang-ups
 * of a line or two. A hang-up shows in the Calls list by its outcome, and a call that made a request reaches staff as
 * that request, so neither is flagged again, unless the caller came across upset.
 */
export function modelFlagDropped(call: CallForSummary, s: Pick<CallSummary, 'sentiment'>): 'hung_up_early' | 'request_created' | null {
  const callerWords = call.transcript.filter((t) => t.speaker === 'caller').flatMap((t) => t.text.split(/\s+/).filter(Boolean)).length;
  if (callerWords < FEW_CALLER_WORDS) return 'hung_up_early';
  if (call.tasks.length > 0 && s.sentiment === 'calm') return 'request_created';
  return null;
}

/** The model's flag, combined with the fixed rules: a rule that applies always flags the call; the model's own flag is kept unless modelFlagDropped. */
function enforce(call: CallForSummary, s: CallSummary): CallSummary {
  const rule = requiredReview(call);
  const out = call.emergency ? { ...s, intent: 'emergency' as const } : s;
  if (!rule) return out.needsReview && modelFlagDropped(call, out) ? { ...out, needsReview: false, reviewReason: null } : out;
  return { ...out, needsReview: true, reviewReason: s.needsReview && s.reviewReason ? s.reviewReason : rule.reason, followUp: s.followUp ?? rule.followUp };
}

/**
 * The Responses API with strict structured output. store: false keeps the call
 * inside Zero Data Retention, the model comes from the environment, and each request
 * has a timeout and a ceiling on what it can cost: the transcript is capped, and so
 * is the output. pg-boss does the retrying, so the client does not.
 */
export class ModelSummariser implements Summariser {
  constructor(
    private readonly openai: Pick<OpenAI, 'responses'>,
    readonly model: string,
    // the ceiling counts a reasoning model's reasoning too: 500 cut off a long call's summary every time
    private readonly limits = { timeoutMs: 30_000, maxOutputTokens: 2000, maxTranscriptChars: 24_000 },
  ) {}

  async summarise(call: CallForSummary): Promise<CallSummary> {
    let res;
    try {
      res = await this.openai.responses.create({
        model: this.model, instructions: SUMMARY_INSTRUCTIONS, input: callText(call, this.limits.maxTranscriptChars),
        store: false, max_output_tokens: this.limits.maxOutputTokens,
        text: { format: { type: 'json_schema', name: 'call_summary', strict: true, schema: JSON_SCHEMA } },
      }, { timeout: this.limits.timeoutMs, maxRetries: 0 });
    } catch (err) {
      // the credit or quota used up is said as such: it stops every summary and every call until it is topped up
      if (isOpenAiQuotaError(err)) throw new SummaryQuotaUsedUp();
      // the status only: an API error can echo the request, and the request is a transcript
      const status = (err as { status?: number }).status;
      throw new JobError(status ? `summary_model_http_${status}` : 'summary_model_unreachable');
    }
    if (res.status === 'incomplete') throw new SummaryCutOff();
    let json: unknown;
    try { json = JSON.parse(res.output_text ?? ''); } catch { throw new JobError('summary_not_json'); }
    const parsed = SummaryOutput.safeParse(json);
    if (!parsed.success) throw new JobError('summary_invalid');
    return enforce(call, parsed.data);
  }
}

/**
 * A summary written from the call's facts, with no model: what the tools did, the
 * outcome and the flags. It is deterministic, so the demo and the tests read the same
 * every time, and it is what runs when no OpenAI key is set.
 */
export class LocalSummariser implements Summariser {
  readonly model = 'local';

  async summarise(call: CallForSummary): Promise<CallSummary> {
    const verified = call.actions.some((a) => a.result.verified === true);
    const triedToVerify = ran(call, 'verify_caller');
    const transferred = call.actions.some((a) => typeof a.result.transferring === 'string');
    const task = call.tasks[0]?.type;
    // a question only a clinician may answer, refused in code: never "answered from the clinic's information"
    const medical = !call.emergency && said(call, 'medical_question') && !['booked', 'rescheduled', 'cancelled'].includes(call.outcome ?? '') && task !== 'refill';
    const callerWords = call.transcript.filter((t) => t.speaker === 'caller').map((t) => t.text).join(' ');
    const language = detectLanguage(callerWords, LANGUAGES, 'en');

    const intent: CallSummary['intent'] = call.emergency ? 'emergency' : medical ? 'question'
      : call.outcome === 'booked' ? 'book' : call.outcome === 'rescheduled' ? 'reschedule' : call.outcome === 'cancelled' ? 'cancel'
        : task === 'refill' ? 'refill' : task === 'callback' ? 'callback'
          : ran(call, 'find_slots') || ran(call, 'propose_booking') ? 'book'
            : ran(call, 'get_clinic_info') ? 'question' : 'other';
    const sentiment: CallSummary['sentiment'] = call.emergency ? 'distressed'
      : said(call, 'too_many_attempts') || call.actions.filter((a) => a.result.error === 'not_verified').length >= 2 ? 'frustrated' : 'calm';

    const sentences: string[] = [];
    if (language !== 'en') sentences.push(`The caller spoke ${PACKS[language].name}.`);
    if (triedToVerify) sentences.push(verified ? 'The caller was verified.' : registered(call) ? 'The caller was new and was added for the team to check.' : 'The caller could not be verified.');
    if (call.emergency) {
      sentences.push('The caller used emergency language, and the assistant stopped and gave the emergency number.');
      if (transferred) sentences.push('The call was transferred to the on-call line.');
    } else if (call.outcome === 'booked') sentences.push(`The assistant booked an appointment${call.actions.some((a) => a.result.booked === true) ? ' after the caller confirmed it' : ''}.`);
    else if (call.outcome === 'rescheduled') sentences.push('The assistant moved an existing appointment to a new time after the caller confirmed it.');
    else if (call.outcome === 'cancelled') sentences.push('The assistant cancelled an appointment after the caller confirmed it.');
    else if (medical) {
      sentences.push('The caller asked a medical question. The assistant did not answer it and offered a callback from the care team.');
      if (task === 'callback') sentences.push('The assistant took a request for the clinic to call back.');
    } else if (task === 'refill') sentences.push('The assistant took a prescription refill request for the care team to review.');
    else if (task === 'callback') sentences.push('The assistant took a request for the clinic to call back.');
    else if (transferred) sentences.push('The call was transferred to a person.');
    else if (ran(call, 'get_clinic_info')) sentences.push('The caller asked about the clinic, and the assistant answered from the clinic\'s own information.');
    else sentences.push('The call ended with nothing booked or requested.');
    if (!call.emergency && said(call, 'no_clear_yes')) sentences.push('The caller did not clearly confirm a change, so nothing was changed at that point.');

    const rule = requiredReview(call);
    const [needsReview, reviewReason, followUp]: [boolean, string | null, string | null] =
      rule ? [true, rule.reason, rule.followUp]
        : medical && task !== 'callback' ? [true, 'Medical question: check whether the caller wants a callback', 'Call the caller back if they want the care team to answer.']
          : task === 'refill' ? [false, null, 'Review the refill request and call the patient if anything is unclear.']
          : task === 'callback' ? [false, null, 'Call the caller back.']
            : [false, null, null];
    return { summary: sentences.slice(0, 3).join(' '), intent, sentiment, needsReview, reviewReason, followUp };
  }
}
