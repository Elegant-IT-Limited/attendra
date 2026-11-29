-- Attendra schema v65: readable numbers for calls (C-12), pets and patients (P-34) and visits (V-56), batch G (D3).
--
-- Requests have had a number of their clinic since v41 (R-1042); calls, pets and visits had only their UUIDs, which
-- nobody can read out on the phone. Each now takes the next number of its clinic when it is written, in the insert's
-- own transaction, from a counter row of its own: one per clinic and kind (clinic_number_counters), so a long pet import
-- holding the pets' counter never holds up a call opening or a booking, and none of them shares a row with the request
-- counter (clinic_counters, v41). Consecutive and never reused (a pet merged away leaves its number unused).
--
-- Additive only: new nullable columns, a new table, a function and three triggers. No backfill: a row written before
-- v65 keeps no number, and the dashboard shows none for it rather than a made-up one. A row written with a number
-- already set keeps it, and moves its counter past it. A number already taken (written where the counter could not
-- see it) is skipped. The number is taken only inside the clinic's own scope (app.clinic_id, as every repository
-- writes), and the counter is waited for 150 ms at most; anywhere else, or if the counter is held longer or cannot be
-- read, the row is written without one: a number never stops a call, a pet or a visit from being saved.
create table if not exists clinic_number_counters (
  clinic_id text not null references clinics(id) on delete cascade,
  kind      text not null check (kind in ('call', 'patient', 'visit')),
  next      integer not null,
  primary key (clinic_id, kind)
);
grant select, insert, update on clinic_number_counters to attendra_app;
alter table clinic_number_counters enable row level security;
alter table clinic_number_counters force row level security;
drop policy if exists clinic_number_counters_clinic on clinic_number_counters;
create policy clinic_number_counters_clinic on clinic_number_counters using (clinic_id = current_setting('app.clinic_id', true)) with check (clinic_id = current_setting('app.clinic_id', true));
alter table calls add column if not exists number integer;
alter table patients add column if not exists number integer;
alter table appointments add column if not exists number integer;
create unique index if not exists calls_clinic_number on calls (clinic_id, number) where number is not null;
create unique index if not exists patients_clinic_number on patients (clinic_id, number) where number is not null;
create unique index if not exists appointments_clinic_number on appointments (clinic_id, number) where number is not null;

create or replace function attendra_short_number() returns trigger language plpgsql as $$
declare
  k text := tg_argv[0];
  given boolean := new.number is not null;
  n integer;
  taken integer;
  prev text := current_setting('lock_timeout');
begin
  if coalesce(current_setting('app.clinic_id', true), '') <> new.clinic_id then
    return new;
  end if;
  -- the counter row is waited for briefly: a transaction that holds it for long (an import) costs this row its number,
  -- never its save. Transaction-local, put back as it was right after.
  perform set_config('lock_timeout', '150ms', true);
  begin
    if given then
      -- a number given (an import that carries one, a restore): kept, and the counter moved past it
      insert into clinic_number_counters as c (clinic_id, kind, next) values (new.clinic_id, k, new.number + 1)
        on conflict (clinic_id, kind) do update set next = greatest(c.next, excluded.next);
    else
      insert into clinic_number_counters as c (clinic_id, kind, next) values (new.clinic_id, k, 2)
        on conflict (clinic_id, kind) do update set next = c.next + 1 returning c.next - 1 into n;
      -- a number already taken (written outside the clinic's scope, where the counter did not move): the counter jumps
      -- past the highest one there is, in one step
      execute format('select 1 from %I where clinic_id = $1 and number = $2', tg_table_name) into taken using new.clinic_id, n;
      if taken is not null then
        execute format('select coalesce(max(number), 0) + 1 from %I where clinic_id = $1', tg_table_name) into n using new.clinic_id;
        update clinic_number_counters c set next = n + 1 where c.clinic_id = new.clinic_id and c.kind = k;
      end if;
      new.number := n;
    end if;
  exception when others then
    -- held longer than that, or anything else: the row is saved without a number rather than not at all (a number
    -- given stays as given)
    if not given then new.number := null; end if;
  end;
  perform set_config('lock_timeout', prev, true);
  return new;
end $$;

drop trigger if exists calls_short_number on calls;
create trigger calls_short_number before insert on calls for each row execute function attendra_short_number('call');
drop trigger if exists patients_short_number on patients;
create trigger patients_short_number before insert on patients for each row execute function attendra_short_number('patient');
drop trigger if exists appointments_short_number on appointments;
create trigger appointments_short_number before insert on appointments for each row execute function attendra_short_number('visit');
