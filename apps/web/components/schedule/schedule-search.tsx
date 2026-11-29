// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { ScheduleSearchResult } from '@attendra/api/contracts';
import { type ClinicConfig, localDateOf, providerName, SEARCH_MAX } from '@attendra/core';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useSettled } from '@/components/patients/patient-search';
import { Input, Label } from '@/components/ui/input';
import { api } from '@/lib/api';
import { dayTitle, shortNumber, timeOf } from '@/lib/format';

/**
 * The Schedule's search box (batch G, D4): a patient's or pet's name, or a visit number (V-56), finds visits from a month
 * back to four months ahead, wherever the grid is. What is typed goes in a POST body, never the address, so a name never
 * sits in a URL or a log. Picking a result opens the visit on its day.
 */
export function ScheduleSearch({ clinicId, clinic, onOpen }: { clinicId: string; clinic: ClinicConfig; onOpen: (appointmentId: string, date: string) => void }) {
  const id = useId();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const q = useSettled(text.trim());
  const box = useRef<HTMLDivElement>(null);
  const found = useQuery({
    queryKey: ['schedule-search', clinicId, q],
    queryFn: () => api<ScheduleSearchResult>(`/clinics/${clinicId}/appointments/search`, { method: 'POST', body: JSON.stringify({ q }) }),
    enabled: q.length > 0,
    placeholderData: keepPreviousData,
    retry: false,
  });
  // a click anywhere else closes the results; the box keeps what was typed
  useEffect(() => {
    const away = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);
  const tz = clinic.timezone;
  const vet = (pid: string) => { const p = clinic.providers.find((x) => x.id === pid); return p ? providerName(p) : null; };
  const settling = text.trim() !== q || found.isFetching;
  const list = found.data?.appointments ?? [];
  return (
    <div ref={box} className="relative w-full sm:w-72">
      <Label htmlFor={`${id}-q`} className="sr-only">Find a visit</Label>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
      <Input id={`${id}-q`} type="search" className="h-8 pl-8 pr-8 [&::-webkit-search-cancel-button]:hidden" maxLength={SEARCH_MAX} placeholder="Find a visit: name or V-number" value={text}
        aria-describedby={`${id}-hint`} aria-expanded={open && !!text.trim()} aria-controls={`${id}-results`}
        onChange={(e) => { setText(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onKeyDown={(e) => { if (e.key === 'Escape') { setOpen(false); } }} />
      {text && (
        <button type="button" className="focus-ring absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-text-muted hover:text-text" onClick={() => { setText(''); setOpen(false); }}>
          <X className="size-3.5" aria-hidden /><span className="sr-only">Clear the search</span>
        </button>
      )}
      <p id={`${id}-hint`} className="sr-only">Searches a month back and four months ahead.</p>
      {open && text.trim() && (
        <div id={`${id}-results`} className="absolute left-0 right-0 top-full z-40 mt-1 max-h-80 overflow-y-auto rounded-md border border-border bg-surface shadow-lg sm:w-96" data-testid="schedule-search-results">
          {found.isError ? (
            <p className="px-3 py-2 text-sm text-danger" role="alert">The search did not run. Check your connection and type again.</p>
          ) : settling && !list.length ? (
            <p className="px-3 py-2 text-sm text-text-muted" role="status">Searching…</p>
          ) : !list.length ? (
            <p className="px-3 py-2 text-sm text-text-muted" role="status">No visits for “{q}” from a month ago to four months ahead. Check the spelling, or try the visit&apos;s number, like V-12.</p>
          ) : (
            <>
              <ul aria-label="Visits found" className="divide-y divide-border">
                {list.map((a) => {
                  const day = localDateOf(new Date(a.startsAt), tz);
                  return (
                    <li key={a.id}>
                      <button type="button" className="focus-ring flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left text-sm hover:bg-surface-sunken"
                        onClick={() => { setOpen(false); onOpen(a.id, day); }}>
                        <span className="font-medium">{a.patientName}{a.status === 'cancelled' ? ' (cancelled)' : ''}</span>
                        <span className="text-xs text-text-muted">{[`${dayTitle(day, 'short')}, ${timeOf(a.startsAt, tz)}`, vet(a.providerId), shortNumber('V', a.number)].filter(Boolean).join(' · ')}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {found.data?.truncated && <p className="px-3 py-2 text-xs text-text-muted">More visits match: type more of the name.</p>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
