// SPDX-License-Identifier: AGPL-3.0-only
import { callCost, callPath, type CallQuality, type DigestCall, type EmergencyResult, type ModelTokens, type VoiceEngineName, type VoiceFlow } from '@attendra/core';
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { type Database, withClinic } from '../client';
import { type PhiCipher, phiContext } from '../crypto';
import { auditLogs, callActions, callCosts, calls, callSearchKeys, callSegments, clinics, phoneNumbers, smsMessages, webhookDeliveries } from '../schema';
import { callEventsIn, DAY_CALLS_MAX, refusalsIn } from './call-events';
import { phoneParts, searchHash } from './patients';

/** What a caller's number is hashed as, per clinic: the last 10 digits, so +1 and spacing do not matter. */
export const callerKey = (clinicId: string, number: string) => `${clinicId}|${number.replace(/\D/g, '').slice(-10)}`;
/** One run of digits of a caller's number, for the Calls search (migration 0049). Its own form, so it never equals a patient's key. */
export const callerPartKey = (clinicId: string, digits: string) => `${clinicId}|call-digits|${digits}`;
/** The keyed digit runs a call is found by: the same runs as a patient's phone (phoneParts), each once and sorted. */
export const callerSearchKeys = (cipher: PhiCipher, clinicId: string, number: string) =>
  [...new Set(phoneParts(number).map((d) => searchHash(cipher, callerPartKey(clinicId, d))))].sort();

/** Actor on the audit rows the call record writes: the voice service, not a person. */
const SYSTEM = 'system';

/** The call record: transcript segments, every tool action, and the close-out. Opening and closing are audited; the close records how many lines and steps the call wrote. */
export class CallRepository {
  constructor(private readonly db: Database, private readonly cipher: PhiCipher) {}

  /** One row per OpenAI session. A second accept for the same session returns the first call. */
  /**
   * `startedBy` is the staff member behind a browser test call: the audit row is
   * written in the same transaction, so no test call exists without one.
   * `calledAsLast4` is the last four digits of the number a browser test call was
   * started as ("Call as"): kept on the call and audited with it, never the number
   * itself, and refused on anything but a browser test call.
   */
  /** `how`: the engine that took the call and how its turns are answered (migration 0045); the session id is the engine's own. */
  async open(clinicId: string, openaiSessionId: string, fromNumber: string | null, channel: 'phone' | 'web' = 'phone', startedBy?: string, calledAsLast4?: string | null,
    how: { engine?: VoiceEngineName; voiceFlow?: VoiceFlow } = {}): Promise<string> {
    if (calledAsLast4 && (channel !== 'web' || !startedBy || fromNumber)) throw new Error('only a browser test call is started as a number');
    if (calledAsLast4 && !/^\d{4}$/.test(calledAsLast4)) throw new Error('called as: the last four digits only');
    return withClinic(this.db, clinicId, async (tx) => {
      const fromHash = fromNumber ? this.cipher.hash(callerKey(clinicId, fromNumber)) : null;
      const fromEnc = fromNumber ? this.cipher.encrypt(fromNumber, phiContext(clinicId, 'calls.from')) : null;
      const [row] = await tx.insert(calls).values({ clinicId, openaiSessionId, engineSessionId: openaiSessionId, engine: how.engine ?? null, voiceFlow: how.voiceFlow ?? null, fromHash, fromEnc, channel, calledAsLast4: calledAsLast4 || null }).onConflictDoNothing().returning({ id: calls.id });
      if (row) {
        // so the Calls search finds it by any few digits of the number (migration 0049)
        if (fromNumber) await tx.insert(callSearchKeys).values(callerSearchKeys(this.cipher, clinicId, fromNumber).map((key) => ({ clinicId, key, callId: row.id })));
        await tx.insert(auditLogs).values(startedBy
          ? { clinicId, actor: `user:${startedBy}`, action: 'call.test.started', entity: 'call', entityId: row.id, callId: row.id }
          : { clinicId, actor: SYSTEM, action: 'call.opened', entity: 'call', entityId: row.id, callId: row.id });
        if (calledAsLast4) await tx.insert(auditLogs).values({ clinicId, actor: `user:${startedBy}`, action: 'call.test.called_as', entity: 'call', entityId: row.id, callId: row.id });
        return row.id;
      }
      const [existing] = await tx.select({ id: calls.id }).from(calls).where(eq(calls.openaiSessionId, openaiSessionId));
      // RLS hides a session that belongs to another clinic; that is a routing bug, not a retry
      if (!existing) throw new Error('session id already used by another clinic');
      return existing.id;
    });
  }

