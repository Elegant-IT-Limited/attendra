// SPDX-License-Identifier: AGPL-3.0-only
import { API_SCOPES, bareName, CALL_OUTCOMES, CustomField, DESK_STATUSES, EMERGENCY_RESULTS, Gender, HAS_NAME, PHONE_NUMBERS_ONLY, PHONE_TYPED, Provider, REMINDER_SKIPS, RequestTopic, SEARCH_MAX, VISIT_STATUSES, VisitType } from '@attendra/core';
import { z } from 'zod';

// The dashboard's HTTP contract. Request schemas are enforced by the API; response
// schemas document it (OpenAPI at /api/docs) and give the web app its types.


/** A real calendar day, YYYY-MM-DD, between 1900 and 2100: "2026-02-31" or "9999-12-31" is a 422, not a crash further in. */
const realDate = (d: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, day));
  return y >= 1900 && y <= 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
};
const day = (message = 'expected YYYY-MM-DD') => z.string().refine(realDate, message);
const STAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;

export const Role = z.enum(['owner', 'admin', 'staff', 'viewer']);

export const Health = z.object({
  ok: z.boolean(),
  demoMode: z.boolean(),
  // only on a local demo (`pnpm demo`); a deployed demo never publishes its password
  demoSignIn: z.object({ password: z.string(), logins: z.array(z.object({ email: z.string(), label: z.string() })) }).optional(),
  /** "Forgot password" can email a link. Without it, the sign-in page says to ask a practice manager. */
  passwordReset: z.boolean(),
  /** A hosted deployment's own sign-up page, and where to get a new confirmation link. */
  signupUrl: z.string().optional(),
  resendUrl: z.string().optional(),
});

/** A person's picture on this API, with its version (?v=), so a new one shows at once; null when they have none. */
export const AvatarUrl = z.string().nullable();

export const Me = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string(), twoFactorEnabled: z.boolean(), mustChangePassword: z.boolean(), avatarUrl: AvatarUrl,
    /** They have not written their name yet (added by email alone): the dashboard asks for it once. */
    nameMissing: z.boolean() }),
  demoMode: z.boolean(),
  /** Whether this person must turn on two-step sign-in before anything else: on this deployment, or by their role in one of their clinics. */
  twoFactorRequired: z.boolean(),
  /** The roles that must use two-step sign-in here (all, none, or owners and practice managers), for the words on the Team page. */
  twoFactorRoles: z.array(Role),
  /** Minutes without activity, in every tab, before the dashboard signs out. */
  idleMinutes: z.number(),
  /** When this session ends unless it is used again (ISO): 12 hours after its last renewal, which a request more than an hour later makes. */
  expiresAt: z.string(),
  /** The same end as seconds left when this answer was made: a browser counts from its own clock, so one set hours off still warns and signs out on time. */
  expiresInSeconds: z.number(),
  /** Whether this deployment has a voice service for test calls from the browser. */
  testCalls: z.boolean(),
  /** Whether it can play a simulated call, with no audio, to show a live call. The local demo only. */
  simulatedCalls: z.boolean(),
  /** Where a login can open a clinic of its own (the hosted service's page); null where the deployment has none. */
  newClinicUrl: z.string().nullable(),
  /** Every role: its name, a one-line summary, and what it can and cannot do, generated from the permission table. One source for every screen. */
  roles: z.array(z.object({ id: Role, label: z.string(), summary: z.string(), can: z.array(z.string()), limits: z.array(z.string()) })),
  clinics: z.array(z.object({ id: z.string(), name: z.string(), timezone: z.string(), role: Role, permissions: z.array(z.string()),
    /** An owner's access: every location of the business. Every other role holds at this location only. */
    accountWide: z.boolean(),
    /** The business the clinic belongs to: its locations are grouped under it in the clinic switcher. */
    organizationId: z.string(), organizationName: z.string(),
    /** May approve or decline refills: marked on the Team page. */
    approvesRefills: z.boolean(),
    /** Links the deployment adds to the menu (billing, setup), for owners only. */
    accountLinks: z.array(z.object({ label: z.string(), href: z.string() })) })),
});

/** An opaque cursor for request pages (REV-2): the last row's place in the list's order. */
const TaskCursorShape = z.object({ status: z.enum(['open', 'done']), urgent: z.boolean(), createdAt: z.iso.datetime(), doneAt: z.iso.datetime().nullable(), id: z.uuid() });
export const taskCursor = {
  encode: (c: z.infer<typeof TaskCursorShape>) => Buffer.from(JSON.stringify(c)).toString('base64url'),
  decode: (s: string) => {
    try { const r = TaskCursorShape.safeParse(JSON.parse(Buffer.from(s, 'base64url').toString())); return r.success ? r.data : null; } catch { return null; }
  },
};

/** An opaque cursor: the last call's exact start time and id, so equal timestamps page correctly. */
export const callCursor = {
  encode: (c: { cursor: string; id: string }) => Buffer.from(`${c.cursor}|${c.id}`).toString('base64url'),
  decode: (s: string) => {
    const [startedAt, id] = Buffer.from(s, 'base64url').toString().split('|');
    // exactly the timestamp text Postgres gave (2026-10-19 22:40:13.123456+00): anything else it may refuse
    return startedAt && id && STAMP.test(startedAt) && realDate(startedAt.slice(0, 10)) && z.uuid().safeParse(id).success ? { startedAt, id } : null;
  },
};

export const Page = z.object({
  before: z.string().max(200).optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const c = callCursor.decode(v);
    if (!c) { ctx.addIssue({ code: 'custom', message: 'not a cursor from this API' }); return z.NEVER; }
    return c;
  }),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const CallSummary = z.object({
  id: z.string(),
  /** The verified patient's name, for roles that may read calls; null for everyone else, and for calls nobody was verified on. */
  patientName: z.string().nullable(),
  /** The number the call came from, for the same roles as the name; null on a browser test call and once the transcript is deleted. */
  callerNumber: z.string().nullable(),
  channel: z.enum(['phone', 'web']),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  outcome: z.string().nullable(),
  emergency: z.boolean(),
  /** How an animal's emergency on the call ended (batch 1b): put through, a hospital said or texted, an urgent request, or cleared by the caller. */
  emergencyResult: z.enum(EMERGENCY_RESULTS).nullable().optional(),
  closeReason: z.string().nullable(),
  voiceSeconds: z.number().nullable(),
  tools: z.array(z.string()),
  verified: z.boolean(),
  /** A browser test call started as a number ("Call as"): its last four digits, for the same roles as the number; null otherwise. */
  calledAsLast4: z.string().nullable(),
  /** The number's first call to this clinic (false on a browser test call); on the list only, not on one call's page. */
  firstCall: z.boolean().optional(),
  /** From the call's summary, once the worker has written it: codes only. */
  intent: z.enum(['book', 'reschedule', 'cancel', 'refill', 'question', 'callback', 'emergency', 'other']).nullable(),
  sentiment: z.enum(['calm', 'frustrated', 'distressed']).nullable(),
  /** Flagged for review and nobody has reviewed it yet. */
  needsReview: z.boolean(),
  /** Its number in the clinic, shown as C-12 (batch G, D3); null for a call from before numbers. */
  number: z.number().int().nullable().optional(),
});
export const CallList = z.object({
  calls: z.array(CallSummary), next: z.string().nullable(),
  /** A search stopped at its cap: there may be more matches. */
  truncated: z.boolean().optional(),
});

const boolParam = z.enum(['true', 'false']).transform((v) => v === 'true');
const CallFilters = z.object({
  from: day().optional(),
  to: day().optional(),
  outcome: z.enum(CALL_OUTCOMES).optional(),
  channel: z.enum(['phone', 'web']).optional(),
  emergency: boolParam.optional(),
  /** How an animal's emergency ended (CALL-2): put through, the hospital said or texted, an urgent request, cleared. */
  emergencyResult: z.enum(EMERGENCY_RESULTS).optional(),
  review: z.literal('needed').optional(),
  refusal: z.string().regex(/^[a-z_]{2,40}$/).optional(),
});
/** The call list's filters, in clinic-time days (`to` is inclusive). */
export const CallQuery = Page.extend(CallFilters.shape);
/** A name search is a POST: a name is PHI and stays out of URLs. */
/** What is typed in the Calls search: a verified caller's name (a pet's or its owner's), a phone number in any form or its last digits, or a request number ("R-1042"). */
export const CallSearch = z.object({
  query: z.string().trim().min(1, 'type something to search for').max(SEARCH_MAX),
  from: CallFilters.shape.from, to: CallFilters.shape.to, outcome: CallFilters.shape.outcome, channel: CallFilters.shape.channel, emergencyResult: CallFilters.shape.emergencyResult,
  emergency: z.boolean().optional(),
  review: z.literal('needed').optional(),
  refusal: CallFilters.shape.refusal,
});

/** The worker's summary of a call, for staff. Written from the transcript; never medical advice. */
export const CallSummaryCard = z.object({
  summary: z.string(),
  intent: CallSummary.shape.intent.unwrap(),
  sentiment: CallSummary.shape.sentiment.unwrap(),
  needsReview: z.boolean(),
  reviewReason: z.string().nullable(),
  followUp: z.string().nullable(),
  /** The model that wrote it, or "local" for a summary written from the call's facts alone. */
  model: z.string(),
  createdAt: z.iso.datetime(),
  reviewedAt: z.iso.datetime().nullable(),
  reviewedBy: z.string().nullable(),
});

