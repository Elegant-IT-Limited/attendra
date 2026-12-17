// SPDX-License-Identifier: AGPL-3.0-only
// Batch F, before migration 0066 (and after, to compare): what it will carry, in counts only. Read-only; safe on
// production. Run it on the box before the deploy, and on the rehearsal copy after it.
//   clinics, vets and visit types in the settings; visits naming a vet or visit type the settings no longer have (kept
//   as removed rows); pets and the numbers they share (owners to be made); visits of one patient already overlapping
//   (left as they are: only new overlaps are refused).
import { sql } from 'drizzle-orm';
import { connect } from '../src/client';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const db = connect(process.env.DATABASE_URL);
const n = async (q: ReturnType<typeof sql>) => Number(((await db.execute(q)).rows[0] as { n: number | string }).n);
const report = {
  clinics: await n(sql`select count(*) as n from clinics`),
  vets_in_settings: await n(sql`select coalesce(sum(jsonb_array_length(case when jsonb_typeof(config->'providers') = 'array' then config->'providers' else '[]'::jsonb end)), 0) as n from clinics`),
  visit_types_in_settings: await n(sql`select coalesce(sum(jsonb_array_length(case when jsonb_typeof(config->'visitTypes') = 'array' then config->'visitTypes' else '[]'::jsonb end)), 0) as n from clinics`),
  visits_naming_a_vet_not_in_settings: await n(sql`select count(*) as n from appointments a join clinics c on c.id = a.clinic_id
    where not exists (select 1 from jsonb_array_elements(case when jsonb_typeof(c.config->'providers') = 'array' then c.config->'providers' else '[]'::jsonb end) x where x->>'id' = a.provider_id)`),
  visits_naming_a_visit_type_not_in_settings: await n(sql`select count(*) as n from appointments a join clinics c on c.id = a.clinic_id
    where not exists (select 1 from jsonb_array_elements(case when jsonb_typeof(c.config->'visitTypes') = 'array' then c.config->'visitTypes' else '[]'::jsonb end) x where x->>'id' = a.visit_type_id)`),
  pets_with_a_number: await n(sql`select count(*) as n from patients where phone_hash is not null and deleted_at is null`),
  numbers_owners_to_make: await n(sql`select count(distinct (clinic_id, phone_hash)) as n from patients where phone_hash is not null and deleted_at is null`),
  patient_pairs_already_overlapping: await n(sql`select count(*) as n from appointments a join appointments b on a.clinic_id = b.clinic_id and a.patient_id = b.patient_id and a.id < b.id
    where a.status = 'booked' and b.status = 'booked' and tstzrange(a.starts_at, a.ends_at) && tstzrange(b.starts_at, b.ends_at)`),
};
console.log(JSON.stringify(report, null, 2));
process.exit(0);
