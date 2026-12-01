// SPDX-License-Identifier: AGPL-3.0-only
import { addDays, ageOn, animalFit, bookingOf, bookingPolicy, type BusyInterval, ClinicConfig, DESK_LEAD_MINUTES, DESK_STATUS_REFUSED, type EventSink, inQuietHours, localDateOf, localParts, normalizeName, reminderState, strandedReason, textingOf, zonedInstant } from '@attendra/core';
import { appointmentFacts, type Database, type FrontDeskRepository, nameMatches, type ScheduleEntry, type ScheduleRepository } from '@attendra/db';
import { openSlots, type SlotProblem, type StaffChange, type StaffScheduler, type StatusChange } from '@attendra/scheduling';
import { Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Inject, NotFoundException, Param, Post, Query, UnprocessableEntityException } from '@nestjs/common';
import { can } from '../access';
import { ApiBody, ApiConflictResponse, ApiCookieAuth, ApiCreatedResponse, ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  type Appointment, AppointmentChange, AppointmentDetail, BookAppointment, type BookedBy, CancelAppointment, CancelledList, CancelledQuery, RescheduleAppointment, Schedule,
  ScheduleConflicts, ScheduleQuery, ScheduleSearch, ScheduleSearchResult, SetVisitStatus, SlotList, SlotQuery,
} from '../contracts';

/** How far the Schedule's search looks, in the clinic's days: back for a visit just had, ahead for one coming. */
const SEARCH_DAYS_BACK = 30;
const SEARCH_DAYS_AHEAD = 120;
import { schemaOf } from '../http/openapi';
import { CurrentStaff, Requires, type Staff } from '../http/staff.guard';
import { CLOCK, DB, EVENTS, FRONT_DESK, JOBS, SCHEDULE, STAFF_SCHEDULER } from '../http/tokens';
import { ZodPipe } from '../http/zod.pipe';
import type { JobQueue } from '@attendra/worker/queue';
import { STRANDED_CHECK_DAYS } from './stranded';

const isUuid = (s: string) => z.uuid().safeParse(s).success;

/** What the front desk is told when a time cannot be booked. */
const REFUSED: Record<SlotProblem | 'cancelled' | 'just_cancelled', string> = {
  taken: 'That time was just taken. Pick another one.',
  closed: 'That time is outside the provider\'s hours, or not on the clinic\'s start-time grid. The front desk can squeeze it in with Override.',
  holiday: 'The clinic is closed that day. The front desk can squeeze it in with Override.',
  away: 'The provider is away then. The front desk can squeeze it in with Override.',
  past: 'That time has already passed.',
  too_soon: `That time starts in less than ${DESK_LEAD_MINUTES} minutes. The front desk can squeeze it in with Override.`,
  // the assistant's rules only (core bookingPolicy): the desk never gets these, but every reason has its words
  notice: 'That time is inside the visit type\'s notice. The front desk can squeeze it in with Override.',
  too_far_ahead: 'That time is past the visit type\'s furthest date. The front desk can squeeze it in with Override.',
  not_offered: 'This provider does not do that visit type.',
  unknown_provider: 'There is no such provider at this clinic.',
  unknown_visit_type: 'There is no such visit type at this clinic.',
  cancelled: 'This appointment is cancelled. Book a new one instead.',
  just_cancelled: 'This appointment was just cancelled. Refresh to see the schedule as it is now.',
};

const by = (b: import('@attendra/db').BookedBy | null): BookedBy | null =>
  !b ? null : b.kind === 'assistant' ? { kind: 'assistant', callId: b.callId } : { kind: 'staff', name: b.name };

const toAppointment = (a: ScheduleEntry): Appointment => ({
  id: a.id, patientId: a.patientId, patientName: a.patientName, providerId: a.providerId, visitTypeId: a.visitTypeId,
  startsAt: a.startsAt.toISOString(), endsAt: a.endsAt.toISOString(), status: a.status,
  statusChangedAt: a.statusChangedAt?.toISOString() ?? null, statusChangedBy: a.statusChangedBy,
  cancelReason: a.cancelReason as Appointment['cancelReason'], bookedBy: by(a.bookedBy)!, cancelledBy: by(a.cancelledBy), createdAt: a.createdAt.toISOString(),
  overrideReason: a.overrideReason, confirmedAt: a.confirmedAt?.toISOString() ?? null, confirmedVia: a.confirmedVia, reminderSentAt: a.reminderSentAt?.toISOString() ?? null, number: a.number,
});

