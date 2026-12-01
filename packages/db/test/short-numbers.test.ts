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

const C = { ...DEMO_CLINIC, id: 'clinic_d3_c', name: 'Aspen Hollow Vets', phoneNumbers: ['+13035550183'] };

beforeAll(async () => {
  t = await openTestDatabase();
  await saveClinic(t.db, 'org_d3a', A);
  await saveClinic(t.db, 'org_d3b', B);
  await saveClinic(t.db, 'org_d3c', C);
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
    // each kind counts on its own row, apart from the request counter: an import of pets never holds up a call
    const counters = (await withClinic(t.db, A.id, (tx) => tx.execute(sql`select kind, next from clinic_number_counters where clinic_id = ${A.id} order by kind`))).rows;
    expect(counters).toEqual([{ kind: 'call', next: 3 }, { kind: 'patient', next: 3 }, { kind: 'visit', next: 3 }]);
    expect((await t.owner.execute(sql`select count(*)::int as n from clinic_counters where clinic_id = ${A.id}`)).rows[0]).toEqual({ n: 0 });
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

  it('D3: a row written with a number moves the counter past it, so a later pet is never refused (REVIEW-D3a)', async () => {
    await withClinic(t.db, C.id, (tx) => tx.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash, number) values ('00000000-0000-4000-8000-0000000000e2', ${C.id}, 'x', 'x', 'x', 'h-e2', 'x', 'h', 2)`));
    expect(numberOf(await pet(C.id, '00000000-0000-4000-8000-0000000000e1'))).toBe(3);
    expect(numberOf(await pet(C.id, '00000000-0000-4000-8000-0000000000e3'))).toBe(4);
  });

  it('D3: a number already taken where the counter could not see it is skipped, never a unique violation', async () => {
    // written on the owner's connection (outside the clinic's scope: the counter is not moved), with the next number
    await t.owner.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash, number) values ('00000000-0000-4000-8000-0000000000e4', ${C.id}, 'x', 'x', 'x', 'h-e4', 'x', 'h', 5)`);
    await t.owner.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash, number) values ('00000000-0000-4000-8000-0000000000e5', ${C.id}, 'x', 'x', 'x', 'h-e5', 'x', 'h', 6)`);
    expect(numberOf(await pet(C.id, '00000000-0000-4000-8000-0000000000e6'))).toBe(7);
    expect(numberOf(await pet(C.id, '00000000-0000-4000-8000-0000000000e7'))).toBe(8);
  });

  it('D3: the counter is waited for 150 ms at most; a counter it cannot get saves the row without a number, and the caller\'s lock_timeout comes back', async () => {
    // a stand-in for a counter row another transaction holds (a long pet import): taking it fails as a lock timeout
    // would, and what lock_timeout was at that moment is kept to look at
    await t.owner.execute(sql.raw('create table d3_seen (lock_timeout text)'));
    await t.owner.execute(sql.raw('grant insert on d3_seen to public'));
    await t.owner.execute(sql.raw(`create function d3_held() returns trigger language plpgsql as $f$
      begin
        insert into d3_seen values (current_setting('lock_timeout'));
        if new.clinic_id = 'clinic_d3_c' and new.kind = 'patient' then
          raise exception 'canceling statement due to lock timeout' using errcode = '55P03';
        end if;
        return new;
      end $f$`));
    await t.owner.execute(sql.raw('create trigger d3_held before insert or update on clinic_number_counters for each row execute function d3_held()'));
    try {
      const saved = await withClinic(t.db, C.id, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '7s'`);
        const r = await tx.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash) values ('00000000-0000-4000-8000-0000000000e8', ${C.id}, 'x', 'x', 'x', 'h-e8', 'x', 'h') returning id, number`);
        const after = (await tx.execute(sql`select current_setting('lock_timeout') as v`)).rows[0] as { v: string };
        return { row: r.rows[0] as { id: string; number: number | null }, after: after.v };
      });
      expect(saved.row).toEqual({ id: '00000000-0000-4000-8000-0000000000e8', number: null });
      expect(saved.after).toBe('7s');
      // another kind in the same clinic is not held up
      const c1 = await new CallRepository(t.db, cipher).open(C.id, 'd3_call_c1', '+13035550174');
      expect(numberOf(await withClinic(t.db, C.id, (tx) => tx.execute(sql`select number from calls where id = ${c1}`)))).toBe(1);
      // what lock_timeout was while the counter was taken (the held pet's try rolled back with its own row)
      expect((await t.owner.execute(sql`select distinct lock_timeout from d3_seen`)).rows).toEqual([{ lock_timeout: '150ms' }]);
    } finally {
      for (const q of ['drop trigger d3_held on clinic_number_counters', 'drop function d3_held()', 'drop table d3_seen']) await t.owner.execute(sql.raw(q));
    }
  });
});
