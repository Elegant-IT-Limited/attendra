// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { AppointmentChange, AppointmentDetail, BookedBy, CancelReason, ReminderInfo } from '@attendra/api/contracts';
import { type ClinicConfig, DESK_STATUS_KEYS, DESK_STATUS_REFUSED, DESK_STATUSES, type DeskStatus, deskStatusProblem, industryPack, localDateOf, providerName, type ReminderState, reminderStateLine, VISIT_STATUS_LABELS } from '@attendra/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, CalendarClock, Phone, User, XCircle } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useState } from 'react';
import { MarkedBadge } from '@/components/schedule/visit-status';
import { type PickedSlot, SlotPicker } from '@/components/schedule/slot-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Panel } from '@/components/ui/dialog';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { Label, Select } from '@/components/ui/input';
import { useProblem, useToast } from '@/components/ui/toast';
import { api, ApiFailure } from '@/lib/api';
import { cancelReasons, clinicTime, dayTitle, dob, phone, shortNumber, telHref, timeOf, visitTypeName } from '@/lib/format';
import { offersChanges } from '@/lib/visit';
import { patchAppointment } from '@/lib/optimistic';
import { TextStatus } from '@/components/calls/text-status';

type Mode = 'view' | 'reschedule' | 'cancel';

export const LINK_BUTTON = 'inline-flex h-9 items-center justify-center gap-2 rounded-md border border-border-strong bg-surface px-4 text-sm font-medium hover:bg-surface-sunken focus-ring';