@ApiTags('schedule')
@ApiCookieAuth()
@ApiParam({ name: 'clinicId', example: 'clinic_maple' })
@Controller('clinics/:clinicId/appointments')
export class AppointmentsController {
  constructor(
    @Inject(FRONT_DESK) private readonly desk: FrontDeskRepository,
    @Inject(SCHEDULE) private readonly schedule: ScheduleRepository,
    @Inject(STAFF_SCHEDULER) private readonly scheduler: StaffScheduler,
    @Inject(CLOCK) private readonly now: () => Date,
    @Inject(DB) private readonly db: Database,
    @Inject(EVENTS) private readonly events: EventSink,
    @Inject(JOBS) private readonly jobs: JobQueue,
  ) {}

  @Get()
  @Requires('schedule:list')
  @ApiOperation({ summary: 'Appointments that start on the given clinic-time days: booked, cancelled, or both. Audited as one view of the range. A viewer gets them with no patient (empty patientId and patientName), not audited.' })
  @ApiOkResponse({ schema: schemaOf(Schedule) })
  async list(@Param('clinicId') clinicId: string, @Query(new ZodPipe(ScheduleQuery)) q: z.infer<typeof ScheduleQuery>, @CurrentStaff() staff: Staff): Promise<Schedule> {
    const clinic = await this.clinic(clinicId);
    const from = zonedInstant(q.from, '00:00', clinic.timezone);
    const to = zonedInstant(addDays(q.from, q.days), '00:00', clinic.timezone);
    const rows = can(staff.role!, 'schedule:read')
      ? await this.schedule.range(clinicId, { from, to, providerId: q.providerId, status: q.status, label: `${q.from}+${q.days}` }, staff.userId)
      : await this.schedule.rangeWithoutNames(clinicId, { from, to, providerId: q.providerId, status: q.status });
    return { from: q.from, days: q.days, appointments: rows.map(toAppointment) };
  }

  /** The Schedule's search box (D4). A POST, not a GET: a patient's name typed in it must never sit in a URL. */
  @Post('search')
  @HttpCode(200)
  @Requires('schedule:read')
  @ApiOperation({ summary: 'Visits found by the patient\'s or pet\'s name, or by a visit number (V-56), from 30 days back to 120 days ahead, nearest to today first, at most 20. Audited as one search.' })
  @ApiBody({ schema: schemaOf(ScheduleSearch) })
  @ApiOkResponse({ schema: schemaOf(ScheduleSearchResult) })
  async search(@Param('clinicId') clinicId: string, @Body(new ZodPipe(ScheduleSearch)) q: z.infer<typeof ScheduleSearch>, @CurrentStaff() staff: Staff): Promise<ScheduleSearchResult> {
    const clinic = await this.clinic(clinicId);
    const today = localDateOf(this.now(), clinic.timezone);
    const from = addDays(today, -SEARCH_DAYS_BACK);
    const to = addDays(today, SEARCH_DAYS_AHEAD);
    const visit = /^v-?(\d{1,9})$/i.exec(q.q.replace(/\s+/g, ''));
    const words = visit ? [] : normalizeName(q.q).split(' ').filter(Boolean);
    const { entries, truncated } = await this.schedule.search(clinicId, {
      from: zonedInstant(from, '00:00', clinic.timezone), to: zonedInstant(addDays(to, 1), '00:00', clinic.timezone), around: this.now(),
      number: visit ? Number(visit[1]) : undefined,
      match: words.length ? (name) => { const [first = '', ...rest] = name.split(' '); return nameMatches(words, { firstName: first, lastName: rest.join(' ') }); } : undefined,
    }, staff.userId);
    return { appointments: entries.map(toAppointment), truncated, from, to };
  }

