import { RIVERBEND_CLINIC, localDateOf } from '@attendra/core';
import { seedRiverbend } from '@attendra/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { textingOn, world } from './support';

// Batch I (foundation 2026-12-16 1.1, QA-1202-1): a booking uses a time from the latest offer only, and the time the
// caller's words pick from it is worked out in code. A test call offered one Friday, the caller said "the first time you
// said works", and the model handed the first time of an earlier search, a week before, which was read back and booked.
// Made-up names and numbers only.
let w: Awaited<ReturnType<typeof world>>;
beforeEach(async () => { w = await world(seedRiverbend); }, 60_000);
afterEach(() => w.t.close());
const clinic = textingOn({ ...RIVERBEND_CLINIC, afterHours: 'book' as const });
const search = (from_date: string) => ({ tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date, part_of_day: 'any' } }) as const;
type C = Awaited<ReturnType<typeof w.call>>;
const latest = (c: C) => c.state.offerIds;
const stale = (c: C) => [...c.state.offered.keys()].filter((id) => !c.state.offerIds.includes(id));
const booking = (c: C) => { const p = c.state.pending; if (p?.kind !== 'book') throw new Error('no booking read back'); return p; };
const day = (c: C) => localDateOf(booking(c).slot.start, clinic.timezone);

async function twoOffers(c: C, caller: string) {
  c.caller(caller);
  await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Linh Nguyen', pet_name: 'Biscuit' } }, search('2026-10-01')]);
  c.assistant('On Thursday, October 1, I have a few times. Would one of those work?');
  c.caller('Something later in the week?');
  const out = await c.delegate([search('2026-10-02')]);
  expect(out.errors).toEqual([null]);
  expect(stale(c).length).toBeGreaterThan(0);
  expect(latest(c).every((id) => localDateOf(c.state.offered.get(id)!.start, clinic.timezone) >= '2026-10-02')).toBe(true);
}

