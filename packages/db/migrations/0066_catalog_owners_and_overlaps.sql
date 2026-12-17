-- Attendra schema v66: batch F, first step of the data model before a PIMS or clinic #3 (foundation 2026-12-16 §3).
--
-- 1. providers and visit_types are tables. The clinic's settings document (clinics.config) stays where the dashboard
--    and the cloud setup edit them; every write of it brings these tables in line, in the same transaction, so the two
--    never differ. A vet or visit type taken out of the settings keeps its row, marked removed_at: the visits booked
--    with it still point at something real. Each row has external_ref for a practice-management system's own id.
-- 2. Every visit points at a real vet and visit type of its clinic (foreign keys), and has external_ref.
-- 3. The cleaning time after a visit (blocks_until) reads the visit type's buffer from visit_types, not the JSON: a
--    visit type no longer in the settings keeps its buffer (FND-1115-5).
-- 4. owners and owner_phones: the people behind pets, one per clinic and phone number (the number's keyed hash, unique
--    per clinic). Each pet points at its owner (patients.owner_id). Rows are linked by the database on every write of a
--    pet's number, as for the pets already there; names stay on the pets until the application moves them (encrypted
--    values are bound to their column and cannot be copied in SQL).
-- 5. A patient is never booked twice at once (FND-1108-10): a new or moved booked visit that overlaps another booked
--    visit of the same patient is refused, with the exclusion error the app already turns into "busy". Visits already
--    overlapping are left as they are (a constraint over them could not be made), and are counted in the dry run.
--
-- Additive only, and every write the services make goes on as before. The catalog and owner writes run as the owner in
-- trigger functions that do only that, inside the row's own clinic scope, so a settings save outside a clinic's scope
-- (provisioning) never trips row security. No role may call them: they run only as triggers. The four tables are
-- behind forced row-level security like every clinic table; the app reads them as the clinic.

-- 1. The catalog
create table if not exists providers (
  clinic_id    text not null references clinics(id) on delete cascade,
  id           text not null,
  name         text not null,
  kind         text not null default 'person' check (kind in ('person', 'room')),
  removed_at   timestamptz,
  external_ref text,
  primary key (clinic_id, id)
);
create table if not exists visit_types (
  clinic_id      text not null references clinics(id) on delete cascade,
  id             text not null,
  name           text not null,
  minutes        integer,
  buffer_minutes integer not null default 0 check (buffer_minutes between 0 and 120),
  removed_at     timestamptz,
  external_ref   text,
  primary key (clinic_id, id)
);
-- read by the app as the clinic; written by the triggers below (owner's rights, in the row's clinic scope)
grant select on providers, visit_types to attendra_app;
alter table providers enable row level security;
alter table visit_types enable row level security;
drop policy if exists providers_clinic on providers;
create policy providers_clinic on providers using (clinic_id = current_setting('app.clinic_id', true)) with check (clinic_id = current_setting('app.clinic_id', true));
drop policy if exists visit_types_clinic on visit_types;
create policy visit_types_clinic on visit_types using (clinic_id = current_setting('app.clinic_id', true)) with check (clinic_id = current_setting('app.clinic_id', true));

create or replace function attendra_sync_catalog(clinic text) returns void
  language plpgsql security definer set search_path = pg_catalog, public as $$
declare cfg jsonb; prev text := current_setting('app.clinic_id', true);
begin
  select c.config into cfg from public.clinics c where c.id = clinic;
  if cfg is null then return; end if;
  perform set_config('app.clinic_id', clinic, true);
  insert into public.providers as p (clinic_id, id, name, kind, removed_at)
    select clinic, x->>'id', coalesce(nullif(x->>'name', ''), x->>'id'), case when x->>'kind' = 'room' then 'room' else 'person' end, null
    from jsonb_array_elements(case when jsonb_typeof(cfg->'providers') = 'array' then cfg->'providers' else '[]'::jsonb end) x
    where coalesce(x->>'id', '') <> ''
  on conflict (clinic_id, id) do update set name = excluded.name, kind = excluded.kind, removed_at = null;
  update public.providers p set removed_at = coalesce(p.removed_at, now())
    where p.clinic_id = clinic and p.removed_at is null and not exists (
      select 1 from jsonb_array_elements(case when jsonb_typeof(cfg->'providers') = 'array' then cfg->'providers' else '[]'::jsonb end) x where x->>'id' = p.id);
  insert into public.visit_types as v (clinic_id, id, name, minutes, buffer_minutes, removed_at)
    select clinic, x->>'id', coalesce(nullif(x->>'name', ''), x->>'id'),
      case when jsonb_typeof(x->'minutes') = 'number' then (x->>'minutes')::numeric::integer end,
      case when jsonb_typeof(x->'bufferMinutes') = 'number' then greatest(0, least(120, round((x->>'bufferMinutes')::numeric)::integer)) else 0 end, null
    from jsonb_array_elements(case when jsonb_typeof(cfg->'visitTypes') = 'array' then cfg->'visitTypes' else '[]'::jsonb end) x
    where coalesce(x->>'id', '') <> ''
  on conflict (clinic_id, id) do update set name = excluded.name, minutes = excluded.minutes, buffer_minutes = excluded.buffer_minutes, removed_at = null;
  -- a visit type taken out keeps its buffer, so the visits booked with it keep their cleaning time
  update public.visit_types v set removed_at = coalesce(v.removed_at, now())
    where v.clinic_id = clinic and v.removed_at is null and not exists (
      select 1 from jsonb_array_elements(case when jsonb_typeof(cfg->'visitTypes') = 'array' then cfg->'visitTypes' else '[]'::jsonb end) x where x->>'id' = v.id);
  perform set_config('app.clinic_id', coalesce(prev, ''), true);
