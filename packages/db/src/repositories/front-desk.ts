// SPDX-License-Identifier: AGPL-3.0-only
import { type ChoiceRenames, type CustomField, HOLDS_TIME, normalizeName, withRenamedChoices } from '@attendra/core';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import { clinicAccess, clinicMemberships, memberships } from '../auth-schema';
import { type Database, type Tx, withClinic } from '../client';
import { type PhiCipher, phiContext, smsNumberHash } from '../crypto';
import { patientSetKey, recordView, staffNames } from './audit';
import { callerKey, callerPartKey } from './calls';
import { nameWordKeys, patientsWithKey, PHONE_PART_DIGITS, searchHash, phoneKey, phoneMatch, phonePartKey } from './patients';
import { appointments, auditLogs, callActions, calls, callSearchKeys, callSegments, callSummaries, clinics, organizations, patients, smsMessages, taskNotes, tasks } from '../schema';
import { decryptSummary } from './summaries';

export type StaffRole = 'owner' | 'admin' | 'staff' | 'viewer';
export type TaskOutcome = 'called_back' | 'left_message' | 'refill_sent' | 'refill_ready' | 'refill_declined' | 'not_needed' | 'details_confirmed';
const TASK_TYPES = ['callback', 'refill', 'voicemail', 'review', 'follow_up'] as const;
/** A row id as Postgres writes a uuid: what an audit row's entity id is when it names one request. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type TaskType = (typeof TASK_TYPES)[number];

/**
 * Which clinics a signed-in person can open, and with which role: every location of a
 * business they own, and each location they were invited to (clinic_access, migration
 * 0046). Runs as the owner connection because it decides the tenant; everything after it
 * runs inside withClinic for the clinic it returns.
 */
export async function clinicsForUser(db: Database, userId: string) {
  return db.select({ clinicId: clinics.id, clinicName: clinics.name, timezone: clinics.timezone, orgId: clinics.orgId, orgName: organizations.name, role: clinicAccess.role, approvesRefills: clinicAccess.approvesRefills, accountWide: clinicAccess.accountWide })
    .from(clinicAccess).innerJoin(clinics, eq(clinics.id, clinicAccess.clinicId)).innerJoin(organizations, eq(organizations.id, clinics.orgId))
    .where(and(eq(clinicAccess.userId, userId), isNull(clinics.closedAt))).orderBy(organizations.name, clinics.name);
}

/** Whether the person holds one of these roles at any open location: for the two-step rule by role. Runs before a clinic is known, like clinicsForUser. */
export async function holdsRole(db: Database, userId: string, roles: StaffRole[]): Promise<boolean> {
  if (!roles.length) return false;
  const [row] = await db.select({ clinicId: clinicAccess.clinicId }).from(clinicAccess)
    .innerJoin(clinics, eq(clinics.id, clinicAccess.clinicId))
    .where(and(eq(clinicAccess.userId, userId), inArray(clinicAccess.role, roles), isNull(clinics.closedAt))).limit(1);
  return !!row;
}

export async function staffRole(db: Database, userId: string, clinicId: string): Promise<StaffRole | null> {
  const [row] = await db.select({ role: clinicAccess.role }).from(clinicAccess)
    .innerJoin(clinics, eq(clinics.id, clinicAccess.clinicId))
    .where(and(eq(clinicAccess.userId, userId), eq(clinicAccess.clinicId, clinicId), isNull(clinics.closedAt)));
  return row?.role ?? null;
}

/**
 * Adds or changes one person's role, for the member CLI and the demo seed. Owner connection.
 * An owner is account-wide (every location of the business); any other role is given at
 * the locations named, or at every location of the business when none are.
 */
export async function addMembership(db: Database, orgId: string, userId: string, role: StaffRole, approvesRefills?: boolean, clinicIds?: string[]) {
  if (role === 'owner') {
    await db.insert(memberships).values({ id: crypto.randomUUID(), organizationId: orgId, userId, role, approvesRefills: !!approvesRefills })
      .onConflictDoUpdate({ target: [memberships.organizationId, memberships.userId], set: { role, ...(approvesRefills === undefined ? {} : { approvesRefills }) } });
    await db.delete(clinicMemberships).where(and(eq(clinicMemberships.userId, userId), inArray(clinicMemberships.clinicId, db.select({ id: clinics.id }).from(clinics).where(eq(clinics.orgId, orgId)))));
    return;
  }
  const where = clinicIds?.length ? and(eq(clinics.orgId, orgId), inArray(clinics.id, clinicIds)) : eq(clinics.orgId, orgId);
  for (const { id: clinicId } of await db.select({ id: clinics.id }).from(clinics).where(where)) {
    await db.insert(clinicMemberships).values({ id: crypto.randomUUID(), clinicId, userId, role, approvesRefills: !!approvesRefills })
      .onConflictDoUpdate({ target: [clinicMemberships.clinicId, clinicMemberships.userId], set: { role, ...(approvesRefills === undefined ? {} : { approvesRefills }) } });
  }
  await db.delete(memberships).where(and(eq(memberships.organizationId, orgId), eq(memberships.userId, userId)));
}

/** The organization a clinic belongs to. Owner connection; no PHI. */
export async function orgOfClinic(db: Database, clinicId: string): Promise<string | null> {
  const [row] = await db.select({ orgId: clinics.orgId }).from(clinics).where(eq(clinics.id, clinicId));
  return row?.orgId ?? null;
}

const actorOf = (userId: string) => `user:${userId}`;
/** Every save of the settings: one more on the version, and when and by whom. */
const bump = (userId: string) => ({ configVersion: sql`${clinics.configVersion} + 1`, configUpdatedAt: new Date(), configUpdatedBy: userId });

/** What a settings change hands back: the config to save with a result, or a result alone. */
export type SettingsChange<T> = { save: { name: string; timezone: string }; result: T } | { result: T };

/**
 * The newest requests one search of the queue reads and decrypts, for words in their details and notes, which have no
 * keys. A patient's or owner's name, a phone's digits and a request number are found by their keys past it; the keyed
 * candidates are read up to the same number.
 */
export const TASK_SEARCH_SCAN = 2000;

/**
 * Where a page of requests ended (REV-2, batch G D6): the last row's place in the list's own order (open first, urgent
 * first, newest first; done by when they were done), so the next page starts right after it and no row comes twice.
 */
export interface TaskCursor { status: 'open' | 'done'; urgent: boolean; createdAt: string; doneAt: string | null; id: string }
export const taskCursorOf = (t: { status: 'open' | 'done'; urgent: boolean; createdAt: Date; doneAt: Date | null; id: string }): TaskCursor =>
  ({ status: t.status, urgent: t.urgent, createdAt: t.createdAt.toISOString(), doneAt: t.doneAt?.toISOString() ?? null, id: t.id });
/** The most history rows one request shows: a request handed back and forth all week still fits. */
export const TASK_HISTORY_LIMIT = 200;
/** The newest calls whose numbers a search by a few digits decrypts and compares, when ATTENDRA_SEARCH_SCAN turns the old scan back on for this release. */
export const CALL_NUMBER_SCAN = 5000;
/** A patient shown again in a search by the same person within this many minutes is covered by the result row already written. */
export const SEARCH_RESULT_WINDOW_MINUTES = 5;
const TASK_LABELS: Record<string, string> = { refill: 'refill prescription', callback: 'callback call back', voicemail: 'voicemail message', review: 'review new patient check' };
const fold = (s: string) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * A request matches when every word typed is found in its number ("R-1042" or "1042"), its patient's or owner's name,
 * its phone numbers, its details, its notes or its type; digits match inside phone numbers.
 */
/** A text's states that mean it did not reach the caller. */
export const TEXT_FAILED = new Set(['not_sent', 'failed', 'undelivered']);
/** Which texts a list shows: all, sent (on its way or delivered), not sent, or not sent and nobody has handled it. */
export type TextStatusFilter = 'all' | 'sent' | 'not_sent' | 'needs_handling';
/**
 * A list's texts by status. "Needs handling" (texts polish TX2): not sent, nobody marked it handled, and no later text
 * of the same kind went about the same thing (the request, the visit, or else the same number): the latest try is
 * the one that counts, as the request history says.
 */
export function textStatusWhere(status: TextStatusFilter | undefined): SQL | undefined {
  const failed = inArray(smsMessages.status, [...TEXT_FAILED]);
  if (status === 'sent') return sql`not (${failed})`;
  if (status === 'not_sent') return failed;
  if (status !== 'needs_handling') return undefined;
  return and(failed, isNull(smsMessages.handledAt), sql`not exists (select 1 from sms_messages later where later.clinic_id = ${smsMessages.clinicId}
    and later.template = ${smsMessages.template} and later.id <> ${smsMessages.id}
    and (later.created_at, later.id) > (${smsMessages.createdAt}, ${smsMessages.id})
    and coalesce(later.task_id::text, later.appointment_id::text, later.to_hash) = coalesce(${smsMessages.taskId}::text, ${smsMessages.appointmentId}::text, ${smsMessages.toHash}))`);
}
/**
 * Texts of every kind not sent since `since` that nobody has handled (a later text of the same kind to the same request,
 * visit or number that went clears one): the one count Today's item and the Texts page's strip both show, and exactly
 * what its "Needs handling" filter from that day lists (SMALL-2). Every kind, so no text that failed goes unsaid.
 */
async function countNotHandled(tx: Tx, clinicId: string, since: Date): Promise<number> {
  const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(smsMessages)
    .where(and(eq(smsMessages.clinicId, clinicId), sql`${smsMessages.createdAt} >= ${since}`, textStatusWhere('needs_handling')));
  return row!.n;
}
export type TextFailure = { status: string; failureReason: string | null; errorCode: string | null; at: Date };
/** Each request's latest text, when it is one that was not sent: { request id: why }. */
async function lastTextFailures(tx: Tx, clinicId: string, taskIds: string[]): Promise<Map<string, TextFailure>> {
  const rows = await tx.select({ taskId: smsMessages.taskId, status: smsMessages.status, failureReason: smsMessages.failureReason, errorCode: smsMessages.errorCode, at: smsMessages.createdAt })
    .from(smsMessages).where(and(eq(smsMessages.clinicId, clinicId), inArray(smsMessages.taskId, taskIds))).orderBy(desc(smsMessages.createdAt), desc(smsMessages.id));
  const out = new Map<string, TextFailure>();
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.taskId!)) continue;
    seen.add(r.taskId!);
    if (TEXT_FAILED.has(r.status)) out.set(r.taskId!, { status: r.status, failureReason: r.failureReason, errorCode: r.errorCode, at: r.at });
  }
  return out;
}

