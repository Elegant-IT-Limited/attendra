// SPDX-License-Identifier: AGPL-3.0-only
import { addDays, bookableProviders, ownLineOf, ClinicConfig, countryCopy, DEFAULT_VOICE, INDUSTRIES, localDateOf, openMinutes, REALTIME_VOICES, sharedProviderPhones, starterClinic, textingOf, vapiAlertAt, VAPI_INTERNAL_ONLY, vapiAllowed, VapiVoiceChoice, VOICE_ENGINES, type VoiceEngineName, zonedInstant } from '@attendra/core';
import {
  addClinicToOrganization, addMembership, assignNumber, clinicCosts, clinicOwners, confirmEmail, createOrganizationWithClinic, type Database, type FrontDeskRepository,
  openOrganizationForOwner, type PhiCipher, phoneCallsSince, phoneUsage, purgeClinic, qualityRows, releaseNumber, removeUnconfirmedAccount, resetTwoFactor, schema, setClinicClosed, setHostingPlan, setTestCallLimit, testCallStarts, topUpTestCalls, vapiConcurrency,
} from '@attendra/db';
import { and, eq } from 'drizzle-orm';
import type { Logger } from '@attendra/observability';
import { Body, type CanActivate, Controller, Delete, type ExecutionContext, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Auth } from '../auth';
import { checkSignature } from '../http/signature';
import { Public } from '../http/staff.guard';
import { API_OPTIONS, type ApiOptions, AUTH, CIPHER, CLOCK, DB, FRONT_DESK, LOGGER, VAPI } from '../http/tokens';
import { ZodPipe } from '../http/zod.pipe';
import { ClinicName, ClinicOverview, HostingPlan, type ProviderPhoneReport } from '../contracts';
import { createAccount, deleteNewAccount, findAccount } from '../members';
import { COST_PER_MINUTE } from '../overview/overview.controller';
import { qualityWeeks, weekStart } from '../quality/metrics';
import { VapiLocations, VapiRefusal } from './vapi';

/** How long an unconfirmed sign-up is kept before a new one may replace it: the hosting layer's link lifetime. */
const UNCONFIRMED_KEPT_MS = 48 * 3_600_000;

/**
 * How a clinic opened by the hosting layer answers from its first call (2026-11-08): path A, gpt-realtime calling
 * the tools API itself, at the deployment's realtime model. The planner path stays as the one-step fallback per clinic
 * (`PUT clinics/:id/voice-flow {flow: 'planner'}` with `voice-engine {engine: 'gpt-live'}`). A self-hosted install
 * opens its clinics without this: since H5 (2026-11-29) a clinic with no flow set is on the tools path too, on the
 * deployment's default engine; the planner only where its operator sets it.
 */
export const NEW_CLINIC_VOICE = { voiceFlow: 'tools', voiceEngine: 'gpt-realtime' } as const satisfies Pick<ClinicConfig, 'voiceFlow' | 'voiceEngine'>;

/** The pack's first settings for a clinic the hosting layer opens: an account's first, another business, or a location. */
function hostedStarterClinic(input: Parameters<typeof starterClinic>[0]): ClinicConfig {
  return { ...starterClinic(input), ...NEW_CLINIC_VOICE };
}

