// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { AuditList } from '@attendra/api/contracts';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useState } from 'react';
import { SEARCH_MAX } from '@attendra/core';
import { useSettled } from '@/components/patients/patient-search';
import { Input, Label } from '@/components/ui/input';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { PageHeader } from '@/components/shell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Alert, Empty, Skeleton } from '@/components/ui/feedback';
import { Table, TD, TH, THead, TRow } from '@/components/ui/table';
import { api, useClinic, useClinicConfig } from '@/lib/api';
import { clinicTime, dayTitle, personName, TASK_HISTORY, zoneLabel } from '@/lib/format';
import { pageData } from '@/lib/page-data';

const ACTIONS: Record<string, string> = {
  // what can happen to a request, as its own history says it too (lib/format TASK_HISTORY): one table for both
  ...TASK_HISTORY,
  'call.transcript.viewed': 'Read a call transcript',
  'call.test.started': 'Started a browser test call',
  'call.test.called_as': 'Started a browser test call as a number',
  'patient.phone.called_as': 'Used a patient\'s number for a browser test call',
  'task.viewed': 'Viewed a request',
  'patient.identified': 'Verified a caller',
  'clinic.settings.updated': 'Changed clinic settings',
  'clinic.emergency_list.reviewed': 'Recorded a review of the emergency lists',
  'appointment.booked': 'Booked an appointment',
  'appointment.cancelled': 'Cancelled an appointment',
  'schedule.viewed': 'Looked at the schedule',
  'schedule.searched': 'Searched the schedule for a visit',
  'appointment.viewed': 'Opened an appointment',
  'appointment.booked.staff': 'Booked an appointment at the desk',
  'appointment.booked.staff.override': 'Booked an appointment outside the hours, with a reason',
  'appointment.rescheduled.staff.override': 'Moved an appointment outside the hours, with a reason',
  'appointment.confirmed.text': 'A visit was confirmed by a reply to its reminder',
  'patient.texts_ok.call': 'Said yes to reminder texts on a call',
  'appointment.rescheduled.staff': 'Moved an appointment',
  'appointment.cancelled.staff': 'Cancelled an appointment at the desk',
  'appointment.kept_outside_hours': 'Kept a booked visit where it was when the hours changed',
  'appointment.status.arrived': 'Marked a visit arrived',
  'appointment.status.completed': 'Marked a visit completed',
  'appointment.status.no_show': 'Marked a visit a no-show',
  'appointment.status.booked': 'Put a marked visit back to booked',
  'patient.searched': 'Searched for a patient',
  'patient.viewed': 'Opened a patient\'s record',
  'patient.recent.viewed': 'Looked at recent patients',
  'patient.created': 'Added a patient',
  'patient.updated': 'Changed a patient\'s details',
  'patient.deleted': 'Deleted a patient\'s record',
  'patient.merged': 'Merged another record into this one',
  'patient.merged_away': 'A record merged into another one',
  'patient.household.merged': 'Merged another number\'s records into this household',
  'patient.household.merged_away': 'A household merged into another number',
  'calls.listed': 'Looked at the call list with names',
  'calls.searched': 'Searched calls by patient',
  'tasks.searched': 'Searched the requests',
  'member.removed': 'Removed a person from the team',
  'member.invite.canceled': 'Cancelled an invitation to the team',
  'member.invite.accepted': 'Accepted an invitation and joined the team',
  'member.invite.declined': 'Declined an invitation to the team',
  'member.invite.expired': 'An invitation to the team lapsed after 7 days',
  'member.password.reset': 'Issued a new temporary password',
  'user.name.changed': 'Changed their own name',
  'patient.search.result': 'Saw a patient in search results',
  'call.live.watched': 'Watched a live call',
  'calls.live.listed': 'Looked at live calls with names',
  'call.coached': 'Sent the assistant a note',
  'number.assigned': 'Got a phone number for the assistant',
  'number.released': 'Released a phone number',
  'call.history.read': 'Read the caller\'s earlier calls to pick up where they left off',
  'call.taken_over': 'Took over a live call',
  'call.ended_by_staff': 'Ended a live call',
  'api_key.created': 'Made an API key',
  'api_key.revoked': 'Revoked an API key',
  'member.transfer_number.set': 'Set their number for take-overs',
  'member.transfer_number.cleared': 'Cleared their number for take-overs',
  'retention.purged': 'Deleted old call records',
  'call.summary.reviewed': 'Marked a call summary reviewed',
  'call.opened': 'Answered a call',
  'call.closed': 'Finished a call',
  'call.transcript.read': 'Read a call transcript to summarise it',
  'call.summary.written': 'Wrote a call summary',
  'digest.lines.read': "Read the assistant's lines to count them for the daily check",
  'patient.busy.shown': 'Saw that a patient was already booked then',
  'patient.lookups.rehashed': 'Updated how patient names are matched',
  'call.lookups.rehashed': 'Updated how calls are found by their number',
  'knowledge.document.uploaded': 'Uploaded a document for the assistant',
  'knowledge.document.deleted': 'Deleted a document',
  'webhook.endpoint.created': 'Added a webhook endpoint',
  'webhook.endpoint.updated': 'Changed a webhook endpoint',
  'webhook.endpoint.deleted': 'Removed a webhook endpoint',
  'webhook.endpoint.secret_rotated': 'Rotated a webhook signing secret',
  'webhook.endpoint.disabled': 'Turned off a webhook endpoint that kept failing',
  'webhook.test': 'Sent a test event to a webhook endpoint',
  'patient.list.viewed': 'Looked at the patient list',
  'patient.confirmed': 'Confirmed a new patient\'s details',
  'patient.fields.updated': 'Changed the extra details on a patient\'s record',
  'appointment.rescheduled': 'Moved an appointment',
  'clinic.doctor.added': 'Added a provider',
  'clinic.doctor.updated': 'Changed a provider\'s details',
  'clinic.doctor.removed': 'Removed a provider',
  'clinic.doctor.handover': 'Moved a provider\'s visits to other providers, before removing them',
  'clinic.doctors.imported': 'Imported providers from a spreadsheet',
  'sms.opt_out': 'A number replied STOP: no more texts to it',
  'sms.opt_in': 'A number replied START: texts to it again',
  'patient.texts.viewed': 'Looked at the texts sent to a patient',
  'member.refill_approval.on': 'Allowed someone to approve refills',
  'member.refill_approval.off': 'Stopped someone approving refills',
  'clinic.list.updated.specialties': 'Changed the list of specialties',
  'clinic.list.updated.categories': 'Changed the list of what providers see',
  'clinic.list.updated.species': 'Changed the list of kinds of animal',
  'clinic.texting.on': 'Texting during calls was turned on (text registration approved)',
  'clinic.texting.off': 'Texting during calls was turned off',
  'sms.consent.asked': 'A caller said yes to a text',
  'clinic.settings.conflict': 'Tried to save Settings over someone else\'s newer save',
};
const TEXTS: Record<string, string> = {
  booking_confirmed: 'a booking confirmation', request_ready: 'that a request is ready to pick up', refill_sent: 'that a refill went to the pharmacy', refill_not_approved: 'to call about a refill', change_confirmed: 'that a visit moved', cancel_confirmed: 'that a visit was cancelled',
  directions: 'the address and a map link', hours: 'the opening hours', emergency_hospital: 'the emergency hospital\'s details', provider: 'a provider\'s details', answer: 'an answer', link: 'one of the clinic\'s links', reminder: 'an appointment reminder',
};
const NOT_SENT: Record<string, string> = {
  opted_out: 'the number opted out', rate_limited: 'too many texts today', monthly_limit: 'the monthly safety limit on texts', not_textable: 'a number outside the country, premium or toll-free', no_number: 'no mobile number',
  texting_off: 'texting is off', test_call: 'a test call never texts anyone', unregistered: 'text registration is not approved yet', carrier: 'the carrier refused it',
};

