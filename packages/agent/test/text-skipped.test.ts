import { RIVERBEND_CLINIC, Texting } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { world } from './support';

// FND-1216-5 (foundation 2026-12-16 §4): a confirmation text not sent before it reached the messenger (texting off, no
// number, declined) left no row and no reason, so "a text was promised, nothing sent" looked like a bug. The call's action
// record now says which text and why. Made-up names and numbers only.
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => { w = await world(seedRiverbend); }, 60_000);
afterEach(() => w.t.close());

describe('FND-1216-5: a confirmation text not sent says why on the call record', () => {
  it('FND-1216-5: texting off: the booking stands and its record says booking_confirmed:texting_off', async () => {
    const seen: Record<string, unknown>[] = [];
    const clinic = { ...RIVERBEND_CLINIC, afterHours: 'book' as const, texting: { ...Texting.parse({}), ...RIVERBEND_CLINIC.texting, enabled: false } };
    const c = await w.call('+17205550172', { clinic, actions: { record: async (a) => { seen.push(a.result as Record<string, unknown>); } } });
    c.caller('Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit on Thursday.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } },
      { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } }]);
    c.assistant('On Thursday, October 1, I have a few times. Which would you like?');
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: c.state.offerIds[0]!, replaces_appointment_id: null }) }]);
    c.readBack('Shall I book it?');
    c.caller('Yes.');
    const done = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(done.errors).toEqual([null]);
    expect(seen.at(-1)).toMatchObject({ ok: true, text_skipped: 'booking_confirmed:texting_off' });
  });
});
