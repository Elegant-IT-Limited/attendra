# Runbook: what each page means

One section per alert that pages someone (a P0). Every P0 line in Slack and every page on the phone links here, to the section named after it: set `ATTENDRA_RUNBOOK_URL` to this file's address (for the hosted service, `https://github.com/Elegant-IT-Limited/attendra/blob/main/docs/runbook.md`) and a page for `openai_quota` links to `…/runbook.md#openai-quota`. An address that does not end in `.md` is a folder of runbooks instead, linked as `<address>/<runbook>.md`, as before.

The anchors below are stable: alerts link to them, so rename a section only together with the code that names it (`packages/observability/src/paging.ts`, `P0_KINDS`, for the engine's own; the server scripts for the rest).

Commands are for the production compose file (`docker compose -f <your prod compose file>`; on the hosted service, `deploy/compose.sh` in the cloud repository, which adds the right files). Each section is the same four parts: what it means, first checks, the usual fix, who to tell. "The channel" is the team's alerts channel in Slack (#sys-attendra on the hosted service).

## provider-ended-call

**What it means.** A call was ended by OpenAI or Vapi, not by the caller, the assistant or staff: a provider error closed the session (a server error, a rate limit, a session limit). The caller was cut off mid-call. Before this alert such a call was recorded as a caller hang-up and nobody heard of it.

**First checks.**
- The call in the dashboard (the page links it): its last lines and the error the event log recorded (`pnpm db:call-events <call id>` shows the provider error's code, how far into the call it came (`offsetMs`) and at which turn).
- status.openai.com (realtime API) or Vapi's status page, for an incident.
- Logs: `docker compose logs --since 30m voice | grep -iE 'session (closed|error)|provider'`.

**Usual fix.** An incident at the provider: nothing to restart; watch their status page and say so in the channel. One error code over and over (for example `string_above_max_length`, a tool result too big): it is ours; open a bug with the call id and the code. Right after a deploy: roll back (`deploy.sh --rollback`).

**Who to tell.** The channel, with the call id and the error code. The clinic's owner the same day: their caller was cut off and may need a call back.

## openai-quota

**What it means.** OpenAI refused a request because the project's credit or quota is used up. Every call fails until it is topped up, so it pages on the first one.

**First checks.** `docker compose logs --since 30m voice | grep -iE 'insufficient_quota|quota|billing'`; then the OpenAI dashboard, Billing, for the project the key belongs to: the balance, the monthly budget, auto-reload.

**Usual fix.** Add credit or raise the budget, and turn auto-reload on. Nothing to restart. Then one test call from the dashboard to confirm.

**Who to tell.** The channel, with when it started and when it was topped up. The owners of clinics whose calls failed in between, the same day.

## stalls

**What it means.** Callers waited too long: `slow_answer` (an answer took long) or `answer_timeout` (it passed the limit and the caller was offered a callback), or the daily digest shows long silences (stalls, late-turn waits) on one path. Calls still work, but they feel broken.

**First checks.**
- `pnpm db:call-speed <clinic id> --days 1`: reply start median and p90 per path, against the target (median under 1.5 s, p90 under 2.5 s).
- `pnpm db:call-events <call id>` on a slow call: where the time went (a tool, the model, a held turn).
- status.openai.com for elevated latency.

**Usual fix.** Provider latency: nothing to restart; note it. One tool slow (a lookup, the schedule): open a bug with the call id. After a deploy that changed the model or its settings: put the setting back in the env file and restart voice (it waits for live calls).

**Who to tell.** The channel with the numbers. Clinics only if it lasted through open hours.

## calls-failing

**What it means.** Three or more within 15 minutes of `call_failed` (a call could not be set up), `call_dropped` (ended by a lost connection or an error) or `empty_call` (the caller never heard the assistant). One of each happens; a burst means callers are not served.

**First checks.** `docker compose logs --since 30m voice | grep -E 'call (failed|dropped)|error'`; the outcomes of the last hour's calls; whether a deploy just ran; status.openai.com and status.twilio.com.

**Usual fix.** Right after a deploy: roll back. A provider incident: the backup route takes the calls; watch their status page. Voice unwell: restart voice (it waits for live calls). A setting changed: put it back, restart voice.

**Who to tell.** The channel with the count and the time span; the owners of the clinics whose calls failed, the same day.

## change-notices-down

**What it means.** The API has not heard the database's change notices for over 10 seconds: open screens stop updating by themselves. Nothing is lost; calls are not affected.

**First checks.** `docker compose logs --tail 100 api | grep -i 'change notices'`; `pg_isready` on the database.

**Usual fix.** The database restarted: see [database-down](#database-down). The database is up and the API never reconnected: restart the API.

**Who to tell.** The channel. Clinics only if it lasted long in open hours.

## twilio-balance-low

**What it means.** The Twilio balance is under the line ($10 by default). At zero, calls and texts stop.

**First checks.** Twilio console, Billing: the balance and auto-recharge.

**Usual fix.** Add funds and turn auto-recharge on. The worker says "back to normal" at its next hourly check.

**Who to tell.** The channel.

## vapi-credit-low

**What it means.** Vapi would not start a call for lack of credit. Clinics on the Vapi path get no answer.

**First checks.** Vapi dashboard, Billing.

**Usual fix.** Add credit. Nothing to restart.

**Who to tell.** The channel; the owners of clinics on Vapi whose calls failed.

## deploy-smoke-failed

**What it means.** The smoke call every deploy places after its warm-up (G4: a browser test call to the demo clinic in English and Spanish: identify, book, move, cancel, a text) failed a step. The deploy itself finished: the new version is live. The deploy log has one `SMOKE PASS|FAIL <language> <step>` line per step, the cost of each run, and the call ids.

**First checks.**
- The deploy log's `SMOKE` lines: which step, which language. A failed step's exchange follows it as `SMOKE SAID <language> <step> caller: …` / `assistant: …` lines (the demo clinic's made-up records only).
- The smoke call in the dashboard (Calls, the demo clinic, a browser test call): what the assistant said at the failed step.
- `SMOKE FAIL settings`: the demo clinic's settings changed during the smoke. The smoke never writes them; look at the audit log at once.
- `SMOKE-FAILED could not start`: the key, the database or the demo clinic was missing; nothing was called.
- `SMOKE SKIP <language> book|move|cancel: clinic books only in opening hours (now closed, HH:MM <zone>)`: the deploy ran while the demo clinic was closed and books only in opening hours. Not a failure: `SMOKE PASS|FAIL <language> after_hours` checks the assistant offered a callback and booked or requested nothing after the caller's no, and the run passes on identify, that answer and the text (`SMOKE-OK 3/3 steps passed, 3 skipped (clinic closed)` per language). To measure the whole flow at any hour on a laptop: `--local-demo --at=10:00`.

**Usual fix.** A real regression (the same step fails on a test call by hand): roll back (`deploy.sh --rollback`), then fix it test first. A one-off model wobble (passes when run again: `deploy.sh --smoke-only`): note it in the channel. A visit the smoke left booked is cancelled by the smoke itself; anything else goes with the demo clinic's nightly reset.

**Who to tell.** The channel, with the failed steps and whether you rolled back.

## backup-failed

**What it means.** The nightly dump failed, the base backup or WAL shipping failed, or a dump was written but not copied off the server (R2). Until fixed, a lost server loses data.

**First checks** (on the server): which backup unit failed (`systemctl list-units 'attendra-*' --all`) and its log (`journalctl -u <unit> -n 50`); the newest dump and its size; free disk; `deploy/list-backups.sh` for the last 7 nights in R2.

**Usual fix.** R2 credentials or bucket (`rclone lsd r2:` must list the bucket); a missing backup key (restore it from its off-server copy, never make a new one); a full disk. Then run the unit again and `deploy/restore-test.sh`.

**Who to tell.** The channel, and the person who holds the off-server copy of the backup key if the key is the problem.

## restore-failed

**What it means.** The monthly restore drill (`restore-test.sh`) could not restore the newest nightly backup into a scratch database, or a key table came back empty. The backups may not be usable.

**First checks.** `journalctl -u attendra-restore-test.service -n 80`: the step that failed (fetching from R2, the checksum, decrypting, the restore, the row counts). `deploy/list-backups.sh`: is last night's dump in R2, and its size like the nights before?

**Usual fix.** Checksum or decrypt failed: the dump or the key is wrong; take the night before and find out why. Restore failed on a role or an extension: the drill needs the role made first (it reads them from the dump); fix the script. Run it again: `deploy/restore-test.sh --from-r2`.

**Who to tell.** The channel. Treat it like [backup-failed](#backup-failed) until a restore passes.

## database-down

**What it means.** The database's health check failed twice in a row. Nothing works: calls go to the backup route, the dashboard errors.

**First checks.** `docker compose ps postgres`, `docker compose logs --tail 100 postgres`; free disk.

**Usual fix.** A full disk: free space. A crash: start it again (`up -d postgres`); every service reconnects on its own.

**Who to tell.** The channel; clinics whose calls went to the backup route.

## api-down

**What it means.** The API's health check failed twice in a row: the dashboard does not load, browser test calls cannot start. Phone calls still work.

**First checks.** `docker compose logs --tail 200 api`; whether a deploy just ran.

**Usual fix.** After a deploy: roll back. Otherwise restart the API.

**Who to tell.** The channel.

## voice-down

**What it means.** The voice service's health check failed twice in a row. Attendra is not answering calls; the backup route is.

**First checks.** `docker compose ps voice`, `docker compose logs --tail 200 voice`; whether a deploy just ran; status.openai.com.

**Usual fix.** After a deploy: roll back. A crash or out of memory: restart voice.

**Who to tell.** The channel; clinics whose calls went to the backup route.

## disk-full

**What it means.** The server's disk is over 90% full. At 100% the database stops.

**First checks.** `df -h`; `docker system df`; the size of the backups folder.

**Usual fix.** Remove old images (`docker image prune`), old logs, backups older than the retention.

**Who to tell.** The channel.

## health-check-failed

**What it means.** The health check script itself failed to run, so nothing is being watched.

**First checks.** `journalctl -u attendra-health.service -n 50`.

**Usual fix.** Fix what the log says (a moved file, docker not answering), then start the unit again.

**Who to tell.** The channel.

## not-answering

**What it means.** The uptime check from outside (every 10 minutes) could not reach the app three times in a row: the server, the proxy or DNS is down.

**First checks.** Open the app; the server's provider status; the proxy's logs.

**Usual fix.** Restart what is down; if the server is gone, restore from the newest backup on a new one.

**Who to tell.** The channel; every clinic if it lasts more than a few minutes in open hours.

## paging-test

**What it means.** Nothing is wrong: someone tested the paging path on purpose. A "back to normal" follows a minute later.

**Who to tell.** Nobody.