export const CallDetail = CallSummary.omit({ tools: true, verified: true, patientName: true, intent: true, sentiment: true, needsReview: true }).extend({
  /** The patient the agent verified on this call, if it verified anyone. */
  patient: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** What the call booked or cancelled, for "Booked: Tue 6 Oct 3:00 PM with Dr. Okafor". */
  appointments: z.array(z.object({
    id: z.string(), startsAt: z.iso.datetime(), providerId: z.string(), visitTypeId: z.string(),
    status: z.enum(VISIT_STATUSES), change: z.enum(['booked', 'cancelled']),
    createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
    /** Booked on this call, and moved to another time since. */
    moved: z.boolean(),
  })),
  transcript: z.array(z.object({ speaker: z.enum(['caller', 'agent']), text: z.string(), startMs: z.number(), endMs: z.number() })),
  actions: z.array(z.object({ tool: z.string(), argumentNames: z.array(z.string()), result: z.record(z.string(), z.unknown()), revision: z.number(), at: z.iso.datetime() })),
  /** `kind`: one of the clinic's own kinds of request, by name, when the request is one; null for a built-in kind. */
  tasks: z.array(z.object({ id: z.string(), number: z.number().int(), type: z.string(), status: z.string(), kind: z.string().nullable() })),
  summary: CallSummaryCard.nullable(),
  /** While there is no summary: whether the worker is on it, or gave up. */
  summaryJob: z.object({ state: z.string(), failure: z.string().nullable() }).nullable(),
  /** The longest the caller waited after speaking for the assistant to start its reply, in ms; null when none, or before v55 (CALL-3). */
  maxGapMs: z.number().int().nullable(),
  /** Questions the assistant asked again after the caller had answered them; null before v55 (CALL-3). */
  repeatedQuestions: z.number().int().nullable(),
});

/** The calls going on now. Codes only; the verified caller's short name only for roles that may read calls. */
export const LiveCall = z.object({
  callId: z.string(), channel: z.enum(['phone', 'web']), startedAt: z.iso.datetime(),
  verified: z.boolean(),
  /** "Maria D.", for roles that may read calls. */
  caller: z.string().nullable(),
  doing: z.string().nullable(), waitingForYes: z.boolean(), emergency: z.boolean(),
});
export const LiveCalls = z.object({ calls: z.array(LiveCall), counts: z.object({ live: z.number(), emergencies: z.number() }) });
const actionKey = z.string().min(8).max(100);
export const LiveCoach = z.object({ note: z.string().trim().min(1, 'write a note first').max(300, 'keep it to 300 characters'), key: actionKey });
export const LiveTakeOver = z.object({ target: z.enum(['front_desk', 'me']), key: actionKey });
export const LiveEnd = z.object({ key: actionKey });
/** Typed as the person writes it (numbers only); the API keeps it as E.164 in the clinic's country. Empty or null clears it. */
export const TransferNumber = z.object({ number: z.string().trim().max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY).nullable().transform((v) => v || null) });

/** A document in the clinic's knowledge. Clinic information, never patient data. */
export const KnowledgeDocument = z.object({
  id: z.string(), title: z.string(), sourceType: z.enum(['text', 'markdown', 'pdf']), sizeBytes: z.number(),
  status: z.enum(['queued', 'indexing', 'ready', 'failed']), failure: z.string().nullable(), chunkCount: z.number(),
  uploadedBy: z.string().nullable(), updatedAt: z.iso.datetime(),
  /** Characters of text found, and a PDF's pages; null until it is indexed (pages: always null for text and markdown). */
  extractedChars: z.number().nullable(), pageCount: z.number().nullable(),
});
export const KnowledgeDocuments = z.object({ documents: z.array(KnowledgeDocument) });
export const KnowledgeUpload = z.object({
  title: z.string().trim().min(1, 'give the document a title').max(200), name: z.string().max(200).default(''),
  /** Keep it even though it does not read like clinic information: the manager was asked and said yes. */
  confirm: z.enum(['true', 'false']).optional(),
});
export const KnowledgeAsk = z.object({ question: z.string().trim().min(2, 'ask a question').max(300) });
export const KnowledgeAnswer = z.object({
  answer: z.string(),
  citations: z.array(z.object({ documentId: z.string(), title: z.string(), text: z.string() })),
  /** Citations are listed only when the answer was read from them: never beside a refusal. */
  refusal: z.enum(['medical', 'off_topic', 'no_information']).nullable(),
});

export const WEBHOOK_EVENTS = ['call.completed', 'call.summary.ready', 'appointment.booked', 'appointment.rescheduled', 'appointment.cancelled', 'appointment.confirmed', 'appointment.status_changed', 'request.created', 'request.done'] as const;
export const WebhookEndpoint = z.object({
  id: z.string(), url: z.string(), description: z.string(), events: z.array(z.enum(WEBHOOK_EVENTS)), enabled: z.boolean(),
  /** repeated_failures when Attendra turned it off, turned_off when someone did. */
  disabledReason: z.string().nullable(), disabledAt: z.iso.datetime().nullable(), consecutiveFailures: z.number(), createdAt: z.iso.datetime(),
  /** A new secret was made in the last 24 hours, and deliveries carry both signatures. */
  rotating: z.boolean(),
  /** Deliveries leave out patientId. On by default: a patient id with appointment times is PHI. */
  omitPatientIds: z.boolean(),
  lastAttempt: z.object({ at: z.iso.datetime(), statusCode: z.number().nullable(), error: z.string().nullable() }).nullable(),
});
export const WebhookEndpoints = z.object({ endpoints: z.array(WebhookEndpoint) });
export const WebhookEndpointInput = z.object({
  url: z.string().trim().max(2000),
  description: z.string().trim().max(200).default(''),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'choose at least one event').max(WEBHOOK_EVENTS.length),
  omitPatientIds: z.boolean().default(true),
});
// every field optional and none defaulted: a field left out of a change is left as it is
export const WebhookEndpointPatch = z.object({
  url: z.string().trim().max(2000).optional(),
  description: z.string().trim().max(200).optional(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, 'choose at least one event').max(WEBHOOK_EVENTS.length).optional(),
  omitPatientIds: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
/** Returned when an endpoint is made or its secret rotated: the only time the secret is shown. */
export const WebhookSecret = z.object({ endpoint: WebhookEndpoint, secret: z.string() });
export const WebhookAttempt = z.object({
  id: z.number(), eventId: z.string(), eventType: z.string(), kind: z.enum(['automatic', 'test', 'redelivery']), attempt: z.number(),
  statusCode: z.number().nullable(), durationMs: z.number(), error: z.string().nullable(), at: z.iso.datetime(),
});
export const WebhookAttempts = z.object({ attempts: z.array(WebhookAttempt) });

/** One week of how the assistant did, counted in the database. Codes and counts only. */
export const QualityWeek = z.object({
  start: z.string(), end: z.string(), calls: z.number(),
  /** Calls the assistant finished without staff: booked, moved, cancelled, or answered. */
  contained: z.number(), containmentRate: z.number().nullable(),
  bookingAttempts: z.number(), bookings: z.number(), bookingSuccess: z.number().nullable(),
  avgTurnsToBooking: z.number().nullable(),
  refusals: z.array(z.object({ code: z.string(), count: z.number() })),
  transferred: z.number(), transferredShare: z.number().nullable(),
  flagged: z.number(), flaggedShare: z.number().nullable(),
  afterHours: z.number(),
  /** Bookings made while the clinic was closed. */
  afterHoursBookings: z.number(),
  afterHoursRequests: z.number(),
  emergencies: z.number(), refillRequests: z.number(),
  voiceMinutes: z.number(), cost: z.number(), costPerCall: z.number().nullable(), costPerBooking: z.number().nullable(),
  /** Browser test calls that week: not in any number above, which count real phone calls only. */
  testCallsLeftOut: z.number(),
  /** Visits due that week that have started (any state but cancelled), and those the desk marked no-show, with their share (null with none due). Visits, not calls. */
  visitsDue: z.number(), noShows: z.number(), noShowShare: z.number().nullable(),
});
export const Quality = z.object({ weeks: z.array(QualityWeek), costPerMinute: z.number() });
export const QualityQuery = z.object({ weeks: z.coerce.number().int().min(1).max(26).default(8) });

/**
 * The QA export (foundation A): one clinic day of calls, read-only, for quality review, with a key that has qa:read or
 * an owner's or practice manager's session. `day` is the clinic's own day; the default is yesterday by its clock.
 */
export const QaExportQuery = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected a day as YYYY-MM-DD').refine(realDate, 'not a real day').optional(),
});
const DayMetric = z.discriminatedUnion('status', [
  z.object({ status: z.literal('measured'), value: z.number().int(), callsMeasured: z.number().int(), source: z.string(), definition: z.string() }),
  z.object({ status: z.literal('not_measured'), reason: z.string() }),
]);
const ReplyTimes = z.discriminatedUnion('status', [
  z.object({ status: z.literal('measured'), p50: z.number(), p90: z.number(), n: z.number().int(), callsMeasured: z.number().int(), source: z.string(), definition: z.string() }),
  z.object({ status: z.literal('not_measured'), reason: z.string() }),
]);
export const QaPathNumbers = z.object({
  path: z.string(), calls: z.number().int(), testCalls: z.number().int(), callsWithEventLog: z.number().int(),
  stalls: DayMetric, replyMs: ReplyTimes, yesDisagreements: DayMetric,
  refusalLoops: z.union([
    z.object({ status: z.literal('measured'), value: z.number().int(), callsMeasured: z.number().int(), source: z.string(), definition: z.string(), loops: z.array(z.object({ tool: z.string(), code: z.string(), calls: z.number().int() })).optional() }),
    z.object({ status: z.literal('not_measured'), reason: z.string() }),
  ]),
  internalTalk: DayMetric,
});
export const QaCall = z.object({
  id: z.uuid(), path: z.string(), startedAt: z.iso.datetime(), endedAt: z.iso.datetime().nullable(), durationS: z.number().int().nullable(),
  endReason: z.string().nullable(), outcome: z.string().nullable(), testCall: z.boolean(),
  requests: z.array(z.object({ number: z.number().int(), kind: z.string(), status: z.string(), urgent: z.boolean(), origin: z.string().nullable(), outcome: z.string().nullable() })),
  bookings: z.array(z.object({ change: z.enum(['booked', 'cancelled']), status: z.string(), visitTypeId: z.string(), startsAt: z.iso.datetime() })),
  // reason: why a text was not sent (test_call, opted_out, carrier…), so a test-call skip and a real failure differ (QA-1218 #6)
  texts: z.array(z.object({ template: z.string(), kind: z.string(), status: z.string(), reason: z.string().nullable(), errorCode: z.string().nullable() })),
  /** The call's event log, summed up: null when it has none (calls before foundation A, or older than 7 days). */
  events: z.object({
    count: z.number().int(), callerTurns: z.number().int(), stalls: z.number().int(), replyMs: z.array(z.number().int()),
    gate: z.record(z.string(), z.number().int()), errors: z.record(z.string(), z.number().int()),
    /** Each provider error, tool refusal, cut item and gate or runner decision: ms from the call's start, the caller turns ended by then, its type and code. */
    timeline: z.array(z.object({ offsetMs: z.number().int(), turn: z.number().int(), type: z.string(), code: z.string().nullable() })),
  }).nullable(),
  /** The words as said, with every run of 4+ digits, written date, date of birth and email masked; null when the call has none (nobody spoke, or the clinic's retention cleared it). */
  transcript: z.array(z.object({ speaker: z.enum(['caller', 'assistant']), startMs: z.number().int(), endMs: z.number().int(), text: z.string() })).nullable(),
});
export const QaExport = z.object({
  day: z.string(), timezone: z.string(),
  /** More calls than one answer holds (1,000): the first ones, oldest first. */
  truncated: z.boolean(),
  calls: z.array(QaCall),
  numbers: z.array(QaPathNumbers),
});