export function taskMatches(q: string, t: { number?: number; type: string; patientName: string; details: string[]; owner?: string | null; phone?: string | null; notes?: string[] }): boolean {
  const hay = fold([t.patientName, t.owner ?? '', TASK_LABELS[t.type] ?? t.type, ...t.details, ...(t.notes ?? [])].join(' '));
  const digits = [hay, t.phone ?? ''].join(' ').replace(/\D/g, '');
  return fold(q).split(/\s+/).filter(Boolean).every((w) => {
    const asNumber = /^r-?(\d+)$/.exec(w);
    if (asNumber) return t.number === Number(asNumber[1]);
    const typed = w.replace(/\D/g, '');
    if (/^[\d()+.-]+$/.test(w) && typed) return t.number === Number(typed) || digits.includes(typed);
    return hay.includes(w);
  });
}

/**
 * One row per patient a search showed, in the search's transaction (docs/hipaa.md: who saw which patient in search
 * results). The query itself is never written. With `fold` (search as you type), a patient this person was already
 * shown within SEARCH_RESULT_WINDOW_MINUTES is covered by that row, the way task.viewed folds a refresh: typing
 * "m", "ma", "mar" shows mostly the same patients three times and records each of them once. A record opened is
 * audited by its own view, never folded here.
 */
export async function auditResults(tx: Tx, clinicId: string, userId: string, patientIds: string[], opts: { fold?: boolean } = {}) {
  let unique = [...new Set(patientIds)];
  if (opts.fold && unique.length) {
    const seen = new Set((await tx.select({ id: auditLogs.entityId }).from(auditLogs).where(and(
      eq(auditLogs.clinicId, clinicId), eq(auditLogs.actor, actorOf(userId)), eq(auditLogs.action, 'patient.search.result'), inArray(auditLogs.entityId, unique),
      sql`${auditLogs.at} > now() - make_interval(mins => ${SEARCH_RESULT_WINDOW_MINUTES})`,
    ))).map((r) => r.id));
    unique = unique.filter((id) => !seen.has(id));
  }
  if (unique.length) await tx.insert(auditLogs).values(unique.map((id) => ({ clinicId, actor: actorOf(userId), action: 'patient.search.result', entity: 'patient', entityId: id })));
}

/**
 * What the staff dashboard reads and changes. Every method runs as the application
 * role inside one clinic's scope, and every read of patient data writes an audit
 * row in the same transaction, so a view that failed to audit also failed to show.
 */
/** A staff member's own number at this location, for a take-over. Owner connection: memberships are not clinic rows. */
export async function transferNumber(db: Database, userId: string, clinicId: string): Promise<string | null> {
  const [row] = await db.select({ n: clinicAccess.transferNumber }).from(clinicAccess)
    .where(and(eq(clinicAccess.userId, userId), eq(clinicAccess.clinicId, clinicId)));
  return row?.n ?? null;
}

/** Whether this person may approve or decline a refill at this clinic: marked on the Team page. Owner connection. */
export async function approvesRefills(db: Database, userId: string, clinicId: string): Promise<boolean> {
  const [row] = await db.select({ ok: clinicAccess.approvesRefills }).from(clinicAccess)
    .where(and(eq(clinicAccess.userId, userId), eq(clinicAccess.clinicId, clinicId)));
  return !!row?.ok;
}

/**
 * Sets or clears it, audited in the clinic: a take-over rings this number, so a change to it is a change to where calls can go.
 * An owner's number is theirs at every location of the business; anyone else's is per location.
 */
export async function setTransferNumber(db: Database, userId: string, clinicId: string, number: string | null): Promise<boolean> {
  const org = await orgOfClinic(db, clinicId);
  if (!org) return false;
  let rows = await db.update(memberships).set({ transferNumber: number })
    .where(and(eq(memberships.userId, userId), eq(memberships.organizationId, org))).returning({ id: memberships.id });
  if (!rows.length) {
    rows = await db.update(clinicMemberships).set({ transferNumber: number })
      .where(and(eq(clinicMemberships.userId, userId), eq(clinicMemberships.clinicId, clinicId))).returning({ id: clinicMemberships.id });
  }
  if (!rows.length) return false;
  await withClinic(db, clinicId, (tx) => tx.insert(auditLogs).values({
    clinicId, actor: actorOf(userId), action: number ? 'member.transfer_number.set' : 'member.transfer_number.cleared', entity: 'member', entityId: userId,
  }));
  return true;
}

/** Rolls back a live action's audit row when the action did not happen. */
class NotKept extends Error {}

export class FrontDeskRepository {
  /** `scan`: the Calls search by a few digits also decrypts the numbers of the newest CALL_NUMBER_SCAN calls, as before v0.10 (ATTENDRA_SEARCH_SCAN). */
  constructor(private readonly db: Database, private readonly cipher: PhiCipher, private readonly opts: { scan?: boolean } = {}) {}

