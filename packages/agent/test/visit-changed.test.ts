import { RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { world } from './support';

// G8 (REV-4): a move or a swap acts on the visit as it was read back. If the team moved or cancelled that visit between
// the read-back and the caller's yes, the change is refused with visit_changed and nothing changes: never a visit the
// caller did not hear cancelled, never a second visit beside one the team moved. Made-up names and numbers.
let w: Awaited<ReturnType<typeof world>>;
beforeAll(async () => { w = await world(seedRiverbend); }, 60_000);
afterAll(() => w.t.close());
const clinic = { ...RIVERBEND_CLINIC, afterHours: 'book' as const };
const FROM = new Date('2026-09-28T00:00:00Z');
const said = (out: { results: { data: Record<string, unknown> }[] }) => out.results.map((r) => `${String(r.data.spoken ?? '')} ${String(r.data.say ?? '')}`).join(' ');

/** Biscuit (Linh Nguyen's dog) booked on this call, then a move to another time read back, waiting for the yes. */
async function moveReadBack(lang: 'en' | 'es') {
  // each test starts from an empty calendar: what an earlier test booked is not in the way
  await w.t.owner.execute(sql`update appointments set status = 'cancelled', cancelled_at = now() where clinic_id = ${clinic.id} and status = 'booked'`);
  const c = await w.call('+17205550172', { clinic });
  c.caller(lang === 'es' ? 'Hola, soy Linh Nguyen, para Biscuit. ¿Puede venir el jueves?' : 'Hi, Linh Nguyen, for Biscuit. Can he come in on Thursday?');
  await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }]);
  const found = await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: 'prov_bell', from_date: '2026-10-01', part_of_day: 'any' } }]);
  const slots = found.results[0]!.data.slots as { slot_id: string }[];
  c.caller(lang === 'es' ? 'La primera.' : 'The first one.');
  await c.delegate([{ tool: 'propose_booking', args: { slot_id: slots[0]!.slot_id, replaces_appointment_id: null } }]);
  c.readBack(lang === 'es' ? '¿La reservo?' : 'Shall I book it?');
  c.caller(lang === 'es' ? 'Sí.' : 'Yes.');
  await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
  const biscuit = c.state.verifiedPatient!.id;
  const [visit] = await w.backend.scheduler.upcoming(clinic.id, biscuit, FROM);
  c.caller(lang === 'es' ? '¿Puede pasarla a la última hora?' : 'Can you move it to the last time instead?');
  await c.delegate([{ tool: 'propose_booking', args: { slot_id: slots.at(-1)!.slot_id, replaces_appointment_id: visit!.id } }]);
  c.readBack(lang === 'es' ? '¿Hago el cambio?' : 'Shall I make the change?');
  return { c, biscuit, visit: visit! };
}

const staffMoves = (id: string) => w.t.owner.execute(sql`update appointments set starts_at = starts_at + interval '7 days', ends_at = ends_at + interval '7 days', updated_at = now() where id = ${id}`);
const staffReassigns = (id: string) => w.t.owner.execute(sql`update appointments set provider_id = 'prov_ruiz', updated_at = now() where id = ${id}`);
const staffCancels = (id: string) => w.t.owner.execute(sql`update appointments set status = 'cancelled', cancelled_at = now(), updated_at = now() where id = ${id}`);
const booked = async (patientId: string) => (await w.backend.scheduler.upcoming(clinic.id, patientId, FROM)).map((a) => a.start.toISOString());