end $$;
revoke all on function attendra_sync_catalog(text) from public;

create or replace function attendra_clinic_catalog() returns trigger
  language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if tg_op = 'INSERT' or new.config is distinct from old.config then perform attendra_sync_catalog(new.id); end if;
  return null;
end $$;
drop trigger if exists clinics_catalog on clinics;
create trigger clinics_catalog after insert or update of config on clinics for each row execute function attendra_clinic_catalog();
revoke all on function attendra_clinic_catalog() from public;

-- every clinic now, then any vet or visit type a visit still names that the settings no longer have (removed, kept)
do $$ declare c record; begin
  for c in select id from clinics loop perform attendra_sync_catalog(c.id); end loop;
end $$;
insert into providers (clinic_id, id, name, removed_at)
  select distinct a.clinic_id, a.provider_id, a.provider_id, now() from appointments a
  where not exists (select 1 from providers p where p.clinic_id = a.clinic_id and p.id = a.provider_id)
on conflict do nothing;
insert into visit_types (clinic_id, id, name, removed_at)
  select distinct a.clinic_id, a.visit_type_id, a.visit_type_id, now() from appointments a
  where not exists (select 1 from visit_types v where v.clinic_id = a.clinic_id and v.id = a.visit_type_id)
on conflict do nothing;

-- 2. Visits point at real rows, and can carry a practice-management system's id. A visit written with a vet or visit
--    type its clinic's settings do not have (an import, a desk entry, a type taken out meanwhile) is never refused for
--    it: the row is made, marked removed, so the visit still points at something real.
alter table appointments add column if not exists external_ref text;
create or replace function attendra_visit_catalog() returns trigger
  language plpgsql security definer set search_path = pg_catalog, public as $$
declare prev text := current_setting('app.clinic_id', true);
begin
  if tg_op = 'UPDATE' and new.provider_id is not distinct from old.provider_id and new.visit_type_id is not distinct from old.visit_type_id then return new; end if;
  if not exists (select 1 from public.providers p where p.clinic_id = new.clinic_id and p.id = new.provider_id)
     or not exists (select 1 from public.visit_types v where v.clinic_id = new.clinic_id and v.id = new.visit_type_id) then
    perform set_config('app.clinic_id', new.clinic_id, true);
    insert into public.providers (clinic_id, id, name, removed_at) values (new.clinic_id, new.provider_id, new.provider_id, now()) on conflict do nothing;
    insert into public.visit_types (clinic_id, id, name, removed_at) values (new.clinic_id, new.visit_type_id, new.visit_type_id, now()) on conflict do nothing;
    perform set_config('app.clinic_id', coalesce(prev, ''), true);
  end if;
  return new;
end $$;
revoke all on function attendra_visit_catalog() from public;
drop trigger if exists appointments_catalog on appointments;
create trigger appointments_catalog before insert or update of provider_id, visit_type_id on appointments for each row execute function attendra_visit_catalog();
alter table appointments drop constraint if exists appointments_provider_fk;
alter table appointments add constraint appointments_provider_fk foreign key (clinic_id, provider_id) references providers (clinic_id, id);
alter table appointments drop constraint if exists appointments_visit_type_fk;
alter table appointments add constraint appointments_visit_type_fk foreign key (clinic_id, visit_type_id) references visit_types (clinic_id, id);

-- 3. The buffer from the table; the settings document only for a type with no row yet (a write racing its first save)
create or replace function attendra_visit_buffer_minutes(clinic text, visit_type text) returns integer
  language sql stable set search_path = pg_catalog, public as $$
  select coalesce(
    (select v.buffer_minutes from visit_types v where v.clinic_id = clinic and v.id = visit_type),
    (select greatest(0, least(120, round((vt->>'bufferMinutes')::numeric)::integer))
       from clinics c, jsonb_array_elements(coalesce(c.config->'visitTypes', '[]'::jsonb)) vt
       where c.id = clinic and vt->>'id' = visit_type and jsonb_typeof(vt->'bufferMinutes') = 'number' limit 1),
    0)
$$;