export const ApiKeyView = z.object({
  id: z.string(), name: z.string(), prefix: z.string(), scopes: z.array(z.enum(API_SCOPES)), expiresAt: z.iso.datetime(),
  createdBy: z.string().nullable(), createdAt: z.iso.datetime(), lastUsedAt: z.iso.datetime().nullable(), revokedAt: z.iso.datetime().nullable(),
  status: z.enum(['active', 'expired', 'revoked']),
});
export const ApiKeys = z.object({ keys: z.array(ApiKeyView), /** where an MCP client connects with a key; null when the deployment does not say */ mcpUrl: z.string().nullable() });
export const ApiKeyInput = z.object({
  name: z.string().trim().min(1, 'give the key a name').max(100),
  scopes: z.array(z.enum(API_SCOPES)).min(1, 'choose at least one scope'),
  // what Settings offers: 7 days to a year
  expiresInDays: z.number().int().min(7, 'a key lasts at least 7 days').max(365, 'a key lasts at most a year').default(90),
});
/** The only time a key is shown. */
export const ApiKeyCreated = z.object({ apiKey: ApiKeyView, key: z.string() });

const Says = z.object({ en: z.string(), es: z.string() });
const ReviewItem = z.object({ kind: z.string(), title: z.string(), examples: Says });
export const EmergencyReview = z.object({
  sheet: z.object({
    industry: z.string(), version: z.string(), animal: z.array(ReviewItem), person: z.array(ReviewItem),
    says: z.object({ animal: Says.nullable(), person: Says }), hospitalSet: z.boolean(),
  }),
  review: z.object({ reviewerName: z.string(), reviewerRole: z.string(), reviewedAt: z.string(), version: z.string() }).nullable(),
  /** The review covers the lists in use now. */
  current: z.boolean(),
});
export const EmergencyReviewInput = z.object({
  reviewerName: z.string().trim().min(2, 'the reviewer\'s full name').max(100),
  reviewerRole: z.string().trim().min(2, 'their role, like Veterinarian, DVM').max(60),
});

/**
 * "Call as" on a browser test call: no caller ID (as before), a number from the clinic's
 * records (needs patients:read too; the API reads the number, the browser never sees it),
 * or a number typed (numbers only). The voice service treats it as the call's caller ID.
 */
export const CallAs = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('record'), patientId: z.uuid() }),
  z.object({ kind: z.literal('typed'), number: z.string().trim().min(1, 'type a number').max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY) }),
]);
export type CallAs = z.infer<typeof CallAs>;
export const TestCallStart = z.object({ sdp: z.string().min(1).max(64 * 1024), callAs: CallAs.optional() });
/** `calledAsLast4`: the last four digits of the number the call was started as; null without one. */
export const TestCall = z.object({ callId: z.string(), sdp: z.string(), maxSeconds: z.number(), calledAsLast4: z.string().nullable().optional() });
/** What "Call as" offers from the records: one row per household, "Jordan · …0123". Never the whole number. */
export const TestCallNumbersQuery = z.object({ q: z.string().trim().max(SEARCH_MAX).default('') });
export const TestCallNumbers = z.object({ numbers: z.array(z.object({ patientId: z.string(), label: z.string() })) });
/** A clinic's browser test-call time: its limit (null is none) and what its test calls have used. */
export const TestCallAllowance = z.object({
  /** The clinic's test-call time in all (null is no limit) and the seconds used so far. */
  limitSeconds: z.number().nullable(),
  usedSeconds: z.number(),
  /** The voice service's usual limit for one test call; null when it cannot be reached. */
  perCallSeconds: z.number().nullable(),
  /** How long the next test call can last: the smaller of the per-call limit and the clinic's time left. Null with `perCallSeconds`. */
  callSeconds: z.number().nullable(),
  /** The least time left that still starts a test call; below it the start is refused (403 test_minutes_used). */
  minSeconds: z.number(),
});

export const TaskQuery = z.object({
  status: z.enum(['open', 'done']).default('open'),
  type: z.enum(['callback', 'refill', 'voicemail', 'review', 'follow_up']).optional(),
  assignee: z.enum(['me', 'unassigned']).optional(),
  /** Came in on or after this clinic-local day. */
  from: day().optional(),
  /** Came in on or before this clinic-local day. */
  to: day().optional(),
});
/** The same filters, and words to find, in a POST body: what is typed can be a name or a phone number, and URLs end up in logs. */
export const TaskSearch = TaskQuery.extend({
  /** Open requests, done ones, or both in one search ('all': open first, then done; one audit row, RPT-batch-11-07-3-2). */
  status: z.enum(['open', 'done', 'all']).default('open'),
  /** Words or digits to find: the request's number (R-1042 or 1042), the pet's or owner's name, a phone number, its details, its notes or its type. Matched as typed, from the first character. */
  q: z.string().trim().max(SEARCH_MAX).default(''),
  /** The next page (REV-2): the `next` of the page before, as it came. */
  after: z.string().max(400).optional().transform((v, ctx) => {
    if (v === undefined) return undefined;
    const c = taskCursor.decode(v);
    if (!c) { ctx.addIssue({ code: 'custom', message: 'not a cursor from this API' }); return z.NEVER; }
    return c;
  }),
});
/** Texts about one thing: exactly one of a call, a request, a pet or patient, or a visit. */
/**
 * Which texts: about one call, request or visit; to one pet's household (patientId: every text to the number on its
 * record, the newest 20); or the clinic's newest 50 (recent=true), all or only those not sent (status=not_sent).
 */
export const TextQuery = z.object({
  callId: z.uuid().optional(), taskId: z.uuid().optional(), patientId: z.uuid().optional(), appointmentId: z.uuid().optional(),
  recent: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  status: z.enum(['all', 'not_sent']).optional(),
}).refine((q) => [q.callId, q.taskId, q.patientId, q.appointmentId, q.recent || undefined].filter(Boolean).length === 1, 'give exactly one of callId, taskId, patientId, appointmentId, recent');
export const TextItem = z.object({
  id: z.string(),
  template: z.string(),
  kind: z.enum(['auto', 'asked', 'reminder']),
  /** not_sent: refused before the carrier, with failureReason */
  status: z.enum(['queued', 'sent', 'delivered', 'undelivered', 'failed', 'not_sent']),
  failureReason: z.string().nullable(),
  errorCode: z.string().nullable(),
  language: z.string(),
  callId: z.string().nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
  deliveredAt: z.iso.datetime().nullable(),
  consentAtMs: z.number().int().nullable(),
  /** The last four digits, only when the text is about a patient. */
  toLast4: z.string().nullable(),
  /** The words that went out, while the clinic keeps call records; null for one never sent or past retention. */
  body: z.string().nullable().optional(),
  /** What it belongs to, for links: the request (by its number), the visit (and its start), the pet or patient. */
  taskId: z.string().nullable().optional(),
  taskNumber: z.number().int().nullable().optional(),
  taskStatus: z.enum(['open', 'done']).nullable().optional(),
  appointmentId: z.string().nullable().optional(),
  appointmentStartsAt: z.iso.datetime().nullable().optional(),
  patientId: z.string().nullable().optional(),
  /** The pet's or patient's name, in the clinic's list of recent texts. */
  patientName: z.string().nullable().optional(),
  /** The pet's or patient's first name: "about Bella" in a household's list (texts polish TX4); null: about the household. */
  patientFirstName: z.string().nullable().optional(),
  /** The owner's name, on the Texts page. */
  ownerName: z.string().nullable().optional(),
  /** A text not sent that someone marked handled: when, and their name (texts polish TX2). */
  handledAt: z.iso.datetime().nullable().optional(),
  handledBy: z.string().nullable().optional(),
});
/**
 * `wordsKeptSince`: when this server started keeping the words of each text (migration 0059); a sent text from before
 * has none, and says "Words not kept (sent before 16 Nov)" (texts polish TX5). Null if unknown.
 */