  /** A POST, not a GET: the name typed to narrow it is a patient's, and URLs end up in logs. */
  @Post('cancelled')
  @HttpCode(200)
  @Requires('schedule:read')
  @ApiOperation({ summary: 'Cancelled visits as a history list: by visit day or by when they were cancelled, newest or oldest first, optionally by patient name. At most 200. Audited as one view.' })
  @ApiBody({ schema: schemaOf(CancelledQuery) })
  @ApiOkResponse({ schema: schemaOf(CancelledList) })
  async cancelled(@Param('clinicId') clinicId: string, @Body(new ZodPipe(CancelledQuery)) q: z.infer<typeof CancelledQuery>, @CurrentStaff() staff: Staff): Promise<CancelledList> {
    if (q.to < q.from) throw this.invalid('to', 'the last day is before the first');
    const clinic = await this.clinic(clinicId);
    const words = q.q ? normalizeName(q.q).split(' ').filter(Boolean) : [];
    const { entries, truncated } = await this.schedule.cancelled(clinicId, {
      from: zonedInstant(q.from, '00:00', clinic.timezone), to: zonedInstant(addDays(q.to, 1), '00:00', clinic.timezone),
      providerId: q.providerId, sort: q.sort, order: q.order, label: `${q.from}..${q.to}`,
      match: words.length ? (name) => { const [first = '', ...rest] = name.split(' '); return nameMatches(words, { firstName: first, lastName: rest.join(' ') }); } : undefined,
    }, staff.userId);
    return { appointments: entries.map((e) => ({ ...toAppointment(e), cancelledAt: e.cancelledAt.toISOString() })), truncated };
  }

  @Get('slots')
  @Requires('schedule:read')
  @ApiOperation({ summary: 'Open times for one visit type: the search the assistant books with, by the front desk\'s booking rule (every start on the grid). No patient data.' })
  @ApiOkResponse({ schema: schemaOf(SlotList) })
  async slots(@Param('clinicId') clinicId: string, @Query(new ZodPipe(SlotQuery)) q: z.infer<typeof SlotQuery>): Promise<SlotList> {
    const clinic = await this.clinic(clinicId);
    const visitType = clinic.visitTypes.find((v) => v.id === q.visitTypeId);
    if (!visitType) throw this.invalid('visitTypeId', 'unknown visit type');
    if (q.providerId && !clinic.providers.some((p) => p.id === q.providerId)) throw this.invalid('providerId', 'unknown provider');
    const now = this.now();
    const today = localDateOf(now, clinic.timezone);
    const fit = q.patientId ? await this.desk.bookingFit(clinicId, q.patientId) : null;
    if (q.patientId && !fit) throw this.invalid('patientId', 'unknown patient');
    const from = q.from && q.from > today ? q.from : today;
    const range = { from: zonedInstant(from, '00:00', clinic.timezone), to: zonedInstant(addDays(from, q.days), '00:00', clinic.timezone), except: q.excluding };
    // the visit being moved frees its own time, and its own place (the same provider at the same start) is not a new
    // time to move it to (note 2026-11-16 U3: Reschedule offered the visit's current time)
    const held = await this.desk.busy(clinicId, { from: range.from, to: range.to });
    const own = q.excluding ? held.find((v) => v.id === q.excluding) : undefined;
    const busy: BusyInterval[] = held.filter((v) => v.id !== q.excluding);
    // the patient's own other visits hold those times with every provider: a time offered here is one the booking or the
    // move then accepts (the Move picker offered a time the patient was already booked at with another doctor, and the
    // move was refused as patient_busy)
    if (q.patientId) {
      for (const v of await this.desk.patientBusy(clinicId, q.patientId, range)) for (const p of clinic.providers) busy.push({ providerId: p.id, start: v.start, end: v.end });
    }
    // a pet goes to the vets who see its kind of animal, as on a call (note 2026-11-16 K1: a bird was offered the
    // dogs-and-cats vet first); a vet the desk names is theirs to choose, and the dialog marks the others
    const animal = fit ? animalFit(clinic, fit.species) : null;
    // every opening in the days asked for: the picker shows them by day, and a cap would drop the last days
    const slots = openSlots(clinic, busy, { visitTypeId: q.visitTypeId, providerId: q.providerId, from, days: q.days, partOfDay: q.partOfDay, now, actor: 'desk', limit: 5000,
      patient: fit ? { age: ageOn(fit.dob, today), isNew: fit.isNew } : undefined })
      .filter((s) => !own || s.providerId !== own.providerId || s.start.getTime() !== own.start.getTime())
      .filter((s) => q.providerId || !animal || animal.seeIds.includes(s.providerId));
    // the grid and the lead time the times were found with, so the dialog says the same numbers
    return { slots: slots.map((s) => ({ providerId: s.providerId, visitTypeId: s.visitTypeId, startsAt: s.start.toISOString(), endsAt: s.end.toISOString(), ...(s.outsideClinicHours ? { outsideClinicHours: true } : {}) })),
      startEvery: bookingOf(clinic).startEvery, leadMinutes: bookingPolicy(visitType, 'desk').leadMinutes, animal };
  }

