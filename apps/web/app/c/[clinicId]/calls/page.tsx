// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { CallList, CallSummary } from '@attendra/api/contracts';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { CheckCircle2, CircleDashed, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { LiveNow } from '@/components/calls/live-now';
import { Outcome } from '@/components/calls/outcome';
import { useSettled } from '@/components/patients/patient-search';
import { PageHeader } from '@/components/shell';
import { Badge } from '@/components/ui/badge';
import { StatCard } from '@/components/ui/bits';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Alert, Empty, Skeleton } from '@/components/ui/feedback';
import { Input, Label, Select } from '@/components/ui/input';
import { Table, TD, TH, THead, TRow } from '@/components/ui/table';
import { api, useClinic } from '@/lib/api';
import { testCallBadge } from '@/lib/call-as';
import { clinicTime, duration, EMERGENCY_RESULTS, OUTCOMES, phone, REFUSALS, shortNumber, TOOLS, zoneLabel } from '@/lib/format';
import { SPOOFED_SIGN, SPOOFING_DOC, shortFirstCalls } from '@/lib/spoofing';
import { usePets } from '@/lib/terms';
import { cn } from '@/lib/utils';
import { SAFETY_POLL_MS } from '@/lib/changes';

const FILTERS = {
  all: { label: 'All calls', test: () => true },
  // not Today's "Needs attention", which also lists flagged calls and calls that went nowhere: this is what the calls left
  attention: { label: 'Emergencies and requests', test: (c: CallSummary) => c.emergency || c.outcome === 'task_created' },
  changes: { label: 'Bookings and changes', test: (c: CallSummary) => ['booked', 'rescheduled', 'cancelled'].includes(c.outcome ?? '') },
  // asked of the server, so a flagged call further back than the first page is found too
  review: { label: 'Needs review', test: (c: CallSummary) => c.needsReview },
} as const;

// the filters come from the address, and reading it needs a Suspense boundary
export default function CallsPage() {
  return <Suspense fallback={<Skeleton className="h-96" />}><Calls /></Suspense>;
}