export const TextList = z.object({ texts: z.array(TextItem), wordsKeptSince: z.iso.datetime().nullable().optional() });
/** Which texts the Texts page lists. */
export const TEXT_STATUS_FILTERS = ['all', 'sent', 'not_sent', 'needs_handling'] as const;
/**
 * The Texts page's search (texts polish TX3), in a POST body: what is typed can be a name or a phone number, and URLs
 * end up in logs. `kind` is a group (visits, refills, during_call) or one kind; `from`/`to` clinic-local days, both
 * included; `cursor` the `next` of the page before.
 */
export const TextSearch = z.object({
  q: z.string().trim().max(SEARCH_MAX).default(''),
  status: z.enum(TEXT_STATUS_FILTERS).default('all'),
  kind: z.string().trim().max(40).regex(/^[a-z_]*$/).default(''),
  from: day().optional(),
  to: day().optional(),
  cursor: z.string().max(100).regex(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[0-9a-f-]{36}$/).optional(),
  limit: z.number().int().min(1).max(50).default(10),
});
export const TextPage = TextList.extend({ next: z.string().nullable() });
/** The Texts page's strip: today's and the last 7 days' texts, sent and not sent, and how many texts of the 7 days, of any kind, not sent nobody has handled (Today's count). */
export const TextSummary = z.object({
  today: z.object({ sent: z.number().int(), notSent: z.number().int() }),
  week: z.object({ sent: z.number().int(), notSent: z.number().int() }),
  needsHandling: z.number().int(),
  /** The clinic-local days the strip's filters use. */
  todayDate: z.string(), weekFrom: z.string(),
});
export const TextHandled = z.object({ handled: z.boolean() });

export const TaskOutcome = z.enum(['called_back', 'left_message', 'refill_sent', 'refill_ready', 'refill_declined', 'not_needed', 'details_confirmed']);
export const TaskDone = z.object({ outcome: TaskOutcome.optional() }).default({});
export const TaskAssign = z.object({ userId: z.string().min(1).max(100) });
/** Who a request can be given to: everyone who works requests here, the person asking included, by name, and whether they approve refills. */
export const TaskAssignees = z.object({ people: z.array(z.object({ userId: z.string(), name: z.string(), you: z.boolean(), approvesRefills: z.boolean(), avatarUrl: AvatarUrl })) });
/** Urgent or not, and the clinic's day it is due (null clears it). What is left out stays as it was. */
/** A request a person at the clinic writes down: a voicemail they listened to, a walk-in's question, a call taken by hand. */
export const NewTask = z.object({
  /** "New patient to check" is the assistant's own: it adds the patient it is about. */
  type: z.enum(['callback', 'refill', 'voicemail', 'follow_up']),
  /** For a refill: the medicine and where it goes, as staff wrote them. */
  medication: z.string().trim().max(120).nullable().optional(),
  pharmacy: z.string().trim().max(120).nullable().optional(),
  /** One of the clinic's own kinds of request (Settings, Fields and lists), when one fits. */
  topic: z.string().trim().max(80).nullable().optional(),
  /** What it is about, in a sentence. A refill may give its medicine instead (note 2026-11-16 RF4). */
  reason: z.string().trim().max(300).default(''),
  callbackNumber: z.string().trim().regex(PHONE_TYPED, PHONE_NUMBERS_ONLY).regex(/^\+?[\d\s().-]{7,20}$/, 'a phone number, like (555) 555-0123').nullable().optional(),
  /** Who it is about, as staff typed it, when no record is linked: the request's title. */
  name: z.string().trim().max(80).nullable().optional(),
  /** The pet or patient it is about, picked from the records: the request then belongs to their household. */
  patientId: z.uuid().nullable().optional(),
  urgent: z.boolean().optional(),
  dueOn: z.iso.date().nullable().optional(),
}).refine((t) => t.reason.length >= 3 || (t.type === 'refill' && !!t.medication?.trim()), { path: ['reason'], message: 'say what it is about' });
export const TaskPlan = z.object({ urgent: z.boolean().optional(), dueOn: z.iso.date().nullable().optional() });
export const TaskNoteInput = z.object({ body: z.string().trim().min(1, 'write something first').max(1000) });
export const Task = z.object({
  id: z.string(),
  /** The request's own number at this clinic, shown as R-1042: in the order they came in, never reused. */
  number: z.number().int(),
  type: z.enum(['callback', 'refill', 'voicemail', 'review', 'follow_up']),
  status: z.enum(['open', 'done']),
  callId: z.string().nullable(),
  createdAt: z.iso.datetime(),
  assigneeUserId: z.string().nullable(),
  claimedAt: z.iso.datetime().nullable(),
  doneAt: z.iso.datetime().nullable(),
  doneByUserId: z.string().nullable(),
  patientName: z.string().nullable(),
  patientId: z.string().nullable(),
  details: z.record(z.string(), z.string()),
  outcome: TaskOutcome.nullable(),
  /** Set by staff: urgent requests come first in the open queue. */
  urgent: z.boolean(),
  /** 'emergency' for the urgent request an emergency left when nobody could be put through. */
  origin: z.enum(['emergency']).nullable().optional(),
  /** The clinic's day it is due, set by staff. */
  dueOn: z.iso.date().nullable(),
  assigneeName: z.string().nullable(),
  /** Who closed a done request, by name; null while it is open, or for someone no longer on the team. */
  doneByName: z.string().nullable(),
  /**
   * Who at the clinic wrote it down by hand, with their role at this clinic and their picture;
   * never their email. name and role are null for someone no longer on the team ("a former
   * team member"). null for a request the assistant made from a call, or Attendra itself.
   */
  createdBy: z.object({ name: z.string().nullable(), role: Role.nullable(), avatarUrl: AvatarUrl }).nullable(),
  /** What the call's summary suggests staff do, for a request the assistant created. */
  followUp: z.string().nullable(),
  /** The clinic's own details on the request (Settings, Fields and lists). */
  custom: z.record(z.string(), z.string()),
  /** The request's latest text, when it was not sent: its state and why, as codes (note 2026-11-16, demo findings 3). */
  textProblem: z.object({ status: z.string(), failureReason: z.string().nullable(), errorCode: z.string().nullable(), at: z.iso.datetime() }).nullable().optional(),
  notes: z.array(z.object({ id: z.number(), author: z.string().nullable(), authorAvatarUrl: AvatarUrl, at: z.iso.datetime(), body: z.string() })),
  /** One of the clinic's own kinds of request, by name, when the request is one; null for a built-in kind. Sent where the details are not (a viewer); with the details it is their `topic`. */
  kind: z.string().nullable().optional(),
});
export const TaskList = z.object({
  tasks: z.array(Task),
  /** More match than this page holds: send it back as `after` for the next page (REV-2). */
  next: z.string().nullable().optional(),
});
/**
 * What was done to one request, oldest first (REQ-3): created, claimed, handed over, urgency or due day changed, a note
 * added, closed, reopened. `by` is who did it: the assistant, a teammate by name and role (null name for someone no
 * longer on the team), a connected app, or Attendra itself. Codes only, never what a note says.
 */
export const TaskHistory = z.object({
  events: z.array(z.object({
    action: z.string(), at: z.iso.datetime(),
    by: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('assistant') }),
      z.object({ kind: z.literal('staff'), name: z.string().nullable(), role: Role.nullable() }),
      /** A connected app, with one of the clinic's API keys (Settings, Integrations). */
      z.object({ kind: z.literal('app') }),
      z.object({ kind: z.literal('system') }),
    ]),
  })),
});
export const TaskCount = z.object({ open: z.number() });
/** Texts about requests that were not sent, lately: request number and type, the text's state and why. No patient data. */
export const TextProblems = z.object({
  /** Every text of the 7 days not sent and not handled, of any kind (Today's one item, texts polish TX2; the Texts page's count, SMALL-2), though `problems` lists the newest 20 about requests. */
  total: z.number().int(),
  /** The window's first clinic-local day: the Texts page's "Last 7 days" and the filter Today's Review link opens. */
  from: z.string(),
  problems: z.array(z.object({ textId: z.string(), taskId: z.string(), number: z.number().int(), type: z.string(), taskStatus: z.enum(['open', 'done']), status: z.string(), failureReason: z.string().nullable(), errorCode: z.string().nullable(), at: z.iso.datetime() })),
});
export type TextProblems = z.infer<typeof TextProblems>;

