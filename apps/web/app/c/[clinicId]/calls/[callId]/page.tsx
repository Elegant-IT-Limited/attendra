// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { CallDetail } from '@attendra/api/contracts';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ArrowLeft, Bot, CalendarCheck, CalendarX, Check, Lock, User, UserCheck, X } from 'lucide-react';
import { localDateOf, LONG_WAIT_MS, providerName } from '@attendra/core';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Outcome } from '@/components/calls/outcome';
import { SummaryCard } from '@/components/calls/summary-card';
import { TextStatus } from '@/components/calls/text-status';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, Empty, Skeleton } from '@/components/ui/feedback';
import { api, ApiFailure, useClinic, useClinicConfig } from '@/lib/api';
import { testCallBadge } from '@/lib/call-as';
import { requestKind, requestNumber, clinicTime, clock, closeReasonLabel, duration, EMERGENCY_RESULTS, phone, REFUSALS, shortNumber, shortWhen, telHref, TOOLS, waitWords } from '@/lib/format';
import { useTerms } from '@/lib/terms';
import { cn } from '@/lib/utils';
import { SAFETY_POLL_MS } from '@/lib/changes';

/** How often the "still writing the summary" line checks its clock. The summary itself arrives on the change stream. */
const CLOCK_MS = 5_000;
const SUMMARY_WAIT_MS = 120_000;
/** A summary is on its way: the call has no summary yet, its job has not failed, and it is not an old call that never had one. */
function summaryPending(c: CallDetail) {
  if (c.summary || c.summaryJob?.state === 'failed') return false;
  if (!c.endedAt) return true; // just ended: the record catches up in a moment
  return !!c.summaryJob || Date.now() - Date.parse(c.endedAt) < 10 * 60_000;
}

