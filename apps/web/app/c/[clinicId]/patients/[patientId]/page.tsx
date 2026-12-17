// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import { useToast } from '@/components/ui/toast';
import type { PatientProfile } from '@attendra/api/contracts';
import { industryPack, localDateOf, providerName } from '@attendra/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bot, CalendarPlus, CheckCircle2, Phone, User, Users } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { CHANGED_EVENT, touchesRecord } from '@/lib/changes';
import { Outcome } from '@/components/calls/outcome';
import { CustomFieldsForm } from '@/components/patients/custom-fields';
import { PatientForm } from '@/components/patients/patient-form';
import { RecordTools } from '@/components/patients/record-tools';
import { AppointmentPanel } from '@/components/schedule/appointment-panel';
import { BookingDialog } from '@/components/schedule/booking-dialog';
import { TextHistory } from '@/components/texts/text-history';
import { MarkedBadge } from '@/components/schedule/visit-status';
import { Badge } from '@/components/ui/badge';
import { Tabs } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Alert, Empty, Skeleton } from '@/components/ui/feedback';
import { api, ApiFailure, useClinic, useClinicConfig } from '@/lib/api';
import { requestKind, requestNumber, age, clinicTime, dayTitle, dob, duration, personName, phone, sexLabel, shortNumber, telHref, timeOf, visitTypeName, zoneLabel } from '@/lib/format';
import { useTerms } from '@/lib/terms';
import { cn } from '@/lib/utils';

const TABS = [
  { id: 'appointments', label: 'Appointments' },
  { id: 'calls', label: 'Calls' },
  { id: 'requests', label: 'Requests' },
  { id: 'texts', label: 'Texts' },
  { id: 'details', label: 'Details' },
] as const;
type Tab = (typeof TABS)[number]['id'];

