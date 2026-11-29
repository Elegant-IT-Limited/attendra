-- Attendra schema v65: readable numbers for calls (C-12), pets and patients (P-34) and visits (V-56), batch G (D3).
--
-- Requests have had a number of their clinic since v41 (R-1042); calls, pets and visits had only their UUIDs, which
-- nobody can read out on the phone. Each now takes the next number of its clinic when it is written, in the insert's
-- own transaction, from the clinic's counter row (clinic_counters, v41), like a request: consecutive and never reused (a
-- pet merged away leaves its number unused).
--
-- Additive only: new nullable columns, a function and three triggers. No backfill: a row written before v65 keeps no
-- number, and the dashboard shows none for it rather than a made-up one. A row written with a number already set keeps
-- it. The number is taken only inside the clinic's own scope (app.clinic_id, as every repository writes); anywhere else,
-- or if the counter cannot be read, the row is written without one: a number never stops a call, a pet or a visit
-- from being saved.
alter table clinic_counters add column if not exists next_call integer;
alter table clinic_counters add column if not exists next_patient integer;
alter table clinic_counters add column if not exists next_visit integer;
alter table calls add column if not exists number integer;
alter table patients add column if not exists number integer;
alter table appointments add column if not exists number integer;
create unique index if not exists calls_clinic_number on calls (clinic_id, number) where number is not null;
create unique index if not exists patients_clinic_number on patients (clinic_id, number) where number is not null;
create unique index if not exists appointments_clinic_number on appointments (clinic_id, number) where number is not null;

create or replace function attendra_short_number() returns trigger language plpgsql as $$
declare
  n integer;
begin
  if new.number is not null or coalesce(current_setting('app.clinic_id', true), '') <> new.clinic_id then
    return new;
  end if;
  begin
    if tg_argv[0] = 'call' then
      insert into clinic_counters as c (clinic_id, next_call) values (new.clinic_id, 2)
        on conflict (clinic_id) do update set next_call = coalesce(c.next_call, 1) + 1 returning c.next_call - 1 into n;
    elsif tg_argv[0] = 'patient' then
      insert into clinic_counters as c (clinic_id, next_patient) values (new.clinic_id, 2)
        on conflict (clinic_id) do update set next_patient = coalesce(c.next_patient, 1) + 1 returning c.next_patient - 1 into n;
    else
      insert into clinic_counters as c (clinic_id, next_visit) values (new.clinic_id, 2)
        on conflict (clinic_id) do update set next_visit = coalesce(c.next_visit, 1) + 1 returning c.next_visit - 1 into n;
    end if;
    new.number := n;
  exception when others then
    -- the row is saved without a number rather than not at all
    new.number := null;
  end;
  return new;
end $$;

drop trigger if exists calls_short_number on calls;
create trigger calls_short_number before insert on calls for each row execute function attendra_short_number('call');
drop trigger if exists patients_short_number on patients;
create trigger patients_short_number before insert on patients for each row execute function attendra_short_number('patient');
drop trigger if exists appointments_short_number on appointments;
create trigger appointments_short_number before insert on appointments for each row execute function attendra_short_number('visit');