export default function CallPage() {
  const { clinicId, callId } = useParams<{ clinicId: string; callId: string }>();
  const terms = useTerms(clinicId);
  const { clinic, can, isPending: meLoading } = useClinic(clinicId);
  const config = useClinicConfig(clinicId);
  // until the worker has written the summary: it arrives on the change stream
  const [opened] = useState(() => Date.now());
  const [now, setNow] = useState(opened);
  const call = useQuery({
    queryKey: ['call', clinicId, callId], queryFn: () => api<CallDetail>(`/clinics/${clinicId}/calls/${callId}`),
    refetchOnMount: 'always',
    enabled: can('calls:read'),
    refetchInterval: (q) => {
      const c = q.state.data;
      // the summary arrives on the change stream ('calls'); while it is due, a slow safety check too
      return c && summaryPending(c) ? SAFETY_POLL_MS : false;
    },
  });
  const pending = !!call.data && summaryPending(call.data);
  // the clock is only for telling a slow summary apart, so it runs only while one is pending
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(t);
  }, [pending]);
  const slowSummary = pending && now - opened >= SUMMARY_WAIT_MS;
  const tz = clinic?.timezone ?? 'UTC';

  const back = (
    <Link href={`/c/${clinicId}/calls`} className="mb-4 inline-flex items-center gap-1 text-sm text-text-muted hover:text-text">
      <ArrowLeft className="size-4" /> All calls
    </Link>
  );
  if (!meLoading && !can('calls:read')) {
    return <>{back}<Card><Empty title="Call records are for the front desk">Your role sees the call list, not what was said on a call. Ask a practice manager if you need more.</Empty></Card></>;
  }
  if (call.isPending) return <>{back}<Skeleton className="h-8 w-72" /><Skeleton className="mt-6 h-96" /></>;
  if (call.isError || !call.data) {
    const missing = call.error instanceof ApiFailure && call.error.status === 404;
    return <>{back}<Empty title={missing ? 'Call not found' : 'This call did not load'}>{missing ? 'It may belong to another clinic.' : 'Try again in a moment.'}</Empty></>;
  }
  const c = call.data;
  // what the call booked may have changed since: the header says so when none of it stands
  const bookedHere = c.appointments.filter((a) => a.change === 'booked');
  const allCancelled = bookedHere.length > 0 && bookedHere.every((a) => a.status === 'cancelled');

  return (
    <>
      {back}
      <div className="mb-6 space-y-2">
        <h1 className="flex flex-wrap items-baseline gap-x-3 text-xl font-semibold tracking-tight">
          {clinicTime(c.startedAt, tz, 'long')}
          {shortNumber('C', c.number) && <span className="text-base font-normal tabular-nums text-text-muted" data-testid="call-number">Call {shortNumber('C', c.number)}</span>}
        </h1>
        <div className="flex flex-wrap items-center gap-2 text-sm text-text-muted">
          <Outcome outcome={c.outcome} emergency={c.emergency} emergencyResult={c.emergencyResult} />
          {allCancelled && <Badge tone="warn">Booking since cancelled</Badge>}
          {c.channel === 'web' && <Badge tone="accent">{testCallBadge(c.calledAsLast4)}</Badge>}
          <span>{duration(c.voiceSeconds)}</span>
          {c.closeReason && <span data-testid="close-reason">· {closeReasonLabel(c.closeReason)}</span>}
        </div>
      </div>
      {c.appointments.length > 0 && (
        <ul className="mb-6 space-y-2">
          {c.appointments.map((a) => {
            const Icon = a.change === 'booked' ? CalendarCheck : CalendarX;
            const found = config.data?.providers.find((p) => p.id === a.providerId); const provider = found ? providerName(found) : 'the provider';
            const line = `${a.change === 'booked' ? 'Booked' : 'Cancelled'}: ${shortWhen(a.startsAt, tz)} with ${provider}`;
            return (
              <li key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
                <Icon className="size-4 text-primary" aria-hidden />
                {can('schedule:read')
                  ? <Link href={`/c/${clinicId}/schedule?date=${localDateOf(new Date(a.startsAt), tz)}&appointment=${a.id}`} className="font-medium hover:underline">{line}</Link>
                  : <span className="font-medium">{line}</span>}
                {a.change === 'booked' && a.status === 'cancelled' && <Badge>Since cancelled</Badge>}
                {a.change === 'booked' && a.status === 'booked' && a.moved && <Badge>Since moved</Badge>}
              </li>
            );
          })}
        </ul>
      )}
      {c.emergencyResult && EMERGENCY_RESULTS[c.emergencyResult] ? (
        <Alert tone={c.emergencyResult === 'cleared' ? 'warn' : 'danger'} title={EMERGENCY_RESULTS[c.emergencyResult]!.label} className="mb-6">
          {EMERGENCY_RESULTS[c.emergencyResult]!.text} Review the call and follow up as your protocol says.
        </Alert>
      ) : c.emergency && (
        <Alert tone="danger" title="Emergency language on this call" className="mb-6">
          The assistant stopped what it was doing and gave the emergency script. Review the call and follow up as your protocol says.
        </Alert>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Transcript</CardTitle>
            <span className="inline-flex items-center gap-1 text-xs text-text-muted"><Lock className="size-3" /> Your view is in the audit log</span>
          </CardHeader>
          <CardContent className="space-y-4">
            {c.transcript.length === 0 && <p className="text-sm text-text-muted">No speech was recorded on this call.</p>}
            {c.transcript.map((s, i) => {
              const agent = s.speaker === 'agent';
              return (
                <div key={i} className={cn('flex gap-3', !agent && 'flex-row-reverse')}>
                  <div className={cn('flex size-8 shrink-0 items-center justify-center rounded-full', agent ? 'bg-primary-soft text-primary' : 'bg-surface-sunken text-text-muted')}>
                    {agent ? <Bot className="size-4" /> : <User className="size-4" />}
                  </div>
                  <div className={cn('max-w-[80%] space-y-1', !agent && 'text-right')}>
                    <p className="text-xs text-text-muted">{agent ? 'Assistant' : 'Caller'} · {clock(s.startMs)}</p>
                    <p className={cn('inline-block rounded-lg px-3.5 py-2 text-left text-sm leading-relaxed', agent ? 'bg-surface-sunken' : 'bg-primary text-on-primary')}>{s.text}</p>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
        <div className="space-y-6">
          <SummaryCard clinicId={clinicId} call={c} canReview={can('calls:read')} slow={slowSummary} />
          {/* how the call went for the caller (CALL-3): measured at the end of the call, from its own timeline */}
          {(c.maxGapMs !== null || c.repeatedQuestions !== null) && (
            <Card>
              <CardHeader><CardTitle>How it went for the caller</CardTitle></CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p className="flex items-center justify-between gap-3" data-testid="longest-wait">
                  <span className="text-text-muted">Longest wait after they spoke</span>
                  {c.maxGapMs === null ? <span className="text-text-muted">No reply to time</span>
                    : <span className="inline-flex items-center gap-2"><span className="font-medium tabular-nums">{waitWords(c.maxGapMs)}</span>{c.maxGapMs >= LONG_WAIT_MS && <Badge tone="warn">Long</Badge>}</span>}
                </p>
                <p className="flex items-center justify-between gap-3" data-testid="repeated-questions">
                  <span className="text-text-muted">Questions asked again</span>
                  {c.repeatedQuestions === null ? <span className="text-text-muted">Not measured</span>
                    : <span className="inline-flex items-center gap-2"><span className="font-medium tabular-nums">{c.repeatedQuestions}</span>{c.repeatedQuestions > 0 && <Badge tone="warn">Check the transcript</Badge>}</span>}
                </p>
                <p className="text-xs text-text-muted">A question counts as asked again when the caller had already answered it and did not ask to hear it again.</p>
              </CardContent>
            </Card>
          )}
          <Card>
            <CardHeader><CardTitle>Who&apos;s calling</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-sm">
              {c.callerNumber && (
                <p className="flex items-center justify-between gap-3">
                  <span className="text-text-muted">Called from</span>
                  <a className="font-medium tabular-nums hover:underline" href={telHref(c.callerNumber)}>{phone(c.callerNumber)}</a>
                </p>
              )}
              {c.patient ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-2"><UserCheck className="size-4 text-primary" aria-hidden />
                    {can('patients:read') ? <Link href={`/c/${clinicId}/patients/${c.patient.id}`} className="font-medium hover:underline">{c.patient.name}</Link> : <span className="font-medium">{c.patient.name}</span>}
                  </span>
                  <Badge tone="ok">Verified</Badge>
                </div>
              ) : <p className="text-text-muted">{terms.patient === 'pet' ? 'Not verified. The assistant links a call to a pet only after checking the owner\'s name, the pet\'s name and the phone.' : 'Not verified. The assistant links a call to a patient only after checking their name, date of birth and phone.'}</p>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>What the assistant did</CardTitle></CardHeader>
            <CardContent>
              {c.actions.length === 0 ? <p className="text-sm text-text-muted">It answered without using any tools.</p> : (
                <ol className="space-y-3">
                  {c.actions.map((a, i) => {
                    const error = typeof a.result.error === 'string' ? a.result.error : null;
                    return (
                      <li key={i} className="flex gap-3 text-sm">
                        <span className={cn('mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full', error ? 'bg-warning-soft' : 'bg-success-soft')}>
                          {error ? <X className="size-3" /> : <Check className="size-3" />}
                        </span>
                        <div>
                          <p className="font-medium">{TOOLS[a.tool] ?? a.tool}</p>
                          <p className="text-xs text-text-muted">
                            {error ? (REFUSALS[error] ?? error) : a.result.booked ? 'booked' : a.result.cancelled ? 'cancelled' : a.result.verified ? 'verified' : 'done'}
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
              <div className="mt-4 border-t border-border pt-3">
                <TextStatus clinicId={clinicId} filter={{ callId }} timeZone={tz} />
              </div>
              <p className="mt-3 text-xs text-text-muted">
                Only argument names are stored here, never the values a caller said. The transcript holds what was said.
              </p>
            </CardContent>
          </Card>
          {c.tasks.length > 0 && (
            <Card>
              <CardHeader><CardTitle>Requests for the team</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {c.tasks.map((t) => (
                  <Link key={t.id} href={`/c/${clinicId}/requests${t.status === 'open' ? '' : '?status=done'}`} className="flex items-center justify-between rounded-md border border-border px-3 py-2 text-sm hover:bg-surface-sunken">
                    <span><span className="font-medium tabular-nums">{requestNumber(t.number)}</span> · {requestKind(t, terms.patient)}</span>
                    <Badge tone={t.status === 'open' ? 'warn' : 'ok'}>{t.status === 'open' ? 'Open' : 'Done'}</Badge>
                  </Link>
                ))}
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