/** One appointment, opened from the schedule. Closes with Escape; every change says how it went. */
export function AppointmentPanel({ clinicId, clinic, appointmentId, onClose, canWrite, patientHref, startMoving }: {
  clinicId: string;
  clinic: ClinicConfig;
  appointmentId: string | null;
  onClose: () => void;
  canWrite: boolean;
  /** Where the patient's profile lives, once there is one. */
  patientHref?: (patientId: string) => string;
  /** Open on Reschedule (the "Move" of a change of hours that would strand it), when it can still be moved. */
  startMoving?: boolean;
}) {
  const queries = useQueryClient();
  const [mode, setMode] = useState<Mode>('view');
  const [slot, setSlot] = useState<PickedSlot | null>(null);
  const [from, setFrom] = useState(() => localDateOf(new Date(), clinic.timezone));
  const [reason, setReason] = useState('patient_asked');
  // done: a note at the bottom of the screen; not done: a dialog over the panel
  const toast = useToast();
  const problem = useProblem();
  const setMessage = (m: { tone: 'info' | 'warn'; text: string } | null) => {
    if (m?.tone === 'info') toast({ tone: 'success', message: m.text });
    else if (m) problem({ title: 'Not changed', message: m.text });
  };
  const tz = clinic.timezone;

  const detail = useQuery({
    queryKey: ['appointment', clinicId, appointmentId],
    queryFn: () => api<AppointmentDetail>(`/clinics/${clinicId}/appointments/${appointmentId}`),
    enabled: !!appointmentId,
  });
  const change = useMutation({
    mutationFn: (req: { path: 'reschedule' | 'cancel'; body: object }) => api<AppointmentChange>(`/clinics/${clinicId}/appointments/${appointmentId}/${req.path}`, { method: 'POST', body: JSON.stringify(req.body) }),
    // the schedule shows the visit at its new time (or cancelled) at once, and puts it back if the server says no
    onMutate: async (req) => {
      setMessage(null);
      const body = req.body as { startsAt?: string; providerId?: string; reason?: CancelReason };
      const undo = appointmentId ? await patchAppointment(queries, clinicId, appointmentId, req.path === 'reschedule' ? { move: { startsAt: body.startsAt!, providerId: body.providerId! } } : { cancel: { reason: body.reason ?? null } }) : () => {};
      return { undo };
    },
    onSuccess: (_r, req) => {
      setMessage({ tone: 'info', text: req.path === 'cancel' ? 'Cancelled. The time is free again.' : 'Moved. The schedule shows the new time.' });
      setMode('view'); setSlot(null);
      void queries.invalidateQueries({ queryKey: ['schedule', clinicId] });
      void queries.invalidateQueries({ queryKey: ['appointment', clinicId, appointmentId] });
      void queries.invalidateQueries({ queryKey: ['patient', clinicId] });
      void queries.invalidateQueries({ queryKey: ['slots', clinicId] });
    },
    onError: (e, _req, ctx) => {
      ctx?.undo();
      setMessage({ tone: 'warn', text: e instanceof ApiFailure && e.body.message ? e.body.message : 'That did not save. Try again.' });
      if (e instanceof ApiFailure && e.status === 409) { setSlot(null); void queries.invalidateQueries({ queryKey: ['slots', clinicId] }); }
    },
  });

  // the desk marks what happened: arrived, completed, no-show, or back to booked (core visit-status.ts)
  const mark = useMutation({
    mutationFn: (status: DeskStatus) => api<AppointmentChange>(`/clinics/${clinicId}/appointments/${appointmentId}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
    onSuccess: (r, status) => {
      if (r.status === 'done') toast({ tone: 'success', message: status === 'booked' ? 'Back to booked.' : `Marked ${VISIT_STATUS_LABELS[status].toLowerCase()}.` });
      void queries.invalidateQueries({ queryKey: ['schedule', clinicId] });
      void queries.invalidateQueries({ queryKey: ['appointment', clinicId, appointmentId] });
      void queries.invalidateQueries({ queryKey: ['patient', clinicId] });
      void queries.invalidateQueries({ queryKey: ['slots', clinicId] });
    },
    onError: (e) => problem({ title: 'Not changed', message: e instanceof ApiFailure && e.body.message ? e.body.message : 'That did not save. Try again.' }),
  });

  const close = (open: boolean) => { if (!open) { setMode('view'); setMessage(null); setSlot(null); onClose(); } };
  const a = detail.data;
  // asked to open on Reschedule: once, when the visit has loaded and can still be moved
  const [moveStarted, setMoveStarted] = useState<string | null>(null);
  useEffect(() => {
    if (!startMoving || !a || !canWrite || moveStarted === a.id || !offersChanges(a, new Date(), false)) return;
    setMoveStarted(a.id); setMode('reschedule'); setFrom(localDateOf(new Date(), tz));
  }, [startMoving, a, canWrite, moveStarted, tz]);
  const provider = (id: string) => { const p = clinic.providers.find((x) => x.id === id); return p ? providerName(p) : id; };
  const pets = industryPack(clinic.industry).identity === 'pet';
  const visit = (id: string) => clinic.visitTypes.find((v) => v.id === id);
  // a move or cancel begun keeps its buttons if the visit's start passes meanwhile: the server then says why
  const upcoming = a && offersChanges(a, new Date(), mode !== 'view');
  // which states the desk may set now, by the same rule the API refuses with
  const marks = a && canWrite && a.status !== 'cancelled' && mode === 'view'
    ? DESK_STATUSES.filter((s) => s !== a.status).map((s) => ({ status: s, problem: deskStatusProblem({ status: a.status, startsAt: new Date(a.startsAt) }, s, new Date(), tz) }))
    : [];
  // a key for each, while the panel shows the visit and nothing is being typed: A arrived, D completed, N no-show, B back to booked
  useEffect(() => {
    if (!marks.length) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || mark.isPending) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      const m = marks.find((x) => DESK_STATUS_KEYS[x.status] === e.key.toLowerCase());
      if (!m || m.problem) return;
      e.preventDefault();
      mark.mutate(m.status);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  let footer: ReactNode = a && patientHref ? <Link href={patientHref(a.patient.id)} className={LINK_BUTTON}>{pets ? 'Open pet' : 'Open patient'}</Link> : null;
  if (a && canWrite && upcoming) {
    footer = mode === 'view' ? (
      <>
        {patientHref && <Link href={patientHref(a.patient.id)} className={LINK_BUTTON}>{pets ? 'Open pet' : 'Open patient'}</Link>}
        <Button variant="outline" onClick={() => { setMode('cancel'); setMessage(null); }}><XCircle /> Cancel</Button>
        <Button onClick={() => { setMode('reschedule'); setMessage(null); setFrom(localDateOf(new Date(), tz)); }}><CalendarClock /> Reschedule</Button>
      </>
    ) : mode === 'cancel' ? (
      <>
        <Button variant="ghost" onClick={() => setMode('view')} disabled={change.isPending}>Keep it</Button>
        <Button variant="danger" disabled={change.isPending} onClick={() => change.mutate({ path: 'cancel', body: { reason } })}>{change.isPending ? 'Cancelling…' : 'Cancel appointment'}</Button>
      </>
    ) : (
      <>
        <Button variant="ghost" onClick={() => setMode('view')} disabled={change.isPending}>Back</Button>
        <Button disabled={!slot || change.isPending} onClick={() => change.mutate({ path: 'reschedule', body: { startsAt: slot!.startsAt, providerId: slot!.providerId } })}>
          {change.isPending ? 'Moving…' : 'Move appointment'}
        </Button>
      </>
    );
  }

  return (
    <Panel side="right" open={!!appointmentId} onOpenChange={close} title={a ? a.patientName : 'Appointment'}
      description={a ? `${shortNumber('V', a.number) ? `Visit ${shortNumber('V', a.number)} · ` : ''}${dayTitle(localDateOf(new Date(a.startsAt), tz))}, ${timeOf(a.startsAt, tz)} to ${timeOf(a.endsAt, tz)}` : undefined} footer={footer}>
      {detail.isPending ? <div className="space-y-3"><Skeleton className="h-6 w-48" /><Skeleton className="h-32" /></div>
        : detail.isError || !a ? (
          <Alert tone="warn">{detail.error instanceof ApiFailure && detail.error.status === 404 ? 'This appointment is not on this clinic\'s schedule.' : 'The appointment did not load. Close this and try again.'}</Alert>
        ) : (
          <div className="space-y-5">
            {a.status !== 'booked' && a.status !== 'cancelled' && (
              <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="visit-marked">
                <MarkedBadge status={a.status} />
                {a.statusChangedAt && <span className="text-text-muted">{a.statusChangedBy ? `by ${a.statusChangedBy}, ` : ''}{clinicTime(a.statusChangedAt, tz)}</span>}
              </p>
            )}
            {marks.length > 0 && (
              <section className="space-y-2" aria-labelledby="desk-status-title">
                <h3 id="desk-status-title" className="text-xs font-medium uppercase tracking-wide text-text-muted">At the desk</h3>
                <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap" role="group" aria-label="Mark the visit">
                  {marks.map((m) => (
                    <Button key={m.status} variant="outline" size="sm" disabled={!!m.problem || mark.isPending} onClick={() => mark.mutate(m.status)}
                      title={m.problem ? DESK_STATUS_REFUSED[m.problem] : `Key ${DESK_STATUS_KEYS[m.status].toUpperCase()}`} aria-keyshortcuts={DESK_STATUS_KEYS[m.status]}
                      data-testid={`mark-${m.status}`} className="justify-center">
                      {m.status === 'booked' ? 'Back to booked' : VISIT_STATUS_LABELS[m.status]}
                      <kbd className="ml-1 hidden rounded border border-border px-1 text-[10px] text-text-muted sm:inline">{DESK_STATUS_KEYS[m.status].toUpperCase()}</kbd>
                    </Button>
                  ))}
                </div>
                {marks.every((m) => m.problem) && <p className="text-xs text-text-muted">{DESK_STATUS_REFUSED[marks[0]!.problem!]}</p>}
              </section>
            )}
            {a.status === 'cancelled' && (
              <Alert tone="warn" title="Cancelled">
                {a.cancelReason ? cancelReasons(clinic.industry === 'vet')[a.cancelReason] : 'No reason given'}{a.cancelledBy ? `, by ${who(a.cancelledBy)}` : ''}.
              </Alert>
            )}
            {mode === 'reschedule' ? (
              <div className="space-y-3">
                <p className="text-sm">Pick a new time. The visit stays a {visit(a.visitTypeId)?.name}.</p>
                <SlotPicker clinicId={clinicId} clinic={clinic} visitTypeId={a.visitTypeId} providerId={null} from={from} onFrom={setFrom} value={slot} onChange={setSlot} excluding={a.id} patientId={a.patientId} />
              </div>
            ) : mode === 'cancel' ? (
              <div className="space-y-1.5">
                <Label htmlFor="cancel-reason">Why is it cancelled?</Label>
                <Select id="cancel-reason" value={reason} onChange={(e) => setReason(e.target.value)}>
                  {Object.entries(cancelReasons(clinic.industry === 'vet')).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </Select>
                <p className="text-xs text-text-muted">The time opens up for booking again straight away.</p>
              </div>
            ) : (
              <>
                <section className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-text-muted">{pets ? 'Pet' : 'Patient'}</h3>
                  <div className="text-sm">
                    {patientHref ? <Link href={patientHref(a.patient.id)} className="font-medium hover:underline">{a.patient.name}</Link> : <p className="font-medium">{a.patient.name}</p>}
                    <p className="text-text-muted">Born {dob(a.patient.dob)}</p>
                    {a.patient.phone && <a href={telHref(a.patient.phone)} className="inline-flex items-center gap-1 text-text-muted hover:text-text"><Phone className="size-3.5" /> {phone(a.patient.phone)}</a>}
                  </div>
                </section>
                <section className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-text-muted">Visit</h3>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                    <dt className="text-text-muted">With</dt><dd>{provider(a.providerId)}</dd>
                    <dt className="text-text-muted">Type</dt><dd>{visitTypeName(visit(a.visitTypeId)?.name ?? a.visitTypeId)}, {visit(a.visitTypeId)?.minutes} minutes</dd>
                    <dt className="text-text-muted">Note</dt><dd className="whitespace-pre-wrap">{a.note ?? <span className="text-text-muted">None</span>}</dd>
                    {a.overrideReason && <><dt className="text-text-muted">Hours</dt><dd><Badge tone="warn">Override</Badge> {a.overrideReason}</dd></>}
                    {/* where the reminder is, by the rule the worker sends by: going out when, held or not sent and why (TX0) */}
                    {(a.reminderSentAt || a.confirmedAt || a.reminder) && (
                      <><dt className="text-text-muted">Reminder</dt><dd data-testid="visit-reminder">{a.confirmedAt
                        ? <><Badge tone="ok">Confirmed</Badge> {a.confirmedVia === 'text' ? 'replied C to the reminder' : 'at the desk'}, {clinicTime(a.confirmedAt, tz)}</>
                        : a.reminder
                          ? reminderStateLine(reminderOf(a.reminder), { startsAt: new Date(a.startsAt), bookedAt: new Date(a.createdAt) }, (d) => clinicTime(d.toISOString(), tz))
                          : `Texted ${clinicTime(a.reminderSentAt!, tz)}`}</dd></>
                    )}
                    {/* the texts about this visit and where each is: confirmation, move, cancel, reminder (text history, 2026-11-16) */}
                    <dt className="text-text-muted">Texts</dt>
                    <dd data-testid="visit-texts"><TextStatus clinicId={clinicId} filter={{ appointmentId: a.id }} timeZone={tz} empty="No texts about this visit." /></dd>
                  </dl>
                </section>
                <section className="space-y-2">
                  <h3 className="text-xs font-medium uppercase tracking-wide text-text-muted">Booked</h3>
                  <p className="flex items-start gap-2 text-sm">
                    {a.bookedBy.kind === 'assistant' ? <Bot className="mt-0.5 size-4 text-primary" /> : <User className="mt-0.5 size-4 text-text-muted" />}
                    <span>By {who(a.bookedBy)}, {clinicTime(a.createdAt, tz)}.{' '}
                      {a.bookedBy.kind === 'assistant' && <Link href={`/c/${clinicId}/calls/${a.bookedBy.callId}`} className="text-primary hover:underline">Open the call and its transcript</Link>}
                    </span>
                  </p>
                </section>
                {!upcoming && a.status !== 'cancelled' && <p className="text-xs text-text-muted">This appointment has started or passed, so it can no longer be moved or cancelled.</p>}
              </>
            )}
          </div>
        )}
    </Panel>
  );
}

/** The API's reminder facts as core's state, for its words. */
function reminderOf(r: ReminderInfo): ReminderState {
  if (r.state === 'skipped') return { state: 'skipped', reason: r.reason ?? 'too_late', final: r.final };
  if (r.state === 'due') return { state: 'due', dueAt: r.dueAt ? new Date(r.dueAt) : null };
  return { state: r.state };
}

export function who(b: BookedBy) {
  return b.kind === 'assistant' ? 'the assistant, on a call' : (b.name ?? 'a former staff member');
}
