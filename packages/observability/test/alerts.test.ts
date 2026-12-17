import { describe, expect, it, vi } from 'vitest';
import { alertStep, createAlerter, maskNumbers } from '../src';

const DO = (kind: string) => ` Do: ${alertStep(kind)}`;

describe('alerts for the people who run Attendra', () => {
  it('sends the first alert of a kind at once, counts repeats into one line, then says when it is back to normal', async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const a = createAlerter({ webhookUrl: 'https://hooks.slack.com/services/T/B/x', service: 'voice', windowMs: 60_000, post: async (_u, body) => { sent.push((body as { text: string }).text); } });
    a.alert('call_rejected', 'A call matched no clinic. Dialled: +17205550160.');
    a.alert('call_rejected', 'again');
    a.alert('call_rejected', 'and again');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([`[voice] :rotating_light: call_rejected: A call matched no clinic. Dialled: …0160.${DO('call_rejected')}`]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent[1]).toBe(`[voice] :warning: call_rejected: 2 more in the last 1 min. Latest: and again${DO('call_rejected')}`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent[2]).toBe('[voice] :white_check_mark: call_rejected: back to normal (none for 1 min).');
    a.alert('call_rejected', 'a new one');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent[3]).toContain(':rotating_light: call_rejected: a new one');
    vi.useRealTimers();
  });

  it('only logs without a webhook, never throws when Slack is down, and cuts every phone number to its last 4 digits', async () => {
    const warn = vi.fn();
    createAlerter({ service: 'worker', log: { warn } }).alert('job_failed', 'x');
    expect(warn).toHaveBeenCalledWith({ alert: '[worker] :rotating_light: job_failed: x' }, 'alert (no Slack webhook set)');
    const down = createAlerter({ webhookUrl: 'https://hooks.slack.com/services/T/B/x', service: 'worker', log: { warn }, post: async () => { throw new Error('slack answered 500'); } });
    down.note('started');
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenLastCalledWith({ err: { message: 'slack answered 500' } }, 'alert not sent');
    expect(maskNumbers('from +1 (720) 555-0164 to 7205550160, clinic_6a2b')).toBe('from …0164 to …0160, clinic_6a2b');
  });
});

// FND-1216-10 (CodeQL #28, js/clear-text-logging): with no Slack webhook an alert was logged with its call link, built
// from PUBLIC_URL, a value from the environment. The log now has the alert's own words only, and a link with a sign-in
// in it is never built at all.
describe('FND-1216-10: no value from the environment reaches a log through an alert', () => {
  it('FND-1216-10: logs no call link and no app URL without a webhook, and drops a PUBLIC_URL that carries user:password', async () => {
    const warn = vi.fn();
    createAlerter({ service: 'voice', log: { warn }, appUrl: 'https://app.example.com' }).alert('call_dropped', 'gone', { clinicId: 'clinic_a', callId: 'call_1' });
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('app.example.com');
    const sent: string[] = [];
    createAlerter({ webhookUrl: 'https://hooks.slack.com/services/T/B/x', service: 'voice', appUrl: 'https://ops:secret@app.example.com', post: async (_u, b) => { sent.push((b as { text: string }).text); } })
      .alert('call_dropped', 'gone', { clinicId: 'clinic_a', callId: 'call_1' });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent[0]).not.toContain('secret');
    expect(sent[0]).not.toContain('app.example.com');
  });
});
