import { REPLY_TRIGGERS } from '@attendra/core';
import { describe, expect, it } from 'vitest';
import { HOLD_AFTER_MS } from '@attendra/agent';
import { ACK_AFTER_MS, CALLER_STOPPED_CAP_MS, CALLER_TALKING_MAX_MS, FIRST_WORDS_WAIT_MS, GO_WAIT_MS, SHORT_TURN_MS, SHORT_TURN_WAIT_MS, TOOL_RESULT_WAIT_MS, TOOLS_HOLD_AFTER_MS, TOOLS_HOLD_AGAIN_MS, TRANSCRIPT_WAIT_MS } from '../src/realtime';

// H5 (and RPT-batch-11-07-5-4): one written table says who may start or hold a reply, and for how long; the realtime
// engine and the agent's turn budget read their waits from it, nowhere else.
describe('H5: the reply-trigger table is the one source of every reply wait', () => {
  it('H5: the realtime engine\'s waits and the agent\'s turn budget are the table\'s', () => {
    expect({ ACK_AFTER_MS, TOOLS_HOLD_AFTER_MS, TOOLS_HOLD_AGAIN_MS, GO_WAIT_MS, FIRST_WORDS_WAIT_MS, SHORT_TURN_MS, SHORT_TURN_WAIT_MS, TRANSCRIPT_WAIT_MS, TOOL_RESULT_WAIT_MS, CALLER_TALKING_MAX_MS, CALLER_STOPPED_CAP_MS, HOLD_AFTER_MS }).toEqual({
      ACK_AFTER_MS: REPLY_TRIGGERS.acknowledgement.ms, TOOLS_HOLD_AFTER_MS: REPLY_TRIGGERS.tool_hold_line.ms, TOOLS_HOLD_AGAIN_MS: REPLY_TRIGGERS.tool_hold_again.ms,
      GO_WAIT_MS: REPLY_TRIGGERS.go.ms, FIRST_WORDS_WAIT_MS: REPLY_TRIGGERS.first_words.ms, SHORT_TURN_MS: REPLY_TRIGGERS.short_turn_length.ms, SHORT_TURN_WAIT_MS: REPLY_TRIGGERS.short_turn.ms,
      TRANSCRIPT_WAIT_MS: REPLY_TRIGGERS.transcript.ms, TOOL_RESULT_WAIT_MS: REPLY_TRIGGERS.tools_out.ms, CALLER_TALKING_MAX_MS: REPLY_TRIGGERS.caller_talking.ms,
      CALLER_STOPPED_CAP_MS: REPLY_TRIGGERS.caller_talking.afterMs, HOLD_AFTER_MS: REPLY_TRIGGERS.turn_budget.ms,
    });
  });

  it('H5: the caller-talking cap after their speech stops is 6 to 8 s, and every row says who starts or holds', () => {
    expect(REPLY_TRIGGERS.caller_talking.afterMs).toBeGreaterThanOrEqual(6000);
    expect(REPLY_TRIGGERS.caller_talking.afterMs).toBeLessThanOrEqual(8000);
    for (const [name, row] of Object.entries(REPLY_TRIGGERS)) {
      expect(['starts', 'holds'], name).toContain(row.role);
      expect(row.what.length, name).toBeGreaterThan(10);
    }
  });
});