export default function PatientPage() {
  const { clinicId, patientId } = useParams<{ clinicId: string; patientId: string }>();
  const { can, isPending: meLoading } = useClinic(clinicId);
  const config = useClinicConfig(clinicId);
  const terms = useTerms(clinicId);
  const pet = industryPack(config.data?.industry).identity === 'pet';
  const [tab, setTab] = useState<Tab>('appointments');
  const [open, setOpen] = useState<string | null>(null);
  const [booking, setBooking] = useState(false);
  const toast = useToast();
  const queries = useQueryClient();
  const confirm = useMutation({
    mutationFn: () => api<void>(`/clinics/${clinicId}/patients/${patientId}/confirm`, { method: 'POST' }),
    onSuccess: () => { void queries.invalidateQueries({ queryKey: ['patient', clinicId] }); void queries.invalidateQueries({ queryKey: ['patients', clinicId] }); void queries.invalidateQueries({ queryKey: ['tasks', clinicId] }); },
  });
  const patient = useQuery({
    queryKey: ['patient', clinicId, patientId],
    queryFn: () => api<PatientProfile>(`/clinics/${clinicId}/patients/${patientId}`),
    enabled: can('patients:read'),
  });
  // a change elsewhere (a booking, a request, a text) says so here, with a button: the record is never read again by
  // itself, because each read is audited as a view (batch J, foundation 2026-12-16 §5)
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    const heard = (e: Event) => { if (touchesRecord((e as CustomEvent<string[] | '*'>).detail)) setChanged(true); };
    window.addEventListener(CHANGED_EVENT, heard);
    return () => window.removeEventListener(CHANGED_EVENT, heard);
  }, []);

  const back = (
    <Link href={`/c/${clinicId}/patients`} className="mb-4 inline-flex items-center gap-1 text-sm text-text-muted hover:text-text">
      <ArrowLeft className="size-4" /> {terms.title('patients')}
    </Link>
  );
  const clinic = config.data;
  if (!meLoading && !can('patients:read')) {
    return <>{back}<Card><Empty title={`${terms.title('patients')} are for the front desk`}>Your role can see calls and settings, not {terms.patient} records. Ask a practice manager if you need more.</Empty></Card></>;
  }
  if (patient.isPending || !clinic) return <>{back}<Skeleton className="h-10 w-72" /><Skeleton className="mt-6 h-72" /></>;
  if (patient.isError || !patient.data) {
    const missing = patient.error instanceof ApiFailure && patient.error.status === 404;
    return <>{back}<Card><Empty title={missing ? `${terms.title('patient')} not found` : 'This record did not load'}>{missing ? 'They may belong to another clinic, or the link is wrong.' : 'Try again in a moment.'}</Empty></Card></>;
  }
  const p = patient.data;
  const tz = clinic.timezone;
  const provider = (id: string | null) => { const x = clinic.providers.find((v) => v.id === id); return x ? providerName(x) : null; };
  const visit = (id: string) => clinic.visitTypes.find((v) => v.id === id)?.name ?? id;
  const now = Date.now();
  const upcoming = p.appointments.filter((a) => a.status === 'booked' && Date.parse(a.startsAt) > now);
  const other = p.appointments.filter((a) => !upcoming.includes(a));
  const counts: Record<Tab, number | null> = { appointments: upcoming.length, calls: p.calls.length, requests: p.requests.filter((r) => r.status === 'open').length, texts: null, details: null };

  return (
    <>
      {back}
      {changed && (
        <div role="status" data-testid="record-updated" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-sunken px-3 py-2 text-sm">
          <span>Something on this clinic changed since this record was opened.</span>
          <Button size="sm" variant="outline" onClick={() => { setChanged(false); void patient.refetch(); }}>Show the latest</Button>
        </div>
      )}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight">{p.name}{p.status === 'new' && <Badge tone="warn">New, added by the assistant</Badge>}</h1>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-muted">
            {shortNumber('P', p.number) && <span className="font-medium tabular-nums text-text" data-testid="patient-number">{shortNumber('P', p.number)}</span>}
            <span>{p.gender ? `${sexLabel(p.gender, pet)}, age` : 'Age'} {age(p.dob, localDateOf(new Date(), tz))}, born {dob(p.dob)}</span>
            {!p.gender && <Badge tone="warn">{pet ? 'Sex' : 'Gender'} not recorded: add it under Details</Badge>}
            {p.phone ? <a href={telHref(p.phone)} className="inline-flex items-center gap-1 hover:text-text"><Phone className="size-3.5" /> {phone(p.phone)}</a> : <Badge tone="danger">No phone: add one so the assistant can verify them</Badge>}
            {p.textsOk && <Badge tone="ok">Texts OK{p.textsOkSource === 'call' ? ' (said yes on a call)' : p.textsOkSource === 'import' ? ' (from an import)' : ''}</Badge>}
            {p.species && <span className="capitalize">{p.species}</span>}
            {p.guardianName && <span>{p.species ? 'Owner' : 'Parent or guardian'} {p.guardianName}</span>}
            {provider(p.usualProviderId) && <span>Usually sees {provider(p.usualProviderId)}</span>}
          </p>
          {/* one profile per phone number: the owner (or parent) and everyone on that number */}
          {p.phone && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-muted" data-testid="household">
              <Users className="size-3.5" aria-hidden />
              <span>{pet ? `${p.guardianName ? `${p.guardianName}'s` : 'This owner\'s'} ${p.household.length ? 'pets' : 'pet'} on ${phone(p.phone)}:` : `On ${phone(p.phone)}:`}</span>
              <span className="font-medium text-text">{p.name}</span>
              {p.household.map((h) => <Link key={h.id} className="text-primary hover:underline" href={`/c/${clinicId}/patients/${h.id}`}>{h.name}</Link>)}
              <span>· {p.calls.length} call{p.calls.length === 1 ? '' : 's'} from this number · {p.requests.filter((r) => r.status === 'open').length} open request{p.requests.filter((r) => r.status === 'open').length === 1 ? '' : 's'}</span>
            </p>
          )}
          <p className="text-xs text-text-muted">Times are {zoneLabel(tz)}. Opening this record is in the audit log.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {p.status === 'new' && can('patients:write') && <Button variant="outline" disabled={confirm.isPending} onClick={() => confirm.mutate()}><CheckCircle2 /> Details checked</Button>}
          {can('patients:merge') && <RecordTools clinicId={clinicId} patient={{ id: p.id, name: p.name, phone: p.phone }} pet={pet} householdSize={p.household.length + 1} />}
          {can('schedule:write') && <Button onClick={() => setBooking(true)}><CalendarPlus /> Book</Button>}
        </div>
      </div>
      {p.status === 'new' && (
        <Alert tone="warn" className="mb-4">
          The assistant added {p.firstName} on {p.createdByCallId ? <Link className="underline" href={`/c/${clinicId}/calls/${p.createdByCallId}`}>a call</Link> : 'a call'}. {pet ? 'Check the pet\'s name, kind, birthday, the owner\'s name and the phone' : 'Check the name, date of birth and phone'} with them, correct anything under Details, then press Details checked.
        </Alert>
      )}

      <Tabs label={`${terms.title('patient')} record`} value={tab} onValueChange={setTab} className="mb-4" tabs={TABS.map((t) => ({ value: t.id, label: t.label, count: counts[t.id] }))} />

      <div role="region" aria-label={TABS.find((t) => t.id === tab)?.label}>
        {tab === 'appointments' && (
          <Card>
            {p.appointments.length === 0 ? (
              <Empty title="No appointments yet">Bookings made on the phone or at the desk appear here. Use Book to make one.</Empty>
            ) : (
              <ul className="divide-y divide-border">
                {[...upcoming, ...other].map((a, i) => {
                  const past = Date.parse(a.startsAt) <= now;
                  const Icon = a.bookedBy.kind === 'assistant' ? Bot : User;
                  return (
                    <li key={a.id} className={cn('flex flex-wrap items-center gap-3 px-5 py-3 text-sm', i === upcoming.length && upcoming.length > 0 && 'border-t-4 border-t-border-strong')}>
                      <div className="min-w-0 flex-1">
                        <p className={cn('font-medium', a.status === 'cancelled' && 'line-through text-text-muted')}>
                          {dayTitle(localDateOf(new Date(a.startsAt), tz))} at {timeOf(a.startsAt, tz)}
                        </p>
                        <p className="text-text-muted">{visitTypeName(visit(a.visitTypeId))} with {provider(a.providerId)}</p>
                      </div>
                      <span className="inline-flex items-center gap-1 text-xs text-text-muted"><Icon className="size-3.5" aria-hidden />{a.bookedBy.kind === 'assistant' ? 'The assistant' : (a.bookedBy.name === null ? 'Staff' : personName(a.bookedBy.name))}</span>
                      {a.status === 'cancelled' ? <Badge>Cancelled</Badge> : a.status !== 'booked' ? <MarkedBadge status={a.status} /> : past ? <Badge>Past</Badge> : <Badge tone="ok">Upcoming</Badge>}
                      <Button size="sm" variant="outline" onClick={() => setOpen(a.id)}>{!past && a.status === 'booked' && can('schedule:write') ? 'Reschedule or cancel' : 'Open'}</Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>
        )}
        {tab === 'calls' && (
          <Card>
            {p.calls.length === 0 ? <Empty title="No calls from this number yet">{pet ? 'Every call from the owner\'s phone number appears here, whichever pet it was about.' : 'Every call from this phone number appears here.'}</Empty> : (
              <ul className="divide-y divide-border">
                {p.calls.map((c) => (
                  <li key={c.id}>
                    <Link href={`/c/${clinicId}/calls/${c.id}`} className="flex flex-wrap items-center gap-3 px-5 py-3 text-sm hover:bg-surface-sunken">
                      <span className="flex-1 font-medium">{clinicTime(c.startedAt, tz)}</span>
                      <Outcome outcome={c.outcome} emergency={c.emergency} />
                      {!c.forThisRecord && <Badge>From this number</Badge>}
                      {c.channel === 'web' && <Badge tone="accent">Browser test</Badge>}
                      <span className="w-16 text-right tabular-nums text-text-muted">{duration(c.voiceSeconds)}</span>
                      <span className="text-primary">Transcript</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
        {/* every text to this household's number, newest 20, each about a pet or the household (text history, 2026-11-16; TX4) */}
        {tab === 'texts' && (
          <Card>
            <TextHistory clinicId={clinicId} patientId={p.id} timeZone={tz} empty={`No texts to ${pet ? 'this owner' : 'this patient'} yet.`} />
          </Card>
        )}
        {tab === 'requests' && (
          <Card>
            {p.requests.length === 0 ? <Empty title="No requests">Requests for anyone on this phone number, and from calls from it, appear here.</Empty> : (
              <ul className="divide-y divide-border">
                {p.requests.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-start gap-3 px-5 py-3 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium"><span className="tabular-nums">{requestNumber(r.number)}</span> · {requestKind(r, terms.patient)}{r.patientId && r.patientId !== p.id && <span className="font-normal text-text-muted"> · {p.household.find((h) => h.id === r.patientId)?.name ?? 'another on this number'}</span>}</p>
                      <p className="text-text-muted">{Object.entries(r.details).filter(([k]) => k !== 'callback_number' && k !== 'topic').map(([k, v]) => (k === 'phone' ? phone(v) : v)).join(', ') || 'No details'}</p>
                      <p className="text-xs text-text-muted">{clinicTime(r.createdAt, tz)}</p>
                    </div>
                    <Badge tone={r.status === 'open' ? 'warn' : 'ok'}>{r.status === 'open' ? 'Open' : 'Done'}</Badge>
                    {r.callId && <Link href={`/c/${clinicId}/calls/${r.callId}`} className="text-primary hover:underline">The call</Link>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
        {tab === 'details' && (
          <Card>
            <CardContent className="py-5">
              {can('patients:write') ? (
                <PatientForm key={`${p.firstName}|${p.lastName}|${p.dob}|${p.phone}|${p.guardianName}|${p.gender}|${p.species}`} clinicId={clinicId} patientId={p.id} submitLabel="Save changes"
                  initial={{ firstName: p.firstName, lastName: p.lastName, dob: p.dob, phone: p.phone ? phone(p.phone) : '', guardianName: p.guardianName ?? '', gender: p.gender, species: p.species ?? '', textsOk: p.textsOk }} onSaved={() => toast({ tone: 'success', message: 'Saved. The assistant verifies them with these details from the next call on.' })} />
              ) : <p className="text-sm text-text-muted">You can read this record. The front desk or a manager can change it.</p>}
            </CardContent>
          </Card>
        )}
        {tab === 'details' && !!clinic.customFields?.length && (
          <Card className="mt-4">
            <CardContent className="py-5">
              <h2 className="mb-4 text-sm font-semibold">More details</h2>
              <CustomFieldsForm key={JSON.stringify(p.customFields)} clinicId={clinicId} patientId={p.id} fields={clinic.customFields} values={p.customFields} canWrite={can('patients:write')} />
            </CardContent>
          </Card>
        )}
      </div>

      <AppointmentPanel clinicId={clinicId} clinic={clinic} appointmentId={open} onClose={() => setOpen(null)} canWrite={can('schedule:write')} />
      {can('schedule:write') && (
        <BookingDialog clinicId={clinicId} clinic={clinic} open={booking} onOpenChange={setBooking} patient={{ id: p.id, name: p.name }}
          findPatient={() => null} onBooked={() => { setTab('appointments'); }} />
      )}
    </>
  );
}