  async appendSegment(clinicId: string, callId: string, s: { speaker: 'caller' | 'agent'; text: string; startMs: number; endMs: number }) {
    await withClinic(this.db, clinicId, async (tx) => {
      await tx.insert(callSegments).values({
        clinicId, callId, speaker: s.speaker, textEnc: this.cipher.encrypt(s.text, phiContext(clinicId, 'call_segments.text')), startMs: s.startMs, endMs: s.endMs,
      });
    });
  }

  /**
   * One tool action. `patientId` is the caller the agent has verified by name and
   * date of birth, when it has; it links the call to that patient in the same
   * transaction, so a patient's calls can be listed. A link is never replaced.
   */
  async recordAction(clinicId: string, callId: string, a: { tool: string; argsRedacted: unknown; result: unknown; taskRevision: number; patientId?: string | null }) {
    const { patientId, ...action } = a;
    await withClinic(this.db, clinicId, async (tx) => {
      await tx.insert(callActions).values({ clinicId, callId, ...action });
      if (patientId) await tx.update(calls).set({ patientId }).where(and(eq(calls.id, callId), eq(calls.clinicId, clinicId), isNull(calls.patientId)));
    });
  }

  /**
   * `usage`: the tokens each text model used on the call, for its cost row. The cost is worked out here, from the call's
   * own engine, channel and texts, with the rates table in core (`callCost`), so every engine's calls are counted alike.
   */
  async close(clinicId: string, callId: string, c: { reason: string; voiceSeconds: number | null; outcome: string; emergency: boolean; emergencyResult?: string | null; language?: string; quality?: CallQuality; usage?: { models: Record<string, ModelTokens>; fastTier?: boolean; engineUsd?: number } }) {
    await withClinic(this.db, clinicId, async (tx) => {
      await tx.update(calls).set({
        endedAt: new Date(), closeReason: c.reason, voiceSeconds: c.voiceSeconds === null ? null : c.voiceSeconds.toFixed(2),
        outcome: c.outcome, emergencyFlag: c.emergency, ...(c.language ? { language: c.language } : {}),
        ...(c.emergencyResult ? { emergencyResult: c.emergencyResult as EmergencyResult } : {}),
        ...(c.quality ? { firstAudioMs: c.quality.firstAudioMs, stalls: c.quality.stalls, answerTimeouts: c.quality.answerTimeouts } : {}),
        // how the call went for the caller (0055): only when the runner measured it, so an engine that cannot leaves null
        ...(c.quality?.maxGapMs !== undefined ? { maxGapMs: c.quality.maxGapMs } : {}),
        ...(c.quality?.repeatedQuestions !== undefined ? { repeatedQuestions: c.quality.repeatedQuestions } : {}),
      }).where(and(eq(calls.id, callId), eq(calls.clinicId, clinicId)));
      // what the call wrote, as counts on one row: a row per line or step would bury staff access in the log
      const [lines] = await tx.select({ n: sql<number>`count(*)::int` }).from(callSegments).where(and(eq(callSegments.clinicId, clinicId), eq(callSegments.callId, callId)));
      const [actions] = await tx.select({ n: sql<number>`count(*)::int` }).from(callActions).where(and(eq(callActions.clinicId, clinicId), eq(callActions.callId, callId)));
      await tx.insert(auditLogs).values({ clinicId, actor: SYSTEM, action: 'call.closed', entity: 'call', entityId: callId, callId, counts: { lines: lines!.n, actions: actions!.n } });
      // what it cost: texts that went out (any kind; not the ones refused before the carrier), the engine's minutes, the tokens
      const [row] = await tx.select({ engine: calls.engine, channel: calls.channel }).from(calls).where(and(eq(calls.id, callId), eq(calls.clinicId, clinicId)));
      const [texts] = await tx.select({ n: sql<number>`count(*)::int` }).from(smsMessages).where(and(eq(smsMessages.clinicId, clinicId), eq(smsMessages.callId, callId), sql`${smsMessages.status} <> 'not_sent'`));
      const cost = callCost({ engine: row?.engine ?? 'gpt-live', channel: row?.channel ?? 'phone', voiceSeconds: c.voiceSeconds, models: c.usage?.models ?? {}, fastTier: c.usage?.fastTier, texts: texts?.n ?? 0, engineUsd: c.usage?.engineUsd });
      const values = {
        engine: cost.engine, voiceSeconds: cost.voiceSeconds === null ? null : cost.voiceSeconds.toFixed(2), voiceUsd: String(cost.voiceUsd), modelTokens: cost.modelTokens,
        modelUsd: String(cost.modelUsd), texts: cost.texts, textsUsd: String(cost.textsUsd), telephonyUsd: String(cost.telephonyUsd), totalUsd: String(cost.totalUsd), ratesVersion: cost.ratesVersion,
      };
      await tx.insert(callCosts).values({ callId, clinicId, ...values }).onConflictDoUpdate({ target: callCosts.callId, set: values });
    });
  }
}