const isoDate = day();
const instant = z.iso.datetime({ offset: true });

export const CancelReason = z.enum(['patient_asked', 'clinic_asked', 'booked_in_error', 'other']);

/** Who made or cancelled a booking: the assistant on a call, or a named staff member. */
export const BookedBy = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('assistant'), callId: z.string() }),
  z.object({ kind: z.literal('staff'), name: z.string().nullable() }),
]);

export const ScheduleQuery = z.object({
  from: isoDate,
  // a day, a week, or a month view's six weeks
  days: z.coerce.number().int().min(1).max(42).default(1),
  providerId: z.string().max(64).optional(),
  /** booked: what is on the calendar, whatever the desk marked it (booked, arrived, completed, no-show); cancelled: only what was cancelled; all: both. */
  status: z.enum(['booked', 'cancelled', 'all']).default('all'),
});
/** Cancelled visits as a history list: a window of visit days, newest first by default. A POST body, since `q` is a patient's name. */
export const CancelledQuery = z.object({
  from: isoDate,
  to: isoDate,
  providerId: z.string().max(64).optional(),
  /** visit: by when the visit was to be; cancelled: by when it was cancelled. */
  sort: z.enum(['visit', 'cancelled']).default('cancelled'),
  order: z.enum(['newest', 'oldest']).default('newest'),
  q: z.string().trim().max(SEARCH_MAX).optional(),
});
export const Appointment = z.object({
  id: z.string(),
  patientId: z.string(),
  patientName: z.string(),
  providerId: z.string(),
  visitTypeId: z.string(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  /** booked, arrived, completed, no_show or cancelled (core visit-status.ts). */
  status: z.enum(VISIT_STATUSES),
  /** When the desk last marked it (arrived, completed, no-show, back to booked), and the staff member's name; null until it does. */
  statusChangedAt: z.iso.datetime().nullable(),
  statusChangedBy: z.string().nullable(),
  cancelReason: CancelReason.nullable(),
  bookedBy: BookedBy,
  cancelledBy: BookedBy.nullable(),
  createdAt: z.iso.datetime(),
  overrideReason: z.string().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  confirmedVia: z.enum(['text', 'staff']).nullable(),
  reminderSentAt: z.iso.datetime().nullable(),
  /** Its number in the clinic, shown as V-56 (batch G, D3); null for a visit booked before numbers. */
  number: z.number().int().nullable().optional(),
});
export const Schedule = z.object({ from: isoDate, days: z.number(), appointments: z.array(Appointment) });
export const CancelledList = z.object({
  appointments: z.array(Appointment.extend({ cancelledAt: z.iso.datetime() })),
  /** More matched than the 200 shown. */
  truncated: z.boolean(),
});
/** The Schedule's search box (batch G, D4): a patient's or pet's name, or a visit's number (V-56). A POST body, never a URL. */
export const ScheduleSearch = z.object({ q: z.string().trim().min(1, 'type a name or a visit number').max(SEARCH_MAX) });
export const ScheduleSearchResult = z.object({
  appointments: z.array(Appointment),
  /** More matched than the 20 shown, or the search stopped at the visits it reads. */
  truncated: z.boolean(),
  /** The days it looked through, the clinic's dates. */
  from: z.string(), to: z.string(),
});
/**
 * Where the visit's reminder text is (core reminderState): going out (when), held or not sent and why, reminders off,
 * or the text refused. Null when the reminder went (reminderSentAt says when) or there is nothing to say.
 */
export const ReminderInfo = z.object({
  state: z.enum(['due', 'skipped', 'off', 'not_sent']),
  dueAt: z.iso.datetime().nullable(),
  reason: z.enum(REMINDER_SKIPS).nullable(),
  /** The reason is final (too close to the visit for one to go); false: it holds the reminder for now. */
  final: z.boolean(),
});
export const AppointmentDetail = Appointment.extend({
  note: z.string().nullable(),
  updatedAt: z.iso.datetime(),
  reminder: ReminderInfo.nullable(),
  patient: z.object({ id: z.string(), name: z.string(), dob: z.string(), phone: z.string().nullable() }),
});

export const SlotQuery = z.object({
  visitTypeId: z.string().max(64),
  providerId: z.string().max(64).optional(),
  from: isoDate.optional(),
  days: z.coerce.number().int().min(1).max(14).default(7),
  partOfDay: z.enum(['morning', 'afternoon', 'any']).default('any'),
  /** The appointment being moved, so its own time counts as free. */
  excluding: z.uuid().optional(),
  /** Who the visit is for: with no providerId, only providers who see their age (and take new patients, if they are new). */
  patientId: z.uuid().optional(),
});
/** Why a booked visit no longer sits in bookable time (core strandedReason). */
export const StrandedReason = z.enum(['holiday', 'away', 'outside_hours']);
/** Visits booked on a provider's day off, a holiday, or outside the hours they are booked by, by day and provider. */
export const ScheduleConflicts = z.object({ conflicts: z.array(z.object({ date: z.string(), providerId: z.string(), reason: StrandedReason, count: z.number() })) });
export type ScheduleConflicts = z.infer<typeof ScheduleConflicts>;
/**
 * The 409 a save of hours, a vet's hours or days off, holidays or special days answers when it would leave booked
 * visits outside any bookable time: the "move or keep" list, earliest first. The same save sent again with
 * `?keepStranded=true` goes through and keeps them where they are (audited).
 */
export const StrandedVisits = z.object({
  error: z.literal('strands_visits'),
  message: z.string(),
  visits: z.array(z.object({
    appointmentId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), providerId: z.string(), visitTypeId: z.string(),
    /** The patient (the pet, at a vet clinic) as the schedule names them; empty for a role that sees the schedule without names. */
    patientName: z.string(),
    reason: StrandedReason,
  })),
});
export type StrandedVisits = z.infer<typeof StrandedVisits>;
/** `?keepStranded=true` on a save: keep the visits it leaves outside the hours where they are. */
export const KeepStrandedQuery = z.object({ keepStranded: z.enum(['true', 'false']).optional() });

export const SlotList = z.object({
  slots: z.array(z.object({ providerId: z.string(), visitTypeId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), outsideClinicHours: z.boolean().optional() })),
  // the clinic's start-time grid and the lead time (minutes) the times were found with: the dialog says these numbers
  startEvery: z.number().int().optional(),
  leadMinutes: z.number().int().optional(),
  // the pet's kind and the vets who see it, when the clinic's "Match the kind of animal" rule narrows who is offered
  // (core animalFit): "any vet" means only these, and the vet list marks the others (note 2026-11-16 K1)
  animal: z.object({ kind: z.string(), seeIds: z.array(z.string()) }).nullable().optional(),
});

export const BookAppointment = z.object({
  patientId: z.uuid(),
  providerId: z.string().max(64),
  visitTypeId: z.string().max(64),
  startsAt: instant,
  note: z.string().trim().max(500).optional(),
  /** A new one per booking attempt: the same key twice is one booking. */
  idempotencyKey: z.string().min(8).max(100),
  /** Squeeze it in outside the hours or on a day off, with why. Front desk and up; never the assistant. */
  override: z.boolean().default(false),
  overrideReason: z.string().trim().min(3).max(120).optional(),
}).refine((b) => !b.override || !!b.overrideReason, { path: ['overrideReason'], message: 'say why it is booked outside the hours' });
export const RescheduleAppointment = z.object({
  startsAt: instant, providerId: z.string().max(64).optional(),
  override: z.boolean().default(false),
  overrideReason: z.string().trim().min(3).max(120).optional(),
}).refine((b) => !b.override || !!b.overrideReason, { path: ['overrideReason'], message: 'say why it is moved outside the hours' });
export const CancelAppointment = z.object({ reason: CancelReason.optional() });
export const AppointmentChange = z.object({ appointmentId: z.string(), status: z.enum(['done', 'already_done']) });
/** What the desk marks a visit: arrived, completed, no-show, or back to booked. */
export const SetVisitStatus = z.object({ status: z.enum(DESK_STATUSES) });

// a name: letters of any language, spaces, - ' . (digits allowed for pets), never only spaces or symbols
/** What a name made only of spaces or symbols is told (note 15): the same words everywhere. */
const NOT_A_NAME = 'type a name, not only spaces or symbols';
/** An optional name: empty is fine, anything typed must have a letter or a digit in it. */
const hasName = (v: string | null | undefined) => !v || HAS_NAME.test(v);
const personName = z.string().trim().min(1, 'required').max(80).regex(HAS_NAME, NOT_A_NAME);
// required: with name and date of birth it is how a patient is told apart from anyone else
// numbers only (no letters, + only first), then at least ten digits; the one normaliser makes it E.164
const phoneNumber = z.string().trim().max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY).refine((v) => v.replace(/\D/g, '').length >= 10, 'a phone number with at least 10 digits');
const PatientStatus = z.enum(['active', 'new']);