describe('batch I: the offer is the truth', () => {
  it('QA-1202-1: "the first time you said" after a second search books the first time of the latest offer, not of the earlier one', async () => {
    const c = await w.call('+17205550172', { clinic });
    await twoOffers(c, 'Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit, Thursday if you can.');
    c.assistant('On Friday, October 2, I have a few times. Which would you like?');
    c.caller('The first time you said works.');
    // the model hands the first time of the earlier offer, as the test call's did
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: stale(c)[0]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual([null]);
    expect(booking(c).slot.id).toBe(latest(c)[0]);
    expect(day(c)).not.toBe('2026-10-01');
    expect(c.state.pending!.readback).toMatch(/October 2/);
    expect(c.state.pending!.readback).not.toMatch(/October 1\b/);
  });

  it('PAID-1217-2: a search again for the first day, after a pick from the latest offer, keeps the offer and books from it', async () => {
    const c = await w.call('+17205550172', { clinic });
    await twoOffers(c, 'Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit, Thursday if you can.');
    c.assistant('On Friday, October 2, I have a few times. Which would you like?');
    c.caller('The first time you said works.');
    const before = [...latest(c)];
    // the paid run's model searched Thursday again, then proposed its first time
    const out = await c.delegate([search('2026-10-01'), { tool: 'find_slots', args: { visit_type_id: 'vt_sick', provider_id: null, from_date: null, part_of_day: 'any' } }, { tool: 'propose_booking', args: () => ({ slot_id: stale(c)[0]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual([null, null, null]);
    expect(latest(c)).toEqual(before);
    expect(day(c)).toBe('2026-10-02');
    // other times asked for are a new search, as before
    c.caller('Is there another time at 8:00?');
    await c.delegate([search('2026-10-05')]);
    expect(latest(c)).not.toEqual(before);
    // a day the caller names is a new search, as before
    c.assistant('I have Friday, October 2, at 8:00 AM. Shall I book it?');
    c.caller('Actually, the first one on Thursday.');
    await c.delegate([search('2026-10-01')]);
    expect(latest(c).every((id) => localDateOf(c.state.offered.get(id)!.start, clinic.timezone) === '2026-10-01')).toBe(true);
  });

  it('QA-1202-1 (ES): "la segunda" picks the second time of the latest offer, whatever id the model hands', async () => {
    const c = await w.call('+17205550172', { clinic });
    await twoOffers(c, 'Hola, Linh Nguyen, desde el número de la ficha. Biscuit necesita una consulta por enfermedad.');
    c.assistant('El viernes 2 de octubre tengo varias horas. ¿Cuál prefiere?');
    c.caller('La segunda, por favor.');
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: latest(c)[0]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual([null]);
    expect(booking(c).slot.id).toBe(latest(c)[1]);
  });

  it('batch I: a stale id with no pick in the words is refused, the latest offer said again, nothing staged', async () => {
    const c = await w.call('+17205550172', { clinic });
    await twoOffers(c, 'Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit.');
    c.assistant('On Friday, October 2, I have a few times. Which would you like?');
    c.caller('That one is good.');
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: stale(c)[0]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual(['slot_not_in_offer']);
    expect(c.state.pending).toBeNull();
    expect(String(out.results[0]!.data.say)).toMatch(/October 2/);
    expect(c.state.memory.asked).toMatchObject({ kind: 'slot_offer', options: latest(c) });
  });

  it('batch I: an id never offered is refused with words, in English and in Spanish', async () => {
    for (const [lang, opener] of [['en', 'Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit.'], ['es', 'Hola, Linh Nguyen, desde el número de la ficha. Biscuit necesita una consulta por enfermedad.']] as const) {
      const c = await w.call('+17205550172', { clinic });
      await twoOffers(c, opener);
      c.caller(lang === 'es' ? 'Esa.' : 'That one.');
      const out = await c.delegate([{ tool: 'propose_booking', args: { slot_id: 'slot_made_up_0001', replaces_appointment_id: null } }]);
      expect(out.errors).toEqual(['slot_not_offered']);
      expect(String(out.results[0]!.data.say ?? '')).not.toBe('');
      expect(c.state.pending).toBeNull();
    }
  });

  it('batch I: a clock time the caller names picks that time of the offer', async () => {
    const c = await w.call('+17205550172', { clinic });
    await twoOffers(c, 'Hi, Linh Nguyen, from the number on file. Biscuit needs a sick visit.');
    const second = c.state.offered.get(latest(c)[1]!)!;
    const hhmm = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: clinic.timezone }).format(second.start);
    c.assistant('On Friday, October 2, I have a few times. Which would you like?');
    c.caller(`${hhmm} please.`);
    const out = await c.delegate([{ tool: 'propose_booking', args: () => ({ slot_id: latest(c)[0]!, replaces_appointment_id: null }) }]);
    expect(out.errors).toEqual([null]);
    expect(booking(c).slot.id).toBe(second.id);
  });

  it('QA-1202-3: "next week, any vet" for a rabbit only Dr. Sato sees: no unasked "doesn\'t work on Mondays", in English and Spanish', async () => {
    for (const opener of ['Hi, Daniel Brooks, on the number I\'m calling from. Pepper needs a sick visit next week, with any vet.', 'Hola, Daniel Brooks, desde el número de la ficha. Pepper necesita una consulta por enfermedad la semana que viene, con cualquier veterinario.']) {
      const c = await w.call('+17205550173', { clinic });
      c.caller(opener);
      const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Daniel Brooks', pet_name: 'Pepper' } }, search('2026-10-05')]);
      expect(out.errors).toEqual([null, null]);
      const said = JSON.stringify(out.results[1]!.data);
      expect(said).not.toMatch(/not_working_that_day|doesn'?t work|no trabaja/i);
      expect(out.results[1]!.data.why_not_as_asked).toBeUndefined();
    }
  });

  it('QA-1202-3: a Monday the caller named still hears why it gives nothing', async () => {
    const c = await w.call('+17205550173', { clinic });
    c.caller('Hi, Daniel Brooks, on the number I\'m calling from. Can Pepper come in for a sick visit on Monday?');
    const out = await c.delegate([{ tool: 'verify_caller', args: { owner_name: 'Daniel Brooks', pet_name: 'Pepper' } }, search('2026-10-05')]);
    expect(JSON.stringify(out.results[1]!.data)).toMatch(/not_working_that_day|Monday/);
  });
});