  /**
   * The call list. Without `names` it carries no patient data: times, outcome, flags
   * and which tools ran. With `names` (roles that may read calls) it adds the name of
   * the patient the agent verified, and records the view: once per 5 minutes for the
   * list a screen refreshes, every time for a search. Pages on (started_at, id), with
   * the cursor keeping Postgres's full precision, so two calls that start in the same
   * instant are neither skipped nor repeated.
   */
  async listCalls(clinicId: string, opts: {
    before?: { startedAt: string; id: string }; limit: number;
    from?: Date; to?: Date; outcome?: string; channel?: 'phone' | 'web'; emergency?: boolean; needsReview?: boolean;
    /** How an animal's emergency on the call ended (CALL-2): put through, sent to the hospital, an urgent request, cleared. */
    emergencyResult?: string;
    /** A search: calls with one of these verified patients, or one of these ids (found by number or request). None of either is no match. */
    match?: { patientIds: string[]; callIds: string[] };
    /** Calls where a tool was refused with this code, for the quality page's links. */
    refusal?: string;
    names?: { userId: string; audit: 'list' | 'search'; matches?: number };
  }) {
    return withClinic(this.db, clinicId, async (tx) => {
      if (opts.match && !opts.match.patientIds.length && !opts.match.callIds.length) {
        if (opts.names?.audit === 'search') await tx.insert(auditLogs).values({ clinicId, actor: actorOf(opts.names.userId), action: 'calls.searched', entity: 'call', entityId: 'matches:0' });
        return [];
      }
      const rows = await tx.select({
        id: calls.id, number: calls.number, startedAt: calls.startedAt, cursor: sql<string>`${calls.startedAt}::text`, endedAt: calls.endedAt, outcome: calls.outcome,
        emergency: calls.emergencyFlag, emergencyResult: calls.emergencyResult, closeReason: calls.closeReason, voiceSeconds: calls.voiceSeconds, channel: calls.channel, patientId: calls.patientId,
        firstNameEnc: patients.firstNameEnc, lastNameEnc: patients.lastNameEnc, fromEnc: calls.fromEnc, calledAsLast4: calls.calledAsLast4,
        // each step once, in the order the call took them; a confirmation says how it ended.
        // A confirm with nothing pending changed nothing and is left out here; the call page still shows it.
        tools: sql<string[]>`coalesce((select array_agg(s.step order by s.first) from (
          select case when a.tool <> 'commit_pending' then a.tool
            when a.result->>'error' = 'no_clear_yes' then 'commit_pending:no_clear_yes'
            when a.result->>'error' is not null then 'commit_pending:refused'
            when (a.result->>'cancelled')::boolean then 'commit_pending:cancelled'
            when (a.result->>'booked')::boolean then case when ${calls.outcome} = 'rescheduled' then 'commit_pending:rescheduled' else 'commit_pending:booked' end
            else 'commit_pending' end as step, min(a.id) as first
          from call_actions a where a.clinic_id = ${calls.clinicId} and a.call_id = ${calls.id}
            and a.result->>'error' is distinct from 'nothing_pending' group by 1) s), '{}')`,
        verified: sql<boolean>`coalesce(bool_or((${callActions.result}->>'verified')::boolean), false)`,
        // the number's first call to the clinic: many short first calls in a row say the number is being spoofed elsewhere
        firstCall: sql<boolean>`${calls.fromHash} is not null and not exists (select 1 from calls e where e.clinic_id = ${calls.clinicId} and e.from_hash = ${calls.fromHash} and e.started_at < ${calls.startedAt})`,
        // the summary's codes only; its text is PHI and stays on the call page
        intent: callSummaries.intent, sentiment: callSummaries.sentiment,
        needsReview: sql<boolean>`coalesce(${callSummaries.needsReview} and ${callSummaries.reviewedAt} is null, false)`,
      }).from(calls).leftJoin(callActions, eq(callActions.callId, calls.id)).leftJoin(patients, eq(patients.id, calls.patientId))
        .leftJoin(callSummaries, eq(callSummaries.callId, calls.id))
        .where(and(eq(calls.clinicId, clinicId),
          opts.before ? sql`(${calls.startedAt}, ${calls.id}) < (${opts.before.startedAt}::timestamptz, ${opts.before.id}::uuid)` : undefined,
          opts.from ? sql`${calls.startedAt} >= ${opts.from}` : undefined,
          opts.to ? sql`${calls.startedAt} < ${opts.to}` : undefined,
          opts.outcome ? eq(calls.outcome, opts.outcome) : undefined,
          opts.channel ? eq(calls.channel, opts.channel) : undefined,
          opts.emergency !== undefined ? eq(calls.emergencyFlag, opts.emergency) : undefined,
          opts.emergencyResult ? sql`${calls.emergencyResult} = ${opts.emergencyResult}` : undefined,
          opts.match ? or(opts.match.patientIds.length ? inArray(calls.patientId, opts.match.patientIds) : undefined, opts.match.callIds.length ? inArray(calls.id, opts.match.callIds) : undefined) : undefined,
          opts.needsReview ? sql`${callSummaries.needsReview} and ${callSummaries.reviewedAt} is null` : undefined,
          opts.refusal ? sql`exists (select 1 from call_actions r where r.call_id = ${calls.id} and r.result->>'error' = ${opts.refusal})` : undefined))
        .groupBy(calls.id, patients.id, callSummaries.callId).orderBy(desc(calls.startedAt), desc(calls.id)).limit(opts.limit);
      const shown = rows.flatMap((r) => (r.firstNameEnc && r.patientId ? [r.patientId] : []));
      if (opts.names?.audit === 'search') {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(opts.names.userId), action: 'calls.searched', entity: 'call', entityId: `matches:${rows.length}` });
        await auditResults(tx, clinicId, opts.names.userId, shown, { fold: true });
      } else if (opts.names && shown.length) {
        // everything that changes what the list shows is in the key: filters, page, and who is on it
        const key = [
          `from=${opts.from?.toISOString() ?? ''}`, `to=${opts.to?.toISOString() ?? ''}`, `outcome=${opts.outcome ?? ''}`, `channel=${opts.channel ?? ''}`,
          `emergency=${opts.emergency ?? ''}`, `result=${opts.emergencyResult ?? ''}`, `review=${opts.needsReview ?? ''}`, `refusal=${opts.refusal ?? ''}`, `before=${opts.before ? `${opts.before.startedAt}|${opts.before.id}` : ''}`, `limit=${opts.limit}`, patientSetKey(shown),
        ].join(';');
        await recordView(tx, { clinicId, actor: actorOf(opts.names.userId), action: 'calls.listed', entity: 'call', entityId: key }, 5);
      }
      const ctx = (col: string) => phiContext(clinicId, col);
      return rows.map(({ firstNameEnc, lastNameEnc, fromEnc, calledAsLast4, ...r }) => ({
        ...r, voiceSeconds: r.voiceSeconds === null ? null : Number(r.voiceSeconds),
        // the number they called from, for the same roles as the name: staff call back from the list
        callerNumber: opts.names && fromEnc ? this.cipher.decrypt(fromEnc, ctx('calls.from')) : null,
        // a browser test call started as a number: its last four digits, for the same roles
        calledAsLast4: opts.names ? calledAsLast4 : null,
        patientName: opts.names && firstNameEnc && lastNameEnc
          ? `${this.cipher.decrypt(firstNameEnc, ctx('patients.first_name'))} ${this.cipher.decrypt(lastNameEnc, ctx('patients.last_name'))}` : null,
      }));
    });
  }

  /**
   * The calls from a phone number, for the Calls search. A whole number (ten digits or more)
   * is found by its keyed hash, like the number of a call coming in; fewer digits (the last
   * four, an area code) by the keyed hash of that run of digits (call_search_keys, migration
   * 0049), so no number is decrypted to find them. A call from before 0049 has no keys until
   * the rehash has run. Ids only; the search that shows them writes the audit rows.
   */
  async callIdsByNumber(clinicId: string, digits: string): Promise<string[]> {
    return withClinic(this.db, clinicId, async (tx) => {
      if (digits.length > PHONE_PART_DIGITS) {
        return (await tx.select({ id: calls.id }).from(calls).where(and(eq(calls.clinicId, clinicId), eq(calls.fromHash, this.cipher.hash(callerKey(clinicId, digits)))))).map((c) => c.id);
      }
      const keyed = (await tx.select({ id: callSearchKeys.callId }).from(callSearchKeys)
        .where(and(eq(callSearchKeys.clinicId, clinicId), eq(callSearchKeys.key, searchHash(this.cipher, callerPartKey(clinicId, digits)))))).map((c) => c.id);
      if (!this.opts.scan) return keyed;
      // the way back for one release (ATTENDRA_SEARCH_SCAN): the numbers of the newest calls decrypted and compared, as before
      const rows = await tx.select({ id: calls.id, fromEnc: calls.fromEnc }).from(calls)
        .where(and(eq(calls.clinicId, clinicId), isNotNull(calls.fromEnc))).orderBy(desc(calls.startedAt), desc(calls.id)).limit(CALL_NUMBER_SCAN);
      const ctx = phiContext(clinicId, 'calls.from');
      return [...new Set([...keyed, ...rows.filter((r) => phoneMatch(digits, this.cipher.decrypt(r.fromEnc!, ctx)) !== null).map((r) => r.id)])];
    });
  }

  /** The calls whose requests carry this number (tasks.number, migration 0041). */
  async callIdsByRequestNumber(clinicId: string, number: number): Promise<string[]> {
    return withClinic(this.db, clinicId, async (tx) =>
      (await tx.select({ id: tasks.callId }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.number, number), isNotNull(tasks.callId)))).map((t) => t.id!));
  }

  /**
   * A staff member starts watching a live call. Its captions are PHI, so the watch is
   * audited once, as it starts; a reconnect to the same stream is the same watch.
   * False when the call is not this clinic's.
   */
  async watchLive(clinicId: string, callId: string, userId: string, audit: boolean): Promise<boolean> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [call] = await tx.select({ id: calls.id }).from(calls).where(and(eq(calls.clinicId, clinicId), eq(calls.id, callId)));
      if (!call) return false;
      // every stream opened is a watch, whatever the browser says it saw before; one row per person and call per five minutes
      if (audit) await recordView(tx, { clinicId, actor: actorOf(userId), action: 'call.live.watched', entity: 'call', entityId: callId, callId }, 5);
      return true;
    });
  }

  /**
   * A staff action on a live call, audited under the person who took it. Counts only:
   * a coaching note's length, never its words. The audit row is written first, in a
   * transaction, and `run` (the voice action) happens only once it is in: an action
   * whose row cannot be written never runs. When `keep` says the action did not
   * happen (someone else had the call) or was a repeat of the same click, the row is
   * rolled back, so the log holds the actions that happened, once each.
   */
  async auditedLiveAction<T>(clinicId: string, callId: string, userId: string, action: 'call.coached' | 'call.taken_over' | 'call.ended_by_staff',
    counts: Record<string, number> | undefined, run: () => Promise<T>, keep: (r: T) => boolean): Promise<T> {
    let result: { r: T } | null = null;
    try {
      return await withClinic(this.db, clinicId, async (tx) => {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action, entity: 'call', entityId: callId, callId, counts: counts ?? null });
        result = { r: await run() };
        if (!keep(result.r)) throw new NotKept();
        return result.r;
      });
    } catch (err) {
      if (err instanceof NotKept && result) return (result as { r: T }).r;
      throw err;
    }
  }

  /** The live call list with verified callers' short names, recorded once per five minutes for the same calls. */
  async recordLiveList(clinicId: string, userId: string, callIds: string[]) {
    if (!callIds.length) return;
    await withClinic(this.db, clinicId, (tx) => recordView(tx, { clinicId, actor: actorOf(userId), action: 'calls.live.listed', entity: 'call', entityId: patientSetKey(callIds) }, 5));
  }

  /** One call with its transcript. Reading the transcript is a PHI access. */
  async getCall(clinicId: string, callId: string, userId: string) {
    return withClinic(this.db, clinicId, async (tx) => {
      const [call] = await tx.select().from(calls).where(and(eq(calls.clinicId, clinicId), eq(calls.id, callId)));
      if (!call) return null;
      const segments = await tx.select().from(callSegments).where(eq(callSegments.callId, callId)).orderBy(callSegments.startMs, callSegments.id);
      const actions = await tx.select().from(callActions).where(eq(callActions.callId, callId)).orderBy(callActions.id);
      const callTasks = await tx.select({ id: tasks.id, number: tasks.number, type: tasks.type, status: tasks.status, detailsEnc: tasks.detailsEnc }).from(tasks).where(eq(tasks.callId, callId));
      const [summary] = await tx.select().from(callSummaries).where(and(eq(callSummaries.clinicId, clinicId), eq(callSummaries.callId, callId)));
      // what the call booked or cancelled, so the call page can link to it on the schedule
      const changed = await tx.select({ id: appointments.id, startsAt: appointments.startsAt, providerId: appointments.providerId, visitTypeId: appointments.visitTypeId,
        status: appointments.status, createdByCallId: appointments.createdByCallId, createdAt: appointments.createdAt, updatedAt: appointments.updatedAt }).from(appointments)
        .where(and(eq(appointments.clinicId, clinicId), or(eq(appointments.createdByCallId, callId), eq(appointments.cancelledByCallId, callId))))
        .orderBy(appointments.startsAt);
      // the call page refreshes while a summary is written: one row per person and call per five minutes
      await recordView(tx, { clinicId, actor: actorOf(userId), action: 'call.transcript.viewed', entity: 'call', entityId: callId, callId }, 5);
      // who the caller was, when the agent verified them: part of the same view
      const [caller] = call.patientId
        ? await tx.select({ id: patients.id, firstNameEnc: patients.firstNameEnc, lastNameEnc: patients.lastNameEnc }).from(patients).where(and(eq(patients.clinicId, clinicId), eq(patients.id, call.patientId)))
        : [];
      const ctx = phiContext(clinicId, 'call_segments.text');
      return {
        id: call.id, number: call.number, startedAt: call.startedAt, endedAt: call.endedAt, outcome: call.outcome, emergency: call.emergencyFlag, emergencyResult: call.emergencyResult,
        closeReason: call.closeReason, voiceSeconds: call.voiceSeconds === null ? null : Number(call.voiceSeconds), channel: call.channel,
        maxGapMs: call.maxGapMs, repeatedQuestions: call.repeatedQuestions,
        callerNumber: call.fromEnc ? this.cipher.decrypt(call.fromEnc, phiContext(clinicId, 'calls.from')) : null,
        calledAsLast4: call.calledAsLast4,
        patient: caller ? {
          id: caller.id,
          name: `${this.cipher.decrypt(caller.firstNameEnc, phiContext(clinicId, 'patients.first_name'))} ${this.cipher.decrypt(caller.lastNameEnc, phiContext(clinicId, 'patients.last_name'))}`,
        } : null,
        transcript: segments.map((s) => ({ speaker: s.speaker, text: this.cipher.decrypt(s.textEnc, ctx), startMs: s.startMs, endMs: s.endMs })),
        actions: actions.map((a) => ({ tool: a.tool, argumentNames: a.argsRedacted as string[], result: a.result as Record<string, unknown>, revision: a.taskRevision, at: a.createdAt })),
        // each request with the clinic's own kind when it is one (its topic), read in this same audited view: the call
        // page labels it by that name, as the Requests page does
        tasks: callTasks.map(({ detailsEnc, ...t }) => ({ ...t, kind: this.kindOf(clinicId, detailsEnc) })),
        // read in the same audited view as the transcript it summarises
        summary: summary ? decryptSummary(this.cipher, clinicId, summary) : null,
        appointments: changed.map((a) => ({
          id: a.id, startsAt: a.startsAt, providerId: a.providerId, visitTypeId: a.visitTypeId, status: a.status,
          change: a.createdByCallId === callId ? 'booked' as const : 'cancelled' as const,
          createdAt: a.createdAt, updatedAt: a.updatedAt,
          // still booked, but changed after the call made it: the front desk moved it
          moved: a.createdByCallId === callId && a.status === 'booked' && a.updatedAt.getTime() - a.createdAt.getTime() > 1000,
        })),
      };
    });
  }

  /**
   * Which of the clinic's own kinds of request a request is ("Boarding booking"), by name, or null for a built-in kind:
   * the label every list shows (note 2026-11-16 R2b: Today and the read-only view said "Callback", the type it is stored
   * as). The name is clinic configuration, checked against Settings when the request was taken, by the team or the
   * assistant; it sits in the encrypted details, which are read here for it alone and never returned, so nothing of the
   * patient leaves and no audit row is written (as for a call's requests).
   */
  private kindOf(clinicId: string, detailsEnc: string): string | null {
    const topic = (JSON.parse(this.cipher.decrypt(detailsEnc, phiContext(clinicId, 'tasks.details'))) as Record<string, unknown>).topic;
    return typeof topic === 'string' && topic.trim() ? topic.trim() : null;
  }

  /**
   * The queue with no patient in it, for a viewer: number, type, kind, state, age, who has it and
   * when it is due. Notes, names and numbers are never read, and of the details only the kind's name, so nothing is
   * audited.
   */
  async listTasksWithoutNames(clinicId: string, opts: { status: 'open' | 'done'; limit: number; type?: TaskType }) {
    return withClinic(this.db, clinicId, async (tx) => {
      const rows = await tx.select().from(tasks)
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.status, opts.status), opts.type ? eq(tasks.type, opts.type) : undefined))
        .orderBy(...(opts.status === 'open' ? [desc(tasks.urgent), desc(tasks.createdAt)] : [desc(tasks.doneAt)]), desc(tasks.id))
        .limit(opts.limit);
      return rows.map((task) => ({
        id: task.id, number: task.number, type: task.type, status: task.status, callId: null, patientId: null, createdAt: task.createdAt,
        assigneeUserId: task.assigneeUserId, assignedByUserId: task.assignedByUserId, createdByUserId: task.createdByUserId, claimedAt: task.claimedAt, doneAt: task.doneAt, doneByUserId: task.doneByUserId, outcome: task.outcome,
        urgent: task.urgent, origin: task.origin, dueOn: task.dueOn, patientName: null, details: {} as Record<string, string>, custom: {} as Record<string, string>, followUp: null,
        notes: [] as { id: number; authorUserId: string; at: Date; body: string }[], kind: this.kindOf(clinicId, task.detailsEnc),
      }));
    });
  }

  /**
   * The queue with its details and notes decrypted; one audit row per task shown.
   * Filters run in the database, so a task that is not shown is not read or audited.
   * A search (`q`) writes one tasks.searched row with how many matched, never what was typed.
   */
  /**
   * `viewer` is the staff member reading, or the API key an MCP client reads with; the task.viewed rows are theirs.
   * status 'all' (a search only: the Cmd-K palette, RPT-batch-11-07-3-2) is open and done requests in one search with one
   * audit row: the open ones first, as the open queue sorts, then the done ones, newest closed first.
   */
  async listTasks(clinicId: string, opts: { status: 'open' | 'done' | 'all'; limit: number; type?: TaskType; assignee?: { userId: string } | 'unassigned'; q?: string; from?: Date; to?: Date; after?: TaskCursor; peek?: boolean }, viewer: string | { apiKeyId: string }) {
    const c = opts.after;
    // peek: one row past the page is read, to tell whether there is a next page; it is returned, never audited as seen
    const read1 = opts.peek ? opts.limit + 1 : opts.limit;
    // times to the millisecond, as a cursor carries them (a Date): the order and the next page agree to the row
    const ms = (col: typeof tasks.createdAt | typeof tasks.doneAt) => sql`date_trunc('milliseconds', ${col})`;
    // the next page, without words: the rows after the cursor in the order read (keyset, REV-2)
    const afterCursor = !c || opts.q ? undefined
      : opts.status === 'open' ? sql`(${tasks.urgent}::int, ${ms(tasks.createdAt)}, ${tasks.id}) < (${c.urgent ? 1 : 0}, ${c.createdAt}::timestamptz, ${c.id}::uuid)`
        : opts.status === 'done' ? sql`(${ms(tasks.doneAt)}, ${tasks.id}) < (${c.doneAt ?? c.createdAt}::timestamptz, ${c.id}::uuid)`
          : sql`(${ms(tasks.createdAt)}, ${tasks.id}) < (${c.createdAt}::timestamptz, ${c.id}::uuid)`;
    return withClinic(this.db, clinicId, async (tx) => {
      const filters = and(eq(tasks.clinicId, clinicId), opts.status === 'all' ? undefined : eq(tasks.status, opts.status), opts.type ? eq(tasks.type, opts.type) : undefined,
        opts.assignee === 'unassigned' ? isNull(tasks.assigneeUserId) : opts.assignee ? eq(tasks.assigneeUserId, opts.assignee.userId) : undefined,
        opts.from ? sql`${tasks.createdAt} >= ${opts.from}` : undefined, opts.to ? lt(tasks.createdAt, opts.to) : undefined, afterCursor);
      const read = (where: SQL | undefined, limit: number) => tx.select({ task: tasks, firstNameEnc: patients.firstNameEnc, lastNameEnc: patients.lastNameEnc, guardianNameEnc: patients.guardianNameEnc, phoneEnc: patients.phoneEnc, summary: callSummaries })
        .from(tasks).leftJoin(patients, eq(patients.id, tasks.patientId)).leftJoin(callSummaries, eq(callSummaries.callId, tasks.callId))
        .where(where)
        // the newest first: what just came in is what the front desk looks for
        // urgent ones lead the open queue
        .orderBy(...(opts.status === 'open' ? [desc(tasks.urgent), desc(ms(tasks.createdAt))] : opts.status === 'done' ? [desc(ms(tasks.doneAt))] : [desc(ms(tasks.createdAt))]), desc(tasks.id))
        .limit(limit);
      if (!opts.q) return this.taskViews(tx, clinicId, await read(filters, read1), viewer, opts.limit);
      // a search reads the newest TASK_SEARCH_SCAN and decrypts them, for words in the details and notes, which have no keys
      // (decision 7); a name, a phone's digits, the type or the number are found past that by their keys
      const keyed = this.taskKeys(tx, clinicId, opts.q);
      // open and done together read as many of each as one of them alone would
      const scan = opts.status === 'all' ? 2 * TASK_SEARCH_SCAN : TASK_SEARCH_SCAN;
      const openFirst = (a: { task: typeof tasks.$inferSelect }, b: { task: typeof tasks.$inferSelect }) => Number(b.task.urgent) - Number(a.task.urgent) || b.task.createdAt.getTime() - a.task.createdAt.getTime() || (b.task.id > a.task.id ? 1 : -1);
      const doneFirst = (a: { task: typeof tasks.$inferSelect }, b: { task: typeof tasks.$inferSelect }) => (b.task.doneAt?.getTime() ?? Infinity) - (a.task.doneAt?.getTime() ?? Infinity) || (b.task.id > a.task.id ? 1 : -1);
      const order = opts.status === 'open' ? openFirst : opts.status === 'done' ? doneFirst
        : (a: { task: typeof tasks.$inferSelect }, b: { task: typeof tasks.$inferSelect }) => Number(a.task.status === 'done') - Number(b.task.status === 'done') || (a.task.status === 'open' ? openFirst(a, b) : doneFirst(a, b));
      // the next page of a search: the rows after the cursor in the same order (REV-2)
      const mark = c ? { task: { ...({} as typeof tasks.$inferSelect), status: c.status, urgent: c.urgent, createdAt: new Date(c.createdAt), doneAt: c.doneAt ? new Date(c.doneAt) : null, id: c.id } } : null;
      const rows = [...new Map([...await read(filters, Math.max(opts.limit, scan)), ...(keyed ? await read(and(filters, keyed), scan) : [])].map((r) => [r.task.id, r])).values()]
        .filter((r) => !mark || (r.task.id !== mark.task.id && order(mark, r) < 0))
        .sort(order);
      const ctxOf = (col: string) => phiContext(clinicId, col);
      // a search also reads the notes of the rows it reads: what the team wrote on a request is something they search by
      const scannedNotes = rows.length
        ? await tx.select({ taskId: taskNotes.taskId, bodyEnc: taskNotes.bodyEnc }).from(taskNotes).where(and(eq(taskNotes.clinicId, clinicId), inArray(taskNotes.taskId, rows.map((r) => r.task.id))))
        : [];
      const matching = rows.filter((r) => taskMatches(opts.q!, {
        number: r.task.number,
        type: r.task.type,
        patientName: r.firstNameEnc && r.lastNameEnc ? `${this.cipher.decrypt(r.firstNameEnc, ctxOf('patients.first_name'))} ${this.cipher.decrypt(r.lastNameEnc, ctxOf('patients.last_name'))}` : '',
        owner: r.guardianNameEnc ? this.cipher.decrypt(r.guardianNameEnc, ctxOf('patients.guardian_name')) : null,
        phone: r.phoneEnc ? this.cipher.decrypt(r.phoneEnc, ctxOf('patients.phone')) : null,
        details: Object.values(JSON.parse(this.cipher.decrypt(r.task.detailsEnc, ctxOf('tasks.details'))) as Record<string, string>),
        notes: scannedNotes.filter((n) => n.taskId === r.task.id).map((n) => this.cipher.decrypt(n.bodyEnc, ctxOf('task_notes.body'))),
      }));
      // one row per search, with how many matched; each request shown is its own task.viewed below
      const actor = typeof viewer === 'string' ? actorOf(viewer) : `api_key:${viewer.apiKeyId}`;
      await tx.insert(auditLogs).values({ clinicId, actor, action: 'tasks.searched', entity: 'task', entityId: `matches:${matching.length}` });
      return this.taskViews(tx, clinicId, matching.slice(0, read1), viewer, opts.limit);
    });
  }

  /**
   * The requests a search can reach by keys, whatever their age: every word typed must be the request's number, part
   * of its type, the start or the sound of a word of its patient's or owner's name, or digits of the patient's phone
   * (the patient's search keys, searchKeyHashes). Null when a word can be none of these: it is looked for in the details
   * and notes of the newest requests only. What the keys find is still matched by taskMatches on the decrypted text.
   */
  private taskKeys(tx: Tx, clinicId: string, q: string): SQL | null {
    const has = (keys: string[]) => inArray(tasks.patientId, patientsWithKey(tx, this.cipher, clinicId, keys));
    const each = fold(q).split(/\s+/).filter(Boolean).map((w): SQL | undefined => {
      const asNumber = /^r-?(\d{1,9})$/.exec(w);
      if (asNumber) return eq(tasks.number, Number(asNumber[1]));
      const typed = w.replace(/\D/g, '');
      if (/^[\d()+.-]+$/.test(w) && typed) {
        return or(typed.length <= PHONE_PART_DIGITS ? eq(tasks.number, Number(typed)) : undefined,
          typed.length > PHONE_PART_DIGITS ? eq(patients.phoneHash, this.cipher.hash(phoneKey(clinicId, typed))) : has([phonePartKey(clinicId, typed)]));
      }
      const types = TASK_TYPES.filter((t) => (TASK_LABELS[t] ?? t).includes(w));
      const name = normalizeName(w).split(' ').filter(Boolean);
      return or(types.length ? inArray(tasks.type, types) : undefined, name.length ? and(...name.map((n) => has(nameWordKeys(clinicId, n)))) : undefined);
    });
    return each.every(Boolean) ? and(...each as SQL[])! : null;
  }

  /** Requests as staff see them: details and notes decrypted, one audit row per request shown. */
  private async taskViews(tx: Tx, clinicId: string, rows: { task: typeof tasks.$inferSelect; firstNameEnc: string | null; lastNameEnc: string | null; guardianNameEnc?: string | null; phoneEnc?: string | null; summary: typeof callSummaries.$inferSelect | null }[], viewer: string | { apiKeyId: string }, shown = rows.length) {
    const actor = typeof viewer === 'string' ? actorOf(viewer) : `api_key:${viewer.apiKeyId}`;
    const notes = rows.length
      ? await tx.select().from(taskNotes).where(and(eq(taskNotes.clinicId, clinicId), inArray(taskNotes.taskId, rows.map((r) => r.task.id)))).orderBy(taskNotes.createdAt, taskNotes.id)
      : [];
    // the Requests page reads again on every change to a request (and every 2 minutes): one row per person and request per five minutes
    for (const { task } of rows.slice(0, shown)) await recordView(tx, { clinicId, actor, action: 'task.viewed', entity: 'task', entityId: task.id, callId: task.callId }, 5);
    const ctx = (col: string) => phiContext(clinicId, col);
    const failed = rows.length ? await lastTextFailures(tx, clinicId, rows.map((r) => r.task.id)) : new Map<string, TextFailure>();
    return rows.map(({ task, firstNameEnc, lastNameEnc, summary }) => ({
      id: task.id, number: task.number, type: task.type, status: task.status, callId: task.callId, patientId: task.patientId, createdAt: task.createdAt,
      assigneeUserId: task.assigneeUserId, assignedByUserId: task.assignedByUserId, createdByUserId: task.createdByUserId, claimedAt: task.claimedAt, doneAt: task.doneAt, doneByUserId: task.doneByUserId, outcome: task.outcome,
      urgent: task.urgent, origin: task.origin, dueOn: task.dueOn,
      patientName: firstNameEnc && lastNameEnc
        ? `${this.cipher.decrypt(firstNameEnc, ctx('patients.first_name'))} ${this.cipher.decrypt(lastNameEnc, ctx('patients.last_name'))}`
        : null,
      details: JSON.parse(this.cipher.decrypt(task.detailsEnc, ctx('tasks.details'))) as Record<string, string>,
      custom: task.customEnc ? JSON.parse(this.cipher.decrypt(task.customEnc, ctx('tasks.custom'))) as Record<string, string> : {},
      // what the call's summary suggests staff do, for a request the assistant created
      followUp: summary ? decryptSummary(this.cipher, clinicId, summary).followUp : null,
      notes: notes.filter((n) => n.taskId === task.id).map((n) => ({ id: n.id, authorUserId: n.authorUserId, at: n.createdAt, body: this.cipher.decrypt(n.bodyEnc, ctx('task_notes.body')) })),
      // the request's latest text, when it was not sent (note 2026-11-16, demo findings 3: a failure after the panel closed went unseen)
      textProblem: failed.get(task.id) ?? null,
    }));
  }

  /**
   * Texts about requests that were not sent since `since`, newest first, each the latest of its kind on its request (a
   * later text of that kind that went clears it): the request's number and type, the text's state and why. No patient
   * data and nothing decrypted, so not audited. For the notice and Today's list that a failed text is never missed.
   * `total` is textsNotHandled over the same days: the one count Today and the Texts page both show (SMALL-2).
   */
  async textProblems(clinicId: string, since: Date): Promise<{ total: number; problems: { textId: string; taskId: string; number: number; type: string; taskStatus: 'open' | 'done'; status: string; failureReason: string | null; errorCode: string | null; at: Date }[] }> {
    return withClinic(this.db, clinicId, async (tx) => {
      // the latest text of its kind on its request, not sent, and nobody marked it handled (texts polish TX2): the
      // Texts page's "Needs handling" for refills, the same rule
      const where = and(eq(smsMessages.clinicId, clinicId), isNotNull(smsMessages.taskId), sql`${smsMessages.createdAt} >= ${since}`, textStatusWhere('needs_handling'));
      const total = await countNotHandled(tx, clinicId, since);
      const rows = await tx.select({ id: smsMessages.id, taskId: smsMessages.taskId, status: smsMessages.status, failureReason: smsMessages.failureReason, errorCode: smsMessages.errorCode, at: smsMessages.createdAt, number: tasks.number, type: tasks.type, taskStatus: tasks.status })
        .from(smsMessages).innerJoin(tasks, and(eq(tasks.clinicId, smsMessages.clinicId), eq(tasks.id, smsMessages.taskId)))
        .where(where).orderBy(desc(smsMessages.createdAt), desc(smsMessages.id)).limit(20);
      return { total, problems: rows.map((r) => ({ textId: r.id, taskId: r.taskId!, number: r.number, type: r.type, taskStatus: r.taskStatus, status: r.status, failureReason: r.failureReason, errorCode: r.errorCode, at: r.at })) };
    });
  }

  /** The clinic's own details on a request: the whole set, encrypted, audited without the values. */
  async setTaskFields(clinicId: string, taskId: string, values: Record<string, string>, userId: string): Promise<'saved' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const customEnc = Object.keys(values).length ? this.cipher.encrypt(JSON.stringify(values), phiContext(clinicId, 'tasks.custom')) : null;
      const [row] = await tx.update(tasks).set({ customEnc }).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId))).returning({ id: tasks.id, callId: tasks.callId });
      if (!row) return 'not_found';
      await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'task.fields.updated', entity: 'task', entityId: taskId, callId: row.callId });
      return 'saved';
    });
  }

  /**
   * Renamed dropdown choices carried to every record that has them (Settings, Fields and lists): each pet's or
   * patient's own details and each request's, read, renamed and written back, inside the settings save's
   * transaction so a rename is never saved without them. Records without a renamed choice are not written.
   * Returns how many of each changed.
   */
  async renameChoiceValues(tx: Tx, clinicId: string, fields: { customFields: CustomField[]; requestFields: CustomField[] },
    renamed: { customFields?: ChoiceRenames; requestFields?: ChoiceRenames }): Promise<{ patients: number; requests: number }> {
    const out = { patients: 0, requests: 0 };
    if (Object.keys(renamed.customFields ?? {}).length) {
      const ctx = phiContext(clinicId, 'patients.custom');
      const rows = await tx.select({ id: patients.id, customEnc: patients.customEnc }).from(patients)
        .where(and(eq(patients.clinicId, clinicId), isNull(patients.deletedAt), isNotNull(patients.customEnc)));
      for (const r of rows) {
        const next = withRenamedChoices(fields.customFields, JSON.parse(this.cipher.decrypt(r.customEnc!, ctx)) as Record<string, string>, renamed.customFields!);
        if (!next) continue;
        await tx.update(patients).set({ customEnc: this.cipher.encrypt(JSON.stringify(next), ctx) }).where(and(eq(patients.clinicId, clinicId), eq(patients.id, r.id)));
        out.patients++;
      }
    }
    if (Object.keys(renamed.requestFields ?? {}).length) {
      const ctx = phiContext(clinicId, 'tasks.custom');
      const rows = await tx.select({ id: tasks.id, customEnc: tasks.customEnc }).from(tasks).where(and(eq(tasks.clinicId, clinicId), isNotNull(tasks.customEnc)));
      for (const r of rows) {
        const next = withRenamedChoices(fields.requestFields, JSON.parse(this.cipher.decrypt(r.customEnc!, ctx)) as Record<string, string>, renamed.requestFields!);
        if (!next) continue;
        await tx.update(tasks).set({ customEnc: this.cipher.encrypt(JSON.stringify(next), ctx) }).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, r.id)));
        out.requests++;
      }
    }
    return out;
  }

  /**
   * A renamed kind of request carried to every request of that kind (note 2026-11-16, demo findings 3), the way
   * renamed dropdown choices are: each request's details read, its kind renamed and written back, inside the settings
   * save's transaction, with one audit row for the rename and how many requests it reached. Returns that number.
   */
  async renameRequestKinds(tx: Tx, clinicId: string, userId: string, renames: Record<string, string>): Promise<number> {
    if (!Object.keys(renames).length) return 0;
    const ctx = phiContext(clinicId, 'tasks.details');
    const rows = await tx.select({ id: tasks.id, detailsEnc: tasks.detailsEnc }).from(tasks).where(eq(tasks.clinicId, clinicId));
    let n = 0;
    for (const r of rows) {
      const details = JSON.parse(this.cipher.decrypt(r.detailsEnc, ctx)) as Record<string, string>;
      const to = details.topic !== undefined ? renames[details.topic] : undefined;
      if (!to) continue;
      await tx.update(tasks).set({ detailsEnc: this.cipher.encrypt(JSON.stringify({ ...details, topic: to }), ctx) }).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, r.id)));
      n++;
    }
    await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'clinic.request_kind.renamed', entity: 'clinic', entityId: clinicId, counts: { kinds: Object.keys(renames).length, requests: n } });
    return n;
  }

  /** Adds an internal note to a request. Notes are never edited or removed. */
  async addTaskNote(clinicId: string, taskId: string, userId: string, body: string): Promise<'added' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [task] = await tx.select({ id: tasks.id, callId: tasks.callId }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      if (!task) return 'not_found';
      await tx.insert(taskNotes).values({ clinicId, taskId, authorUserId: userId, bodyEnc: this.cipher.encrypt(body, phiContext(clinicId, 'task_notes.body')) });
      await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'task.note.added', entity: 'task', entityId: taskId, callId: task.callId });
      return 'added';
    });
  }

  /**
   * Marks an open request urgent or not, and sets or clears the day it is due. What is left out stays as it was.
   * Audited only when something changed: a new request written down as not urgent with no due day, or the same choice
   * made twice, writes no "changed" row (the audit log showed one under every request added at the desk).
   */
  async planTask(clinicId: string, taskId: string, plan: { urgent?: boolean; dueOn?: string | null }, userId: string): Promise<'planned' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const open = and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'open'));
      const [now] = await tx.select({ callId: tasks.callId, urgent: tasks.urgent, dueOn: tasks.dueOn }).from(tasks).where(open).for('update');
      if (!now) {
        const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
        return exists ? 'taken' : 'not_found';
      }
      const set = {
        ...(plan.urgent !== undefined && plan.urgent !== now.urgent ? { urgent: plan.urgent } : {}),
        ...(plan.dueOn !== undefined && (plan.dueOn ?? null) !== (now.dueOn ?? null) ? { dueOn: plan.dueOn } : {}),
      };
      if (Object.keys(set).length) {
        await tx.update(tasks).set(set).where(open);
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'task.planned', entity: 'task', entityId: taskId, callId: now.callId });
      }
      return 'planned';
    });
  }

  /** Gives an open request to a teammate, whoever holds it now. Owners and managers only; the caller checks the teammate's role. */
  async assignTask(clinicId: string, taskId: string, assigneeId: string, byUserId: string): Promise<'assigned' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const updated = await tx.update(tasks).set({ assigneeUserId: assigneeId, assignedByUserId: byUserId, claimedAt: new Date() })
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'open'))).returning({ id: tasks.id, number: tasks.number });
      if (updated.length) {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(byUserId), action: 'task.assigned', entity: 'task', entityId: taskId, counts: { number: updated[0]!.number } });
        return 'assigned';
      }
      const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      return exists ? 'taken' : 'not_found';
    });
  }

  /** How many tasks are open, for the badge in the menu. No patient data, so no audit row. */
  async openTaskCount(clinicId: string): Promise<number> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.status, 'open')));
      return row?.n ?? 0;
    });
  }

  /**
   * Gives a claimed task back to the queue. The holder can always release it; with
   * override (owners and admins), anyone's, for when the holder has gone home.
   */
  async releaseTask(clinicId: string, taskId: string, userId: string, override: boolean): Promise<'released' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const updated = await tx.update(tasks).set({ assigneeUserId: null, claimedAt: null })
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'open'),
          override ? sql`${tasks.assigneeUserId} is not null` : eq(tasks.assigneeUserId, userId)))
        .returning({ id: tasks.id, number: tasks.number });
      if (updated.length) {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: override ? 'task.released.override' : 'task.released', entity: 'task', entityId: taskId, counts: { number: updated[0]!.number } });
        return 'released';
      }
      const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      return exists ? 'taken' : 'not_found';
    });
  }

  /** Takes an open task. Fails if someone else already holds it, so two people never call the same patient back. */
  async claimTask(clinicId: string, taskId: string, userId: string): Promise<'claimed' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const updated = await tx.update(tasks).set({ assigneeUserId: userId, claimedAt: new Date() })
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'open'),
          or(isNull(tasks.assigneeUserId), eq(tasks.assigneeUserId, userId))))
        .returning({ id: tasks.id, number: tasks.number });
      if (updated.length) {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'task.claimed', entity: 'task', entityId: taskId, counts: { number: updated[0]!.number } });
        return 'claimed';
      }
      const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      return exists ? 'taken' : 'not_found';
    });
  }

  /** Closes a task, with what came of it. Anyone on staff can close an unclaimed task; a claimed one only by its holder. */
  async completeTask(clinicId: string, taskId: string, userId: string, outcome: TaskOutcome | null = null): Promise<'done' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const updated = await tx.update(tasks).set({ status: 'done', doneAt: new Date(), doneByUserId: userId, outcome })
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'open'),
          or(isNull(tasks.assigneeUserId), eq(tasks.assigneeUserId, userId))))
        .returning({ id: tasks.id, number: tasks.number, type: tasks.type, patientId: tasks.patientId, callId: tasks.callId });
      if (updated.length) {
        // an approval or a refusal of a refill is named in the log, with who made it
        const decision = updated[0]!.type === 'refill' && (outcome === 'refill_sent' || outcome === 'refill_ready' || outcome === 'refill_declined') ? `.${outcome}` : '';
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: `task.done${decision}`, entity: 'task', entityId: taskId, counts: { number: updated[0]!.number } });
        // checking a patient the assistant added makes them an ordinary patient
        const { type, patientId, callId } = updated[0]!;
        // getting back to the caller is the review the call was flagged for
        if (type === 'follow_up' && callId) {
          await tx.update(callSummaries).set({ reviewedAt: new Date(), reviewedByUserId: userId })
            .where(and(eq(callSummaries.callId, callId), isNull(callSummaries.reviewedAt)));
        }
        if (type === 'review' && outcome === 'details_confirmed' && patientId) {
          await tx.update(patients).set({ status: 'active' }).where(and(eq(patients.clinicId, clinicId), eq(patients.id, patientId)));
          await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'patient.confirmed', entity: 'patient', entityId: patientId });
        }
        return 'done';
      }
      const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      return exists ? 'taken' : 'not_found';
    });
  }

  /**
   * Opens a closed request again (REQ-3, batch 4b): back in the queue, unclaimed, with no outcome, as it was before it was
   * closed. Anyone who works requests may, whoever closed it; the close stays in its history (the audit log), and so does
   * this. What the close already did stays done: a text the caller was sent, a record confirmed, a review marked.
   */
  async reopenTask(clinicId: string, taskId: string, userId: string): Promise<'reopened' | 'taken' | 'not_found'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const updated = await tx.update(tasks).set({ status: 'open', doneAt: null, doneByUserId: null, outcome: null, assigneeUserId: null, assignedByUserId: null, claimedAt: null })
        .where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId), eq(tasks.status, 'done')))
        .returning({ id: tasks.id, number: tasks.number, callId: tasks.callId });
      if (updated.length) {
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: 'task.reopened', entity: 'task', entityId: taskId, counts: { number: updated[0]!.number }, ...(updated[0]!.callId ? { callId: updated[0]!.callId } : {}) });
        return 'reopened';
      }
      const [exists] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      return exists ? 'taken' : 'not_found';
    });
  }

  /**
   * A request's history, oldest first: what was done to it and by whom (the assistant, a teammate, the system), from the
   * audit log's rows about it. Views are left out (they are who read it, not what happened to it). Codes and times only:
   * no patient data, so reading it is not itself audited. Null when there is no such request at this clinic.
   */
  async taskHistory(clinicId: string, taskId: string): Promise<{ action: string; actor: string; at: Date }[] | null> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [task] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.clinicId, clinicId), eq(tasks.id, taskId)));
      if (!task) return null;
      return tx.select({ action: auditLogs.action, actor: auditLogs.actor, at: auditLogs.at }).from(auditLogs)
        .where(and(eq(auditLogs.clinicId, clinicId), eq(auditLogs.entity, 'task'), eq(auditLogs.entityId, taskId), sql`${auditLogs.action} <> 'task.viewed'`))
        .orderBy(auditLogs.at, auditLogs.id).limit(TASK_HISTORY_LIMIT);
    });
  }

  /**
   * What the assistant did since `from`, for the home screen: the phone calls it
   * answered (browser tests are staff trying it out, so they are left out) and the
   * requests it took. Times, outcomes and durations only; no patient data.
   */
  async activity(clinicId: string, from: Date) {
    return withClinic(this.db, clinicId, async (tx) => {
      const rows = await tx.select({ startedAt: calls.startedAt, outcome: calls.outcome, closeReason: calls.closeReason, voiceSeconds: calls.voiceSeconds, emergency: calls.emergencyFlag })
        .from(calls).where(and(eq(calls.clinicId, clinicId), eq(calls.channel, 'phone'), sql`${calls.startedAt} >= ${from}`));
      const requests = await tx.select({ createdAt: tasks.createdAt }).from(tasks)
        .innerJoin(calls, eq(calls.id, tasks.callId))
        .where(and(eq(tasks.clinicId, clinicId), eq(calls.channel, 'phone'), sql`${tasks.createdAt} >= ${from}`));
      return { calls: rows.map((r) => ({ ...r, voiceSeconds: r.voiceSeconds === null ? 0 : Number(r.voiceSeconds) })), requests: requests.map((r) => r.createdAt) };
    });
  }

  /**
   * Open requests nobody has claimed, newest first: type, kind and age only, so the home
   * screen shows them without reading patient data (of the details, only the kind's name: kindOf). `total` counts
   * them all, past the first `limit`.
   */
  async waitingTasks(clinicId: string, limit = 20) {
    return withClinic(this.db, clinicId, async (tx) => {
      const waiting = and(eq(tasks.clinicId, clinicId), eq(tasks.status, 'open'), isNull(tasks.assigneeUserId));
      // urgent ones first (a request taken during an emergency), as on the Requests page
      const rows = await tx.select({ id: tasks.id, number: tasks.number, type: tasks.type, createdAt: tasks.createdAt, callId: tasks.callId, urgent: tasks.urgent, origin: tasks.origin, detailsEnc: tasks.detailsEnc }).from(tasks)
        .where(waiting).orderBy(desc(tasks.urgent), desc(tasks.createdAt), desc(tasks.id)).limit(limit);
      const counts = await tx.select({ type: tasks.type, n: sql<number>`count(*)::int` }).from(tasks).where(waiting).groupBy(tasks.type);
      const byType = Object.fromEntries(counts.map((c) => [c.type, Number(c.n)]));
      return { tasks: rows.map(({ detailsEnc, ...t }) => ({ ...t, kind: this.kindOf(clinicId, detailsEnc) })), total: counts.reduce((n, c) => n + Number(c.n), 0), byType };
    });
  }

  /** Whether a record is this clinic's: an id only, no patient data, so no audit row. */
  async patientExists(clinicId: string, patientId: string): Promise<boolean> {
    return withClinic(this.db, clinicId, async (tx) => !!(await tx.select({ id: patients.id }).from(patients).where(and(eq(patients.clinicId, clinicId), eq(patients.id, patientId), isNull(patients.deletedAt)))).length);
  }

  /** Time held in [from, to) (booked, arrived or completed visits), for the open-slot search. No patient data, so no audit row. */
  async busy(clinicId: string, q: { from: Date; to: Date; except?: string }) {
    return withClinic(this.db, clinicId, (tx) => tx.select({ id: appointments.id, providerId: appointments.providerId, start: appointments.startsAt, end: appointments.endsAt, visitTypeId: appointments.visitTypeId })
      .from(appointments).where(and(eq(appointments.clinicId, clinicId), inArray(appointments.status, [...HOLDS_TIME]),
        lt(appointments.startsAt, q.to), sql`${appointments.endsAt} > ${q.from}`, q.except ? sql`${appointments.id} <> ${q.except}` : undefined)));
  }

  /**
   * When one patient is already booked in [from, to), other than `except` (the visit being moved): times only, for the
   * desk's open-slot search, so it never offers a time the booking or the move would then refuse as patient_busy (the
   * same rule: every status that holds time, any provider). No patient data, so no audit row.
   */
  async patientBusy(clinicId: string, patientId: string, q: { from: Date; to: Date; except?: string }): Promise<{ start: Date; end: Date }[]> {
    return withClinic(this.db, clinicId, (tx) => tx.select({ start: appointments.startsAt, end: appointments.endsAt })
      .from(appointments).where(and(eq(appointments.clinicId, clinicId), eq(appointments.patientId, patientId), inArray(appointments.status, [...HOLDS_TIME]),
        lt(appointments.startsAt, q.to), sql`${appointments.endsAt} > ${q.from}`, q.except ? sql`${appointments.id} <> ${q.except}` : undefined)));
  }

  /**
   * Booked visits that start in [from, to), with their ids and whether they were squeezed in outside the hours: what a
   * change of hours is checked against (strandedReason). No patient data, so no audit row.
   */
  async bookedAhead(clinicId: string, q: { from: Date; to: Date }, within?: Tx): Promise<{ id: string; providerId: string; start: Date; end: Date; overrideReason: string | null }[]> {
    const read = (tx: Tx) => tx.select({ id: appointments.id, providerId: appointments.providerId, start: appointments.startsAt, end: appointments.endsAt, overrideReason: appointments.overrideReason })
      .from(appointments).where(and(eq(appointments.clinicId, clinicId), eq(appointments.status, 'booked'), sql`${appointments.startsAt} >= ${q.from}`, lt(appointments.startsAt, q.to)))
      .orderBy(asc(appointments.startsAt), asc(appointments.id));
    return within ? read(within) : withClinic(this.db, clinicId, read);
  }

  /**
   * Who a patient may be booked with: their date of birth, whether they are new and a pet's kind of animal, for the
   * open-slot search. Only the kind leaves the API (the vets who see it are named by it), so no audit row (opening the
   * patient to book them is audited already).
   */
  async bookingFit(clinicId: string, patientId: string): Promise<{ dob: string; isNew: boolean; species: string | null } | null> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [r] = await tx.select({ dobEnc: patients.dobEnc, status: patients.status, speciesEnc: patients.speciesEnc }).from(patients).where(and(eq(patients.clinicId, clinicId), eq(patients.id, patientId)));
      return r ? {
        dob: this.cipher.decrypt(r.dobEnc, phiContext(clinicId, 'patients.dob')), isNew: r.status === 'new',
        species: r.speciesEnc ? this.cipher.decrypt(r.speciesEnc, phiContext(clinicId, 'patients.species')) : null,
      } : null;
    });
  }

  async settings(clinicId: string): Promise<unknown | null> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [row] = await tx.select({ config: clinics.config }).from(clinics).where(eq(clinics.id, clinicId));
      return row?.config ?? null;
    });
  }

  /** The settings with their version: one more on every save, so a save made from an older copy can be refused. */
  async settingsVersioned(clinicId: string): Promise<{ config: unknown; version: number; updatedAt: Date | null; updatedBy: string | null } | null> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [row] = await tx.select({ config: clinics.config, version: clinics.configVersion, updatedAt: clinics.configUpdatedAt, updatedBy: clinics.configUpdatedBy })
        .from(clinics).where(eq(clinics.id, clinicId));
      return row ?? null;
    });
  }

  /**
   * Reads the clinic's settings, applies a change and saves it, with the row locked so
   * two people editing doctors at once cannot undo each other. `change` returns the
   * validated config to save, or a value to hand back without saving.
   */
  async updateSettings<T>(clinicId: string, userId: string, action: string, entityId: string,
    change: (current: unknown, tx: Tx) => SettingsChange<T> | Promise<SettingsChange<T>>): Promise<T | null> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [row] = await tx.select({ config: clinics.config }).from(clinics).where(eq(clinics.id, clinicId)).for('update');
      if (!row) return null;
      const out = await change(row.config, tx);
      if ('save' in out) {
        await tx.update(clinics).set({ name: out.save.name, timezone: out.save.timezone, config: out.save, ...bump(userId) }).where(eq(clinics.id, clinicId));
        await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action, entity: 'clinic', entityId });
      }
      return out.result;
    });
  }

  /** Booked visits still to come with a provider: a provider with any cannot be removed. Inside `updateSettings`, pass its transaction. */
  async upcomingForProvider(clinicId: string, providerId: string, now: Date, within?: Tx): Promise<number> {
    const count = async (tx: Tx) => {
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(appointments)
        .where(and(eq(appointments.clinicId, clinicId), eq(appointments.providerId, providerId), eq(appointments.status, 'booked'), sql`${appointments.startsAt} >= ${now}`)) as [{ n: number }];
      return n;
    };
    return within ? count(within) : withClinic(this.db, clinicId, count);
  }

  /**
   * A provider's booked visits still to come, for a handover to another vet: ids, type and
   * times, and whether the owner could get a text about it (agreed to texts, a number on
   * file). Nothing is decrypted, so no audit row.
   */
  async handoverVisits(clinicId: string, providerId: string, now: Date): Promise<{ appointmentId: string; visitTypeId: string; start: Date; end: Date; textable: boolean }[]> {
    return withClinic(this.db, clinicId, async (tx) => (await tx.select({ id: appointments.id, visitTypeId: appointments.visitTypeId, start: appointments.startsAt, end: appointments.endsAt, consent: patients.smsConsentAt, phone: patients.phoneEnc })
      .from(appointments).innerJoin(patients, eq(patients.id, appointments.patientId))
      .where(and(eq(appointments.clinicId, clinicId), eq(appointments.providerId, providerId), eq(appointments.status, 'booked'), sql`${appointments.startsAt} >= ${now}`))
      .orderBy(appointments.startsAt)).map((r) => ({ appointmentId: r.id, visitTypeId: r.visitTypeId, start: r.start, end: r.end, textable: !!r.consent && !!r.phone })));
  }

  /** Every visit with a provider, past or to come, in any state: a provider something still points at is kept in the settings. Inside `updateSettings`, pass its transaction. */
  async visitsWithProvider(clinicId: string, providerId: string, within?: Tx): Promise<number> {
    const count = async (tx: Tx) => {
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(appointments)
        .where(and(eq(appointments.clinicId, clinicId), eq(appointments.providerId, providerId))) as [{ n: number }];
      return n;
    };
    return within ? count(within) : withClinic(this.db, clinicId, count);
  }

  /**
   * Saves a validated ClinicConfig. The caller checks that the id and phone numbers are
   * unchanged. With `expectedVersion`, it saves only over that version: someone else's
   * save in between is a conflict, and nothing is written.
   */
  async saveSettings(clinicId: string, config: { name: string; timezone: string }, userId: string, action = 'clinic.settings.updated', opts: { expectedVersion?: number; also?: (tx: Tx) => Promise<unknown> } = {}):
    Promise<{ status: 'saved'; version: number } | { status: 'conflict' }> {
    return withClinic(this.db, clinicId, async (tx) => {
      const match = opts.expectedVersion === undefined ? eq(clinics.id, clinicId) : and(eq(clinics.id, clinicId), eq(clinics.configVersion, opts.expectedVersion));
      const [row] = await tx.update(clinics).set({ name: config.name, timezone: config.timezone, config, ...bump(userId) }).where(match).returning({ version: clinics.configVersion });
      if (!row) return { status: 'conflict' as const };
      await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action, entity: 'clinic', entityId: clinicId });
      // what goes with the save, in its transaction (a renamed kind of request carried to its requests)
      if (opts.also) await opts.also(tx);
      return { status: 'saved' as const, version: row.version };
    });
  }

  /**
   * The texts about one call, request or visit; to one pet's or patient's household (every text to the number on its
   * record, plus any filed under it); or the clinic's newest, all or only those not sent. Newest first: 20, or 50 for the
   * clinic's list. Each with its kind, state, the words that went out (decrypted, while the clinic keeps call records),
   * what it belongs to (the request's number, the visit's start, the pet's name) and, for a household, the number's last
   * four digits. Every read is audited as a view of caller data (texts.viewed, by what was read), folded per person and
   * five minutes like other views.
   */
  async texts(clinicId: string, filter: { callId?: string; taskId?: string; patientId?: string; appointmentId?: string; recent?: boolean; status?: 'all' | 'not_sent' }, userId?: string) {
    return withClinic(this.db, clinicId, async (tx) => {
      let last4: string | null = null;
      let where: SQL | undefined;
      if (filter.patientId) {
        const [p] = await tx.select({ phoneEnc: patients.phoneEnc }).from(patients).where(and(eq(patients.clinicId, clinicId), eq(patients.id, filter.patientId)));
        const phone = p?.phoneEnc ? this.cipher.decrypt(p.phoneEnc, phiContext(clinicId, 'patients.phone')) : null;
        last4 = phone ? phone.replace(/\D/g, '').slice(-4) : null;
        // the household: every text to the number on the record, and any filed under this record
        where = phone ? or(eq(smsMessages.toHash, smsNumberHash(this.cipher, clinicId, phone)), eq(smsMessages.patientId, filter.patientId)) : eq(smsMessages.patientId, filter.patientId);
      } else if (filter.callId) where = eq(smsMessages.callId, filter.callId);
      else if (filter.taskId) where = eq(smsMessages.taskId, filter.taskId);
      else if (filter.appointmentId) where = eq(smsMessages.appointmentId, filter.appointmentId);
      else if (filter.recent) where = filter.status === 'not_sent' ? inArray(smsMessages.status, [...TEXT_FAILED]) : undefined;
      else where = sql`false`;
      const rows = await this.textRows(tx, clinicId, where, filter.recent ? 50 : 20);
      if (userId) {
        const [entity, entityId] = filter.patientId ? ['patient', filter.patientId] : filter.callId ? ['call', filter.callId] : filter.taskId ? ['task', filter.taskId] : filter.appointmentId ? ['appointment', filter.appointmentId] : ['clinic', clinicId];
        await recordView(tx, { clinicId, actor: actorOf(userId), action: filter.patientId ? 'patient.texts.viewed' : 'texts.viewed', entity, entityId: entityId!, ...(filter.callId ? { callId: filter.callId } : {}) }, 5);
      }
      return { rows, last4 };
    }).then(({ rows, last4 }) => this.textViews(clinicId, rows, { last4, fullName: !!filter.recent }));
  }

  /** Texts with what they belong to (the request's number, the visit's start, the pet), newest first. */
  private textRows(tx: Tx, clinicId: string, where: SQL | undefined, limit: number) {
    return tx.select({ m: smsMessages, taskNumber: tasks.number, taskStatus: tasks.status, appointmentStartsAt: appointments.startsAt, firstNameEnc: patients.firstNameEnc, lastNameEnc: patients.lastNameEnc, guardianNameEnc: patients.guardianNameEnc, phoneEnc: patients.phoneEnc })
      .from(smsMessages)
      .leftJoin(tasks, and(eq(tasks.clinicId, smsMessages.clinicId), eq(tasks.id, smsMessages.taskId)))
      .leftJoin(appointments, and(eq(appointments.clinicId, smsMessages.clinicId), eq(appointments.id, smsMessages.appointmentId)))
      .leftJoin(patients, and(eq(patients.clinicId, smsMessages.clinicId), eq(patients.id, smsMessages.patientId)))
      .where(and(eq(smsMessages.clinicId, clinicId), where)).orderBy(desc(smsMessages.createdAt), desc(smsMessages.id)).limit(limit);
  }

  /**
   * Texts as staff see them: the words decrypted, the pet each is about by its first name ("about Bella", texts polish
   * TX4) and, in the clinic's lists, its full name and owner; who marked one not sent as handled.
   */
  private async textViews(clinicId: string, rows: Awaited<ReturnType<FrontDeskRepository['textRows']>>, opts: { last4?: string | null; fullName?: boolean; owner?: boolean }) {
    const ctx = (col: string) => phiContext(clinicId, col);
    const names = await staffNames(this.db, clinicId, rows.flatMap(({ m }) => (m.handledBy ? [m.handledBy] : [])));
    return rows.map(({ m: r, taskNumber, taskStatus, appointmentStartsAt, firstNameEnc, lastNameEnc, guardianNameEnc, phoneEnc }) => {
      const first = firstNameEnc ? this.cipher.decrypt(firstNameEnc, ctx('patients.first_name')) : null;
      const phone = opts.owner && phoneEnc ? this.cipher.decrypt(phoneEnc, ctx('patients.phone')) : null;
      return {
        id: r.id, template: r.template, kind: r.kind, status: r.status, failureReason: r.failureReason, errorCode: r.errorCode, language: r.language,
        callId: r.callId, createdAt: r.createdAt, sentAt: r.sentAt, deliveredAt: r.deliveredAt, consentAtMs: r.consentAtMs,
        toLast4: opts.last4 !== undefined ? opts.last4 : phone ? phone.replace(/\D/g, '').slice(-4) : null,
        body: r.bodyEnc ? this.cipher.decrypt(r.bodyEnc, ctx('sms_messages.body')) : null,
        taskId: r.taskId, taskNumber: taskNumber ?? null, taskStatus: taskStatus ?? null, appointmentId: r.appointmentId, appointmentStartsAt: appointmentStartsAt ?? null, patientId: r.patientId,
        patientName: opts.fullName && first ? first + (lastNameEnc ? ` ${this.cipher.decrypt(lastNameEnc, ctx('patients.last_name'))}` : '') : null,
        patientFirstName: first,
        ownerName: opts.owner && guardianNameEnc ? this.cipher.decrypt(guardianNameEnc, ctx('patients.guardian_name')) : null,
        handledAt: r.handledAt, handledBy: r.handledBy ? names.get(r.handledBy) ?? null : null,
      };
    });
  }

  /**
   * The Texts page (texts polish TX3): the clinic's texts, newest first, a page at a time, by status (sent, not sent,
   * not sent and nobody has handled it), kind, clinic-local days and a search: every word typed must be a request's
   * number (R-12), the start or sound of a word of the pet's or owner's name, or digits of their number (the last four).
   * A name or number finds the household's texts too (every text to the number on the record). Audited as one view.
   */
  async searchTexts(clinicId: string, q: { search?: string; status?: TextStatusFilter; templates?: readonly string[]; from?: Date; to?: Date; before?: { at: Date; id: string }; limit: number }, userId: string) {
    const rows = await withClinic(this.db, clinicId, async (tx) => {
      const words = q.search ? await this.textSearch(tx, clinicId, q.search) : undefined;
      const where = and(
        textStatusWhere(q.status),
        q.templates?.length ? inArray(smsMessages.template, [...q.templates]) : undefined,
        q.from ? sql`${smsMessages.createdAt} >= ${q.from}` : undefined,
        q.to ? sql`${smsMessages.createdAt} < ${q.to}` : undefined,
        q.before ? sql`(${smsMessages.createdAt}, ${smsMessages.id}) < (${q.before.at}, ${q.before.id}::uuid)` : undefined,
        words,
      );
      const rows = await this.textRows(tx, clinicId, where, q.limit + 1);
      await recordView(tx, { clinicId, actor: actorOf(userId), action: 'texts.viewed', entity: 'clinic', entityId: clinicId }, 5);
      return rows;
    });
    // the names of who handled them read outside the transaction: one connection at a time in tests
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return { texts: await this.textViews(clinicId, page, { fullName: true, owner: true }), next: rows.length > q.limit && last ? { at: last.m.createdAt, id: last.m.id } : null };
  }

  /** What a search finds, as one condition: each word a request number, a name or digits of a number. Nothing found: false. */
  private async textSearch(tx: Tx, clinicId: string, search: string): Promise<SQL> {
    const each: SQL[] = [];
    for (const w of fold(search).split(/\s+/).filter(Boolean)) {
      const asNumber = /^r-?(\d{1,9})$/.exec(w);
      if (asNumber) { each.push(eq(tasks.number, Number(asNumber[1]))); continue; }
      const typed = w.replace(/\D/g, '');
      const digits = /^[\d()+.-]+$/.test(w) && !!typed;
      const keys = digits ? [phonePartKey(clinicId, typed.slice(-PHONE_PART_DIGITS))] : normalizeName(w).split(' ').filter(Boolean).flatMap((n) => nameWordKeys(clinicId, n));
      const found = keys.length ? await tx.select({ id: patients.id, phoneEnc: patients.phoneEnc }).from(patients)
        .where(and(eq(patients.clinicId, clinicId), inArray(patients.id, patientsWithKey(tx, this.cipher, clinicId, keys)))).limit(500) : [];
      // the household: texts filed under the record, and texts to the number on it
      const hashes = [...new Set(found.flatMap((p) => (p.phoneEnc ? [smsNumberHash(this.cipher, clinicId, this.cipher.decrypt(p.phoneEnc, phiContext(clinicId, 'patients.phone')))] : [])))];
      const byPatient = found.length ? or(inArray(smsMessages.patientId, found.map((p) => p.id)), hashes.length ? inArray(smsMessages.toHash, hashes) : undefined) : undefined;
      const byNumber = digits && typed.length <= 9 ? eq(tasks.number, Number(typed)) : undefined;
      each.push(or(byPatient, byNumber) ?? sql`false`);
    }
    return and(...each) ?? sql`true`;
  }

  /** Today's and the last 7 days' texts, sent and not sent, and the texts of the 7 days not sent that nobody has handled, of every kind (the Texts page's strip). */
  async textSummary(clinicId: string, since: { today: Date; week: Date }) {
    return withClinic(this.db, clinicId, async (tx) => {
      const failed = sql`${smsMessages.status} in ('not_sent', 'failed', 'undelivered')`;
      const [row] = await tx.select({
        todaySent: sql<number>`count(*) filter (where ${smsMessages.createdAt} >= ${since.today} and not (${failed}))::int`,
        todayNotSent: sql<number>`count(*) filter (where ${smsMessages.createdAt} >= ${since.today} and ${failed})::int`,
        weekSent: sql<number>`count(*) filter (where not (${failed}))::int`,
        weekNotSent: sql<number>`count(*) filter (where ${failed})::int`,
      }).from(smsMessages).where(and(eq(smsMessages.clinicId, clinicId), sql`${smsMessages.createdAt} >= ${since.week}`));
      // the same count Today shows, over the same days (SMALL-2)
      return { today: { sent: row!.todaySent, notSent: row!.todayNotSent }, week: { sent: row!.weekSent, notSent: row!.weekNotSent }, needsHandling: await countNotHandled(tx, clinicId, since.week) };
    });
  }

  /**
   * A text not sent marked handled (someone called the owner instead), or back to not handled: it leaves Today and the
   * notice, with who and when. Audited (sms.handled, sms.unhandled). Only a text that was not sent.
   */
  async markTextHandled(clinicId: string, textId: string, handled: boolean, userId: string): Promise<'done' | 'not_found' | 'was_sent'> {
    return withClinic(this.db, clinicId, async (tx) => {
      const [row] = await tx.select({ status: smsMessages.status, handledAt: smsMessages.handledAt, callId: smsMessages.callId }).from(smsMessages).where(and(eq(smsMessages.clinicId, clinicId), eq(smsMessages.id, textId)));
      if (!row) return 'not_found';
      if (!TEXT_FAILED.has(row.status)) return 'was_sent';
      if (!!row.handledAt === handled) return 'done';
      await tx.update(smsMessages).set(handled ? { handledAt: new Date(), handledBy: userId } : { handledAt: null, handledBy: null }).where(and(eq(smsMessages.clinicId, clinicId), eq(smsMessages.id, textId)));
      await tx.insert(auditLogs).values({ clinicId, actor: actorOf(userId), action: handled ? 'sms.handled' : 'sms.unhandled', entity: 'sms', entityId: textId, ...(row.callId ? { callId: row.callId } : {}) });
      return 'done';
    });
  }

  /**
   * Since when this database keeps the words of each text: when migration 0059 (text bodies) was applied. A sent text
   * from before then has no words to show (texts polish TX5), and says so with this date. Null if it cannot be read.
   */
  async wordsKeptSince(): Promise<Date | null> {
    if (this.keptSince !== undefined) return this.keptSince;
    // through a function (migration 0063): the services' role may not read schema_migrations itself
    const res = await this.db.execute(sql`select text_words_kept_since() as applied_at`).catch(() => null);
    const at = (res?.rows[0] as { applied_at?: string | Date | null } | undefined)?.applied_at;
    this.keptSince = at ? new Date(at) : null;
    return this.keptSince;
  }
  private keptSince: Date | null | undefined;

  /** Newest first. Pages by id, not time: one request can write several rows with the same timestamp. */
  /**
   * The audit log, newest first. A row about one request carries the request's number in its counts ({ number: 5 }),
   * read from the request itself, so every row names it as the team does ("Request R-5"): only the row that created it
   * stored the number, and views, claims and changes read as a bare "Request".
   */
  async auditTrail(clinicId: string, opts: { beforeId?: number; limit: number; actions?: string[]; any?: { actions: string[]; actors: string[]; entities: string[]; text: string } }) {
    // a search (D4): any of the codes the page found for the words, or the words themselves in the codes; R-12 by its number
    const like = opts.any ? `%${opts.any.text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : '';
    const request = opts.any ? /^r-?(\d{1,9})$/i.exec(opts.any.text.replace(/\s+/g, '')) : null;
    const anyOf = opts.any ? or(
      opts.any.actions.length ? inArray(auditLogs.action, opts.any.actions) : undefined,
      opts.any.actors.length ? inArray(auditLogs.actor, opts.any.actors) : undefined,
      opts.any.entities.length ? inArray(auditLogs.entity, opts.any.entities) : undefined,
      sql`lower(${auditLogs.action}) like ${like}`, sql`lower(${auditLogs.entity}) like ${like}`,
      request ? sql`(${auditLogs.entity} = 'task' and (${auditLogs.counts}->>'number' = ${request[1]} or ${auditLogs.entityId} in (select t.id::text from tasks t where t.clinic_id = ${clinicId} and t.number = ${Number(request[1])})))` : undefined,
    ) : undefined;
    return withClinic(this.db, clinicId, async (tx) => {
      const rows = await tx.select({
        id: auditLogs.id, at: auditLogs.at, actor: auditLogs.actor, action: auditLogs.action,
        entity: auditLogs.entity, entityId: auditLogs.entityId, callId: auditLogs.callId, counts: auditLogs.counts,
      }).from(auditLogs)
        .where(and(eq(auditLogs.clinicId, clinicId), opts.beforeId ? lt(auditLogs.id, opts.beforeId) : undefined,
          opts.actions?.length ? inArray(auditLogs.action, opts.actions) : undefined, anyOf))
        .orderBy(desc(auditLogs.id)).limit(opts.limit);
      const ids = [...new Set(rows.filter((r) => r.entity === 'task' && r.counts?.number === undefined && r.entityId && UUID.test(r.entityId)).map((r) => r.entityId!))];
      const numbers = new Map(ids.length
        ? (await tx.select({ id: tasks.id, number: tasks.number }).from(tasks).where(and(eq(tasks.clinicId, clinicId), inArray(tasks.id, ids)))).map((t) => [t.id, t.number])
        : []);
      return rows.map((r) => {
        const number = r.entity === 'task' && r.entityId ? numbers.get(r.entityId) : undefined;
        return number === undefined ? r : { ...r, counts: { ...r.counts, number } };
      });
    });
  }

}