  /**
   * Visits still booked on a day their provider is now away, the clinic now closed for a holiday, or outside the hours
   * their provider is booked by: what a change of hours, days off or holidays left behind (core strandedReason, the
   * rule a save of those checks before it goes through). A visit squeezed in outside the hours with Override is there
   * on purpose and is not counted as outside the hours (on a holiday or a day off it still is). Counts by day and
   * provider only, so no patient data and no audit row.
   */
  @Get('conflicts')
  @Requires('schedule:list')
  @ApiOperation({ summary: 'Booked visits on a provider\'s days off, a holiday or outside the hours, from now: counts by day and provider. No patient data.' })
  @ApiOkResponse({ schema: schemaOf(ScheduleConflicts) })
  async conflicts(@Param('clinicId') clinicId: string): Promise<ScheduleConflicts> {
    const clinic = await this.clinic(clinicId);
    const now = this.now();
    const today = localDateOf(now, clinic.timezone);
    const booked = await this.desk.bookedAhead(clinicId, { from: now, to: zonedInstant(addDays(today, STRANDED_CHECK_DAYS), '00:00', clinic.timezone) });
    const found = new Map<string, ScheduleConflicts['conflicts'][number]>();
    for (const b of booked) {
      const reason = strandedReason(clinic, clinic.providers.find((p) => p.id === b.providerId), b);
      if (!reason || (reason === 'outside_hours' && b.overrideReason)) continue;
      const date = localDateOf(b.start, clinic.timezone);
      const key = `${date}|${b.providerId}`;
      const entry = found.get(key) ?? { date, providerId: b.providerId, reason, count: 0 };
      entry.count++;
      found.set(key, entry);
    }
    return { conflicts: [...found.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  }

  @Get(':appointmentId')
  @Requires('schedule:read')
  @ApiOperation({ summary: 'One appointment with the patient\'s name, date of birth and phone. Audited as a PHI view.' })
  @ApiOkResponse({ schema: schemaOf(AppointmentDetail) })
  @ApiNotFoundResponse()
  async get(@Param('clinicId') clinicId: string, @Param('appointmentId') id: string, @CurrentStaff() staff: Staff): Promise<AppointmentDetail> {
    const a = isUuid(id) ? await this.schedule.appointment(clinicId, id, staff.userId) : null;
    if (!a) throw new NotFoundException({ error: 'not_found' });
    const clinic = await this.clinic(clinicId);
    const r = textingOf(clinic).reminders;
    const at = this.now();
    // the same rule the worker sends by, read now (texts polish TX0)
    const reminder = reminderState({
      now: at, booked: a.status === 'booked', startsAt: a.startsAt, bookedAt: a.createdAt, reminderSentAt: a.reminderSentAt,
      kept: a.reminderSkip, smsStatus: a.reminderSmsStatus, reminders: r, quietNow: inQuietHours(localParts(at, clinic.timezone).minutes, r.quietFrom, r.quietTo),
      consent: a.patient.textsOk, phone: !!a.patient.phone,
    });
    return {
      ...toAppointment(a), note: a.note, updatedAt: a.updatedAt.toISOString(),
      reminder: reminder && {
        state: reminder.state, dueAt: reminder.state === 'due' ? reminder.dueAt?.toISOString() ?? null : null,
        reason: reminder.state === 'skipped' ? reminder.reason : null, final: reminder.state === 'skipped' && reminder.final,
      },
      patient: { id: a.patient.id, name: `${a.patient.firstName} ${a.patient.lastName}`, dob: a.patient.dob, phone: a.patient.phone },
    };
  }

  @Post()
  @HttpCode(201)
  @Requires('schedule:write')
  @ApiOperation({ summary: 'Book an appointment for a patient. Idempotent by key. Audited.' })
  @ApiBody({ schema: schemaOf(BookAppointment) })
  @ApiCreatedResponse({ schema: schemaOf(AppointmentChange) })
  @ApiConflictResponse({ description: 'The time cannot be booked; `reason` says why' })
  async book(@Param('clinicId') clinicId: string, @Body(new ZodPipe(BookAppointment)) body: z.infer<typeof BookAppointment>, @CurrentStaff() staff: Staff): Promise<AppointmentChange> {
    const clinic = await this.clinic(clinicId);
    this.mayOverride(body.override, staff);
    return this.announce(clinicId, 'appointment.booked', this.answer(await this.scheduler.book(clinic, { ...body, start: new Date(body.startsAt), overrideReason: body.override ? body.overrideReason : null }, staff.userId)));
  }

  @Post(':appointmentId/reschedule')
  @HttpCode(200)
  @Requires('schedule:write')
  @ApiOperation({ summary: 'Move a booking to another time, and optionally another provider. Moving it where it already is changes nothing. Audited.' })
  @ApiBody({ schema: schemaOf(RescheduleAppointment) })
  @ApiOkResponse({ schema: schemaOf(AppointmentChange) })
  @ApiConflictResponse({ description: 'The new time cannot be booked; `reason` says why' })
  async reschedule(@Param('clinicId') clinicId: string, @Param('appointmentId') id: string, @Body(new ZodPipe(RescheduleAppointment)) body: z.infer<typeof RescheduleAppointment>, @CurrentStaff() staff: Staff): Promise<AppointmentChange> {
    if (!isUuid(id)) throw new NotFoundException({ error: 'not_found' });
    const clinic = await this.clinic(clinicId);
    this.mayOverride(body.override, staff);
    return this.announce(clinicId, 'appointment.rescheduled', this.answer(await this.scheduler.reschedule(clinic, id, { start: new Date(body.startsAt), providerId: body.providerId, overrideReason: body.override ? body.overrideReason : null }, staff.userId)));
  }

  @Post(':appointmentId/cancel')
  @HttpCode(200)
  @Requires('schedule:write')
  @ApiOperation({ summary: 'Cancel a booking, with an optional reason. Cancelling it twice changes nothing. Audited.' })
  @ApiBody({ schema: schemaOf(CancelAppointment) })
  @ApiOkResponse({ schema: schemaOf(AppointmentChange) })
  async cancel(@Param('clinicId') clinicId: string, @Param('appointmentId') id: string, @Body(new ZodPipe(CancelAppointment)) body: z.infer<typeof CancelAppointment>, @CurrentStaff() staff: Staff): Promise<AppointmentChange> {
    if (!isUuid(id)) throw new NotFoundException({ error: 'not_found' });
    const clinic = await this.clinic(clinicId);
    return this.announce(clinicId, 'appointment.cancelled', this.answer(await this.scheduler.cancel(clinic, id, { reason: body.reason }, staff.userId)));
  }

  @Post(':appointmentId/status')
  @HttpCode(200)
  @Requires('schedule:write')
  @ApiOperation({ summary: 'Mark a visit arrived, completed or a no-show, or put it back to booked. Arrived and completed from the visit\'s day; a no-show once it has started. The same state again changes nothing. Audited.' })
  @ApiBody({ schema: schemaOf(SetVisitStatus) })
  @ApiOkResponse({ schema: schemaOf(AppointmentChange) })
  @ApiConflictResponse({ description: 'The state cannot be set now; `reason` says why' })
  async status(@Param('clinicId') clinicId: string, @Param('appointmentId') id: string, @Body(new ZodPipe(SetVisitStatus)) body: z.infer<typeof SetVisitStatus>, @CurrentStaff() staff: Staff): Promise<AppointmentChange> {
    if (!isUuid(id)) throw new NotFoundException({ error: 'not_found' });
    const clinic = await this.clinic(clinicId);
    const result: StatusChange = await this.scheduler.setStatus(clinic, id, body.status, staff.userId);
    if (result.status === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (result.status === 'refused') {
      throw new ConflictException({ error: 'status_refused', reason: result.reason, message: result.reason === 'taken' ? 'Another visit was booked at that time since. Move one of them first.' : DESK_STATUS_REFUSED[result.reason] });
    }
    if (result.status === 'done') {
      const a = await appointmentFacts(this.db, clinicId, id);
      // each change is its own event: arrived, then completed, then back to booked and arrived again
      if (a) {
        await this.events.emit(clinicId, {
          type: 'appointment.status_changed', key: `${id}|${result.to}|${a.updatedAt}`,
          data: { appointmentId: id, patientId: a.patientId, providerId: a.providerId, startsAt: a.startsAt, status: result.to, previousStatus: result.from, by: 'staff' },
        });
      }
    }
    return { appointmentId: id, status: result.status };
  }

  /** Tells the clinic's webhooks about a change that happened (not a repeat of one), with ids and times only. */
  private async announce(clinicId: string, type: 'appointment.booked' | 'appointment.rescheduled' | 'appointment.cancelled', change: AppointmentChange): Promise<AppointmentChange> {
    if (change.status !== 'done') return change;
    const a = await appointmentFacts(this.db, clinicId, change.appointmentId);
    if (!a) return change;
    const data: Record<string, string | null> = type === 'appointment.cancelled'
      ? { appointmentId: a.appointmentId, patientId: a.patientId, by: 'staff', callId: null, reason: a.cancelReason }
      : { appointmentId: a.appointmentId, patientId: a.patientId, providerId: a.providerId, visitTypeId: a.visitTypeId, startsAt: a.startsAt, endsAt: a.endsAt, by: 'staff', callId: null };
    // a staff move keeps the appointment, so there is no previous one
    if (type === 'appointment.rescheduled') data.previousAppointmentId = null;
    // each move is its own event, even back to a time the appointment had before
    await this.events.emit(clinicId, { type, key: type === 'appointment.rescheduled' ? `${a.appointmentId}|${a.startsAt}|${a.updatedAt}` : a.appointmentId, data });
    // a visit booked or moved inside the clinic's reminder hours gets its reminder now, not at the next 10 minutes;
    // the booking stands whatever the queue does
    if (type !== 'appointment.cancelled') await this.jobs.remindersDue?.({ clinicId, key: `${a.appointmentId}|${a.startsAt}` }).catch(() => {});
    return change;
  }

  private mayOverride(override: boolean, staff: Staff) {
    if (override && (!staff.role || !can(staff.role, 'schedule:override'))) throw new ForbiddenException({ error: 'forbidden', message: 'Your role cannot book outside the hours.' });
  }

  private answer(result: StaffChange): AppointmentChange {
    if (result.status === 'not_found') throw new NotFoundException({ error: 'not_found' });
    if (result.status === 'refused') {
      if (result.reason === 'patient_busy') throw new ConflictException({ error: 'slot_unavailable', reason: 'patient_busy', message: `${result.patientName} already has an appointment then.` });
      if (result.reason === 'idempotency_mismatch') {
        throw new ConflictException({ error: 'idempotency_mismatch', message: 'This booking key was already used for a different booking. Start a new booking.' });
      }
      if (result.reason === 'unknown_provider' || result.reason === 'unknown_visit_type') {
        throw this.invalid(result.reason === 'unknown_provider' ? 'providerId' : 'visitTypeId', REFUSED[result.reason]);
      }
      throw new ConflictException({ error: 'slot_unavailable', reason: result.reason, message: REFUSED[result.reason] });
    }
    return { appointmentId: result.appointmentId, status: result.status };
  }

  private invalid(path: string, message: string) {
    return new UnprocessableEntityException({ error: 'invalid_request', issues: [{ path, message }] });
  }

  private async clinic(clinicId: string) {
    const stored = await this.desk.settings(clinicId);
    if (!stored) throw new NotFoundException({ error: 'not_found' });
    return ClinicConfig.parse(stored);
  }
}
