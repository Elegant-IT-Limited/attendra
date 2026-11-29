import { RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { world } from './support';

// REV-11 (review 2026-11-26): the "call the clinic" correction did not know team-booked visit types, so after times were
// offered for one visit, a right "the team books that one" for a team-only visit was corrected with "the times can be
// booked here". The correction now comes from code that knows the visit asked for is the team's to book.
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => { w = await world(seedRiverbend); }, 60_000);
afterEach(() => w.t.close());
const clinic = {
  ...RIVERBEND_CLINIC, afterHours: 'book' as const,
  visitTypes: [...RIVERBEND_CLINIC.visitTypes, { id: 'vt_surgery', name: 'surgery', names: { es: 'cirugía' }, minutes: 60, audience: 'all' as const, staffOnly: true }],
};
const instructions = (out: { type: string; content?: string }[]) => out.map((o) => (o.type === 'instructions' ? o.content ?? '' : '')).join(' ');

describe('REV-11: the correction knows the visits only the team books', () => {
  it.each([
    ['en', 'Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?', 'And can you also book his surgery?', 'Our team books surgeries, so please contact the clinic directly to book that one.'],
    ['es', 'Hola, soy Linh Nguyen. ¿Biscuit puede venir el jueves para una consulta por enfermedad?', '¿Y también le puede reservar la cirugía?', 'La cirugía la reserva nuestro equipo, así que llame a la clínica para reservar esa.'],
  ] as const)('REV-11 (%s): after times for one visit, "call the clinic" for a team-booked visit is not corrected with "the times can be booked here"', async (_lang, ask, also, said) => {
    const c = await w.call('+17205550172', { clinic });
    c.caller(ask);
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } }]);
    expect(c.state.offered.size).toBeGreaterThan(0);
    c.caller(also);
    const refused = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_surgery', provider_id: null, from_date: null, part_of_day: 'any' } }]);
    expect(refused.errors).toEqual(['staff_books']);
    const out = c.agent.onAgentTranscript(said, 90_000, 90_900);
    expect(instructions(out)).not.toMatch(/can be booked on this call/);
  });

  it('REV-11: "contact the clinic" for times that can be booked here is still corrected', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } }]);
    const out = c.agent.onAgentTranscript("I can't book that from here. Please contact the clinic directly.", 90_000, 90_900);
    expect(instructions(out)).toMatch(/can be booked on this call/);
  });
});