function Calls() {
  const { clinicId } = useParams<{ clinicId: string }>();
  const pets = usePets(clinicId);
  const router = useRouter();
  const { clinic, can } = useClinic(clinicId);
  // the quality page links here with its filters in the address: dates, outcome, a refusal code, the review flag, the channel
  const params = useSearchParams();
  const [filter, setFilter] = useState<keyof typeof FILTERS>(params.get('review') === 'needed' ? 'review' : 'all');
  const [from, setFrom] = useState(params.get('from') ?? '');
  const [to, setTo] = useState(params.get('to') ?? '');
  const [outcome, setOutcome] = useState(params.get('outcome') ?? '');
  const [refusal, setRefusal] = useState(params.get('refusal') ?? '');
  const [channel, setChannel] = useState(['phone', 'web'].includes(params.get('channel') ?? '') ? params.get('channel')! : '');
  // the emergency log is this page with ?emergency=true
  const [emergencyOnly, setEmergencyOnly] = useState(params.get('emergency') === 'true');
  // how an emergency ended (CALL-2): asked of the server, so an older call is found too
  const [emergencyResult, setEmergencyResult] = useState(Object.hasOwn(EMERGENCY_RESULTS, params.get('emergencyResult') ?? '') ? params.get('emergencyResult')! : '');
  const [text, setText] = useState('');
  const query = useSettled(text.trim());
  const filters = {
    ...(from ? { from } : {}), ...(to ? { to } : {}), ...(outcome ? { outcome } : {}), ...(channel ? { channel } : {}), ...(emergencyOnly ? { emergency: 'true' } : {}),
    ...(emergencyResult ? { emergencyResult } : {}), ...(filter === 'review' ? { review: 'needed' } : {}), ...(refusal ? { refusal } : {}),
  };
  // from the first character, like every search box
  const searching = query.length >= 1 && can('calls:read');
  const calls = useInfiniteQuery({
    queryKey: ['calls', clinicId, filters],
    queryFn: ({ pageParam }) => api<CallList>(`/clinics/${clinicId}/calls?${new URLSearchParams({ limit: '50', ...filters, ...(pageParam ? { before: pageParam } : {}) })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    refetchInterval: SAFETY_POLL_MS,
    placeholderData: keepPreviousData,
    enabled: !searching,
  });
  // a name is PHI, so it goes in a POST body, never in the address or a query string
  const found = useQuery({
    queryKey: ['calls', clinicId, 'search', query, filters],
    queryFn: () => api<CallList>(`/clinics/${clinicId}/calls/search`, { method: 'POST', body: JSON.stringify({ query, ...filters, ...(emergencyOnly ? { emergency: true } : {}) }) }),
    enabled: searching,
    placeholderData: keepPreviousData,
  });
  const all = searching ? found.data?.calls ?? [] : calls.data?.pages.flatMap((p) => p.calls) ?? [];
  const pending = searching ? found.isPending : calls.isPending;
  const filtered = !!(from || to || outcome || channel || emergencyOnly || emergencyResult || searching || refusal);
  const shown = all.filter(FILTERS[filter].test);
  const tz = clinic?.timezone ?? 'UTC';
  const openable = can('calls:read');

  const stats = [
    { label: 'Calls shown', value: all.length },
    { label: 'Booked or changed', value: all.filter(FILTERS.changes.test).length },
    { label: 'Left a request', value: all.filter((c) => c.outcome === 'task_created').length },
    { label: 'Emergencies', value: all.filter((c) => c.emergency).length, danger: true },
  ];

  return (
    <>
      <PageHeader title="Calls" description={<>Every call the assistant answered. Open one to read the transcript and see what it did. Times are {zoneLabel(tz)}.</>} />
      <LiveNow clinicId={clinicId} canWatch={openable} />
      {!filtered && !searching && shortFirstCalls(all) >= SPOOFED_SIGN && (
        <Alert tone="warn" className="mb-4" data-testid="spoofing-notice">
          Many short calls from numbers new to you. Your number may be spoofed by others: people call back a missed call that never came from here. The assistant tells them so and takes a message.{' '}
          <a href={SPOOFING_DOC} target="_blank" rel="noopener noreferrer" className="underline">What to do</a>.
        </Alert>
      )}
      <Card className="mb-4 space-y-3 p-4">
        {/* the search box gets the room its hint needs, whole at every width (it was cut off: "Pet or owner name, phone n") */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))]">
          {can('calls:read') && (
            <div className="space-y-1 sm:col-span-2 lg:col-span-1">
              <Label htmlFor="call-search" className="text-xs text-text-muted">Find a call</Label>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
                <Input id="call-search" type="search" autoComplete="off" className="pl-8" value={text} onChange={(e) => setText(e.target.value)} placeholder={pets ? 'Pet, owner, phone or R-1042' : 'Name, phone or R-1042'} />
              </div>
            </div>
          )}
          <div className="space-y-1"><Label htmlFor="call-from" className="text-xs text-text-muted">From</Label><Input id="call-from" type="date" aria-describedby="call-dates-hint" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="call-to" className="text-xs text-text-muted">To</Label><Input id="call-to" type="date" aria-describedby="call-dates-hint" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="space-y-1">
            <Label htmlFor="call-outcome" className="text-xs text-text-muted">Outcome</Label>
            <Select id="call-outcome" value={outcome} onChange={(e) => setOutcome(e.target.value)}>
              <option value="">Any outcome</option>
              {Object.entries(OUTCOMES).map(([k, v]) => <option key={k} value={k}>{v!.label}</option>)}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="call-channel" className="text-xs text-text-muted">Channel</Label>
            <Select id="call-channel" value={channel} onChange={(e) => setChannel(e.target.value)}>
              <option value="">Any channel</option>
              <option value="phone">Phone</option>
              <option value="web">Browser test</option>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="call-emergency-result" className="text-xs text-text-muted">Emergency result</Label>
            <Select id="call-emergency-result" value={emergencyResult} onChange={(e) => setEmergencyResult(e.target.value)}>
              <option value="">Any result</option>
              {Object.entries(EMERGENCY_RESULTS).map(([k, v]) => <option key={k} value={k}>{v!.label}</option>)}
            </Select>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3" data-toolbar="calls">
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={emergencyOnly} onChange={(e) => setEmergencyOnly(e.target.checked)} /> Emergencies only</label>
          {refusal && <Badge tone="warn" className="px-2 text-sm">Refused: {REFUSALS[refusal] ?? refusal}</Badge>}
          <p id="call-dates-hint" className="text-xs text-text-muted">Times and dates are the clinic&rsquo;s.</p>
          {filtered && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => { setFrom(''); setTo(''); setOutcome(''); setChannel(''); setEmergencyOnly(false); setEmergencyResult(''); setText(''); setRefusal(''); }}><X /> Clear filters</Button>}
        </div>
      </Card>
      <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map((s) => <StatCard key={s.label} label={s.label} value={pending ? null : s.value} tone={s.danger ? 'danger' : undefined} />)}
      </div>
      <div className="mb-3 flex flex-wrap gap-2" role="tablist" aria-label="Which calls">
        {(Object.keys(FILTERS) as (keyof typeof FILTERS)[]).map((f) => (
          <Button key={f} id={`calls-tab-${f}`} aria-controls="calls-panel" size="sm" variant={filter === f ? 'primary' : 'outline'} role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>{FILTERS[f].label}</Button>
        ))}
      </div>
      <Card role="tabpanel" id="calls-panel" aria-labelledby={`calls-tab-${filter}`}>
        {(searching ? found.isError : calls.isError) && <Alert tone="danger" className="m-4">The call list did not load. It retries on its own; refresh if it keeps failing.</Alert>}
        {pending ? (
          <div className="space-y-3 p-5">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-8" />)}</div>
        ) : shown.length === 0 ? (
          <Empty title="No calls here">{searching ? `No call matches. Search by ${pets ? 'the name of a verified pet or its owner' : 'the name of a verified caller'}, the phone number called from in any form or its last four digits, or a request number like R-1042. A call where nobody was verified is found by its number, not by name.` : filter === 'all' && !filtered ? 'Calls appear as soon as the assistant answers one.' : 'Nothing matches these filters.'}</Empty>
        ) : (
          <Table label="Calls">
            <THead><tr><TH>When</TH><TH>Outcome</TH><TH>Caller</TH><TH className="hidden md:table-cell">What the assistant did</TH><TH className="text-right">Length</TH></tr></THead>
            <tbody>
              {shown.map((c) => (
                <TRow key={c.id} className={cn(openable && 'cursor-pointer hover:bg-surface-sunken/60')} onClick={() => openable && router.push(`/c/${clinicId}/calls/${c.id}`)}>
                  <TD className="whitespace-nowrap">
                    {openable ? <Link href={`/c/${clinicId}/calls/${c.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>{clinicTime(c.startedAt, tz)}</Link> : clinicTime(c.startedAt, tz)}
                    {shortNumber('C', c.number) && <span className="ml-2 text-xs tabular-nums text-text-muted" data-testid="call-number">{shortNumber('C', c.number)}</span>}
                  </TD>
                  <TD>
                    <span className="inline-flex flex-wrap items-center gap-1.5">
                      <Outcome outcome={c.outcome} emergency={c.emergency} emergencyResult={c.emergencyResult} />
                      {c.channel === 'web' && <Badge tone="accent">{testCallBadge(c.calledAsLast4)}</Badge>}
                      {c.needsReview && <Badge tone="warn">Needs review</Badge>}
                    </span>
                  </TD>
                  <TD className="whitespace-nowrap text-text-muted">
                    {c.patientName
                      ? <span className="inline-flex items-center gap-1 text-text"><CheckCircle2 className="size-4 text-primary" aria-label="Verified" /> {c.patientName}</span>
                      : c.verified
                        ? <span className="inline-flex items-center gap-1 text-text"><CheckCircle2 className="size-4 text-primary" /> Verified caller</span>
                        : <span className="inline-flex items-center gap-1"><CircleDashed className="size-4" /> {c.callerNumber ? phone(c.callerNumber) : 'Unknown caller'}</span>}
                  </TD>
                  <TD className="hidden text-text-muted md:table-cell">{c.tools.map((t) => TOOLS[t] ?? t).join(', ') || 'Talked only'}</TD>
                  <TD className="text-right tabular-nums text-text-muted">{duration(c.voiceSeconds)}</TD>
                </TRow>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {searching && found.data?.truncated && <p className="mt-3 text-xs text-text-muted">Showing the first matches; type more of the name or number.</p>}
      {!searching && calls.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" onClick={() => calls.fetchNextPage()} disabled={calls.isFetchingNextPage}>{calls.isFetchingNextPage ? 'Loading…' : 'Older calls'}</Button>
        </div>
      )}
    </>
  );
}