/**
 * Fills the digit keys of migration 0049 (call_search_keys) for calls that still have their number (from_enc) and no
 * keys, or keys made another way. Safe to run more than once: only keys that differ are written. One
 * clinic at a time, 1,000 calls per read, with one audit row per clinic that records how many changed. With `apply`
 * false nothing is written: the counts say what a run with it would change.
 */
export async function rehashCallLookups(db: Database, cipher: PhiCipher, opts: { apply: boolean }): Promise<{ checked: number; changed: number }> {
  let checked = 0;
  let changed = 0;
  const same = (a: string[] | undefined, b: string[]) => !!a && a.length === b.length && a.every((h, i) => h === b[i]);
  const clinicIds = (await db.execute(sql`select id from clinics order by id`)).rows as { id: string }[];
  for (const { id: clinicId } of clinicIds) {
    await withClinic(db, clinicId, async (tx) => {
      let n = 0;
      let after = '00000000-0000-0000-0000-000000000000';
      for (;;) {
        const rows = await tx.select({ id: calls.id, fromEnc: calls.fromEnc }).from(calls)
          .where(and(eq(calls.clinicId, clinicId), isNotNull(calls.fromEnc), gt(calls.id, after))).orderBy(asc(calls.id)).limit(1000);
        if (!rows.length) break;
        after = rows.at(-1)!.id;
        const stored = new Map<string, string[]>();
        for (const k of await tx.select({ id: callSearchKeys.callId, key: callSearchKeys.key }).from(callSearchKeys)
          .where(and(eq(callSearchKeys.clinicId, clinicId), inArray(callSearchKeys.callId, rows.map((r) => r.id))))) {
          stored.set(k.id, [...(stored.get(k.id) ?? []), k.key]);
        }
        for (const r of rows) {
          checked++;
          const keys = callerSearchKeys(cipher, clinicId, cipher.decrypt(r.fromEnc!, phiContext(clinicId, 'calls.from')));
          if (same(stored.get(r.id)?.sort(), keys)) continue;
          if (opts.apply) {
            await tx.delete(callSearchKeys).where(and(eq(callSearchKeys.clinicId, clinicId), eq(callSearchKeys.callId, r.id)));
            await tx.insert(callSearchKeys).values(keys.map((key) => ({ clinicId, key, callId: r.id })));
          }
          n++;
        }
      }
      changed += n;
      if (n && opts.apply) await tx.insert(auditLogs).values({ clinicId, actor: SYSTEM, action: 'call.lookups.rehashed', entity: 'clinic', entityId: clinicId, counts: { calls: n } });
    });
  }
  return { checked, changed };
}

