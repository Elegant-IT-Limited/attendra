import { DEMO_CLINIC, findSlots, zonedInstant } from '@attendra/core';
import { CallRepository, createPhiCipher, seedDemo } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuiltinScheduler } from '../src';

const cipher = createPhiCipher(TEST_DATA_KEY);
const tz = DEMO_CLINIC.timezone;
const sick = DEMO_CLINIC.visitTypes.find((v) => v.id === 'vt_sick')!;
let t: Awaited<ReturnType<typeof openTestDatabase>>;
let ids: Record<string, string>;
let callId: string;
let scheduler: BuiltinScheduler;

const slotAt = (time: string, minutes = 20) => {
  const start = zonedInstant('2026-09-29', time, tz);
  return { id: `prov_okafor@${start.toISOString()}`, providerId: 'prov_okafor', visitTypeId: 'vt_sick', start, end: new Date(start.getTime() + minutes * 60_000) };
};

beforeAll(async () => {
  t = await openTestDatabase();
  ({ patientIds: ids } = await seedDemo(t.db, cipher));
  callId = await new CallRepository(t.db, cipher).open(DEMO_CLINIC.id, 'live_sched', null);
  scheduler = new BuiltinScheduler(t.db);
});
afterAll(() => t.close());

describe('the built-in scheduler', () => {
  it('books a slot, and a retry with the same key returns the same appointment', async () => {
    const input = { patientId: ids.maria!, slot: slotAt('09:00'), callId, idempotencyKey: 'k-book-1' };
    const first = await scheduler.book(DEMO_CLINIC.id, input);
    const again = await scheduler.book(DEMO_CLINIC.id, input);
    if (first.status !== 'booked' || again.status !== 'already_done') throw new Error(`unexpected ${first.status} / ${again.status}`);
    expect(again.appointment.id).toBe(first.appointment.id);
  });

  it('refuses a patient who already has a visit then, with any provider, but not the visit being moved', async () => {
    const first = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.james!, slot: slotAt('14:00'), callId, idempotencyKey: 'k-busy-1' });
    if (first.status !== 'booked') throw new Error(first.status);
    const start = zonedInstant('2026-09-29', '14:10', tz);
    const withLindqvist = { id: `prov_lindqvist@${start.toISOString()}`, providerId: 'prov_lindqvist', visitTypeId: 'vt_sick', start, end: new Date(start.getTime() + 20 * 60_000) };
    expect(await scheduler.book(DEMO_CLINIC.id, { patientId: ids.james!, slot: withLindqvist, callId, idempotencyKey: 'k-busy-2' })).toEqual({ status: 'patient_busy' });
    // moving that same visit to an overlapping time is not a clash with itself
    const moved = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.james!, slot: withLindqvist, callId, idempotencyKey: 'k-busy-3', replacesAppointmentId: first.appointment.id });
    expect(moved.status).toBe('booked');
  });

  it('two cancels at the same time give one success and one not_found, and one audit row', async () => {
    const booked = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('11:00'), callId, idempotencyKey: 'k-race-book' });
    if (booked.status !== 'booked') throw new Error(booked.status);
    const id = booked.appointment.id;
    const results = await Promise.all(['k-race-a', 'k-race-b'].map((key) => scheduler.cancel(DEMO_CLINIC.id, { patientId: ids.maria!, appointmentId: id, callId, idempotencyKey: key })));
    expect(results.map((r) => r.status).sort()).toEqual(['cancelled', 'not_found']);
    const audits = (await t.owner.execute(sql`select count(*)::int as n from audit_logs where action = 'appointment.cancelled' and entity_id = ${id}`)).rows[0] as { n: number };
    expect(audits.n).toBe(1);
  });

  it('never double books: an overlapping slot for the same provider is refused by the database', async () => {
    const clash = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.james!, slot: slotAt('09:10'), callId, idempotencyKey: 'k-book-2' });
    expect(clash).toEqual({ status: 'slot_taken' });
  });

  it('booked time disappears from the slots offered next', async () => {
    const busy = await scheduler.busy(DEMO_CLINIC.id, ['prov_okafor'], zonedInstant('2026-09-29', '00:00', tz), zonedInstant('2026-09-30', '00:00', tz));
    const slots = findSlots(DEMO_CLINIC, busy, {
      visitType: sick, providers: DEMO_CLINIC.providers.filter((p) => p.id === 'prov_okafor'), from: '2026-09-29', days: 1,
      now: zonedInstant('2026-09-28', '20:00', tz), limit: 8,
    });
    expect(slots.map((s) => s.start.toISOString())).not.toContain(slotAt('09:00').start.toISOString());
  });

  it('a caller can only cancel their own appointment, and a repeated cancel is harmless', async () => {
    const [mine] = await scheduler.upcoming(DEMO_CLINIC.id, ids.maria!, zonedInstant('2026-09-28', '20:00', tz));
    expect(await scheduler.cancel(DEMO_CLINIC.id, { patientId: ids.james!, appointmentId: mine!.id, callId, idempotencyKey: 'k-cancel-x' })).toEqual({ status: 'not_found' });
    expect(await scheduler.cancel(DEMO_CLINIC.id, { patientId: ids.maria!, appointmentId: mine!.id, callId, idempotencyKey: 'k-cancel-1' })).toEqual({ status: 'cancelled' });
    expect(await scheduler.cancel(DEMO_CLINIC.id, { patientId: ids.maria!, appointmentId: mine!.id, callId, idempotencyKey: 'k-cancel-1' })).toEqual({ status: 'already_done' });
    expect(await scheduler.upcoming(DEMO_CLINIC.id, ids.maria!, zonedInstant('2026-09-28', '20:00', tz))).toEqual([]);
  });
});

