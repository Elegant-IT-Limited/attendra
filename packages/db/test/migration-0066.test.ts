import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { vector } from '@electric-sql/pglite-pgvector';
import { DEMO_CLINIC, zonedInstant } from '@attendra/core';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Database, MIGRATIONS_DIR, migrate, saveClinic, schema } from '../src';

// Batch F, first step (FOUNDATION-2026-12-16 §3; FND-1115-5, FND-1108-10): the catalog as tables, visits pointing at
// real rows, owners by number, and no patient booked twice at once. Rehearsed here from a database at v65 with rows of
// every kind the migration has to carry. Made-up clinic, ids and hashes only.
const tz = DEMO_CLINIC.timezone;
const at = (time: string, date = '2026-10-06') => zonedInstant(date, time, tz).toISOString();
const BUFFERED = { ...DEMO_CLINIC, visitTypes: DEMO_CLINIC.visitTypes.map((v) => (v.id === 'vt_sick' ? { ...v, bufferMinutes: 10 } : v)) };
const PET_A = '00000000-0000-4000-8000-0000000066a1';
const PET_B = '00000000-0000-4000-8000-0000000066b2';
const PET_C = '00000000-0000-4000-8000-0000000066c3';
const prov = BUFFERED.providers[0]!.id;

const pet = (db: Database, id: string, phoneHash: string | null) =>
  db.execute(sql`insert into patients (id, clinic_id, first_name_enc, last_name_enc, dob_enc, lookup_hash, phone_enc, phone_hash) values (${id}, ${BUFFERED.id}, 'x', 'x', 'x', ${`h_${id}`}, 'x', ${phoneHash})`);
const visit = (db: Database, key: string, patient: string, from: string, to: string, provider = prov, type = 'vt_sick') =>
  db.execute(sql`insert into appointments (clinic_id, patient_id, provider_id, visit_type_id, starts_at, ends_at, idempotency_key, created_by_user_id)
    values (${BUFFERED.id}, ${patient}, ${provider}, ${type}, ${from}, ${to}, ${key}, 'u_desk')`);
const one = async <T>(db: Database, q: ReturnType<typeof sql>) => (await db.execute(q)).rows[0] as T;

async function atV65() {
  const dir = mkdtempSync(join(tmpdir(), 'attendra-0065-'));
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0066')) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  const client = new PGlite({ extensions: { btree_gist, vector } });
  await migrate(client, dir);
  return { client, db: drizzle(client, { schema }) as unknown as Database };
}