/**
 * Runs before the tenant is known, on the connecting role: which clinic owns the
 * number that was dialled, from the tenant registry (open to the services' role, 0051). Returns the stored config for the caller to
 * validate with ClinicConfig.parse.
 */
export async function clinicForNumber(db: Database, e164: string): Promise<unknown | null> {
  const [row] = await db.select({ config: clinics.config }).from(phoneNumbers)
    .innerJoin(clinics, eq(clinics.id, phoneNumbers.clinicId))
    .where(and(eq(phoneNumbers.e164, e164), eq(phoneNumbers.status, 'active'), isNull(clinics.closedAt)));
  return row?.config ?? null;
}

/** Every number calls come in on, with its open clinic's config: for the backup route. Tenant registry; no PHI. */
export async function activeNumbers(db: Database): Promise<{ e164: string; config: unknown }[]> {
  return db.select({ e164: phoneNumbers.e164, config: clinics.config }).from(phoneNumbers)
    .innerJoin(clinics, eq(clinics.id, phoneNumbers.clinicId))
    .where(and(eq(phoneNumbers.status, 'active'), isNull(clinics.closedAt)));
}

/** A clinic's stored config by id, for a test call started from the dashboard. Tenant registry; no PHI. */
export async function clinicById(db: Database, clinicId: string): Promise<unknown | null> {
  const [row] = await db.select({ config: clinics.config }).from(clinics).where(eq(clinics.id, clinicId));
  return row?.config ?? null;
}

/** A clinic's name, for the alerts about it (Slack): ours, not a caller's. Undefined when there is none. */
export async function clinicNameById(db: Database, clinicId: string): Promise<string | undefined> {
  return configName(await clinicById(db, clinicId));
}

/** The `name` in a stored clinic config, when it is a non-empty string. */
export const configName = (config: unknown): string | undefined => {
  const name = (config as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
};

/**
 * How much browser test-call time a clinic has: its limit (null is none) and the
 * seconds its test calls have used so far, a call still running counted up to now.
 */
export async function testCallAllowance(db: Database, clinicId: string, now: Date): Promise<{ limitSeconds: number | null; usedSeconds: number }> {
  const [row] = await db.select({ limit: clinics.testSecondsLimit }).from(clinics).where(eq(clinics.id, clinicId));
  const limitSeconds = row?.limit ?? null;
  if (limitSeconds === null) return { limitSeconds, usedSeconds: 0 };
  const used = await withClinic(db, clinicId, async (tx) => (await tx.execute(sql`
    select coalesce(sum(extract(epoch from (coalesce(ended_at, ${now}) - started_at))), 0)::float as s
    from calls where clinic_id = ${clinicId} and channel = 'web'`)).rows[0] as { s: number });
  return { limitSeconds, usedSeconds: Math.max(0, Math.round(Number(used.s))) };
}

/** Sets or clears (null) a clinic's test-call limit. For the hosting layer and self-hosters' scripts; staff cannot reach it. */
export async function setTestCallLimit(db: Database, clinicId: string, seconds: number | null): Promise<boolean> {
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < 0)) throw new Error('a test-call limit is a whole number of seconds, 0 or more');
  const rows = await db.update(clinics).set({ testSecondsLimit: seconds }).where(eq(clinics.id, clinicId)).returning({ id: clinics.id });
  return rows.length === 1;
}

/**
 * Gives a clinic at least `remainingSeconds` of browser test-call time still to use: the
 * limit becomes the time already used plus that, and never goes down. A clinic with no
 * limit keeps none. With `dryRun`, only says what would change. Null for an unknown clinic.
 */