// what an agent did through an API key, by MCP tool
const MCP_TOOLS: Record<string, string> = {
  find_open_slots: 'looked for open times', list_todays_schedule: 'read today\'s schedule', list_open_requests: 'read the open requests',
  mark_request_done: 'closed a request', get_quality_summary: 'read the quality summary',
};
const SMS_STATUSES: Record<string, string> = { delivered: 'delivered', undelivered: 'not delivered', failed: 'failed', sent: 'sent', read: 'read', canceled: 'cancelled' };

const ROLE_WORDS: Record<string, string> = { owner: 'owner', admin: 'practice manager', staff: 'front desk', viewer: 'viewer' };

// actions that carry a detail after the last dot: sms.sent.<template>, call.transferred.<target>
function describe(action: string) {
  if (ACTIONS[action]) return ACTIONS[action];
  if (action.startsWith('sms.sent.')) return `Texted ${TEXTS[action.slice(9)] ?? action.slice(9).replaceAll('_', ' ')}`;
  if (action.startsWith('sms.not_sent.')) return `Did not send a text: ${NOT_SENT[action.slice(13)] ?? action.slice(13).replaceAll('_', ' ')}`;
  if (action.startsWith('sms.status.')) return `A text was ${SMS_STATUSES[action.slice(11)] ?? action.slice(11).replaceAll('_', ' ')}`;
  if (action.startsWith('mcp.')) {
    const [, tool = '', outcome] = action.split('.');
    const did = `An agent ${MCP_TOOLS[tool] ?? `used ${tool.replaceAll('_', ' ')}`}`;
    return outcome === 'refused' ? `${did}, refused: its key lacks the scope` : outcome === 'failed' ? `${did}, and it failed` : did;
  }
  if (action.startsWith('member.invited:')) return `Invited a person to the team, as ${ROLE_WORDS[action.slice(15)] ?? action.slice(15)}`;
  if (action.startsWith('member.added:')) return `Added a person to the team, as ${ROLE_WORDS[action.slice(13)] ?? action.slice(13)}`;
  if (action.startsWith('member.role.changed:')) return `Changed someone's role to ${ROLE_WORDS[action.slice(20)] ?? action.slice(20)}`;
  if (action.startsWith('call.transferred.')) return `Transferred the call (${action.slice(17).replaceAll('_', ' ')})`;
  // something newer than this list: its name in words, never the raw code
  const words = action.replace(/[._:]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The log in a vet clinic's words: pets, not patients; veterinarians, not providers. */
const forPets = (text: string) => text
  .replace(/\bpatient's\b/g, 'pet\'s').replace(/\bpatients\b/g, 'pets').replace(/\bpatient\b/g, 'pet')
  .replace(/\bPatients\b/g, 'Pets').replace(/\bPatient\b/g, 'Pet')
  .replace(/\bproviders\b/g, 'veterinarians').replace(/\bprovider's\b/g, 'veterinarian\'s').replace(/\bprovider\b/g, 'veterinarian');

function actor(a: string, meId: string | undefined, names: Map<string, string>) {
  if (a === 'voice-agent') return <Badge tone="accent">Assistant</Badge>;
  if (a === 'worker') return <span>Attendra, in the background</span>;
  if (a === 'system') return <span>Attendra</span>;
  if (a === 'hosting') return <span>Attendra, your account</span>;
  if (a === 'assistant') return <Badge tone="accent">Assistant</Badge>;
  if (a === 'seed') return <span>The demo setup</span>;
  if (a.startsWith('api_key:')) return <span>An API key <span className="font-mono text-xs text-text-muted">{a.slice(8, 16)}</span></span>;
  if (a.startsWith('user:')) {
    const id = a.slice(5);
    if (id === meId) return <span>You</span>;
    // someone no longer on the team: their name is gone with them, and an id fragment would say nothing to anyone
    return <span>{names.get(id) ?? 'A former team member'}</span>;
  }
  return <span className="text-text-muted">{a}</span>;
}

const ENTITIES: Record<string, string> = {
  call: 'Call', patient: 'Patient', task: 'Request', appointment: 'Appointment', clinic: 'Clinic', member: 'Team member',
  api_key: 'API key', webhook_endpoint: 'Webhook endpoint', schedule: 'Schedule', knowledge_document: 'Document', sms: 'Text',
};
const LISTS: Record<string, string> = { 'calls.listed': 'Call list', 'calls.live.listed': 'Live calls', 'patient.recent.viewed': 'Recent patients', 'calls.searched': 'Call search', 'patient.searched': 'Patient search', 'tasks.searched': 'Request search', 'schedule.searched': 'Schedule search' };
// "29 Sep", the dashboard's own day-first format, whatever the browser's locale
const day = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? dayTitle(iso, 'short').replace(/^\w+ /, '') : iso);

/**
 * The Record column in plain words: "Schedule, 29 Sep, all providers", "Call list",
 * "Patient search, 3 found". The keys behind them (filters, a hash of who was on
 * screen) are for telling views apart, not for reading.
 */
function record(e: { action: string; entity: string; entityId: string | null; counts?: Record<string, number> | null }, providers: Map<string, string>): string {
  const what = LISTS[e.action] ?? ENTITIES[e.entity] ?? e.entity;
  const id = e.entityId ?? '';
  if (id.startsWith('matches:')) return `${what}, ${id.slice(8).split(';')[0]} found`;
  // a request is known by its number, the one the team uses
  if (e.entity === 'task' && e.counts?.number !== undefined) return `${what} R-${e.counts.number}`;
  if (e.entity === 'schedule') {
    const [range = '', provider = ''] = id.split(';');
    const [from = '', days = '1'] = range.split('+');
    const who = provider.replace(/^provider=/, '');
    return `${what}, ${days === '1' ? day(from) : `${days} days from ${day(from)}`}, ${!who || who === 'all' ? 'all providers' : providers.get(who) ?? 'one provider'}`;
  }
  if (e.action === 'call.taken_over' && e.counts) {
    const to = e.counts.ownNumber ? 'their own number' : 'the front desk';
    return `${what}, to ${to}${e.counts.destinationLast4 !== undefined ? ` ending ${String(e.counts.destinationLast4).padStart(4, '0')}` : ''}`;
  }
  return what;
}

/**
 * What the words typed in the search stand for in the log's own codes (D4): the actions whose label says them, the
 * people whose name it is ("You" is the person signed in; "Assistant" and "Attendra" are the services), and the kinds
 * of record. The server matches any of them, or the words in the codes themselves.
 */
function searchCodes(q: string, ctx: { say: (t: string) => string; meId?: string; names: Map<string, string> }) {
  const t = q.toLowerCase();
  const has = (label: string) => label.toLowerCase().includes(t);
  const actions = [...Object.entries(ACTIONS).filter(([, label]) => has(ctx.say(label))).map(([code]) => code), ...Object.entries(LISTS).filter(([, label]) => has(ctx.say(label))).map(([code]) => code)];
  const actors = [
    ...[...ctx.names].filter(([, name]) => has(name)).map(([id]) => `user:${id}`),
    ...(ctx.meId && 'you'.includes(t) && t.length >= 2 ? [`user:${ctx.meId}`] : []),
    ...(has('Assistant') ? ['voice-agent', 'assistant'] : []),
    ...(has('Attendra, in the background') ? ['worker', 'system', 'hosting'] : []),
  ];
  const entities = Object.entries(ENTITIES).filter(([, label]) => has(ctx.say(label))).map(([code]) => code);
  return { q, actions: [...new Set(actions)].slice(0, 500), actors: [...new Set(actors)].slice(0, 200), entities };
}

export default function Audit() {
  const { clinicId } = useParams<{ clinicId: string }>();
  const { clinic, data: me, can, isPending: meLoading } = useClinic(clinicId);
  const allowed = can('audit:read');
  const team = useQuery({ ...pageData.members(clinicId), enabled: can('members:manage') });
  const names = new Map((team.data?.members ?? []).map((m) => [m.userId, personName(m.name)]));
  const config = useClinicConfig(clinicId);
  const providers = new Map((config.data?.providers ?? []).map((p) => [p.id, p.name]));
  // the search (D4): what was typed goes in a POST body, with the log's own codes its words stand for
  const [text, setText] = useState('');
  const q = useSettled(text.trim());
  const search = q ? searchCodes(q, { say: (t) => (config.data?.industry === 'vet' ? forPets(t) : t), meId: me?.user.id, names }) : null;
  const entries = useInfiniteQuery({
    queryKey: ['audit', clinicId, search],
    queryFn: ({ pageParam }) => (search
      ? api<AuditList>(`/clinics/${clinicId}/audit/search`, { method: 'POST', body: JSON.stringify({ ...search, limit: 100, ...(pageParam ? { before: pageParam } : {}) }) })
      : api<AuditList>(`/clinics/${clinicId}/audit?limit=100${pageParam ? `&before=${pageParam}` : ''}`)),
    placeholderData: keepPreviousData,
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.next,
    enabled: allowed,
  });
  const rows = entries.data?.pages.flatMap((p) => p.entries) ?? [];
  const tz = clinic?.timezone ?? 'UTC';
  const say = (text: string) => (config.data?.industry === 'vet' ? forPets(text) : text);

  if (!meLoading && !allowed) {
    return <><PageHeader title="Audit log" /><Card><Empty title="Not available">Only owners and practice managers read the audit log.</Empty></Card></>;
  }

  return (
    <>
      <PageHeader title="Audit log" description={<>Every time someone, or the assistant, looked at {config.data?.industry === 'vet' ? 'client and pet' : 'patient'} data or changed something. Rows can be added, never edited or removed. Times are {zoneLabel(tz)}.</>} />
      <div className="relative mb-4 max-w-md">
        <Label htmlFor="audit-search" className="sr-only">Search the audit log</Label>
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
        <Input id="audit-search" type="search" className="pl-8" maxLength={SEARCH_MAX} value={text} onChange={(e) => setText(e.target.value)}
          placeholder="Search: what happened, who, or a request like R-12" aria-describedby="audit-search-hint" />
        <p id="audit-search-hint" className="mt-1 text-xs text-text-muted">For example &ldquo;Booked&rdquo;, &ldquo;You&rdquo;, a team member&apos;s name, &ldquo;Assistant&rdquo; or &ldquo;R-12&rdquo;.</p>
      </div>
      <Card>
        {entries.isPending ? <div className="space-y-3 p-5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8" />)}</div>
          : entries.isError ? <Alert tone="danger" className="m-4">The audit log did not load. Refresh the page to try again.</Alert>
          : rows.length === 0 && q ? (
            <Empty title={`Nothing in the audit log matches “${q}”.`}>
              Try fewer words, a team member&apos;s name, or a request number like R-12.
              <div className="mt-3"><Button variant="outline" size="sm" onClick={() => setText('')}>Clear the search</Button></div>
            </Empty>
          )
          : rows.length === 0 ? <Empty title="Nothing recorded yet">Views of patient data and every change appear here as they happen.</Empty>
            : (
              <Table label="Audit log">
                <THead><tr><TH>When</TH><TH>Who</TH><TH>What</TH><TH className="hidden md:table-cell">Record</TH></tr></THead>
                <tbody>
                  {rows.map((e) => (
                    <TRow key={e.id}>
                      <TD className="whitespace-nowrap">{clinicTime(e.at, tz)}</TD>
                      <TD>{actor(e.actor, me?.user.id, names)}</TD>
                      <TD>{say(describe(e.action))}</TD>
                      <TD className="hidden text-text-muted md:table-cell">
                        {e.callId ? <Link href={`/c/${clinicId}/calls/${e.callId}`} className="hover:underline">{say(record(e, providers))}</Link> : say(record(e, providers))}
                      </TD>
                    </TRow>
                  ))}
                </tbody>
              </Table>
            )}
      </Card>
      {entries.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button variant="outline" onClick={() => entries.fetchNextPage()} disabled={entries.isFetchingNextPage}>Older entries</Button>
        </div>
      )}
    </>
  );
}