-- 4. Owners
create table if not exists owners (
  id           uuid primary key default gen_random_uuid(),
  clinic_id    text not null references clinics(id) on delete cascade,
  external_ref text,
  created_at   timestamptz not null default now()
);
create table if not exists owner_phones (
  clinic_id  text not null references clinics(id) on delete cascade,
  phone_hash text not null,
  owner_id   uuid not null references owners(id) on delete cascade,
  primary key (clinic_id, phone_hash)
);
create index if not exists owner_phones_owner on owner_phones (owner_id);
alter table patients add column if not exists owner_id uuid references owners(id) on delete set null;
create index if not exists patients_owner on patients (clinic_id, owner_id) where owner_id is not null;
grant select on owners, owner_phones to attendra_app;
alter table owners enable row level security;
alter table owner_phones enable row level security;
drop policy if exists owners_clinic on owners;
create policy owners_clinic on owners using (clinic_id = current_setting('app.clinic_id', true)) with check (clinic_id = current_setting('app.clinic_id', true));
drop policy if exists owner_phones_clinic on owner_phones;
create policy owner_phones_clinic on owner_phones using (clinic_id = current_setting('app.clinic_id', true)) with check (clinic_id = current_setting('app.clinic_id', true));

-- the owner on a clinic's number: found, or made. Owner's rights, for this one job, in that clinic's scope.
create or replace function attendra_owner_for(clinic text, hash text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, public as $$
declare o uuid; prev text := current_setting('app.clinic_id', true);
begin
  perform set_config('app.clinic_id', clinic, true);
  select p.owner_id into o from public.owner_phones p where p.clinic_id = clinic and p.phone_hash = hash;
  if o is not null then perform set_config('app.clinic_id', coalesce(prev, ''), true); return o; end if;
  insert into public.owners (clinic_id) values (clinic) returning id into o;
  insert into public.owner_phones (clinic_id, phone_hash, owner_id) values (clinic, hash, o)
    on conflict (clinic_id, phone_hash) do nothing;
  -- another write made it first: theirs is the one
  select p.owner_id into o from public.owner_phones p where p.clinic_id = clinic and p.phone_hash = hash;
  perform set_config('app.clinic_id', coalesce(prev, ''), true);
  return o;
end $$;
revoke all on function attendra_owner_for(text, text) from public;

-- a pet's owner follows its number: set on insert and whenever the number changes; a pet with no number has none
create or replace function attendra_patient_owner() returns trigger
  language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if tg_op = 'INSERT' or new.phone_hash is distinct from old.phone_hash then
    new.owner_id := case when new.phone_hash is null or new.deleted_at is not null then null else attendra_owner_for(new.clinic_id, new.phone_hash) end;
  end if;
  return new;
end $$;
drop trigger if exists patients_owner on patients;
create trigger patients_owner before insert or update of phone_hash on patients for each row execute function attendra_patient_owner();
revoke all on function attendra_patient_owner() from public;

-- the pets already there, by clinic and number
do $$ declare r record; begin
  for r in select distinct clinic_id, phone_hash from patients where phone_hash is not null and deleted_at is null and owner_id is null loop
    update patients set owner_id = attendra_owner_for(r.clinic_id, r.phone_hash)
      where clinic_id = r.clinic_id and phone_hash = r.phone_hash and deleted_at is null and owner_id is null;
  end loop;
end $$;

-- behind forced row security, like every clinic table, once the rows above are in
alter table providers force row level security;
alter table visit_types force row level security;
alter table owners force row level security;
alter table owner_phones force row level security;

-- 5. No patient booked twice at once, from now on
create or replace function attendra_patient_overlap() returns trigger language plpgsql as $$
begin
  if new.status = 'booked' and (tg_op = 'INSERT' or new.starts_at is distinct from old.starts_at or new.ends_at is distinct from old.ends_at
       or new.patient_id is distinct from old.patient_id or old.status is distinct from 'booked') then
    if exists (select 1 from appointments o where o.clinic_id = new.clinic_id and o.patient_id = new.patient_id and o.id <> new.id
                 and o.status = 'booked' and tstzrange(o.starts_at, o.ends_at) && tstzrange(new.starts_at, new.ends_at)) then
      raise exception 'patient % is already booked at that time', new.patient_id
        using errcode = 'exclusion_violation', constraint = 'appointments_patient_no_overlap';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists appointments_patient_overlap on appointments;
create trigger appointments_patient_overlap before insert or update on appointments for each row execute function attendra_patient_overlap();

-- Rollback (in this order):
--   drop trigger appointments_patient_overlap on appointments; drop function attendra_patient_overlap();
--   drop trigger patients_owner on patients; drop function attendra_patient_owner(); drop function attendra_owner_for(text, text);
--   alter table patients drop column owner_id; drop table owner_phones; drop table owners;
--   (re-run the attendra_visit_buffer_minutes definition from 0053)
--   alter table appointments drop constraint appointments_provider_fk, drop constraint appointments_visit_type_fk, drop column external_ref;
--   drop trigger appointments_catalog on appointments; drop function attendra_visit_catalog();
--   drop trigger clinics_catalog on clinics; drop function attendra_clinic_catalog(); drop function attendra_sync_catalog(text);
--   drop table visit_types; drop table providers;