export async function topUpTestCalls(db: Database, clinicId: string, remainingSeconds: number, now: Date, dryRun = false):
  Promise<{ limitSeconds: number | null; usedSeconds: number; newLimitSeconds: number | null; changed: boolean } | null> {
  if (!Number.isInteger(remainingSeconds) || remainingSeconds < 0) throw new Error('test-call time is a whole number of seconds, 0 or more');
  const [row] = await db.select({ id: clinics.id }).from(clinics).where(eq(clinics.id, clinicId));
  if (!row) return null;
  const { limitSeconds, usedSeconds } = await testCallAllowance(db, clinicId, now);
  if (limitSeconds === null) return { limitSeconds, usedSeconds, newLimitSeconds: null, changed: false };
  const newLimitSeconds = Math.max(limitSeconds, usedSeconds + remainingSeconds);
  const changed = newLimitSeconds !== limitSeconds;
  if (changed && !dryRun) await setTestCallLimit(db, clinicId, newLimitSeconds);
  return { limitSeconds, usedSeconds, newLimitSeconds, changed };
}

/** True the first time a webhook delivery id is seen, false for every retry after. */
export async function claimDelivery(db: Database, id: string, source: 'openai' | 'twilio'): Promise<boolean> {
  const rows = await db.insert(webhookDeliveries).values({ id, source }).onConflictDoNothing().returning({ id: webhookDeliveries.id });
  return rows.length === 1;
}

export async function saveClinic(db: Database, orgId: string, config: { id: string; name: string; timezone: string; phoneNumbers: string[] }) {
  await db.execute(sql`insert into organizations (id, name, slug) values (${orgId}, ${orgId}, ${orgId}) on conflict do nothing`);
  await db.execute(sql`insert into clinics (id, org_id, name, timezone, config) values (${config.id}, ${orgId}, ${config.name}, ${config.timezone}, ${JSON.stringify(config)}::jsonb)
    on conflict (id) do update set name = excluded.name, timezone = excluded.timezone, config = excluded.config`);
  for (const n of config.phoneNumbers) {
    await db.execute(sql`insert into phone_numbers (e164, clinic_id) values (${n}, ${config.id}) on conflict (e164) do update set clinic_id = excluded.clinic_id`);
  }
}

/** One line of a call's transcript as timings only: who spoke, when on the call's audio timeline, and how many characters. Never the text. */
export interface TimelineSegment { speaker: 'caller' | 'agent'; startMs: number; endMs: number; chars: number }

/**
 * A call's timeline, read-only, for timing the opening (2026-11): each stored line's speaker, start and end on
 * the audio timeline, and its length in characters, decrypted in memory to count them and never returned. The
 * clinic is found by trying each one in its own scope, as the tenancy rules require. Null when no clinic has the call.
 */
export async function callTimeline(db: Database, cipher: PhiCipher, callId: string): Promise<{ clinicId: string; channel: string; segments: TimelineSegment[] } | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callId)) throw new Error('a call id is a UUID');
  for (const { id: clinicId } of await db.select({ id: clinics.id }).from(clinics).orderBy(clinics.id)) {
    const found = await withClinic(db, clinicId, async (tx) => {
      const [call] = await tx.select({ channel: calls.channel }).from(calls).where(and(eq(calls.clinicId, clinicId), eq(calls.id, callId)));
      if (!call) return null;
      const ctx = phiContext(clinicId, 'call_segments.text');
      const rows = await tx.select({ speaker: callSegments.speaker, textEnc: callSegments.textEnc, startMs: callSegments.startMs, endMs: callSegments.endMs }).from(callSegments)
        .where(and(eq(callSegments.clinicId, clinicId), eq(callSegments.callId, callId))).orderBy(callSegments.startMs, callSegments.id);
      return { clinicId, channel: call.channel, segments: rows.map((r) => ({ speaker: r.speaker, startMs: r.startMs, endMs: r.endMs, chars: cipher.decrypt(r.textEnc, ctx).length })) };
    });
    if (found) return found;
  }
  return null;
}