describe('G8: a move checks the visit it replaces is as read back', () => {
  it('G8: refuses with visit_changed when the visit moved or was cancelled since, even if it changes after the first check; nothing is booked or cancelled', async () => {
    const first = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('15:00'), callId, idempotencyKey: 'k-g8-1' });
    if (first.status !== 'booked') throw new Error(first.status);
    const readBack = first.appointment.start;
    // the team moved it an hour later
    await t.owner.execute(sql`update appointments set starts_at = starts_at + interval '1 hour', ends_at = ends_at + interval '1 hour' where id = ${first.appointment.id}`);
    expect(await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('16:30'), callId, idempotencyKey: 'k-g8-2', replacesAppointmentId: first.appointment.id, expectedStartsAt: readBack })).toEqual({ status: 'visit_changed' });
    // changed between the first check and the transaction: the booking is undone with it
    const racing = new BuiltinScheduler(t.db);
    (racing as unknown as { stillAsReadBack: () => Promise<boolean> }).stillAsReadBack = async () => true;
    expect(await racing.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('16:30'), callId, idempotencyKey: 'k-g8-3', replacesAppointmentId: first.appointment.id, expectedStartsAt: readBack })).toEqual({ status: 'visit_changed' });
    const rows = (await t.owner.execute(sql`select status, idempotency_key from appointments where id = ${first.appointment.id} or idempotency_key in ('k-g8-2', 'k-g8-3')`)).rows;
    expect(rows).toEqual([{ status: 'booked', idempotency_key: 'k-g8-1' }]);
    // at the time it now has, the move goes through
    const moved = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('16:30'), callId, idempotencyKey: 'k-g8-4', replacesAppointmentId: first.appointment.id, expectedStartsAt: new Date(readBack.getTime() + 3_600_000) });
    expect(moved).toMatchObject({ status: 'booked', replaced: true });
  });

  it('G8: the team gave the visit to another vet at the same time after the read-back: the move is refused as changed (REVIEW-G8a)', async () => {
    const first = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('11:00'), callId, idempotencyKey: 'rv-g8-1' });
    if (first.status !== 'booked') throw new Error(first.status);
    const other = DEMO_CLINIC.providers.find((p) => p.id !== 'prov_okafor')!.id;
    await t.owner.execute(sql`update appointments set provider_id = ${other} where id = ${first.appointment.id}`);
    const r = await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('12:30'), callId, idempotencyKey: 'rv-g8-2', replacesAppointmentId: first.appointment.id, expectedStartsAt: first.appointment.start, expectedProviderId: first.appointment.providerId });
    expect(r.status).toBe('visit_changed');
    // changed between the first check and the transaction: undone the same way
    const racing = new BuiltinScheduler(t.db);
    (racing as unknown as { stillAsReadBack: () => Promise<boolean> }).stillAsReadBack = async () => true;
    expect(await racing.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('12:30'), callId, idempotencyKey: 'rv-g8-3', replacesAppointmentId: first.appointment.id, expectedStartsAt: first.appointment.start, expectedProviderId: first.appointment.providerId })).toEqual({ status: 'visit_changed' });
    // with the vet it has now, the move goes through
    expect(await scheduler.book(DEMO_CLINIC.id, { patientId: ids.maria!, slot: slotAt('12:30'), callId, idempotencyKey: 'rv-g8-4', replacesAppointmentId: first.appointment.id, expectedStartsAt: first.appointment.start, expectedProviderId: other })).toMatchObject({ status: 'booked', replaced: true });
  });
});