/** The number a pet is being added under: who owns it and which pets are on it already, for the pet form (2026-11). */
export const HouseholdQuery = z.object({ phone: z.string().trim().min(10).max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY) });
export const Household = z.object({ owner: z.string().nullable(), pets: z.array(z.string()) });
export type Household = z.infer<typeof Household>;
export const PatientSearch = z.object({
  query: z.string().trim().min(1, 'type something to search for').max(SEARCH_MAX),
  /** new: only patients the assistant added that nobody has checked yet. */
  status: PatientStatus.optional(),
});
export const PatientListQuery = z.object({ status: PatientStatus.optional() });
export const PatientCard = z.object({
  id: z.string(), name: z.string(), firstName: z.string(), lastName: z.string(), dob: z.string(),
  /** Null only for a patient added before phone numbers were required: add one so the assistant can verify them. */
  phone: z.string().nullable(),
  /** The parent or guardian, for a patient under 18. */
  guardianName: z.string().nullable(),
  /** female, male, other, or undisclosed (prefers not to say). Null only for a patient added before v0.5.1. */
  gender: Gender.nullable(),
  /** The kind of animal, at a veterinary clinic: dog, cat, rabbit. Null for people. */
  species: z.string().nullable(),
  /** new: added by the assistant on a call; the front desk checks the details and confirms them. */
  status: PatientStatus,
  createdAt: z.iso.datetime(),
  /** The clinic's own details on the record, for the fields it still has. */
  custom: z.record(z.string(), z.string()),
  /** They agreed to reminder texts, and where: on a call, at the desk, in an import. */
  textsOk: z.boolean(),
  textsOkSource: z.enum(['call', 'staff', 'import']).nullable(),
  /** From a search only: what the record matched on, so the screen can group it (an owner's pets) and highlight it. */
  matchedOn: z.enum(['request', 'name', 'owner', 'phone', 'dob']).optional(),
  /** Its number in the clinic, shown as P-34 (batch G, D3); null for a record from before numbers. */
  number: z.number().int().nullable().optional(),
});
export const PatientList = z.object({
  patients: z.array(PatientCard),
  /** The search read its whole cap of patients: someone further on may match too. */
  truncated: z.boolean().optional(),
});
export const PatientInput = z.object({
  firstName: personName,
  // required for a person, checked by the route; a pet's family name is its owner's last name, empty for an owner with one name
  lastName: z.string().trim().max(80).refine(hasName, NOT_A_NAME).default(''),
  // "not in the future" is checked against the clinic's own date by the route, not the server's
  dob: isoDate.refine((d) => !Number.isNaN(Date.parse(d)) && d >= '1890-01-01', 'a real date of birth'),
  phone: phoneNumber,
  gender: Gender,
  // required for a patient under 18, and for every pet (its owner), checked by the route
  guardianName: z.string().trim().max(120).refine(hasName, NOT_A_NAME).nullable().optional(),
  /** The kind of animal, for a pet. Left out, an edit keeps what was there. */
  species: z.string().trim().max(40).nullable().optional(),
  /** They agreed to reminder texts. Left out, an edit keeps what was there. */
  textsOk: z.boolean().optional(),
});
export const PatientSaved = z.object({
  id: z.string(),
  /** Someone else is on file with this name and date of birth, on another phone. Saved anyway: worth a look. */
  similar: z.boolean().optional(),
});
/** Delete one pet's record, or every record on its number (the household). */
export const PatientDelete = z.object({ scope: z.enum(['pet', 'household']).default('pet') });
/** What a delete does (or would do), as counts. */
export const PatientDeleteCounts = z.object({
  /** Records deleted: 1 for a pet, every record on the number for a household. */
  records: z.number().int(),
  /** Visits still to come, cancelled. */
  upcomingCancelled: z.number().int(),
  /** Visits that have been, kept with no name so the clinic's counts stay right. */
  visitsKept: z.number().int(),
  /** Requests whose details and notes are removed (their number, type and outcome stay). */
  requests: z.number().int(),
  /** Calls no longer linked to the record; the call records follow the clinic's retention period. */
  callsUnlinked: z.number().int(),
});
/** Merge one record into another: the same pet twice, or the same owner on two numbers (every pet of the other number joins the one kept). */
export const PatientMerge = z.object({ kind: z.enum(['pet', 'household']), keepId: z.uuid(), mergeId: z.uuid() });
/** What a merge moves (or would move), as counts. */
export const PatientMergeCounts = z.object({
  /** Records merged away: 1 for a pet, every record of the other number for a household. */
  records: z.number().int(),
  /** In a household merge, pets on both numbers that become one record. */
  duplicates: z.number().int(),
  appointments: z.number().int(), calls: z.number().int(), requests: z.number().int(), texts: z.number().int(),
});

/** The clinic's own details on a record, the whole set: an empty value leaves a field blank. */
/** A POST: a field's value can be anything staff wrote, and URLs end up in logs. */
export const PatientFilter = z.object({
  species: z.string().trim().min(1).max(40).optional(),
  field: z.object({ id: z.string().max(40), value: z.string().trim().min(1).max(200) }).optional(),
});
export const CustomFieldValues = z.object({ values: z.record(z.string().max(40), z.string().max(400)) });
/** A managed list saved whole, in order; renamed: { old value: new value }, carried to every doctor. */
export const ListChange = z.object({ values: z.array(z.string().trim().min(1).max(40)).max(60), renamed: z.record(z.string().max(40), z.string().max(40)).default({}) });
/** Renamed dropdown choices of one kind of record's fields: { field id: { old choice: new choice } }. */
const ChoiceRenames = z.record(z.string().max(40), z.record(z.string().max(40), z.string().max(40)));
/**
 * Settings, Fields and lists saved together: the clinic's own fields on pets or patients, on doctors or vets and on
 * requests, and its own kinds of request. `renamed`: the dropdown choices renamed on the page, carried to every record
 * that has them. A choice removed is not renamed: records keep what they had.
 */
export const FieldsChange = z.object({
  customFields: z.array(CustomField).max(20),
  providerFields: z.array(CustomField).max(20),
  requestFields: z.array(CustomField).max(20),
  requestTopics: z.array(RequestTopic).max(20),
  renamed: z.object({ customFields: ChoiceRenames.optional(), providerFields: ChoiceRenames.optional(), requestFields: ChoiceRenames.optional() }).default({}),
});

export const PatientProfile = PatientCard.extend({
  /** The call the assistant added them on, for a patient it added. */
  createdByCallId: z.string().nullable(),
  /** The clinic's own details on this record, by field id: only fields the clinic still has. */
  customFields: z.record(z.string(), z.string()),
  /** Everyone else on the same phone number: a parent and their children. */
  household: z.array(PatientCard),
  /** The provider they have seen most, when they have seen one. */
  usualProviderId: z.string().nullable(),
  appointments: z.array(z.object({
    id: z.string(), providerId: z.string(), visitTypeId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(),
    status: z.enum(VISIT_STATUSES), bookedBy: BookedBy,
  })),
  /** Every call from this record's phone number, as one profile for the number: verified on this record, or from the number only. */
  calls: z.array(z.object({ id: z.string(), startedAt: z.iso.datetime(), outcome: z.string().nullable(), emergency: z.boolean(), channel: z.enum(['phone', 'web']), voiceSeconds: z.number().nullable(), forThisRecord: z.boolean() })),
  /** The requests of anyone on the same phone, and of the calls from it. patientId says whose it is, when anyone's. */
  requests: z.array(z.object({
    id: z.string(), number: z.number().int(), type: z.enum(['callback', 'refill', 'voicemail', 'review', 'follow_up']), status: z.enum(['open', 'done']), callId: z.string().nullable(), patientId: z.string().nullable(),
    createdAt: z.iso.datetime(), doneAt: z.iso.datetime().nullable(), details: z.record(z.string(), z.string()),
  })),
});

/** A doctor (or a room) as the Doctors page edits them. The id is made from the name when a new one has none. */
export const DoctorInput = Provider.omit({ id: true }).extend({
  id: z.string().regex(/^[A-Za-z0-9_-]{2,64}$/, 'an id is 2 to 64 letters, digits, dashes or underscores').optional(),
  // stored without a title ("Dr. Elena Ruiz" is saved as "Elena Ruiz"): the title choice says it
  name: z.string().trim().max(80).transform(bareName).pipe(z.string().min(2, 'a name of at least 2 letters').regex(HAS_NAME, NOT_A_NAME)),
  names: z.record(z.string(), z.string().trim().max(80).transform(bareName)).optional(),
  gender: Gender,
  // as typed; the clinic's country fills in the code, and a number another doctor has is refused under its field
  phone: z.string().trim().max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY).optional(),
  otherPhones: z.array(z.string().trim().max(30).regex(PHONE_TYPED, PHONE_NUMBERS_ONLY)).max(3).optional(),
  // left out: a new doctor does every visit type, and a change keeps what they do
  visitTypeIds: z.array(z.string()).min(1, 'choose at least one visit type they do').optional(),
});
/** `noProvider`: each visit type nobody does, with Settings' warning for it ("No vet does Dental care: callers can't book it"). */
export const DoctorList = z.object({ providers: z.array(Provider), visitTypes: z.array(VisitType), noProvider: z.array(z.object({ visitTypeId: z.string(), message: z.string() })) });

