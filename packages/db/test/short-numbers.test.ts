import { DEMO_CLINIC } from '@attendra/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CallRepository, createPhiCipher, saveClinic, withClinic } from '../src';
import { openTestDatabase, TEST_DATA_KEY } from '../src/testing';

// D3 (batch G, RPT-batch-11-11-1): calls, pets and visits had only their UUIDs, where requests have R-n. Migration 0065
// gives each a number of its clinic (C-n, P-n, V-n), taken in the insert's own transaction like a request's; rows from
// before it keep none (no backfill). The test database is migrated fresh from 0001. Made-up records only.
const cipher = createPhiCipher(TEST_DATA_KEY);
const A = { ...DEMO_CLINIC, id: 'clinic_d3_a', name: 'Birch Lane Animal Clinic', phoneNumbers: ['+13035550181'] };
const B = { ...DEMO_CLINIC, id: 'clinic_d3_b', name: 'Elm Row Vets', phoneNumbers: ['+13035550182'] };
let t: Awaited<ReturnType<typeof openTestDatabase>>;

const pet = (clinicId: string, id: string) => withClinic(t.db, clinicId, (tx) => tx.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash) values (${id}, ${clinicId}, 'x', 'x', 'x', ${`h-${id}`}, 'x', 'h') returning number`));
const visit = (clinicId: string, patientId: string, key: string, day = 1) => withClinic(t.db, clinicId, (tx) => tx.execute(sql`insert into appointments (clinic_id, patient_id, provider_id, visit_type_id, starts_at, ends_at, idempotency_key, created_by_user_id)
  values (${clinicId}, ${patientId}, 'prov_okafor', 'vt_sick', now() + make_interval(days => ${day}), now() + make_interval(days => ${day}, mins => 20), ${key}, 'u_desk') returning number`));
const numberOf = (r: { rows: unknown[] }) => (r.rows[0] as { number: number | null }).number;

beforeAll(async () => {
  t = await openTestDatabase();
  await saveClinic(t.db, 'org_d3a', A);
  await saveClinic(t.db, 'org_d3b', B);
});
afterAll(() => t.close());

describe('D3: readable numbers for calls, pets and visits', () => {
  it('D3: each new call, pet and visit gets the next number of its own clinic, one after another', async () => {
    const calls = new CallRepository(t.db, cipher);
    const c1 = await calls.open(A.id, 'd3_call_1', '+13035550171');
    const c2 = await calls.open(A.id, 'd3_call_2', '+13035550172');
    const other = await calls.open(B.id, 'd3_call_3', '+13035550173');
    const callNumber = async (clinicId: string, id: string) => numberOf(await withClinic(t.db, clinicId, (tx) => tx.execute(sql`select number from calls where id = ${id}`)));
    expect([await callNumber(A.id, c1), await callNumber(A.id, c2), await callNumber(B.id, other)]).toEqual([1, 2, 1]);

    expect(numberOf(await pet(A.id, '00000000-0000-4000-8000-0000000000d1'))).toBe(1);
    expect(numberOf(await pet(A.id, '00000000-0000-4000-8000-0000000000d2'))).toBe(2);
    expect(numberOf(await visit(A.id, '00000000-0000-4000-8000-0000000000d1', 'd3-v1'))).toBe(1);
    expect(numberOf(await visit(A.id, '00000000-0000-4000-8000-0000000000d2', 'd3-v2', 2))).toBe(2);
    // the request counter is its own
    const counters = (await withClinic(t.db, A.id, (tx) => tx.execute(sql`select next_call, next_patient, next_visit from clinic_counters where clinic_id = ${A.id}`))).rows[0];
    expect(counters).toEqual({ next_call: 3, next_patient: 3, next_visit: 3 });
  });

  it('D3: a number is never reused: a pet merged away leaves a gap, and a row from before keeps none', async () => {
    expect(numberOf(await pet(A.id, '00000000-0000-4000-8000-0000000000d6'))).toBe(3);
    await withClinic(t.db, A.id, (tx) => tx.execute(sql`delete from patients where id = '00000000-0000-4000-8000-0000000000d6'`));
    expect(numberOf(await pet(A.id, '00000000-0000-4000-8000-0000000000d3'))).toBe(4);
    // written with the number already set (an import that carries one, a restore): kept as it is
    const kept = await withClinic(t.db, A.id, (tx) => tx.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash, number) values ('00000000-0000-4000-8000-0000000000d4', ${A.id}, 'x', 'x', 'x', 'h-d4', 'x', 'h', 40) returning number`));
    expect(numberOf(kept)).toBe(40);
    // outside a clinic's scope (the owner's connection, as a migration runs) nothing is counted, and nothing fails
    const owner = await t.owner.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash) values ('00000000-0000-4000-8000-0000000000d5', ${A.id}, 'x', 'x', 'x', 'h-d5', 'x', 'h') returning number`);
    expect(numberOf(owner)).toBeNull();
  });
});