describe('G8: a move or swap checks the visit has not changed since its read-back', () => {
  it('G8: the team moved the visit after the read-back: the move is refused with visit_changed and the visit stays where the team put it', async () => {
    const { c, biscuit, visit } = await moveReadBack('en');
    await staffMoves(visit.id);
    const teamTime = new Date(visit.start.getTime() + 7 * 86_400_000).toISOString();
    c.caller('Yes, please.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual(['visit_changed']);
    expect(await booked(biscuit)).toEqual([teamTime]);
    // a short re-ask, in the caller's words: nothing about the tool, a version or a check
    expect(said(out)).toContain('That visit was just changed at the clinic, so nothing was changed.');
    expect(said(out)).not.toMatch(/visit_changed|version|expected|tool|system|backend/i);
    expect(c.state.pending).toBeNull();
  });

  it('G8: in Spanish, the team cancelled it: refused the same way, and no new visit is booked', async () => {
    const { c, biscuit, visit } = await moveReadBack('es');
    await staffCancels(visit.id);
    c.caller('Sí, por favor.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual(['visit_changed']);
    expect(await booked(biscuit)).toEqual([]);
    expect(said(out)).toContain('Esa cita acaba de cambiar en la clínica, así que no se cambió nada.');
  });

  it('G8: a visit given to another pet that the team moved meanwhile: refused, and neither pet\'s visits change', async () => {
    const { c, biscuit, visit } = await moveReadBack('en');
    c.caller('No wait, give that visit to Mochi instead.');
    const proposed = await c.delegate([{ tool: 'move_visit_to_pet', args: { appointment_id: visit.id, pet_name: 'Mochi' } }]);
    expect(proposed.errors).toEqual([null]);
    c.readBack('Shall I?');
    await staffMoves(visit.id);
    c.caller('Yes.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual(['visit_changed']);
    expect(await booked(biscuit)).toEqual([new Date(visit.start.getTime() + 7 * 86_400_000).toISOString()]);
    // nobody has the visit's old time: Mochi was not booked into it
    const atOldTime = (await w.t.owner.execute(sql`select count(*)::int as n from appointments where clinic_id = ${clinic.id} and starts_at = ${visit.start.toISOString()} and status = 'booked'`)).rows[0] as { n: number };
    expect(atOldTime.n).toBe(0);
    expect(said(out)).toContain('That visit was just changed at the clinic');
  });

  it('G8: a move with no change by the team still goes through', async () => {
    const { c, biscuit, visit } = await moveReadBack('en');
    c.caller('Yes, please.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual([null]);
    expect(await booked(biscuit)).not.toContain(visit.start.toISOString());
  });

  it('G8: the team gave the visit to another vet at the same time after the read-back: the move is refused, and the visit stays with that vet', async () => {
    const { c, biscuit, visit } = await moveReadBack('en');
    await staffReassigns(visit.id);
    c.caller('Yes, please.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual(['visit_changed']);
    expect(await booked(biscuit)).toEqual([visit.start.toISOString()]);
    expect((await w.backend.scheduler.upcoming(clinic.id, biscuit, FROM))[0]!.providerId).toBe('prov_ruiz');
    expect(said(out)).toContain('That visit was just changed at the clinic, so nothing was changed.');
  });

  it('G8: in Spanish, a visit given to another pet that the team gave to another vet meanwhile: refused, and nobody gets the old vet', async () => {
    const { c, biscuit, visit } = await moveReadBack('es');
    c.caller('No, mejor dele esa cita a Mochi.');
    const proposed = await c.delegate([{ tool: 'move_visit_to_pet', args: { appointment_id: visit.id, pet_name: 'Mochi' } }]);
    expect(proposed.errors).toEqual([null]);
    c.readBack('¿Lo hago?');
    await staffReassigns(visit.id);
    c.caller('Sí.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors).toEqual(['visit_changed']);
    expect(await booked(biscuit)).toEqual([visit.start.toISOString()]);
    const withBell = (await w.t.owner.execute(sql`select count(*)::int as n from appointments where clinic_id = ${clinic.id} and starts_at = ${visit.start.toISOString()} and provider_id = 'prov_bell' and status = 'booked'`)).rows[0] as { n: number };
    expect(withBell.n).toBe(0);
    expect(said(out)).toContain('Esa cita acaba de cambiar en la clínica, así que no se cambió nada.');
  });
});