/** Who takes a leaving vet's visits: one vet for all of them, or (null or left out) whoever is free and does each visit type. */
export const HandoverQuery = z.object({ toProviderId: z.string().max(64).nullable().optional() });
/** The visits still to come with the leaving vet, each with the vet it would go to (same day and time) or why it cannot move. Ids, types and times only. */
export const HandoverPreview = z.object({
  visits: z.array(z.object({
    appointmentId: z.string(), startsAt: z.iso.datetime(), endsAt: z.iso.datetime(), visitTypeId: z.string(),
    /** The vet it would go to; null when no vet can take it, then `reason` and `message` say why. */
    toProviderId: z.string().nullable(), reason: z.string().nullable(), message: z.string().nullable(),
    /** The owner agreed to texts and has a number on file: a text can go once the team says yes. */
    textable: z.boolean(),
  })),
  /** The vets who could take visits, with how many each could take on their own. */
  candidates: z.array(z.object({ providerId: z.string(), canTake: z.number().int() })),
  /** The clinic's texting is on (Settings, Texting): without it no owner is texted. */
  textingOn: z.boolean(),
});
/** The moves the team confirmed, and whether to text the owners. Each move is checked again as it is made. */
export const HandoverInput = z.object({
  moves: z.array(z.object({ appointmentId: z.uuid(), toProviderId: z.string().min(1).max(64) })).min(1, 'nothing to move').max(1000),
  textOwners: z.boolean().default(false),
});
export const HandoverResult = z.object({
  moved: z.number().int(),
  /** Visits that could not move after all (someone took the time meanwhile), with why: still the leaving vet's. */
  notMoved: z.array(z.object({ appointmentId: z.string(), reason: z.string(), message: z.string() })),
  /** Texts queued to owners (each still checked against STOP and the clinic's limits when sent), and owners not texted (no yes to texts, no number, or texting off). */
  texts: z.object({ queued: z.number().int(), notTexted: z.number().int() }),
  /** Booked visits the leaving vet still has to come: 0 means they can be removed. */
  remaining: z.number().int(),
});
/** A CSV file as text: doctors or patients. `dryRun` checks every row and changes nothing. */
export const ImportInput = z.object({ csv: z.string().min(1, 'the file is empty').max(2_000_000, 'the file is larger than 2 MB'), dryRun: z.boolean().default(true) });
export const ImportResult = z.object({
  dryRun: z.boolean(),
  rows: z.array(z.object({
    line: z.number().int(), name: z.string(),
    /** add: new; update: an existing doctor; skip: already on file; error: not imported, see message */
    status: z.enum(['add', 'update', 'skip', 'error']),
    message: z.string().nullable(),
  })),
  counts: z.object({
    add: z.number().int(), update: z.number().int(), skip: z.number().int(), error: z.number().int(),
    /** imported, but a value of theirs found no room on the clinic's list (60 at most); its message says which */
    notListed: z.number().int(),
  }),
});

export const Member = z.object({
  userId: z.string(), name: z.string(), email: z.string(), role: Role, twoFactorEnabled: z.boolean(),
  /** Still on the temporary password they were given. */
  mustChangePassword: z.boolean(),
  addedAt: z.iso.datetime(), you: z.boolean(),
  /** May approve or decline refills. */
  approvesRefills: z.boolean(),
  avatarUrl: AvatarUrl,
  /** An owner: at every location of the business. Anyone else is on this location's team only. */
  allLocations: z.boolean(),
});
export const MemberList = z.object({ members: z.array(Member) });
/** The name is used only when the email is new to Attendra; without one, the part of the email before the @. */
export const AddMember = z.object({ name: z.string().trim().max(80).refine(hasName, NOT_A_NAME).optional(), email: z.email().max(200), role: Role, approvesRefills: z.boolean().default(false),
  /** Owners only: invite to every open location of the business, one Accept for all. An owner invitation is account-wide by itself. */
  allLocations: z.boolean().default(false) });
/** Your own name, as it shows to your team. */
export const ProfileName = z.object({ name: z.string().trim().min(2, 'at least 2 characters').max(80, 'at most 80 characters').regex(HAS_NAME, NOT_A_NAME) });
export const AvatarSaved = z.object({ avatarUrl: z.string() });
/** The temporary password is shown once, for the manager to pass on in person. It must be changed at first sign-in and expires after 72 hours. */
export const AddedMember = z.object({ userId: z.string(), temporaryPassword: z.string(), expiresInHours: z.number() });
/**
 * The answer to adding a person: "invite sent", whatever the email. Where the deployment
 * cannot send email, a new person instead gets an account and a temporary password, shown
 * once, as before.
 */
export const AddResult = z.object({
  status: z.literal('invite_sent'), email: z.string(),
  userId: z.string().optional(), temporaryPassword: z.string().optional(), expiresInHours: z.number().optional(),
});
/** The invitations a team is waiting on. */
export const TeamInvitationList = z.object({
  invitations: z.array(z.object({ id: z.string(), email: z.string(), role: Role, approvesRefills: z.boolean(), invitedBy: z.string(), createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
    /** Sent to every location of the business at once. */
    allLocations: z.boolean() })),
});
const InvitedLocation = z.object({ id: z.string(), name: z.string() });
/** The invitations waiting for the signed-in person, from any clinic: one per invitation, or per "every location" invitation. */
export const MyInvitationList = z.object({
  invitations: z.array(z.object({ id: z.string(), clinicId: z.string(), clinicName: z.string(), organizationName: z.string(), role: Role, approvesRefills: z.boolean(), expiresAt: z.iso.datetime(),
    /** The locations accepting opens: one, or every location of the business. */
    locations: z.array(InvitedLocation), allLocations: z.boolean() })),
});
/**
 * One invitation as its link (/invite/<id>) shows it to the signed-in person. For their own
 * address: the clinic, role and state. For another address, only that: nothing about the clinic.
 */
export const InvitationView = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['other_address', 'not_found']) }),
  z.object({ state: z.enum(['pending', 'accepted', 'declined', 'canceled', 'expired']), id: z.string(), clinicId: z.string(), clinicName: z.string(), organizationName: z.string(),
    role: Role, approvesRefills: z.boolean(), expiresAt: z.iso.datetime(), locations: z.array(InvitedLocation), allLocations: z.boolean() }),
]);
/** Accepted: the clinic to open. */
export const AcceptedInvitation = z.object({ clinicId: z.string() });
/** A new role, whether they may approve refills, or both. */
export const ChangeMember = z.object({ role: Role.optional(), approvesRefills: z.boolean().optional() })
  .refine((b) => b.role !== undefined || b.approvesRefills !== undefined, 'give a role or approvesRefills');

export const OverviewQuery = z.object({ days: z.coerce.number().int().min(1).max(31).default(7) });
const Activity = z.object({
  callsAnswered: z.number(),
  booked: z.number(),
  rescheduled: z.number(),
  cancelled: z.number(),
  requestsTaken: z.number(),
  handedToStaff: z.number(),
  afterHours: z.number(),
  /** Calls where the emergency script ran. */
  emergencies: z.number(),
  talkMinutes: z.number(),
  /** talkMinutes at the per-minute rate below, in US dollars. */
  estimatedCost: z.number(),
});
/** Counts only, for the home screen. No patient data, so a viewer sees it too. */
export const Overview = z.object({
  days: z.number(), costPerMinute: z.number(), today: Activity, period: Activity,
  /** Per clinic-time day, oldest first: for the trend lines. Counts only. */
  daily: z.array(z.object({ date: z.string(), calls: z.number(), booked: z.number(), requests: z.number() })),
});
/** A link the hosting layer gives: a path on this site or an https address, nothing a browser would run. */
const SafeLink = z.string().max(300).refine((v) => (v.startsWith('/') && !v.startsWith('//')) || v.startsWith('https://'), 'expected a path or an https address');
/** The hosting layer's plan for a clinic, as it sets it: what the dashboard shows of the month's minutes and the trial. */
/** A clinic's name as the hosting layer renames a location: the dashboard and the assistant follow. */
export const ClinicName = z.object({ name: z.string().trim().min(2, 'at least 2 characters').max(60, 'at most 60 characters') });
/** A location at a glance for the hosting layer's Locations page: counts only, no call or patient details. */
// phoneNumber: the first number in the settings, as before; assistantNumber and ownLine: the two numbers by name
// (note 2026-11-16 N1), the assistant's from provisioning and the clinic's own line from Setup, null when there is none
export const ClinicOverview = z.object({ name: z.string(), phoneNumber: z.string().nullable(), assistantNumber: z.string().nullable(), ownLine: z.string().nullable(), city: z.string().nullable(), callsToday: z.number().int(), openRequests: z.number().int() });
/** Counts only: how the clinic's providers stand on the one-number rule, for the hosting layer's check after a deploy. */
export const ProviderPhoneReport = z.object({ providers: z.number().int(), withPhone: z.number().int(), withoutPhone: z.number().int(), sharedNumbers: z.number().int(), providersSharing: z.number().int() });
export type ProviderPhoneReport = z.infer<typeof ProviderPhoneReport>;
export type ClinicOverview = z.infer<typeof ClinicOverview>;
export const HostingPlan = z.object({
  status: z.enum(['trial', 'active', 'past_due', 'suspended', 'canceled']),
  /** Call minutes a month included at this clinic. */
  includedMinutes: z.number().int().min(0).max(100_000),
  /** Texts a month included at this clinic; a hosting layer from before texts were counted leaves it out. */
  includedTexts: z.number().int().min(0).max(1_000_000).optional(),
  /** The minutes' month: phone calls from periodStart count toward includedMinutes; it starts again at periodEnd. */
  periodStart: z.iso.datetime().nullable(),
  periodEnd: z.iso.datetime().nullable(),
  trialEndsAt: z.iso.datetime().nullable(),
  /** The trial's length, for its countdown. */
  trialDays: z.number().int().min(1).max(365).default(14),
  /** When the plan ends, its renewal turned off. */
  endsAt: z.iso.datetime().nullable(),
  /** Where an owner manages the plan. */
  manageUrl: SafeLink.nullable(),
  /** Where an owner adds another location to this business (same business, one bill); a hosting layer from before leaves it out. */
  addLocationUrl: SafeLink.nullable().optional(),
  /** Where an owner opens a separate business on the same login (its own plan, trial, setup and team). */
  newClinicUrl: SafeLink.nullable().optional(),
  /**
   * A line the hosting layer wants on every page (free minutes nearly used, the assistant paused until a card
   * is added): what the owner reads, with the link to the plan, and what the rest of the team reads.
   */
  notice: z.object({ level: z.enum(['warn', 'danger']), owner: z.string().min(1).max(300), team: z.string().min(1).max(300) }).nullable().optional(),
  /**
   * The owner's steps from a finished setup to real calls (the plan, a number, forwarding, texting), as the
   * hosting layer keeps them: a card on Today until they are done. `optional`: real calls do not wait for it.
   */
  goLive: z.object({
    setupUrl: SafeLink.nullable(),
    steps: z.array(z.object({
      title: z.string().min(1).max(80),
      status: z.string().min(1).max(80),
      state: z.enum(['done', 'todo', 'wait', 'problem']),
      href: SafeLink.nullable(),
      optional: z.boolean().default(false),
    })).min(1).max(8),
  }).nullable().optional(),
});
export const AssistantChoicesQuery = z.object({ assistantName: z.string().trim().regex(/^[\p{L}\p{M}]{2,24}$/u, 'the assistant name is one word of 2 to 24 letters').optional() });
/** What setting up the assistant offers: the voices with a sample, and the greeting each language suggests for a name. */
export const AssistantChoices = z.object({
  voices: z.array(z.object({ id: z.string(), label: z.string() })),
  /** The suggested greeting per language, for the name asked about (or the saved one). */
  suggested: z.record(z.string(), z.string()),
  /** The saved greeting is still the suggested one for the saved name, so it can follow a new name. */
  savedIsSuggested: z.boolean(),
  /** The limits the setup page's fields share with Settings (core SETTINGS_LIMITS). */
  limits: z.object({ greeting: z.number().int(), assistantName: z.object({ min: z.number().int(), max: z.number().int() }), faqQuestion: z.number().int(), faqAnswer: z.number().int() }),
});
/** The plan and this month's phone minutes, for every member. Counts only; a self-hosted install has no plan. */
export const ClinicPlan = z.object({ plan: HostingPlan.nullable(), minutesUsed: z.number().int().nullable(), textsUsed: z.number().int().nullable().default(null) });

