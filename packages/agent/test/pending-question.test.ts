import { RIVERBEND_CLINIC } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { textingOn, world } from './support';

// G5 (foundation 2026-11-29, 1.1): one record of the question the caller was last asked, set by the tool result that asked
// it. The rules read it, never the transcript or the assistant's own sentence. Made-up names and numbers only.
let w: Awaited<ReturnType<typeof world>>;
// a fresh clinic each test: one test's booking would otherwise be the next one's "already has a visit"
beforeEach(async () => { w = await world(seedRiverbend); }, 60_000);
afterEach(() => w.t.close());
const clinic = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const });
const thursday = { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-01', part_of_day: 'any' } } as const;
const firstOffered = (c: { state: { offered: Map<string, unknown> } }) => [...c.state.offered.keys()][0]!;

describe('G5: the pending-question state', () => {
  it('G5: each question a tool result asks is recorded: the pets to pick from, the times offered, the read-back with its action', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, this is Linh Nguyen, I need a visit.');
    const pick = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: null } }]);
    expect(pick.errors).toEqual([null]);
    expect(c.state.memory.asked).toMatchObject({ kind: 'which_pet', options: ['Biscuit', 'Mochi'], pendingAction: null, tool: 'verify_caller' });
    c.caller('Biscuit.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    expect(c.state.memory.asked?.kind).toBe('slot_offer');
    expect(c.state.memory.asked!.options.length).toBeGreaterThan(0);
    for (const id of c.state.memory.asked!.options) expect(c.state.offered.has(id)).toBe(true);
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    expect(c.state.memory.asked).toMatchObject({ kind: 'readback', pendingAction: { tool: 'commit_pending', kind: 'book', seq: c.state.pending!.seq } });
    c.readBack('Shall I book it?');
    c.caller('Yes.');
    const done = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(done.errors).toEqual([null]);
    // a settled question is gone: nothing waits for an answer
    expect(c.state.memory.asked).toBeNull();
  });

  it('G5: a newer proposal replaces the stale one in the state, silently: its own action is the one waiting', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hola, soy Linh Nguyen. ¿Biscuit puede venir el jueves para una consulta por enfermedad?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    c.caller('La primera.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    const first = c.state.pending!.seq;
    c.readBack('¿Lo reservo?');
    c.caller('Mejor la segunda.');
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: [...c.state.offered.keys()][1]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual([null]);
    expect(c.state.memory.asked).toMatchObject({ kind: 'readback', pendingAction: { kind: 'book' } });
    expect(c.state.memory.asked!.pendingAction!.seq).toBeGreaterThan(first);
    expect(JSON.stringify(out.results[0]!.data)).not.toMatch(/anterior|no se usar|tentative|won'?t be used/i);
  });

  it('G5: a yes given after a newer question was asked (other times offered) is not a yes to the read-back: nothing is booked', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    c.readBack('Shall I book it?');
    c.caller('What time do you close on Thursday?');
    // the first question after the read-back carries the plain "do you still want…" (R4), once
    await c.delegate([{ tool: 'get_clinic_info', args: { question: 'closing time Thursday' } }]);
    expect(c.state.memory.asked?.kind).toBe('readback');
    c.caller('And is there anything on Friday?');
    await c.delegate([{ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: '2026-10-02', part_of_day: 'any' } }]);
    expect(c.state.memory.asked?.kind).toBe('slot_offer');
    c.caller('Yes.');
    const out = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(out.errors[0]).toBe('ask_readback_again');
    expect(c.state.outcome).not.toBe('booked');
    // the read-back is asked again, and it is the question waiting now
    expect(c.state.memory.asked?.kind).toBe('readback');
  });
});

