# 11. Vets, visit types and owners are rows; the settings document stays the editor

**Status:** accepted, 2026-12-17 (batch F, first step; migration 0066)

Vets and visit types lived only in the clinic's settings document (`clinics.config`), and a visit named them by free-text id. Nothing in the database said a visit's vet existed; the cleaning time after a visit read its buffer out of the JSON, so a visit type taken out of the settings silently lost it (FND-1115-5); and a practice-management system (ezyVet's Contact and Animal, Provet) had nowhere to put its own ids. Owners were not a thing at all: the pets on one number were the household.

**Decision.** `providers` and `visit_types` are tables, one row per clinic and id, with `removed_at` and `external_ref`. The settings document stays the one place the dashboard and the cloud setup edit them: every write of `clinics.config` brings the tables in line in the same transaction (`attendra_sync_catalog`, run by a trigger), so the two never differ and no editor changes. A vet or visit type taken out is kept with `removed_at`, so every visit still points at a real row, through foreign keys. A visit written with one the settings never had (an import, a desk entry) is not refused: its row is made, marked removed. The four tables are behind forced row security like every clinic table; the triggers that write them run as the owner inside the row's own clinic scope, and no role may call them. The buffer is read from `visit_types`.

`owners` and `owner_phones` (the number's keyed hash, unique per clinic) hold the people behind pets, and each pet points at its owner (`patients.owner_id`), set by the database on every write of the pet's number. Names stay encrypted on the pets for now: an encrypted value is bound to its column and cannot be copied in SQL, so moving them is an application step for later.

A patient is never booked twice at once (FND-1108-10): a trigger refuses a new or moved booked visit that overlaps another of the same patient, with the exclusion error the app already reads as "busy". An exclusion constraint could not be added while older overlapping pairs exist; those are counted by `pnpm db:batch-f-check` and left as they are.

**Why not move the editors to the tables now.** Two editors and one document work today, and every reader (voice, slots, the desk) reads the document. Flipping the source would change every one of them at once. With the tables kept in step, readers can move one at a time, and the tables can become the source when the last one has.

**Rollback.** In the migration's last comment block; the check script runs before and after the deploy on the rehearsal copy.