// the oldest 20, and how many are waiting in all
// urgent ones first: they lead Today's list
export const WaitingTasks = z.object({ tasks: z.array(z.object({ id: z.string(), number: z.number().int(), type: z.enum(['callback', 'refill', 'voicemail', 'review', 'follow_up']), createdAt: z.iso.datetime(), callId: z.string().nullable(), urgent: z.boolean(), origin: z.enum(['emergency']).nullable().optional(), kind: z.string().nullable() })), total: z.number().int(),
  /** How many are waiting, by type: a vet clinic's refill queue on the home screen. */
  byType: z.record(z.string(), z.number().int()) });

export const AuditEntry = z.object({
  id: z.number(), at: z.iso.datetime(), actor: z.string(), action: z.string(),
  entity: z.string(), entityId: z.string().nullable(), callId: z.string().nullable(),
  /** How much, never what: { characters: 24 }, { transcriptLines: 412 }. */
  counts: z.record(z.string(), z.number()).nullable(),
});
export const AuditPage = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const AuditList = z.object({ entries: z.array(AuditEntry), next: z.number().nullable() });
/**
 * The Audit log's search (batch G, D4), a POST body: what was typed, and what it means in the log's own codes, which the
 * page works out from its words (the actions whose label says it, the people whose name it is, the kinds of record).
 * A row matches any of them, or has the typed text in its action, kind of record or request number.
 */
export const AuditSearch = AuditPage.extend({
  q: z.string().trim().min(1, 'type something to search for').max(SEARCH_MAX),
  actions: z.array(z.string().max(80)).max(500).default([]),
  actors: z.array(z.string().max(120)).max(200).default([]),
  entities: z.array(z.string().max(40)).max(40).default([]),
});

export const ApiError = z.object({ error: z.string(), message: z.string().optional(), issues: z.array(z.object({ path: z.string(), message: z.string() })).optional() });

export type Health = z.infer<typeof Health>;
export type Me = z.infer<typeof Me>;
export type AvatarSaved = z.infer<typeof AvatarSaved>;
export type HostingPlan = z.infer<typeof HostingPlan>;
export type ClinicPlan = z.infer<typeof ClinicPlan>;
export type AssistantChoices = z.infer<typeof AssistantChoices>;
export type CallSummary = z.infer<typeof CallSummary>;
export type CallList = z.infer<typeof CallList>;
export type CallDetail = z.infer<typeof CallDetail>;
export type CallSummaryCard = z.infer<typeof CallSummaryCard>;
export type LiveCall = z.infer<typeof LiveCall>;
export type QaExport = z.infer<typeof QaExport>;
export type ApiKeyView = z.infer<typeof ApiKeyView>;
export type ApiKeys = z.infer<typeof ApiKeys>;
export type ApiKeyCreated = z.infer<typeof ApiKeyCreated>;
export type Quality = z.infer<typeof Quality>;
export type QualityWeek = z.infer<typeof QualityWeek>;
export type KnowledgeDocument = z.infer<typeof KnowledgeDocument>;
export type KnowledgeDocuments = z.infer<typeof KnowledgeDocuments>;
export type KnowledgeAnswer = z.infer<typeof KnowledgeAnswer>;
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;
export type WebhookEndpoints = z.infer<typeof WebhookEndpoints>;
export type WebhookSecret = z.infer<typeof WebhookSecret>;
export type WebhookAttempt = z.infer<typeof WebhookAttempt>;
export type WebhookAttempts = z.infer<typeof WebhookAttempts>;
export type LiveCalls = z.infer<typeof LiveCalls>;
export type Task = z.infer<typeof Task>;
export type TaskList = z.infer<typeof TaskList>;
export type TaskHistory = z.infer<typeof TaskHistory>;
export type TextItem = z.infer<typeof TextItem>;
export type TextList = z.infer<typeof TextList>;
export type TextPage = z.infer<typeof TextPage>;
export type TextSummary = z.infer<typeof TextSummary>;
export type TestCall = z.infer<typeof TestCall>;
export type EmergencyReview = z.infer<typeof EmergencyReview>;
export type TestCallAllowance = z.infer<typeof TestCallAllowance>;
export type TestCallNumbers = z.infer<typeof TestCallNumbers>;
export type TaskCount = z.infer<typeof TaskCount>;
export type AuditEntry = z.infer<typeof AuditEntry>;
export type AuditList = z.infer<typeof AuditList>;
export type ApiError = z.infer<typeof ApiError>;
export type Appointment = z.infer<typeof Appointment>;
export type AppointmentDetail = z.infer<typeof AppointmentDetail>;
export type ReminderInfo = z.infer<typeof ReminderInfo>;
export type Schedule = z.infer<typeof Schedule>;
export type SlotList = z.infer<typeof SlotList>;
export type BookAppointment = z.infer<typeof BookAppointment>;
export type AppointmentChange = z.infer<typeof AppointmentChange>;
export type CancelReason = z.infer<typeof CancelReason>;
export type BookedBy = z.infer<typeof BookedBy>;
export type PatientCard = z.infer<typeof PatientCard>;
export type CancelledList = z.infer<typeof CancelledList>;
export type ScheduleSearchResult = z.infer<typeof ScheduleSearchResult>;
export type PatientList = z.infer<typeof PatientList>;
export type PatientInput = z.infer<typeof PatientInput>;
export type PatientSaved = z.infer<typeof PatientSaved>;
export type PatientDeleteCounts = z.infer<typeof PatientDeleteCounts>;
export type PatientMergeCounts = z.infer<typeof PatientMergeCounts>;
export type PatientProfile = z.infer<typeof PatientProfile>;
export type Overview = z.infer<typeof Overview>;
export type WaitingTasks = z.infer<typeof WaitingTasks>;
export type TaskAssignees = z.infer<typeof TaskAssignees>;
export type Member = z.infer<typeof Member>;
export type MemberList = z.infer<typeof MemberList>;
export type AddedMember = z.infer<typeof AddedMember>;
export type AddResult = z.infer<typeof AddResult>;
export type TeamInvitationList = z.infer<typeof TeamInvitationList>;
export type MyInvitationList = z.infer<typeof MyInvitationList>;
export type AcceptedInvitation = z.infer<typeof AcceptedInvitation>;
export type InvitationView = z.infer<typeof InvitationView>;
export type DoctorInput = z.infer<typeof DoctorInput>;
export type DoctorList = z.infer<typeof DoctorList>;
export type HandoverPreview = z.infer<typeof HandoverPreview>;
export type HandoverResult = z.infer<typeof HandoverResult>;
export type ImportResult = z.infer<typeof ImportResult>;