describe('migration 0066 (batch F, first step)', () => {
  it('FND-1216-14: carries every vet, visit type, owner and visit across, keeps a removed type\'s buffer, and refuses a patient booked twice from now on', async () => {
    const { client, db } = await atV65();
    await saveClinic(db, 'org_demo', BUFFERED);
    // two pets on one number, one on another
    await pet(db, PET_A, 'hash_one');
    await pet(db, PET_B, 'hash_one');
    await pet(db, PET_C, 'hash_c');
    // a visit with a vet the settings no longer have, and two visits of one pet already overlapping (left as they are)
    await visit(db, 'gone_vet', PET_C, at('08:00'), at('08:20'), 'prov_left_last_year');
    await visit(db, 'dup_1', PET_A, at('09:00'), at('09:20'));
    await visit(db, 'dup_2', PET_A, at('09:10'), at('09:30'), BUFFERED.providers[1]!.id);

    await expect(migrate(client)).resolves.toEqual(readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f >= '0066').sort());

    // the catalog, from the settings, and the vet only a visit still names kept as removed
    const vets = (await db.execute(sql`select id, removed_at from providers where clinic_id = ${BUFFERED.id} order by id`)).rows as { id: string; removed_at: string | null }[];
    expect(vets.filter((v) => !v.removed_at).map((v) => v.id).sort()).toEqual(BUFFERED.providers.map((p) => p.id).sort());
    expect(vets.find((v) => v.id === 'prov_left_last_year')?.removed_at).not.toBeNull();
    expect(await one(db, sql`select buffer_minutes from visit_types where clinic_id = ${BUFFERED.id} and id = 'vt_sick'`)).toEqual({ buffer_minutes: 10 });

    // owners by number: the two pets on one number share one; the pet on another number has its own
    const owners = (await db.execute(sql`select id, owner_id from patients order by id`)).rows as { id: string; owner_id: string | null }[];
    const ownerOf = (id: string) => owners.find((o) => o.id === id)!.owner_id;
    expect(ownerOf(PET_A)).not.toBeNull();
    expect(ownerOf(PET_A)).toBe(ownerOf(PET_B));
    expect(ownerOf(PET_C)).not.toBeNull();
    expect(ownerOf(PET_C)).not.toBe(ownerOf(PET_A));
    // a new pet on the same number joins the owner, on another number gets its own
    await pet(db, '00000000-0000-4000-8000-0000000066d4', 'hash_one');
    await pet(db, '00000000-0000-4000-8000-0000000066e5', 'hash_two');
    const after = (await db.execute(sql`select owner_id from patients where id in ('00000000-0000-4000-8000-0000000066d4', '00000000-0000-4000-8000-0000000066e5') order by id`)).rows as { owner_id: string }[];
    expect(after[0]!.owner_id).toBe(ownerOf(PET_A));
    expect(after[1]!.owner_id).not.toBe(ownerOf(PET_A));
    // the number changes: the pet moves to that number's owner
    await db.execute(sql`update patients set phone_hash = 'hash_two' where id = ${PET_B}`);
    expect(await one(db, sql`select owner_id from patients where id = ${PET_B}`)).toEqual({ owner_id: after[1]!.owner_id });

    // a visit type taken out of the settings keeps its buffer for the visits booked with it (FND-1115-5)
    const withoutSick: typeof BUFFERED = { ...BUFFERED, visitTypes: BUFFERED.visitTypes.filter((v) => v.id !== 'vt_sick') };
    await saveClinic(db, 'org_demo', withoutSick);
    await visit(db, 'after_removal', PET_C, at('11:00'), at('11:20'));
    expect(new Date((await one<{ blocks_until: string }>(db, sql`select blocks_until from appointments where idempotency_key = 'after_removal'`)).blocks_until).toISOString()).toBe(at('11:30'));
    // a visit with a vet or visit type the settings don't have is kept, and its row is made, marked removed
    await visit(db, 'made_up_vet', PET_C, at('13:00'), at('13:20'), 'prov_never');
    await visit(db, 'made_up_type', PET_C, at('14:00'), at('14:20'), prov, 'vt_never');
    expect(await one<{ n: number }>(db, sql`select count(*)::int as n from providers where id = 'prov_never' and removed_at is not null`)).toEqual({ n: 1 });
    expect(await one<{ n: number }>(db, sql`select count(*)::int as n from visit_types where id = 'vt_never' and removed_at is not null`)).toEqual({ n: 1 });
    // the foreign keys hold all the same
    await expect(db.execute(sql`delete from providers where id = 'prov_never'`)).rejects.toMatchObject({ cause: { code: '23503' } });

    // no patient booked twice at once, from now on (FND-1108-10), with another vet too; the pair from before stays
    await expect(visit(db, 'twice', PET_C, at('11:10'), at('11:30'), BUFFERED.providers[1]!.id)).rejects.toMatchObject({ cause: { code: '23P01' } });
    await visit(db, 'after', PET_C, at('11:20'), at('11:40'), BUFFERED.providers[1]!.id);
    expect(await one(db, sql`select count(*)::int as n from appointments where idempotency_key in ('dup_1', 'dup_2')`)).toEqual({ n: 2 });
    // moving one onto the other is refused; cancelling one of them is not
    await expect(db.execute(sql`update appointments set starts_at = ${at('11:15')}, ends_at = ${at('11:35')} where idempotency_key = 'after'`)).rejects.toMatchObject({ cause: { code: '23P01' } });
    await db.execute(sql`update appointments set status = 'cancelled' where idempotency_key = 'dup_2'`);
    await client.close();
  }, 120_000);
});