/** The timeline's printout: a header, then one line a segment with the gap since the line before it ended. No text. */
export function formatCallTimeline(callId: string, t: { clinicId: string; channel: string; segments: TimelineSegment[] }): string[] {
  const lines = [`call ${callId} · clinic ${t.clinicId} · ${t.channel} · ${t.segments.length} segments`, 'speaker start_ms end_ms chars gap_ms'];
  let lastEnd: number | null = null;
  for (const s of t.segments) {
    lines.push(`${s.speaker} ${s.startMs} ${s.endMs} ${s.chars} ${lastEnd === null ? '-' : s.startMs - lastEnd}`);
    lastEnd = lastEnd === null ? s.endMs : Math.max(lastEnd, s.endMs);
  }
  return lines;
}

/**
 * The calls started since `since`, across every clinic, as the daily digest counts them:
 * one clinic at a time, each under its own row-level security, like the worker's other
 * cross-clinic jobs. Codes and counts only, no caller, no words leave this function in a form
 * anyone reads: with a cipher, the assistant's lines are decrypted in memory for the digest's
 * internal-talk count (G3, batch G), and the read is audited per clinic (`digest.lines.read`).
 * Each call carries its path, its event log (call_events), its refusals and its longest wait.
 * At most DAY_CALLS_MAX calls a clinic.
 */
export async function callsForDigest(db: Database, since: Date, cipher?: PhiCipher): Promise<DigestCall[]> {
  const out: DigestCall[] = [];
  for (const { id: clinicId } of await db.select({ id: clinics.id }).from(clinics).orderBy(clinics.id)) {
    out.push(...await withClinic(db, clinicId, async (tx) => {
      const rows = await tx.select({
        id: calls.id, engine: calls.engine, voiceFlow: calls.voiceFlow,
        clinicId: calls.clinicId, channel: calls.channel, outcome: calls.outcome, closeReason: calls.closeReason,
        firstAudioMs: calls.firstAudioMs, stalls: calls.stalls, answerTimeouts: calls.answerTimeouts, endedAt: calls.endedAt, maxGapMs: calls.maxGapMs, number: calls.number,
      }).from(calls).where(and(eq(calls.clinicId, clinicId), gte(calls.startedAt, since))).orderBy(asc(calls.startedAt), asc(calls.id)).limit(DAY_CALLS_MAX);
      if (!rows.length) return [];
      const ids = rows.map((r) => r.id);
      const events = await callEventsIn(tx, clinicId, ids);
      const refusals = await refusalsIn(tx, clinicId, ids);
      let lines: Map<string, string[]> | null = null;
      if (cipher) {
        const segs = await tx.select({ callId: callSegments.callId, textEnc: callSegments.textEnc }).from(callSegments)
          .where(and(eq(callSegments.clinicId, clinicId), inArray(callSegments.callId, ids), eq(callSegments.speaker, 'agent'))).orderBy(asc(callSegments.startMs), asc(callSegments.id));
        const ctx = phiContext(clinicId, 'call_segments.text');
        lines = new Map();
        for (const s of segs) lines.set(s.callId, [...(lines.get(s.callId) ?? []), cipher.decrypt(s.textEnc, ctx)]);
        if (segs.length) await tx.insert(auditLogs).values({ clinicId, actor: 'worker', action: 'digest.lines.read', entity: 'clinic', entityId: clinicId, counts: { calls: lines.size, lines: segs.length } });
      }
      return rows.map(({ id, engine, voiceFlow, endedAt, number, ...r }): DigestCall => ({
        ...r, ended: endedAt !== null, numbered: number !== null, path: callPath(engine, voiceFlow), events: events.get(id) ?? [], refusals: refusals.get(id) ?? [],
        // a call with no assistant line left reads as gone (retention), as the QA export reads it
        agentLines: lines ? (lines.get(id) ?? null) : null,
      }));
    }));
  }
  return out;
}