/** The city in a clinic's address, as the hosting layer shows it on a location's card: the last part that is not a postcode or a country of two letters. */
export function cityOf(address: string | undefined): string | null {
  const parts = (address ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  for (const part of parts.reverse()) {
    const words = part.replace(/\b[A-Z]{2}\b\s*\d{3,}.*$|\b\d{4,}.*$/g, '').trim();
    if (words && !/^[A-Z]{2}$/.test(words) && !/^\d/.test(words)) return words;
  }
  return null;
}

const NewAccount = z.object({
  organization: z.object({ name: z.string().trim().min(2).max(100) }),
  clinic: z.object({
    name: z.string().trim().min(2).max(100),
    timezone: z.string().min(1).max(64),
    industry: z.enum(INDUSTRIES),
    phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'expected E.164, like +13035550100'),
    /** The country the owner chose at sign-up (ISO code): the emergency number callers are told, whatever the phone's prefix. */
    country: z.string().regex(/^[A-Z]{2}$/, 'a two-letter country code').optional(),
  }),
  owner: z.object({ name: z.string().trim().min(1).max(100), email: z.email().max(254), password: z.string().min(12).max(128) }),
  /** Total browser test-call time, for a trial; absent is no limit. */
  testCallMinutes: z.number().int().min(0).max(600).optional(),
  plan: z.string().trim().min(1).max(40).default('hosted'),
  /**
   * The address has an account whose email was never confirmed and the hosting layer has no
   * record of it (a sign-up it could not finish, or one made with someone else's address):
   * that account, with what it opened alone, is removed and this one opened instead, once it is
   * older than its confirmation link (48 hours).
   */
  replaceUnconfirmed: z.boolean().default(false),
});
// an owner's second business: the same login, so no owner details; userId is the engine's, from /me
const ForUser = z.object({
  userId: z.string().min(1).max(100),
  organization: NewAccount.shape.organization,
  clinic: NewAccount.shape.clinic,
  testCallMinutes: NewAccount.shape.testCallMinutes,
  plan: NewAccount.shape.plan,
});
const NewLocation = z.object({ clinic: NewAccount.shape.clinic, testCallMinutes: z.number().int().min(0).max(600).optional() });
const Email = z.object({ email: z.email().max(254) });
const Limit = z.object({ seconds: z.number().int().min(0).nullable() });
const TopUp = z.object({ remainingSeconds: z.number().int().min(0).max(24 * 3600), dryRun: z.boolean().optional() });
const TextingSwitch = z.object({ enabled: z.boolean() });
const AnsweringSwitch = z.object({ paused: z.boolean() });
const PlanBody = z.object({ plan: HostingPlan.nullable() });
const Closed = z.object({ closed: z.boolean() });
const Flag = z.enum(['0', '1']).default('0').transform((v) => v === '1');
const PurgeQuery = z.object({ force: Flag, keepLogins: Flag });
// 'vapi' (batch 6): the location's calls come through Vapi, once its assistant and number are there (PUT clinics/:id/vapi)
const EngineChoice = z.object({ engine: z.enum(VOICE_ENGINES).nullable() });
/** The location's own voice on Vapi (null: the default; absent: kept), and which of its numbers goes to Vapi (absent: its first). */
const VapiBody = z.object({ voice: VapiVoiceChoice.nullable().optional(), number: z.string().regex(/^\+[1-9]\d{7,14}$/, 'expected E.164, like +13035550100').optional() }).strict();
const FlowChoice = z.object({ flow: z.enum(['planner', 'tools']).nullable() });
const ModelChoice = z.object({ model: z.enum(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']).nullable() });
/** A voice both engines speak (core REALTIME_VOICES), or null for the default (core DEFAULT_VOICE). */
const VoiceChoice = z.object({ voice: z.enum(REALTIME_VOICES).nullable() });
const Period = z.object({ from: z.iso.datetime(), to: z.iso.datetime() }).refine((p) => p.from < p.to, 'from must be before to');
const ReportQuery = z.object({ weeks: z.coerce.number().int().min(1).max(8).default(1) });
// a POST body, so a caller's number is never in an address: since when, and optionally the number a check call comes from
const CallsCheck = z.object({ since: z.iso.datetime(), from: z.string().regex(/^\+[1-9]\d{7,14}$/, 'expected E.164, like +13035550100').optional() });

const digest = (s: string) => createHash('sha256').update(s).digest();
const newId = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`;

/**
 * The shared token, checked before anything else, the body included: a request without it
 * is 401 whatever it carries (404 when the deployment has no token), never a 422 that would
 * say what a valid body looks like.
 *
 * A request may prove it holds the token by signing itself with it (http/signature.ts), so
 * the token never travels. A signature that is present must be valid and recent, whatever
 * else the request carries. With ATTENDRA_PROVISIONING_SIGNATURES=require, a signature is the
 * only way in: the bearer token alone is refused.
 */
@Injectable()
export class ProvisioningToken implements CanActivate {
  constructor(@Inject(API_OPTIONS) private readonly options: ApiOptions, @Inject(CLOCK) private readonly now: () => Date) {}

  canActivate(ctx: ExecutionContext): boolean {
    const token = this.options.provisioningToken;
    if (!token) throw new NotFoundException({ error: 'not_found' });
    const req = ctx.switchToHttp().getRequest<FastifyRequest & { rawBody?: Buffer }>();
    const signed = checkSignature(token, { method: req.method, path: req.url, body: rawBodyOf(req), headers: req.headers }, this.now());
    if (signed === 'valid') return true;
    if (signed !== 'missing') throw new HttpException({ error: signed === 'stale' ? 'signature_expired' : 'bad_signature' }, 401);
    if (this.options.provisioningSignatures === 'require') throw new HttpException({ error: 'signature_required' }, 401);
    const authorization = req.headers.authorization;
    if (typeof authorization !== 'string' || !timingSafeEqual(digest(authorization), digest(`Bearer ${token}`))) throw new HttpException({ error: 'unauthorized' }, 401);
    return true;
  }
}

/** The body as it arrived, for the signature: kept by the API's JSON parser (app.ts); a body-less request signs the empty string. */
function rawBodyOf(req: FastifyRequest & { rawBody?: Buffer }): Uint8Array | undefined {
  if (req.rawBody) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  return undefined;
}

/**
 * What a hosting layer (sign-up, billing, numbers) does to accounts, with a bearer token
 * shared between the two services: open an account, confirm its email, set its test-call
 * time, point numbers at it, read its minutes and its weekly numbers. None of it reads
 * patient data. Without ATTENDRA_PROVISIONING_TOKEN the routes answer 404.
 */
@ApiExcludeController()
@Public()
@UseGuards(ProvisioningToken)
@Controller('provisioning')
export class ProvisioningController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(FRONT_DESK) private readonly desk: FrontDeskRepository,
    @Inject(LOGGER) private readonly log: Logger,
    @Inject(CLOCK) private readonly now: () => Date,
    @Inject(CIPHER) private readonly cipher: PhiCipher,
    @Inject(VAPI) private readonly vapi: VapiLocations | null,
  ) {}

  /** A new organization, its clinic with the pack's first settings, and its owner, who signs in once the email is confirmed. */
  @Post('accounts')
  @HttpCode(201)
  async open(@Body(new ZodPipe(NewAccount)) body: z.infer<typeof NewAccount>) {
    // checked first: nothing is replaced for a request that cannot open an account
    let config: ClinicConfig;
    try {
      config = hostedStarterClinic({ id: newId('clinic'), ...body.clinic });
    } catch {
      throw new HttpException({ error: 'invalid_request', issues: [{ path: 'clinic', message: 'unknown time zone or number' }] }, 422);
    }
    const taken = await findAccount(this.auth, body.owner.email);
    // an unconfirmed account is replaced only once its confirmation link has run out: before
    // then, its link could confirm whoever signed up second with the same address
    const replaced = !!taken && body.replaceUnconfirmed && !taken.emailVerified
      && (await removeUnconfirmedAccount(this.db, body.owner.email, { createdBefore: new Date(Date.now() - UNCONFIRMED_KEPT_MS) })) === 'removed';
    if (taken && !replaced) {
      // a confirmed account says so; one not confirmed yet says that too, so the hosting layer can send its link again
      throw new HttpException({ error: 'email_taken', confirmed: taken.emailVerified }, 409);
    }
    const organizationId = newId('org');
    const userId = await createAccount(this.auth, { ...body.owner, emailVerified: false });
    try {
      await createOrganizationWithClinic(this.db, { id: organizationId, name: body.organization.name, plan: body.plan }, config);
      await addMembership(this.db, organizationId, userId, 'owner');
      if (body.testCallMinutes !== undefined) await setTestCallLimit(this.db, config.id, body.testCallMinutes * 60);
    } catch (err) {
      await deleteNewAccount(this.auth, userId).catch(() => {});
      this.log.error({ name: (err as Error).name }, 'provisioning: account could not be opened');
      throw new HttpException({ error: 'not_opened' }, 500);
    }
    return { organizationId, clinicId: config.id, userId };
  }

  /**
   * A separate business for someone who already owns a clinic, on the same login: a new
   * organization and clinic with its own plan, trial, setup and team, starting empty. 403
   * not_an_owner unless the login owns at least one organization (staff sign up with
   * another email); 409 not_confirmed for a login whose email was never confirmed.
   */
  @Post('accounts/for-user')
  @HttpCode(201)
  async openForOwner(@Body(new ZodPipe(ForUser)) body: z.infer<typeof ForUser>) {
    let config: ClinicConfig;
    try {
      config = hostedStarterClinic({ id: newId('clinic'), ...body.clinic });
    } catch {
      throw new HttpException({ error: 'invalid_request', issues: [{ path: 'clinic', message: 'unknown time zone or number' }] }, 422);
    }
    const organizationId = newId('org');
    const result = await openOrganizationForOwner(this.db, body.userId, { id: organizationId, name: body.organization.name, plan: body.plan }, config);
    if (result === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (result === 'not_confirmed') throw new HttpException({ error: 'not_confirmed' }, 409);
    if (result === 'not_an_owner') throw new HttpException({ error: 'not_an_owner' }, 403);
    if (body.testCallMinutes !== undefined) await setTestCallLimit(this.db, config.id, body.testCallMinutes * 60);
    this.log.info({ user_id: body.userId, organization_id: organizationId, clinic_id: config.id }, 'provisioning: an owner opened another organization');
    return { organizationId, clinicId: config.id, userId: body.userId };
  }

  /** Another location in an organization: its own clinic, with the first one's assistant settings. Everyone in the organization sees it. */
  @Post('organizations/:organizationId/clinics')
  @HttpCode(201)
  async addLocation(@Param('organizationId') organizationId: string, @Body(new ZodPipe(NewLocation)) body: z.infer<typeof NewLocation>) {
    let config: ClinicConfig;
    try {
      config = hostedStarterClinic({ id: newId('clinic'), ...body.clinic });
    } catch {
      throw new HttpException({ error: 'invalid_request', issues: [{ path: 'clinic', message: 'unknown time zone or number' }] }, 422);
    }
    const clinicId = await addClinicToOrganization(this.db, organizationId, config);
    if (!clinicId) throw new NotFoundException({ error: 'not_found' });
    if (body.testCallMinutes !== undefined) await setTestCallLimit(this.db, clinicId, body.testCallMinutes * 60);
    return { clinicId };
  }

  /**
   * A sign-up the hosting layer could not finish (its own record failed after the account
   * was opened): the account goes again, with what it opened alone, so the person can sign
   * up again. Only an account whose email was never confirmed and that has had no calls.
   */
  @Delete('accounts/unconfirmed')
  @HttpCode(204)
  async removeUnconfirmed(@Body(new ZodPipe(Email)) body: z.infer<typeof Email>) {
    const result = await removeUnconfirmedAccount(this.db, body.email);
    if (result === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (result !== 'removed') throw new HttpException({ error: result }, 409);
  }

  /** Support, for someone who lost their phone and has nobody to reset two-step sign-in for them (a sole owner). Signs them out everywhere. */
  @Post('users/reset-two-factor')
  @HttpCode(204)
  async resetTwoFactor(@Body(new ZodPipe(Email)) body: z.infer<typeof Email>) {
    const user = await findAccount(this.auth, body.email);
    if (!user) throw new NotFoundException({ error: 'not_found' });
    await resetTwoFactor(this.db, user.id);
    this.log.info({ user_id: user.id }, 'provisioning: two-step sign-in reset by support');
  }

  @Post('email-confirmations')
  @HttpCode(204)
  async confirm(@Body(new ZodPipe(Email)) body: z.infer<typeof Email>) {
    if (!(await confirmEmail(this.db, body.email))) throw new NotFoundException({ error: 'not_found' });
  }

  @Put('clinics/:clinicId/test-call-limit')
  @HttpCode(204)
  async limit(@Param('clinicId') clinicId: string, @Body(new ZodPipe(Limit)) body: z.infer<typeof Limit>) {
    if (!(await setTestCallLimit(this.db, clinicId, body.seconds))) throw new NotFoundException({ error: 'not_found' });
  }

  /**
   * At least this much test-call time left: the limit becomes the time used plus it, never lower than
   * it was. For plan changes and one-off top-ups, where a total would take back what was already used.
   */
  @Post('clinics/:clinicId/test-call-top-up')
  @HttpCode(200)
  async topUp(@Param('clinicId') clinicId: string, @Body(new ZodPipe(TopUp)) body: z.infer<typeof TopUp>) {
    const result = await topUpTestCalls(this.db, clinicId, body.remainingSeconds, new Date(), body.dryRun ?? false);
    if (!result) throw new NotFoundException({ error: 'not_found' });
    if (result.changed && !body.dryRun) this.log.info({ clinic_id: clinicId, limit_seconds: result.newLimitSeconds }, 'provisioning: test-call time topped up');
    return result;
  }

  /** Texting during calls on or off: the hosting layer turns it on when the clinic's texting registration (A2P) is approved. */
  @Put('clinics/:clinicId/texting')
  @HttpCode(204)
  async texting(@Param('clinicId') clinicId: string, @Body(new ZodPipe(TextingSwitch)) body: z.infer<typeof TextingSwitch>) {
    const done = await this.desk.updateSettings(clinicId, 'provisioning', 'clinic.texting.' + (body.enabled ? 'on' : 'off'), clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      if ((c.texting?.enabled ?? false) === body.enabled) return { result: true };
      return { save: { ...c, texting: { ...textingOf(c), enabled: body.enabled } }, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  /**
   * The assistant paused or answering again: the hosting layer pauses it when a plan's free minutes are used up
   * or a payment is missing. Paused, calls go to the front desk while it takes transfers, or hear a short message.
   */
  @Put('clinics/:clinicId/answering')
  @HttpCode(204)
  async answering(@Param('clinicId') clinicId: string, @Body(new ZodPipe(AnsweringSwitch)) body: z.infer<typeof AnsweringSwitch>) {
    const done = await this.desk.updateSettings(clinicId, 'provisioning', 'clinic.answering.' + (body.paused ? 'paused' : 'resumed'), clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      if ((c.answeringPaused ?? false) === body.paused) return { result: true };
      return { save: { ...c, answeringPaused: body.paused }, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  /** The clinic's plan as the dashboard shows it (minutes, trial days); null clears it. Set on every change to the plan. */
  @Put('clinics/:clinicId/plan')
  @HttpCode(204)
  async plan(@Param('clinicId') clinicId: string, @Body(new ZodPipe(PlanBody)) body: z.infer<typeof PlanBody>) {
    if (!(await setHostingPlan(this.db, clinicId, body.plan))) throw new NotFoundException({ error: 'not_found' });
  }

  /** Closes a clinic (a location removed) or opens it again within 30 days. Nothing is deleted. */
  @Put('clinics/:clinicId/closed')
  @HttpCode(204)
  async closed(@Param('clinicId') clinicId: string, @Body(new ZodPipe(Closed)) body: z.infer<typeof Closed>) {
    if (!(await setClinicClosed(this.db, clinicId, body.closed, this.now()))) throw new NotFoundException({ error: 'not_found' });
    this.log.info({ clinic_id: clinicId, closed: body.closed }, 'provisioning: clinic closed or reopened');
  }

  /**
   * What deleting a clinic would remove, table by table, with the same options as the delete,
   * and what would refuse it: `{ counts, blockers }`. Nothing is changed.
   */
  @Get('clinics/:clinicId/purge-preview')
  async purgePreview(@Param('clinicId') clinicId: string, @Query(new ZodPipe(PurgeQuery)) q: z.infer<typeof PurgeQuery>) {
    const result = await purgeClinic(this.db, clinicId, { ...q, dryRun: true, now: this.now() });
    if (result.status !== 'dry_run') throw new NotFoundException({ error: 'not_found' });
    return { counts: result.counts, blockers: result.blockers };
  }

  /**
   * Deletes a clinic closed at least 30 days ago, with everything recorded for it, and says
   * how many rows went from each table: `{ deleted }`. `?force=1` takes an open clinic or one
   * closed recently too (a tester's), `?keepLogins=1` keeps the logins. 409 with the first
   * blocker: `not_closed`, `closed_recently`, `call_in_progress`, or `number_assigned` (the
   * hosting layer releases its numbers first). The clinic's own audit log goes with it, so the
   * hosting layer records who asked.
   */
  @Delete('clinics/:clinicId')
  @HttpCode(200)
  async purge(@Param('clinicId') clinicId: string, @Query(new ZodPipe(PurgeQuery)) q: z.infer<typeof PurgeQuery>) {
    const result = await purgeClinic(this.db, clinicId, { ...q, now: this.now() });
    if (result.status === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (result.status === 'refused') throw new HttpException({ error: result.blockers[0], blockers: result.blockers }, 409);
    if (result.status !== 'purged') throw new HttpException({ error: 'not_purged' }, 500);
    const rows = Object.values(result.counts).reduce((a, b) => a + b, 0);
    this.log.info({ clinic_id: clinicId, forced: q.force, kept_logins: q.keepLogins, rows }, 'provisioning: clinic deleted');
    return { deleted: result.counts };
  }

  /**
   * Which voice engine answers this clinic's calls; null goes back to the deployment's default. Not something the clinic
   * sets. 'vapi' (batch 6) needs the location's Vapi assistant and number first (`PUT clinics/:id/vapi`; 409
   * vapi_not_provisioned otherwise), and keeps the engine it had as `vapi.overflowEngine`: the one that answers a call still
   * reaching our own SIP path. Answers 200 `{ previous }`, the engine it replaced (null: the deployment's default), so
   * switching back restores exactly what the clinic had (it was 204 with no body before batch 6). Audited as
   * clinic.voice_engine.<engine>.
   */
  @Put('clinics/:clinicId/voice-engine')
  @HttpCode(200)
  async voiceEngine(@Param('clinicId') clinicId: string, @Body(new ZodPipe(EngineChoice)) body: z.infer<typeof EngineChoice>): Promise<{ previous: VoiceEngineName | null }> {
    type Done = { previous: VoiceEngineName | null } | 'not_provisioned' | 'internal_only';
    const done = await this.desk.updateSettings<Done>(clinicId, 'provisioning', `clinic.voice_engine.${body.engine ?? 'default'}`, clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      const previous = c.voiceEngine ?? null;
      if (previous === body.engine) return { result: { previous } };
      if (body.engine === 'vapi') {
        // only internal clinics use Vapi (H4): another stays on the engine it has
        if (!vapiAllowed(c)) return { result: 'internal_only' };
        if (!c.vapi?.assistantId || !c.vapi.phoneNumberId) return { result: 'not_provisioned' };
        return { save: { ...c, voiceEngine: 'vapi', vapi: { ...c.vapi, overflowEngine: VapiLocations.overflowOf(c.voiceEngine, c.vapi.overflowEngine) } }, result: { previous } };
      }
      return { save: { ...c, voiceEngine: body.engine ?? undefined }, result: { previous } };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
    if (done === 'not_provisioned') throw new HttpException({ error: 'vapi_not_provisioned' }, 409);
    if (done === 'internal_only') {
      this.log.warn({ clinic_id: clinicId, reason: 'not_internal' }, 'provisioning: a clinic not marked internal was kept off Vapi');
      throw new HttpException({ error: 'vapi_internal_only', message: VAPI_INTERNAL_ONLY }, 409);
    }
    // the engine it replaced (null: the deployment's default), so switching back restores exactly what the clinic had
    return done;
  }

  /**
   * Creates or updates the location's Vapi assistant from its settings, and its number as a BYO SIP number on our Twilio
   * Vapi trunk, answered by that assistant (idempotent: the ids kept in its settings are reused). The location's own secret
   * is made the first time and never leaves the engine except to Vapi. `{ assistantId, phoneNumberId, sipUri, updatedAt }`.
   * 503 vapi_not_configured (no VAPI_API_KEY) or vapi_sip_credential_missing; 409 no_number or number_not_assigned; 502
   * vapi_failed when Vapi refused. Sending it again is the manual resync.
   */
  @Put('clinics/:clinicId/vapi')
  @HttpCode(200)
  async vapiProvision(@Param('clinicId') clinicId: string, @Body(new ZodPipe(VapiBody)) body: z.infer<typeof VapiBody>) {
    return this.vapiDo(() => this.vapiLocations().provision(clinicId, body));
  }

  /** Where the location stands with Vapi: its ids, whether it is on Vapi, its overflow engine, voice, and whether its assistant matches its settings now. */
  @Get('clinics/:clinicId/vapi')
  async vapiStatus(@Param('clinicId') clinicId: string) {
    return this.vapiDo(() => this.vapiLocations().status(clinicId));
  }

  /**
   * G4/H1: the deploy's re-sync. Sends the location's assistant to Vapi again only when what it is built from changed (new
   * code, no settings save to set off the automatic update), never its number: `{ sent }`. 409 not_on_vapi for a location
   * on our own engine, which nothing at Vapi answers for. The cloud's deploy.sh reads the status first and calls this only
   * for a location on Vapi.
   */
  @Post('clinics/:clinicId/vapi/sync')
  @HttpCode(200)
  async vapiSync(@Param('clinicId') clinicId: string): Promise<{ sent: boolean }> {
    return this.vapiDo(async () => {
      const vapi = this.vapiLocations();
      if (!(await vapi.status(clinicId)).onVapi) throw new VapiRefusal(409, 'not_on_vapi');
      return { sent: await vapi.sync(clinicId) };
    });
  }

  /** Removes the number's resource at Vapi (the assistant stays), once the location is back on our engine: 409 on_vapi before. */
  @Delete('clinics/:clinicId/vapi')
  @HttpCode(204)
  async vapiRemove(@Param('clinicId') clinicId: string) {
    await this.vapiDo(() => this.vapiLocations().removeNumber(clinicId));
  }

  /** Vapi calls live at this moment across every location, today's (UTC) peak, the limit (VAPI_MAX_CONCURRENCY) and the alert's level (70%). */
  @Get('vapi/concurrency')
  async vapiConcurrencyNow() {
    const limit = this.vapi?.maxConcurrency ?? null;
    const now = await vapiConcurrency(this.db, this.now());
    return { now: now.live, todayPeak: now.todayPeak, day: now.day, limit, alertAt: limit ? vapiAlertAt(limit) : null, alertedAt: now.alertedAt };
  }

  private vapiLocations(): VapiLocations {
    if (!this.vapi) throw new HttpException({ error: 'vapi_not_configured' }, 503);
    return this.vapi;
  }

  private async vapiDo<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); } catch (err) {
      if (err instanceof VapiRefusal) throw new HttpException({ error: err.code, ...err.extra }, err.status);
      throw err;
    }
  }

  /**
   * A location's calls in a period, for the hosting layer's margin page: `engines`, its phone calls per engine
   * (`{ engine, calls, minutes, voiceUsd, totalUsd }`; engine null for calls from before 0045 recorded it), `texts` the
   * carrier took, `testCalls` (browser test calls, never billed), and `breakdown` per engine, flow and channel with every
   * cost part. Money in US dollars from call_costs; counts and money only. The hosting layer adds the revenue and its own
   * Twilio prices.
   */
  @Get('clinics/:clinicId/costs')
  async costs(@Param('clinicId') clinicId: string, @Query(new ZodPipe(Period)) q: z.infer<typeof Period>) {
    if (!(await this.desk.settings(clinicId))) throw new NotFoundException({ error: 'not_found' });
    const { engines: breakdown, texts } = await clinicCosts(this.db, clinicId, new Date(q.from), new Date(q.to));
    const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
    const total = (rows: typeof breakdown) => ({
      calls: rows.reduce((a, r) => a + r.calls, 0), minutes: round(rows.reduce((a, r) => a + r.seconds, 0) / 60, 2),
      voiceUsd: round(rows.reduce((a, r) => a + r.voiceUsd, 0), 6), totalUsd: round(rows.reduce((a, r) => a + r.totalUsd, 0), 6),
    });
    const phone = breakdown.filter((r) => r.channel === 'phone');
    const engines = [...new Set(phone.map((r) => r.engine))].map((engine) => ({ engine, ...total(phone.filter((r) => r.engine === engine)) }));
    return { from: q.from, to: q.to, currency: 'USD', engines, texts, testCalls: total(breakdown.filter((r) => r.channel !== 'phone')), breakdown };
  }

  /**
   * How the voice answers this clinic's calls: 'tools' has the voice call the tools API itself (path A with gpt-realtime; every
   * clinic the hosting layer opens starts there, NEW_CLINIC_VOICE), 'planner' or null the planner hand-off, the one-step fallback. Not something the clinic sets.
   */
  @Put('clinics/:clinicId/voice-flow')
  @HttpCode(204)
  async voiceFlow(@Param('clinicId') clinicId: string, @Body(new ZodPipe(FlowChoice)) body: z.infer<typeof FlowChoice>) {
    const done = await this.desk.updateSettings(clinicId, 'provisioning', `clinic.voice_flow.${body.flow ?? 'default'}`, clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      if ((c.voiceFlow ?? null) === body.flow) return { result: true };
      return { save: { ...c, voiceFlow: body.flow ?? undefined }, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  /**
   * Which gpt-realtime model answers this clinic's calls when it is on gpt-realtime; null goes back to the deployment's
   * (ATTENDRA_REALTIME_MODEL). For a one-clinic phone trial of the cheaper model (batch 1d). Not something the clinic sets.
   */
  @Put('clinics/:clinicId/realtime-model')
  @HttpCode(204)
  async realtimeModel(@Param('clinicId') clinicId: string, @Body(new ZodPipe(ModelChoice)) body: z.infer<typeof ModelChoice>) {
    const done = await this.desk.updateSettings(clinicId, 'provisioning', `clinic.realtime_model.${body.model ?? 'default'}`, clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      if ((c.realtimeModel ?? null) === body.model) return { result: true };
      return { save: { ...c, realtimeModel: body.model ?? undefined }, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  /**
   * The clinic's voice, for trying two or three by ear on a test call (note 18): one the gpt-realtime models speak as well
   * as GPT-Live, or null for the default. The same field as Settings > Greeting and voice, so the clinic sees it there and
   * may change it again. Audited.
   */
  @Put('clinics/:clinicId/voice')
  @HttpCode(204)
  async voice(@Param('clinicId') clinicId: string, @Body(new ZodPipe(VoiceChoice)) body: z.infer<typeof VoiceChoice>) {
    const voice = body.voice ?? DEFAULT_VOICE;
    const done = await this.desk.updateSettings(clinicId, 'provisioning', `clinic.voice.${voice}`, clinicId, (current) => {
      const c = ClinicConfig.parse(current);
      if (c.voice === voice) return { result: true };
      return { save: { ...c, voice }, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  @Put('clinics/:clinicId/numbers/:number')
  @HttpCode(204)
  async addNumber(@Param('clinicId') clinicId: string, @Param('number') number: string) {
    if (!/^\+[1-9]\d{7,14}$/.test(number)) throw new HttpException({ error: 'invalid_request', issues: [{ path: 'number', message: 'expected E.164' }] }, 422);
    if (!(await assignNumber(this.db, clinicId, number))) throw new NotFoundException({ error: 'not_found' });
  }

  @Delete('numbers/:number')
  @HttpCode(204)
  async release(@Param('number') number: string) {
    if (!(await releaseNumber(this.db, number))) throw new NotFoundException({ error: 'not_found' });
  }

  /** A location at a glance for the hosting layer's Locations page: its number, city, today's calls and open requests. Counts only. */
  @Get('clinics/:clinicId/overview')
  async overview(@Param('clinicId') clinicId: string): Promise<ClinicOverview> {
    const stored = await this.desk.settings(clinicId);
    if (!stored) throw new NotFoundException({ error: 'not_found' });
    const clinic = ClinicConfig.parse(stored);
    const now = this.now();
    const dayStart = zonedInstant(localDateOf(now, clinic.timezone), '00:00', clinic.timezone);
    const [today, open, assistant] = await Promise.all([phoneCallsSince(this.db, this.cipher, clinicId, dayStart), this.desk.openTaskCount(clinicId),
      this.db.select({ e164: schema.phoneNumbers.e164 }).from(schema.phoneNumbers).where(and(eq(schema.phoneNumbers.clinicId, clinicId), eq(schema.phoneNumbers.status, 'active')))]);
    const assistantNumbers = assistant.map((r) => r.e164);
    return {
      name: clinic.name, phoneNumber: clinic.phoneNumbers[0] ?? null, assistantNumber: assistantNumbers[0] ?? null, ownLine: ownLineOf(clinic.phoneNumbers, assistantNumbers),
      city: cityOf(clinic.address), callsToday: today.calls, openRequests: open,
    };
  }

  /** How the clinic's providers stand on the one-number rule (2026-11-01), counts only: nothing is merged by anyone but the clinic. */
  @Get('clinics/:clinicId/provider-phones')
  async providerPhones(@Param('clinicId') clinicId: string): Promise<ProviderPhoneReport> {
    const stored = await this.desk.settings(clinicId);
    if (!stored) throw new NotFoundException({ error: 'not_found' });
    const config = ClinicConfig.parse(stored);
    const providers = bookableProviders(config.providers).filter((p) => p.kind === 'person');
    const shared = sharedProviderPhones(providers, config);
    const withPhone = providers.filter((p) => p.phone).length;
    return { providers: providers.length, withPhone, withoutPhone: providers.length - withPhone, sharedNumbers: shared.numbers, providersSharing: shared.providers };
  }

  /** Renames a location: the clinic's name on every screen and in the assistant's greeting line. Audited as clinic.renamed. */
  @Put('clinics/:clinicId/name')
  @HttpCode(204)
  async rename(@Param('clinicId') clinicId: string, @Body(new ZodPipe(ClinicName)) body: z.infer<typeof ClinicName>) {
    const done = await this.desk.updateSettings<true>(clinicId, 'provisioning', 'clinic.renamed', clinicId, async (stored, tx) => {
      const next = ClinicConfig.parse({ ...(stored as object), name: body.name });
      await tx.update(schema.clinics).set({ name: body.name }).where(eq(schema.clinics.id, clinicId));
      return { save: next, result: true };
    });
    if (!done) throw new NotFoundException({ error: 'not_found' });
  }

  /** Phone calls in a period, start to end, for billing. */
  @Get('clinics/:clinicId/usage')
  async usage(@Param('clinicId') clinicId: string, @Query(new ZodPipe(Period)) q: z.infer<typeof Period>) {
    if (!(await this.desk.settings(clinicId))) throw new NotFoundException({ error: 'not_found' });
    return phoneUsage(this.db, clinicId, new Date(q.from), new Date(q.to));
  }

  /**
   * Phone calls since a moment, for the hosting layer: how many, when the last began, whether
   * one came from `from` (the forwarding check: the owner calls the clinic's own number), and
   * the minutes the clinic was open since then (a line that stays quiet while open). No call details.
   */
  @Post('clinics/:clinicId/calls-check')
  @HttpCode(200)
  async callsCheck(@Param('clinicId') clinicId: string, @Body(new ZodPipe(CallsCheck)) body: z.infer<typeof CallsCheck>) {
    const stored = await this.desk.settings(clinicId);
    if (!stored) throw new NotFoundException({ error: 'not_found' });
    const since = new Date(body.since);
    const now = this.now();
    const calls = await phoneCallsSince(this.db, this.cipher, clinicId, since, body.from);
    return { ...calls, openMinutes: since < now ? openMinutes(ClinicConfig.parse(stored), since, now) : 0 };
  }

  /** The weekly report's numbers: the Quality page's weeks and the owners to send it to. */
  @Get('clinics/:clinicId/report')
  async report(@Param('clinicId') clinicId: string, @Query(new ZodPipe(ReportQuery)) q: z.infer<typeof ReportQuery>) {
    const stored = await this.desk.settings(clinicId);
    if (!stored) throw new NotFoundException({ error: 'not_found' });
    const clinic = ClinicConfig.parse(stored);
    const now = this.now();
    const first = addDays(weekStart(localDateOf(now, clinic.timezone)), -7 * q.weeks);
    const from = zonedInstant(first, '00:00', clinic.timezone);
    const [rows, tests] = await Promise.all([qualityRows(this.db, clinicId, from, now), testCallStarts(this.db, clinicId, from, now)]);
    // the weeks that have ended, newest first: a report on Monday is about last week
    const weeks = qualityWeeks(rows, clinic, now, q.weeks + 1, COST_PER_MINUTE, tests).slice(1);
    return {
      clinic: { id: clinic.id, name: clinic.name, timezone: clinic.timezone, industry: clinic.industry, afterHours: clinic.afterHours, currency: countryCopy(clinic).currency },
      owners: (await clinicOwners(this.db, clinicId)).filter((o) => o.emailVerified).map(({ name, email }) => ({ name, email })),
      weeks,
    };
  }
}