describe('REV-3: switching pets with a change waiting settles it, never drops it silently', () => {
  it('REV-3: a booking read back for one pet, then the other pet named: the caller is asked about the first, and a yes books it for that pet', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen. Can Biscuit come in Thursday for a sick visit?');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    const biscuit = c.state.verifiedPatient!.id;
    c.caller('The first one.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    const readback = c.state.pending!.readback;
    c.readBack('Shall I book it?');
    c.caller('Oh, and Mochi needs a check-up too.');
    const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Mochi' } }]);
    expect(out.errors).toEqual([null]);
    expect(c.state.verifiedPatient?.firstName).toBe('Mochi');
    // not silent: the change waiting for Biscuit is asked about, in the result's words, and it still waits
    expect(JSON.stringify(out.results[0]!.data)).toContain(readback);
    expect(c.state.pending).not.toBeNull();
    expect(c.state.memory.asked).toMatchObject({ kind: 'readback', pendingAction: { kind: 'book', patientId: biscuit } });
    c.caller('Yes, book that one.');
    const done = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(done.errors).toEqual([null]);
    const booked = await w.backend.scheduler.upcoming(clinic.id, biscuit, new Date('2026-09-28T00:00:00Z'));
    expect(booked.length).toBeGreaterThan(0);
    // the call goes on with Mochi
    expect(c.state.verifiedPatient?.firstName).toBe('Mochi');
  });

  it('REV-3: in Spanish, a cancellation read back for one pet survives switching to the other, and a no drops it with nothing cancelled', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hola, soy Linh Nguyen. Para Biscuit, el jueves, una consulta por enfermedad.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    const biscuit = c.state.verifiedPatient!.id;
    c.caller('La primera.');
    await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    c.readBack('¿Lo reservo?');
    c.caller('Sí.');
    await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    const [visit] = await w.backend.scheduler.upcoming(clinic.id, biscuit, new Date('2026-09-28T00:00:00Z'));
    c.caller('Mejor cancélela.');
    await c.delegate([{ tool: 'list_appointments', args: {} }, { tool: 'propose_cancellation', args: { appointment_id: visit!.id } }]);
    const readback = c.state.pending!.readback;
    c.readBack('¿La cancelo?');
    c.caller('Espere, ¿y Mochi?');
    const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Mochi' } }]);
    expect(JSON.stringify(out.results[0]!.data)).toContain(readback);
    expect(c.state.memory.asked).toMatchObject({ kind: 'readback', pendingAction: { kind: 'cancel', patientId: biscuit } });
    c.caller('No, déjela.');
    const no = await c.delegate([{ tool: 'commit_pending', args: { caller_answer: 'yes' } }]);
    expect(no.errors[0]).toBe('no_clear_yes');
    const still = await w.backend.scheduler.upcoming(clinic.id, biscuit, new Date('2026-09-28T00:00:00Z'));
    expect(still.map((a) => a.id)).toContain(visit!.id);
  });
});

describe('G5: a bare yes to several offered times picks none of them (replays 1213/1214)', () => {
  it('G5: "Yes." to three times offered is asked which time, and nothing is read back', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hi, Linh Nguyen, on the number I am calling from. Biscuit needs a sick visit. Can he come in on Friday? No wait, Thursday.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    expect((c.state.memory.asked?.options ?? []).length).toBeGreaterThan(1);
    c.assistant('On Thursday, October 1, I have 8:00, 8:20 or 8:40 AM with Dr. Elena Ruiz. Which time would you like?');
    c.caller('Yes.');
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual(['which_time']);
    expect(c.state.pending).toBeNull();
    expect(c.state.memory.asked?.kind).toBe('slot_offer');
  });

  it('G5: "Sí." to three times offered is asked which time, in Spanish, and a time named then is read back', async () => {
    const c = await w.call('+17205550172', { clinic });
    c.caller('Hola, Linh Nguyen, desde el número de la ficha. Biscuit necesita una consulta por enfermedad. ¿Puede venir el viernes? No, espere, el jueves.');
    await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, thursday]);
    c.assistant('El jueves 1 de octubre tengo 8:00, 8:20 u 8:40 de la mañana con la Dra. Elena Ruiz. ¿Qué hora prefiere?');
    c.caller('Sí.');
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual(['which_time']);
    c.assistant(String(out.results[0]!.data.say).replace(/^Say, in these words: "|"$/g, ''));
    expect(String(out.results[0]!.data.say)).toMatch(/¿/);
    const first = c.state.offered.get(firstOffered(c))!;
    const hhmm = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: clinic.timezone }).format(first.start).replace(/\s?[AP]M$/, '');
    c.caller(`La de las ${hhmm}.`);
    const again = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: firstOffered(c), replaces_appointment_id: null }) }]);
    expect(again.errors).toEqual([null]);
    expect(c.state.pending).not.toBeNull();
  });
});
