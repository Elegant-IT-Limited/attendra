// SPDX-License-Identifier: AGPL-3.0-only

/**
 * H3 (N50): who ended a call. A call the voice provider ended itself (OpenAI's realtime session failing or expiring, Vapi's
 * pipeline failing) is not the caller hanging up and not a dropped line on our side: it is recorded with this close reason
 * and pages (observability P0 `provider_ended_call`, runbook section provider-ended-call). Never a phrase of the call.
 */
export const PROVIDER_ENDED = 'provider_ended';

/** How close to the end of the line a provider error must be to have ended it: the session closes right after it. */
export const PROVIDER_END_WINDOW_MS = 10_000;

/**
 * The realtime errors that end OpenAI's session (the call goes with it), by type or code. A request error the call goes on
 * after (an item refused, a cancel with nothing running) is not one.
 */
const ENDING_CODES = new Set(['server_error', 'internal_error', 'session_expired', 'session_timeout', 'session_limit_reached', 'session_terminated']);

/** Whether a provider error event ends the session (OpenAI realtime or GPT-Live), by its type and code only. */
export function endsTheSession(error: { type?: unknown; code?: unknown } | null | undefined): boolean {
  if (!error) return false;
  return error.type === 'server_error' || (typeof error.code === 'string' && ENDING_CODES.has(error.code));
}

/**
 * Whether Vapi's end-of-call reason says Vapi (or a provider behind it) ended a live call: an error, a failure, a closed
 * provider socket. The caller's end (customer-*), the assistant's own ends (assistant-ended-call, a transfer, the silence
 * or duration limit it was set to) and a call that never started (call.start.*, the credit alert's) are not.
 */
export function vapiEndedTheCall(reason: string | null | undefined): boolean {
  if (!reason || reason.startsWith('customer-') || reason.startsWith('call.start.')) return false;
  return /error|failed|closed-websocket|worker-shutdown|unknown/.test(reason);
}
