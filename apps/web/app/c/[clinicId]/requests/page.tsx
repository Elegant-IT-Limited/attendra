// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import type { Task, TaskAssignees, TaskHistory, TaskList, TextList } from '@attendra/api/contracts';
import { type CustomField, isRefillDecision, localDateOf, multiValues, REFILL_NO_TEXT, refillText } from '@attendra/core';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ChevronDown, ChevronRight, Flag, Hand, History, Info, MessageSquareWarning, Phone, PhoneCall, Pill, Plus, RotateCcw, Search, Siren, SlidersHorizontal, UserCheck, Voicemail, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { PageHeader } from '@/components/shell';
import { TextStatus } from '@/components/calls/text-status';
import { CustomFieldInputs, CustomFieldsForm, shownValue } from '@/components/patients/custom-fields';
import { PatientPicker } from '@/components/patients/patient-picker';
import { Badge } from '@/components/ui/badge';
import { Button, buttonStyles } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Alert, Empty, Skeleton } from '@/components/ui/feedback';
import { useSettled } from '@/components/patients/patient-search';
import { Field, Input, Label, Select, Textarea } from '@/components/ui/input';
import { PhoneInput } from '@/components/ui/phone-input';
import { Panel } from '@/components/ui/dialog';
import { useProblem, useToast } from '@/components/ui/toast';
import { api, ApiFailure, useClinic, useClinicConfig } from '@/lib/api';
import { ago, clinicTime, dayTitle, dob, outcomeChoice, personName, personWithRole, phone, requestCreator, requestExample, requestKind, requestMissing, requestNumber, requestTextLine, noTextYet, TASK_HISTORY, TASK_KIND_ORDER, TASK_OUTCOMES, TASK_TYPES, taskExplained, taskType, telHref, zoneLabel } from '@/lib/format';
import { useTerms } from '@/lib/terms';
import { Avatar, RelativeTime } from '@/components/ui/bits';
import { Segmented } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { SAFETY_POLL_MS, SAFETY_POLL_WORDS } from '@/lib/changes';
import { patchRequestElsewhere } from '@/lib/optimistic';

// the clinic's own kind (`topic`) is the request's label, in its title: not listed again among the details
const DETAIL_LABELS: Record<string, string> = {
  name: 'Name', medication: 'Medicine', pharmacy: 'Pharmacy', callback_number: 'Call back on', reason: 'What it is about',
  first_name: 'First name', last_name: 'Last name', date_of_birth: 'Date of birth', gender: 'Gender', phone: 'Phone', guardian_name: 'Parent or guardian', possible_duplicate: 'Worth a look',
  suggested: 'Suggested next step',
  pet_name: 'Pet', species: 'Kind of animal', sex: 'Sex', owner_name: 'Owner', date_of_birth_note: 'Birthday note',
};
/** A detail as people read it: numbers you can tap, dates in words, the kind and sex capitalised. */
function shownDetail(k: string, v: string) {
  if ((k === 'callback_number' || k === 'phone') && /^\+?\d[\d\s().-]{6,}$/.test(v)) return <a className="text-primary hover:underline" href={telHref(v)}>{phone(v)}</a>;
  if (k === 'date_of_birth' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return dob(v);
  if (k === 'species' || k === 'sex' || k === 'gender') return v.charAt(0).toUpperCase() + v.slice(1);
  return v;
}

/** Sent to the pharmacy, ready to pick up, or not approved: only members marked as approving refills on the Team page. */
const DECISIONS = new Set(['refill_sent', 'refill_ready', 'refill_declined']);
const ICONS = { refill: Pill, callback: PhoneCall, voicemail: Voicemail, review: UserCheck, follow_up: Flag } as const;
type Who = 'everyone' | 'me' | 'unassigned';
/** What an action sends: the teammate, a note, an outcome, or the urgency and due day. */
type ActBody = { userId?: string; body?: string; outcome?: string; urgent?: boolean; dueOn?: string | null };

export default function RequestsPage() {
  return <Suspense fallback={<Skeleton className="h-64" />}><Requests /></Suspense>;
}

function Requests() {
  const { clinicId } = useParams<{ clinicId: string }>();
  const { clinic, data: me, can, isPending } = useClinic(clinicId);
  const terms = useTerms(clinicId);
  // the tab is in the address, so a link can open a closed request (?status=done)
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const status: 'open' | 'done' = search.get('status') === 'done' ? 'done' : 'open';
  // the request open in the side panel: closed when it is marked done and when the list switches
  // between Open and Done, so a request never reopens by itself over the list it moved to
  // a link can open one request (?open=<id>): the command palette's Requests results land here
  const [openId, setOpenId] = useState<string | null>(() => search.get('open'));
  // the open request as last seen: an assignment or a claim can move it out of the filtered list (Unassigned, Assigned to
  // me), and the panel closed without a word when its row went (2026-11-01). It stays open, and the row stays, until closed
  const [held, setHeld] = useState<Task | null>(null);
  const closeTask = () => { setOpenId(null); setHeld(null); };
  const setStatus = (s: 'open' | 'done') => {
    closeTask();
    const q = new URLSearchParams(search.toString());
    if (s === 'done') q.set('status', 'done'); else q.delete('status');
    router.replace(q.size ? `${pathname}?${q}` : pathname, { scroll: false });
  };
  // a link can open the list on one type: the refill queue is ?type=refill
  const [type, setType] = useState(() => { const t = search.get('type') ?? ''; return Object.hasOwn(TASK_TYPES, t) ? t : ''; });
  // one of the clinic's own kinds of request (Settings, Fields and lists): the request's topic
  const [topic, setTopic] = useState('');
  const [adding, setAdding] = useState(false);
  const [who, setWho] = useState<Who>('everyone');
  // what is typed narrows the list as it is typed; the dates are the clinic's own days
  const [text, setText] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // one of the clinic's own request fields, a dropdown or yes-or-no, and its value
  const [fieldFilter, setFieldFilter] = useState<{ id: string; value: string }>({ id: '', value: '' });
  const config = useClinicConfig(clinicId);
  const requestFields = config.data?.requestFields ?? [];
  const topics = config.data?.requestTopics ?? [];
  const filterable = requestFields.filter((f) => f.kind === 'choice' || f.kind === 'multi' || f.kind === 'yesno');
  const filterField = filterable.find((f) => f.id === fieldFilter.id);
  const q = useSettled(text.trim());
  const queries = useQueryClient();
  // a POST body: what is typed can be a name or a phone number, and never goes in an address
  const filters = { status, ...(type ? { type } : {}), ...(who !== 'everyone' ? { assignee: who } : {}), q, ...(from ? { from } : {}), ...(to ? { to } : {}) };
  const filtered = !!(type || topic || who !== 'everyone' || q || from || to || fieldFilter.value);
  const tasks = useQuery({
    queryKey: ['tasks', clinicId, status, type, who, q, from, to],
    queryFn: () => api<TaskList>(`/clinics/${clinicId}/tasks/search`, { method: 'POST', body: JSON.stringify(filters) }),
    enabled: can('tasks:read'),
    refetchInterval: SAFETY_POLL_MS,
    placeholderData: keepPreviousData,
  });
  // pages past the first (REV-2, D6): fetched on Show more with the cursor the last page gave; a new search starts over
  const searchKey = JSON.stringify(filters);
  const [more, setMore] = useState<{ key: string; tasks: Task[]; next: string | null; loading: boolean; failed: boolean }>({ key: '', tasks: [], next: null, loading: false, failed: false });
  const extra = more.key === searchKey ? more : { key: searchKey, tasks: [], next: null, loading: false, failed: false };
  const nextCursor = extra.tasks.length ? extra.next : tasks.data?.next ?? null;
  const showMore = async () => {
    if (!nextCursor) return;
    setMore({ ...extra, loading: true, failed: false });
    try {
      const page = await api<TaskList>(`/clinics/${clinicId}/tasks/search`, { method: 'POST', body: JSON.stringify({ ...filters, after: nextCursor }) });
      setMore({ key: searchKey, tasks: [...extra.tasks, ...page.tasks], next: page.next ?? null, loading: false, failed: false });
    } catch {
      setMore({ ...extra, loading: false, failed: true });
    }
  };
  const allTasks = useMemo(() => {
    const first = tasks.data?.tasks ?? [];
    const seen = new Set(first.map((t) => t.id));
    return [...first, ...extra.tasks.filter((t) => !seen.has(t.id))];
  }, [tasks.data, extra.tasks]);
  const openTask = (id: string) => { setHeld(allTasks.find((x) => x.id === id) ?? null); setOpenId(id); };
  // what the list has for the open request is the truth while it is there; `held` keeps the last of it after
  const current = openId ? allTasks.find((x) => x.id === openId) : undefined;
  useEffect(() => { if (current) setHeld(current); }, [current]);
  // the people a manager can hand a request to: everyone who works requests, the manager included
  const team = useQuery({ queryKey: ['assignees', clinicId], queryFn: () => api<TaskAssignees>(`/clinics/${clinicId}/tasks/assignees`), enabled: can('tasks:reassign') });
  const key = ['tasks', clinicId, status, type, who, q, from, to];
  const toast = useToast();
  const problem = useProblem();
  /**
   * After a refill decision: what became of the text it sends, once the worker has tried, in the words of the request's
   * history (note 2026-11-16 RF3: "Marked done." said nothing, and a text to a made-up number failed unseen). A text not
   * sent is a problem the team sees, not a toast that fades.
   */
  async function textResult(task: Task, outcome?: string) {
    const plan = refillText(outcome, { type: task.type, fromCall: !!task.callId, details: task.details });
    if (!plan) { toast({ tone: 'success', message: 'Marked done.' }); return; }
    if ('none' in plan) { toast({ tone: 'success', message: `Marked done. No text sent: ${REFILL_NO_TEXT[plan.none]}.` }); return; }
    toast({ tone: 'success', message: 'Marked done. Sending the text…' });
    const since = Date.now() - 10_000;
    let earlier: TextList['texts'][number] | undefined;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const list = await api<TextList>(`/clinics/${clinicId}/texts?taskId=${task.id}`).catch(() => null);
      const same = list?.texts.filter((x) => x.template === plan.template) ?? [];
      earlier = same.find((x) => Date.parse(x.createdAt) < since);
      const now = same.find((x) => Date.parse(x.createdAt) >= since && x.status !== 'queued');
      if (!now) continue;
      void queries.invalidateQueries({ queryKey: ['texts', clinicId] });
      void queries.invalidateQueries({ queryKey: ['tasks', clinicId, 'history', task.id] });
      const line = requestTextLine(now, task.details.callback_number);
      if (now.status === 'sent' || now.status === 'delivered') toast({ tone: 'success', message: `${line}.` });
      else problem({ title: 'The text was not sent', message: `${line}. The request's history says so too.` });
      return;
    }
    // the same text went once already (closed, reopened, decided the same): it is never sent twice
    if (earlier) toast({ tone: 'success', message: `No new text: this one went before. ${requestTextLine(earlier, task.details.callback_number)}.` });
    else toast({ tone: 'success', message: 'The text is still on its way. The request\'s history will say when it goes.' });
  }
  type Act = { task: Task; action: 'claim' | 'done' | 'release' | 'notes' | 'assign' | 'plan' | 'reopen'; body?: ActBody };
  // The screen changes at once and puts itself back if the server says no: a claim,
  // a close, an assignment or a note should never make the front desk wait.
  const act = useMutation({
    mutationFn: ({ task, action, body }: Act) =>
      api<void>(`/clinics/${clinicId}/tasks/${task.id}/${action}`, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) }),
    onMutate: async ({ task, action, body }: Act) => {
      await queries.cancelQueries({ queryKey: key });
      const before = queries.getQueryData<TaskList>(key);
      // Today's "waiting for someone" and the menu's count change with it
      const undoElsewhere = await patchRequestElsewhere(queries, clinicId, task.id, action);
      const heldBefore = held;
      const mine = { assigneeUserId: me?.user.id ?? null, assigneeName: me?.user.name ?? null };
      const change = (t: Task): Task | null => {
        if (t.id !== task.id) return t;
        if (action === 'claim') return { ...t, ...mine };
        if (action === 'release') return { ...t, assigneeUserId: null, assigneeName: null };
        if (action === 'assign') return { ...t, assigneeUserId: body!.userId!, assigneeName: team.data?.people.find((m) => m.userId === body!.userId)?.name ?? null };
        if (action === 'plan') return { ...t, ...(body!.urgent !== undefined ? { urgent: body!.urgent } : {}), ...(body!.dueOn !== undefined ? { dueOn: body!.dueOn } : {}) };
        if (action === 'notes') return { ...t, notes: [...t.notes, { id: -Date.now(), author: me?.user.name ?? null, authorAvatarUrl: me?.user.avatarUrl ?? null, at: new Date().toISOString(), body: body!.body! }] };
        return null; // done: it leaves the open list; reopened: it leaves the done list
      };
      if (before) queries.setQueryData<TaskList>(key, { tasks: before.tasks.map(change).filter((t): t is Task => !!t) });
      // the request held open outside the list changes the same way
      if (held?.id === task.id) setHeld(change(held));
      return { before, heldBefore, undoElsewhere };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.before) queries.setQueryData(key, ctx.before);
      ctx?.undoElsewhere();
      if (ctx?.heldBefore) setHeld(ctx.heldBefore);
      const text = e instanceof ApiFailure && e.status === 409 ? (e.body.message ?? 'Someone else has this request.') : e instanceof ApiFailure && e.body.issues?.length ? e.body.issues[0]!.message : 'That did not save. Try again.';
      // said once, in the toast, which stays until it is read
      toast({ tone: 'error', message: text });
    },
    onSuccess: (_r, { task, action, body }) => {
      if (action === 'claim') toast({ tone: 'success', message: 'Claimed. It is yours now.', action: { label: 'Undo', onClick: () => act.mutate({ task, action: 'release' }) } });
      else if (action === 'done') { if (openId === task.id) closeTask(); void textResult(task, body?.outcome); }
      // back in the open queue: the panel closes with the done list it left, and the toast goes to it
      else if (action === 'reopen') {
        if (openId === task.id) closeTask();
        toast({ tone: 'success', message: `Reopened. ${requestNumber(task.number)} is back in the open queue.`, action: { label: 'Show it', onClick: () => { setStatus('open'); setOpenId(task.id); } } });
      }
      else if (action === 'assign') toast({ tone: 'success', message: body?.userId === me?.user.id ? 'It is yours now.' : `Given to ${personName(team.data?.people.find((m) => m.userId === body?.userId)?.name ?? 'your teammate')}.` });
      else if (action === 'notes') toast({ tone: 'success', message: 'Note added.' });
      else if (action === 'plan') toast({ tone: 'success', message: body?.urgent === true ? 'Marked urgent. It leads the queue.' : body?.urgent === false ? 'No longer urgent.' : body?.dueOn ? 'Due day set.' : 'Due day cleared.' });
      else toast({ tone: 'success', message: 'Released. It is back in the queue.' });
    },
    onSettled: () => { void queries.invalidateQueries({ queryKey: ['tasks', clinicId] }); void queries.invalidateQueries({ queryKey: ['patient', clinicId] }); },
  });
  const tz = clinic?.timezone ?? 'UTC';

  if (isPending) return <><PageHeader title="Requests" /><Skeleton className="h-64" /></>;
  if (!can('tasks:read')) {
    if (can('tasks:list')) return <ViewerRequests clinicId={clinicId} tz={tz} patientWord={terms.patient} />;
    return <><PageHeader title="Requests" /><Card><Empty title="Requests are for the front desk">Your role cannot see requests. Ask a practice manager if you need them.</Empty></Card></>;
  }
  const teammates = team.data?.people ?? [];
  // the clinic's own field, filtered here: the values are already on the cards
  const shown = allTasks.filter((t) => (!filterField || !fieldFilter.value
    || (filterField.kind === 'multi' ? multiValues(t.custom[filterField.id]).includes(fieldFilter.value) : t.custom[filterField.id] === fieldFilter.value))
    && (!topic || t.details.topic === topic)
    // "Callback" is the built-in kind: a request of one of the clinic's own kinds is stored as a callback, and listed under its own name
    && (type !== 'callback' || !t.details.topic));
  // the open request: from the list while it is there, else as last seen, with its row kept at the end of the list
  const inList = shown.find((x) => x.id === openId);
  const open = inList ?? (openId ? held : null);
  const listed = open && !inList ? [...shown, open] : shown;

  return (
    <>
      <PageHeader title="Requests" description={<>What callers asked the team for, the newest first. The assistant never approves a refill; that stays with your team. Times are {zoneLabel(tz)}.</>}
        actions={(
          <>
            {can('settings:write') && <Link href={`/c/${clinicId}/settings/fields?tab=requests`} className={buttonStyles({ variant: 'ghost' })}><SlidersHorizontal /> Fields and lists</Link>}
            {can('tasks:work') && <Button onClick={() => setAdding(true)}><Plus /> New request</Button>}
          </>
        )} />
      <NewRequest clinicId={clinicId} open={adding} onOpenChange={setAdding} topics={topics.map((t) => t.name)} fields={requestFields} patientWord={terms.patient} />
      <details className="group mb-5 rounded-lg border border-border bg-surface text-sm shadow-xs">
        <summary className="focus-ring flex cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-2.5 font-medium text-text-muted hover:text-text [&::-webkit-details-marker]:hidden">
          <Info className="size-4" aria-hidden /> What each kind of request means
          <ChevronDown className="ml-auto size-4 transition-transform group-open:rotate-180" aria-hidden />
        </summary>
        <dl className="grid gap-x-6 gap-y-3 border-t border-border px-4 py-3 md:grid-cols-2">
          {(['refill', 'callback', 'review', 'follow_up'] as const).map((t) => (
            <div key={t}><dt className="font-medium">{taskType(t, terms.patient)}</dt><dd className="text-text-muted">{taskExplained(t, terms.patient === 'pet')}</dd></div>
          ))}
        </dl>
      </details>
      {/* the same filter bar as Pets and Veterinarians: a card, the switch first, then search and the dropdowns. On a
          phone each control spans the row, so nothing is cut or runs past the card */}
      <Card className="mb-4"><CardContent className="py-4">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter the list" data-toolbar="requests" data-filters="requests">
        <Segmented label="Status" value={status} onValueChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }]} />
        <Label htmlFor="request-type" className="sr-only">Type</Label>
        <Select id="request-type" className="h-8 w-full sm:w-48" value={topic ? `topic:${topic}` : type} onChange={(e) => {
          const v = e.target.value;
          if (v.startsWith('topic:')) { setType(''); setTopic(v.slice(6)); } else { setTopic(''); setType(v); }
        }}>
          <option value="">Any kind of request</option>
          <optgroup label="Built in">
            {TASK_KIND_ORDER.map((k) => <option key={k} value={k}>{taskType(k, terms.patient)}</option>)}
          </optgroup>
          {topics.length > 0 && (
            <optgroup label="Your kinds of request">
              {topics.map((t) => <option key={t.id} value={`topic:${t.name}`}>{t.name}</option>)}
            </optgroup>
          )}
        </Select>
        <Label htmlFor="request-who" className="sr-only">Assigned to</Label>
        <Select id="request-who" className="h-8 w-full sm:w-44" value={who} onChange={(e) => setWho(e.target.value as Who)}>
          <option value="everyone">Anyone</option>
          <option value="me">Assigned to me</option>
          <option value="unassigned">Unassigned</option>
        </Select>
        <div className="relative w-full sm:w-auto sm:min-w-56 sm:flex-1">
          <Label htmlFor="request-search" className="sr-only">Search requests</Label>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-text-muted" aria-hidden />
          <Input id="request-search" type="search" className="h-8 pl-8" autoComplete="off" spellCheck={false} value={text} onChange={(e) => setText(e.target.value)}
            placeholder={terms.patient === 'pet' ? 'R-1042, pet, owner, phone or note' : 'R-1042, name, phone or note'} />
        </div>
        <div className="grid w-full grid-cols-[auto_minmax(0,1fr)] items-center gap-1.5 text-sm sm:flex sm:w-auto" role="group" aria-label="Came in between">
          <Label htmlFor="request-from" className="text-text-muted">From</Label>
          <Input id="request-from" type="date" className="h-8 w-full sm:w-38" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
          <Label htmlFor="request-to" className="text-text-muted">to</Label>
          <Input id="request-to" type="date" className="h-8 w-full sm:w-38" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
        </div>
        {filterable.length > 0 && (
          <div className="flex items-center gap-1.5" role="group" aria-label="Filter by a field">
            <Label htmlFor="request-field" className="sr-only">Field</Label>
            <Select id="request-field" className="h-8 w-40" value={fieldFilter.id} onChange={(e) => setFieldFilter({ id: e.target.value, value: '' })}>
              <option value="">Any field</option>
              {filterable.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </Select>
            {filterField && (
              <>
                <Label htmlFor="request-field-value" className="sr-only">Value</Label>
                <Select id="request-field-value" className="h-8 w-40" value={fieldFilter.value} onChange={(e) => setFieldFilter({ ...fieldFilter, value: e.target.value })}>
                  <option value="">Any value</option>
                  {(filterField.kind === 'yesno' ? ['yes', 'no'] : filterField.options ?? []).map((o) => <option key={o} value={o}>{filterField.kind === 'yesno' ? (o === 'yes' ? 'Yes' : 'No') : o}</option>)}
                </Select>
              </>
            )}
          </div>
        )}
        {filtered && <Button size="sm" variant="ghost" onClick={() => { setType(''); setTopic(''); setWho('everyone'); setText(''); setFrom(''); setTo(''); setFieldFilter({ id: '', value: '' }); }}><X /> Clear</Button>}
      </div>
      </CardContent></Card>
      <div aria-label={status === 'open' ? 'Open requests' : 'Done requests'} role="region">
      {tasks.isError && <Alert tone="danger" className="mb-4">Requests did not load. They try again every {SAFETY_POLL_WORDS}; refresh if it keeps failing.</Alert>}
      {team.data && can('members:manage') && !team.data.people.some((m) => m.approvesRefills) && tasks.data?.tasks.some((t) => t.type === 'refill' && t.status === 'open') && (
        <Alert tone="warn" className="mb-5">
          Nobody can approve refills yet. On the <Link href={`/c/${clinicId}/team`} className="underline">Team page</Link>, tick Approves refills for your {terms.patient === 'pet' ? 'veterinarians' : 'prescribers'}.
        </Alert>
      )}
      {tasks.isPending ? <Card className="space-y-2 p-4"><Skeleton className="h-12" /><Skeleton className="h-12" /><Skeleton className="h-12" /></Card> : !shown.length ? (
        <Card><Empty title={status === 'open' ? 'Nothing waiting' : 'Nothing closed yet'}>
          {filtered ? `Nothing matches. Search by the request's number (R-1042), the ${terms.patient}'s or owner's name, a phone number, the kind of request or a note.` : status === 'open' ? `New refill and callback requests, and new ${terms.patients} to check, appear here as calls come in.` : 'Requests you mark done appear here, with what came of them.'}
        </Empty></Card>
      ) : (
        <>
          <RequestList tasks={listed} status={status} patientWord={terms.patient} tz={tz} today={localDateOf(new Date(), tz)} meId={me?.user.id} openId={openId} onOpen={openTask} />
          {/* more match than one page: the next one, after the last row shown, never the same row twice (REV-2) */}
          {nextCursor && (
            <div className="mt-3 flex flex-col items-center gap-1" data-testid="requests-more">
              <Button variant="outline" onClick={() => void showMore()} loading={extra.loading}>Show more requests</Button>
              {extra.failed && <p className="text-sm text-danger" role="alert">The next requests did not load. Check your connection and press Show more again.</p>}
            </div>
          )}
        </>
      )}
      </div>
      {/* one request at a time, on the right: its details, notes and actions, and what else came from the same call */}
      {(() => {
        const t = open;
        const siblings = t?.callId ? shown.filter((x) => x.callId === t.callId && x.id !== t.id) : [];
        return (
          <Panel open={!!t} onOpenChange={(o) => { if (!o) closeTask(); }} side="right" className="max-w-xl"
            title={t ? `${requestNumber(t.number)} · ${requestKind(t, terms.patient)}` : 'Request'} description={t ? nameOf(t, terms.patient) : undefined}>
            {t && (
              <div className="space-y-4">
                <RequestCard bare fields={requestFields} task={t} patientWord={terms.patient} clinicId={clinicId} tz={tz} today={localDateOf(new Date(), tz)} meId={me?.user.id} busy={act.isPending} teammates={teammates}
                  canWork={can('tasks:work')} canReassign={can('tasks:reassign')} canOpenPatient={can('patients:read')} canApprove={!!clinic?.approvesRefills}
                  onAct={(action, body) => act.mutate({ task: t, action, body })} />
                {siblings.length > 0 && (
                  <section aria-labelledby="same-call" className="space-y-2">
                    <h3 id="same-call" className="text-xs font-semibold uppercase tracking-wide text-text-muted">From the same call</h3>
                    <ul className="space-y-2">
                      {siblings.map((x) => {
                        const Icon = ICONS[x.type] ?? Phone;
                        return (
                          <li key={x.id}>
                            <button type="button" className="focus-ring flex w-full items-center gap-3 rounded-md border border-dashed border-border-strong px-3 py-2 text-left text-sm hover:bg-surface-sunken" onClick={() => openTask(x.id)}>
                              <Icon className="size-4 shrink-0 text-primary" aria-hidden />
                              <span className="min-w-0 flex-1"><span className="font-medium">{requestKind(x, terms.patient)}</span> <span className="text-text-muted">{needOf(x, terms.patient).main}</span></span>
                              <ChevronRight className="size-4 text-text-muted" aria-hidden />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                )}
              </div>
            )}
          </Panel>
        );
      })()}
    </>
  );
}

/**
 * Who a request is about, as the list and the panel name it. One the team wrote down with no
 * record linked is named as typed, or says so: "Caller not verified" is for a call's caller.
 */
const nameOf = (t: Task, patientWord: string) => t.patientName ?? t.details.pet_name ?? ([t.details.first_name, t.details.last_name].filter(Boolean).join(' ')
  || t.details.name || (t.callId ? 'Caller not verified' : `No ${patientWord} linked`));

/** Who wrote a request down, with their role here (REQ-1): "Added by Jordan Lee (Front desk)", "Added by the assistant". */
const madeBy = (t: Task) => `Added by ${requestCreator(t)}`;

/** What a request needs, in one line, and the detail that goes with it: the most important things, without opening it. */
function needOf(t: Task, patientWord: string): { main: string; sub: string } {
  const d = t.details;
  const callBack = d.callback_number ? `Call back on ${phone(d.callback_number)}` : null;
  // what it is about; the kind (the clinic's own one too) is the row's label, not its summary
  const main = d.medication ?? d.reason ?? (t.type === 'follow_up' ? d.suggested ?? t.followUp : null) ?? (t.type === 'review' ? 'Check the details the assistant took' : null) ?? requestKind(t, patientWord);
  const next = t.type === 'follow_up' ? d.suggested ?? t.followUp : null;
  const sub = [d.pharmacy, d.owner_name && d.owner_name !== nameOf(t, patientWord) ? `Owner ${d.owner_name}` : null, next ? `Suggested: ${next}` : null, callBack, d.possible_duplicate ? 'Worth a look: maybe already on file' : null]
    .filter((x): x is string => !!x && x !== main).join(' · ');
  return { main, sub };
}

/**
 * The queue as one list: urgent requests first, then the ones nobody has, then the claimed
 * ones, each a row with who, what they need, how long it has waited and who has it. A row
 * opens the request on the right, so the list never moves under the reader.
 */
function RequestList({ tasks, status, patientWord, tz, today, meId, openId, onOpen }: {
  tasks: Task[]; status: 'open' | 'done'; patientWord: string; tz: string; today: string; meId?: string; openId: string | null; onOpen: (id: string) => void;
}) {
  const groups: { title: string; tasks: Task[] }[] = status === 'done'
    ? [{ title: 'Done', tasks }]
    : [
      { title: 'Urgent', tasks: tasks.filter((t) => t.urgent) },
      { title: 'Waiting', tasks: tasks.filter((t) => !t.urgent && !t.assigneeUserId) },
      { title: 'Claimed', tasks: tasks.filter((t) => !t.urgent && t.assigneeUserId) },
    ].filter((g) => g.tasks.length);
  return (
    <Card className="overflow-hidden">
      {groups.map((g) => (
        <div key={g.title} role="group" aria-label={`${g.title}, ${g.tasks.length}`} className="border-t border-border first:border-t-0">
          {status === 'open' && <h3 className="border-b border-border bg-surface-sunken px-4 py-1.5 text-xs font-semibold uppercase tracking-wide text-text-muted">{g.title} · {g.tasks.length}</h3>}
          <ul className="divide-y divide-border">
            {g.tasks.map((t) => <li key={t.id}><RequestRow task={t} patientWord={patientWord} tz={tz} today={today} meId={meId} selected={t.id === openId} onOpen={() => onOpen(t.id)} /></li>)}
          </ul>
        </div>
      ))}
    </Card>
  );
}

function RequestRow({ task: t, patientWord, tz, today, meId, selected, onOpen }: { task: Task; patientWord: string; tz: string; today: string; meId?: string; selected: boolean; onOpen: () => void }) {
  const Icon = ICONS[t.type] ?? Phone;
  const open = t.status === 'open';
  const need = needOf(t, patientWord);
  const at = open ? t.createdAt : t.doneAt ?? t.createdAt;
  return (
    <button type="button" data-testid="task-row" onClick={onOpen} aria-current={selected || undefined}
      className={cn('focus-ring relative grid w-full grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 py-3 text-left text-sm hover:bg-surface-sunken/60',
        'md:grid-cols-[2.25rem_minmax(0,1.1fr)_minmax(0,1.6fr)_10rem_auto_1rem]', selected && 'bg-primary-soft hover:bg-primary-soft')}>
      {open && t.urgent && <span className="absolute inset-y-0 left-0 w-1 rounded-r bg-danger" aria-hidden />}
      <span className="flex size-9 items-center justify-center rounded-full bg-primary-soft text-primary md:order-1"><Icon className="size-4" aria-hidden /></span>
      <span className="min-w-0 md:order-2">
        <span className="block truncate font-medium">{nameOf(t, patientWord)}</span>
        <span className="block truncate text-xs text-text-muted"><span className="font-medium tabular-nums text-text" data-testid="request-number">{requestNumber(t.number)}</span> · <span data-testid="request-kind">{requestKind(t, patientWord)}</span></span>
      </span>
      <span className="flex flex-wrap justify-end gap-1.5 md:order-5" data-testid="row-status">
        {open && t.urgent && <Badge tone="danger"><AlertTriangle /> {t.origin === 'emergency' ? 'Emergency' : 'Urgent'}</Badge>}
        {open && t.dueOn && <Badge tone={t.dueOn <= today ? 'warn' : 'neutral'}>{t.dueOn < today ? 'Overdue' : 'Due'} {t.dueOn === today ? 'today' : dayTitle(t.dueOn, 'short')}</Badge>}
        {/* the request's text was not sent: said on its row too, whenever it failed (demo findings 3) */}
        {t.textProblem && <Badge tone="danger" title={requestTextLine(t.textProblem, t.details.callback_number)} data-testid="text-not-sent"><MessageSquareWarning /> Text not sent</Badge>}
        {!open ? <Badge tone="ok">{t.outcome ? TASK_OUTCOMES[t.outcome] : 'Done'}</Badge>
          : t.assigneeUserId ? <Badge tone="accent"><Hand /> {t.assigneeUserId === meId ? 'You have it' : `${t.assigneeName === null ? 'Someone' : personName(t.assigneeName)} has it`}</Badge> : <Badge tone="warn">Unclaimed</Badge>}
      </span>
      <span className="col-span-2 col-start-2 min-w-0 md:order-3 md:col-span-1 md:col-start-auto">
        <span className="block truncate">{need.main}</span>
        {need.sub && <span className="block truncate text-xs text-text-muted">{need.sub}</span>}
      </span>
      {/* when and who added it: a column from a tablet up, a line under what it needs on a phone. It wraps instead of
          being cut ("Added by Robin (practi…"), at every width; the whole line is on hover too */}
      <span className="col-span-2 col-start-2 flex min-w-0 flex-wrap gap-x-2 text-xs md:order-4 md:col-span-1 md:col-start-auto md:block">
        <time dateTime={at} title={clinicTime(at, tz, 'long')} className="font-medium text-text md:block">{open ? ago(Date.now() - Date.parse(at)) : clinicTime(at, tz)}</time>
        <span className="min-w-0 break-words text-text-muted md:block" title={madeBy(t)} data-testid="row-added-by">{madeBy(t)}</span>
      </span>
      <ChevronRight className="hidden size-4 text-text-muted md:order-6 md:block" aria-hidden />
    </button>
  );
}

function RequestCard({ task: t, fields, patientWord, clinicId, tz, today, meId, busy, teammates, canWork, canReassign, canOpenPatient, canApprove, onAct, bare }: {
  /** Inside the side panel: no card edge of its own. */
  bare?: boolean;
  task: Task; fields: CustomField[]; patientWord: string; clinicId: string; tz: string; today: string; meId?: string; busy: boolean; teammates: TaskAssignees['people'];
  canWork: boolean; canReassign: boolean; canOpenPatient: boolean; canApprove: boolean;
  onAct: (action: 'claim' | 'done' | 'release' | 'notes' | 'assign' | 'plan' | 'reopen', body?: ActBody) => void;
}) {
  const [note, setNote] = useState('');
  const [closing, setClosing] = useState(false);
  const [editingFields, setEditingFields] = useState(false);
  // one of the clinic's own kinds is done when it is done ("Done", no outcome); a call back or a message is still offered
  const ownKind = !!t.details.topic;
  // a refill is closed with what someone chose, never a preset (note 2026-11-16 RF1: "Mark done" closed one as "Called back")
  const [outcome, setOutcome] = useState(t.type === 'refill' ? '' : t.type === 'review' ? 'details_confirmed' : ownKind ? '' : 'called_back');
  const outcomes = Object.entries(TASK_OUTCOMES).filter(([k]) => (!k.startsWith('refill_') || t.type === 'refill') && (k !== 'details_confirmed' || t.type === 'review'));
  // the refill decisions first: sent, ready, not approved; then a call back or a message
  const ordered = t.type === 'refill' ? [...outcomes.filter(([k]) => DECISIONS.has(k)), ...outcomes.filter(([k]) => !DECISIONS.has(k))] : outcomes;
  const mustChoose = t.type === 'refill' && !outcome;
  const Icon = ICONS[t.type] ?? Phone;
  const mine = t.assigneeUserId === meId;
  const heldByOther = !!t.assigneeUserId && !mine;
  const open = t.status === 'open';

  return (
    <Card className={cn('flex flex-col', bare && 'border-0 shadow-none')} data-testid="task">
      <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary"><Icon className="size-4" /></span>
          <div className="min-w-0">
            {t.patientName && t.patientId && canOpenPatient
              ? <Link href={`/c/${clinicId}/patients/${t.patientId}`} className="block truncate font-medium hover:underline">{t.patientName}</Link>
              : <p className="truncate font-medium">{nameOf(t, patientWord)}</p>}
            <p className="text-xs text-text-muted">{requestKind(t, patientWord)}, {open ? <>came in <RelativeTime iso={t.createdAt} exact={clinicTime(t.createdAt, tz, 'long')} /></> : `closed ${clinicTime(t.doneAt ?? t.createdAt, tz)}${t.doneByName === null ? '' : ` by ${personName(t.doneByName)}`}`}</p>
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-1.5">
          {open && t.urgent && <Badge tone="danger"><AlertTriangle /> {t.origin === 'emergency' ? 'Emergency' : 'Urgent'}</Badge>}
          {open && t.dueOn && <Badge tone={t.dueOn <= today ? 'warn' : 'neutral'}>{t.dueOn < today ? 'Overdue, due ' : 'Due '}{t.dueOn === today ? 'today' : dayTitle(t.dueOn, 'short')}</Badge>}
          {!open ? <Badge tone="ok">Done</Badge>
            : t.assigneeUserId ? <Badge tone="accent"><Hand /> {mine ? 'You have it' : `${t.assigneeName === null ? 'Someone' : personName(t.assigneeName)} has it`}</Badge> : <Badge tone="warn">Unclaimed</Badge>}
        </div>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 px-5 py-4 text-sm">
        {Object.entries(t.details).filter(([k]) => k !== 'topic').map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-text-muted">{DETAIL_LABELS[k] ?? k}</dt>
            <dd>{shownDetail(k, v)}</dd>
          </div>
        ))}
        {/* the call's one next step belongs on its follow-up; on a callback or a pet to check it repeated what the card says */}
        {open && t.type === 'follow_up' && t.followUp && t.followUp !== t.details.suggested && <><dt className="text-text-muted">Suggested by the assistant</dt><dd>{t.followUp}</dd></>}
        {!open && t.outcome && <><dt className="text-text-muted">Outcome</dt><dd className="font-medium">{TASK_OUTCOMES[t.outcome]}</dd></>}
        {!open && isRefillDecision(t.outcome) && <><dt className="text-text-muted">Text</dt><dd><TextStatus clinicId={clinicId} filter={{ taskId: t.id }} timeZone={tz} empty={noTextYet(t)} /></dd></>}
        {fields.map((f) => (
          <div key={f.id} className="contents"><dt className="text-text-muted">{f.label}</dt><dd>{t.custom[f.id] ? shownValue(f, t.custom[f.id]) : <span className="text-text-muted">Not filled in</span>}</dd></div>
        ))}
        {/* the call it came from; an urgent request an emergency left says so (REQ-2), open or done */}
        {t.callId && (
          <>
            <dt className="text-text-muted">From</dt>
            <dd>
              <Link href={`/c/${clinicId}/calls/${t.callId}`} className={cn('inline-flex items-center gap-1.5 hover:underline', t.origin === 'emergency' ? 'font-medium text-danger' : 'text-primary')} data-testid="from-call">
                {t.origin === 'emergency' ? <><Siren className="size-4" aria-hidden /> From an emergency call</> : 'The call'}, {clinicTime(t.createdAt, tz)}
              </Link>
              <span data-testid="added-by" className="block text-xs text-text-muted">{madeBy(t)}</span>
            </dd>
          </>
        )}
        {!t.callId && (
          <>
            <dt className="text-text-muted">From</dt>
            <dd className="flex items-center gap-2">
              {t.createdBy && <Avatar name={t.createdBy.name ?? '?'} src={t.createdBy.avatarUrl} size="sm" />}
              <span data-testid="added-by">{madeBy(t)}, {clinicTime(t.createdAt, tz)}</span>
            </dd>
          </>
        )}
      </dl>
      {fields.length > 0 && canWork && (
        <div className="border-t border-border px-5 py-3">
          {editingFields
            ? <CustomFieldsForm compact clinicId={clinicId} fields={fields} values={t.custom} canWrite saveUrl={`/clinics/${clinicId}/tasks/${t.id}/fields`} queryKey={['tasks', clinicId]} />
            : <Button size="sm" variant="ghost" onClick={() => setEditingFields(true)}>{fields.some((f) => t.custom[f.id]) ? 'Edit details' : 'Add details'}</Button>}
        </div>
      )}
      {(t.notes.length > 0 || (open && canWork)) && (
        <div className="space-y-2 border-t border-border px-5 py-3">
          {t.notes.map((n) => (
            <div key={n.id} className="flex gap-2.5 rounded-md bg-surface-sunken px-3 py-2 text-sm">
              <Avatar name={n.author ?? '?'} src={n.authorAvatarUrl} size="sm" />
              <div className="min-w-0">
                <p className="whitespace-pre-wrap">{n.body}</p>
                <p className="mt-1 text-xs text-text-muted">{n.author === null ? 'A former team member' : personName(n.author)}, {clinicTime(n.at, tz)}</p>
              </div>
            </div>
          ))}
          {open && canWork && (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (note.trim()) { onAct('notes', { body: note.trim() }); setNote(''); } }}>
              <Label htmlFor={`note-${t.id}`} className="sr-only">Add a note for the team</Label>
              <Textarea id={`note-${t.id}`} className="min-h-9 flex-1" rows={1} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note for the team" />
              <Button type="submit" size="sm" variant="outline" disabled={busy || !note.trim()}>Add note</Button>
            </form>
          )}
        </div>
      )}
      {open && canWork && (
        <div className="mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3">
          {closing ? (
            <>
              <Label htmlFor={`outcome-${t.id}`} className="sr-only">Outcome</Label>
              <Select id={`outcome-${t.id}`} className="h-8 flex-1" value={outcome} onChange={(e) => setOutcome(e.target.value)} aria-label="Outcome">
                {ownKind && <option value="">Done</option>}
                {t.type === 'refill' && <option value="" disabled>Choose what happened</option>}
                {ordered.map(([k]) => <option key={k} value={k} disabled={DECISIONS.has(k) && !canApprove}>{outcomeChoice(k, t)}</option>)}
              </Select>
              {t.type === 'refill' && !canApprove && (
                <p className="w-full text-xs text-text-muted">A {patientWord === 'pet' ? 'veterinarian' : 'prescriber'} marked as approving refills decides this one (sent, ready or not approved); you can add a note or call the {patientWord === 'pet' ? 'owner' : 'patient'}.</p>
              )}
              <Button size="sm" variant="ghost" onClick={() => setClosing(false)}>Back</Button>
              {mustChoose && <p className="w-full text-xs text-text-muted" id={`outcome-hint-${t.id}`}>Choose what happened with the refill, then Mark done.</p>}
              <Button size="sm" disabled={busy || mustChoose} aria-describedby={mustChoose ? `outcome-hint-${t.id}` : undefined} onClick={() => { onAct('done', outcome ? { outcome } : {}); setClosing(false); }}>Mark done</Button>
            </>
          ) : (
            <>
              {canReassign && (
                <>
                  {/* who has it now, chosen; any other name gives it to them, Unassigned puts it back in the queue */}
                  <Label htmlFor={`assign-${t.id}`} className="sr-only">Assign to</Label>
                  {/* who has it, by face as well as by name, kept together on one line; the picker is as wide as the longest name it
                      offers ("Jordan Lee (you), has it" was cut, note 2026-11-16 U1), never past the row */}
                  <span className="mr-auto flex min-w-0 max-w-full basis-full items-center gap-2 sm:basis-auto">
                  {t.assigneeUserId && <Avatar name={t.assigneeName ?? '?'} src={teammates.find((m) => m.userId === t.assigneeUserId)?.avatarUrl} size="sm" />}
                  <Select id={`assign-${t.id}`} className="h-8 w-auto min-w-0 flex-1 sm:min-w-44 sm:flex-none" title="Assign to" value={t.assigneeUserId ?? ''} disabled={busy}
                    onChange={(e) => { const to = e.target.value; if (to === (t.assigneeUserId ?? '')) return; if (to) onAct('assign', { userId: to }); else onAct('release'); }}>
                    <option value="">Unassigned</option>
                    {teammates.map((m) => <option key={m.userId} value={m.userId}>{personName(m.name)}{m.you ? ' (you)' : ''}{m.userId === t.assigneeUserId ? ', has it' : ''}</option>)}
                    {/* someone no longer on the list (removed, or now a viewer) still shows as who has it */}
                    {t.assigneeUserId && !teammates.some((m) => m.userId === t.assigneeUserId) && <option value={t.assigneeUserId}>{t.assigneeName === null ? 'Someone' : personName(t.assigneeName)}, has it</option>}
                  </Select>
                  </span>
                </>
              )}
              {/* an action, named for what it does; the badge above says what it is now */}
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('plan', { urgent: !t.urgent })}>{t.urgent ? 'Mark not urgent' : 'Mark urgent'}</Button>
              <Label htmlFor={`due-${t.id}`} className="sr-only">Due</Label>
              <Input id={`due-${t.id}`} type="date" className="h-8 w-38" title="Due" value={t.dueOn ?? ''} disabled={busy} onChange={(e) => onAct('plan', { dueOn: e.target.value || null })} />
              {!t.assigneeUserId && <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct('claim')}>Claim</Button>}
              {t.assigneeUserId && (mine || canReassign) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('release')}>Release</Button>}
              {!heldByOther && <Button size="sm" disabled={busy} onClick={() => setClosing(true)}>Mark done</Button>}
            </>
          )}
        </div>
      )}
      {/* a closed request can be opened again by anyone who works requests (REQ-3): it goes back in the queue */}
      {!open && canWork && (
        <div className="mt-auto flex items-center justify-end gap-2 border-t border-border px-5 py-3">
          <p className="mr-auto text-xs text-text-muted">Closed too soon? Reopen it: it goes back in the queue, unclaimed.</p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onAct('reopen')}><RotateCcw /> Reopen</Button>
        </div>
      )}
      <RequestHistory clinicId={clinicId} task={t} tz={tz} />
    </Card>
  );
}

/**
 * What was done to the request and by whom, oldest first (REQ-3): asked for when the panel opens, and again whenever the
 * request changes (the change stream makes every ['tasks', clinic] query stale). Codes and names only, never a note.
 */
function RequestHistory({ clinicId, task: t, tz }: { clinicId: string; task: Task; tz: string }) {
  const history = useQuery({
    queryKey: ['tasks', clinicId, 'history', t.id, t.status, t.assigneeUserId, t.notes.length, t.urgent, t.dueOn],
    queryFn: () => api<TaskHistory>(`/clinics/${clinicId}/tasks/${t.id}/history`),
  });
  const texts = useQuery({ queryKey: ['texts', clinicId, 'taskId', t.id], queryFn: () => api<TextList>(`/clinics/${clinicId}/texts?taskId=${t.id}`) });
  // each text about the request is a line of its own (note 2026-11-16 RF3): "Text sent to (516) 555-0101", "Text not sent: ..."
  const lines = [
    ...(history.data?.events ?? []).map((e) => ({ at: e.at, what: e.action === 'task.created.topic' ? `Took a request: ${requestKind(t)}` : TASK_HISTORY[e.action] ?? 'Changed', who: whoDid(e.by), warn: false })),
    ...(texts.data?.texts ?? []).map((x) => ({ at: x.sentAt ?? x.createdAt, what: requestTextLine(x, t.details.callback_number), who: 'Attendra', warn: !['queued', 'sent', 'delivered'].includes(x.status) })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return (
    <details className="group border-t border-border text-sm" data-testid="request-history">
      <summary className="focus-ring flex cursor-pointer list-none items-center gap-2 px-5 py-2.5 font-medium text-text-muted hover:text-text [&::-webkit-details-marker]:hidden">
        <History className="size-4" aria-hidden /> History
        <ChevronDown className="ml-auto size-4 transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <div className="px-5 pb-4">
        {history.isPending ? <Skeleton className="h-16" />
          : history.isError ? <p className="text-text-muted">The history did not load. Close and open the request to try again.</p>
          : (
            <ol className="space-y-1.5">
              {lines.map((l, i) => (
                <li key={i} className="flex flex-wrap gap-x-2">
                  <span className={cn('font-medium', l.warn && 'text-danger')}>{l.what}</span>
                  <span className="text-text-muted">{l.who}, {clinicTime(l.at, tz)}</span>
                </li>
              ))}
            </ol>
          )}
      </div>
    </details>
  );
}

/** Who did something to a request, as its history says it: the assistant, "Jordan Lee (Front desk)", a connected app or Attendra. */
const whoDid = (by: TaskHistory['events'][number]['by']) => (by.kind === 'assistant' ? 'the assistant' : by.kind === 'app' ? 'a connected app' : by.kind === 'system' ? 'Attendra'
  : personWithRole(by.name, by.role));

/** A request written down by hand: a voicemail someone listened to, a walk-in's question, a call taken at the desk. */
function NewRequest({ clinicId, open, onOpenChange, topics, fields, patientWord }: { clinicId: string; open: boolean; onOpenChange: (o: boolean) => void; topics: string[]; fields: CustomField[]; patientWord: string }) {
  const queries = useQueryClient();
  const toast = useToast();
  const blank = { kind: 'callback', name: '', reason: '', callbackNumber: '', urgent: false, dueOn: '', medication: '', pharmacy: '' };
  // the record the request is about, picked from the records, or none yet (a caller nobody has on file)
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const [picking, setPicking] = useState(false);
  // the number put in "Call back on" from the record picked, so picking another record replaces it, never one typed
  const [prefilled, setPrefilled] = useState('');
  const [draft, setDraft] = useState(blank);
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const refill = draft.kind === 'refill';
  // what still stops "Add request", said next to it (note 2026-11-16 RF4: a refill with its medicine stayed disabled)
  const missing = requestMissing(draft);
  const save = useMutation({
    mutationFn: async () => {
      const topic = draft.kind.startsWith('topic:') ? draft.kind.slice(6) : null;
      const type = topic ? 'callback' : draft.kind;
      const r = await api<{ id: string }>(`/clinics/${clinicId}/tasks`, { method: 'POST', body: JSON.stringify({
        type, topic, name: draft.name.trim() || null, patientId: picked?.id ?? null, reason: draft.reason, callbackNumber: draft.callbackNumber.trim() || null, urgent: draft.urgent, dueOn: draft.dueOn || null,
        ...(refill ? { medication: draft.medication.trim() || null, pharmacy: draft.pharmacy.trim() || null } : {}),
      }) });
      // the clinic's own fields go with it; a problem with them leaves the request in the queue and says so
      if (fields.length && Object.values(custom).some((v) => v.trim())) {
        const values = Object.fromEntries(fields.map((f) => [f.id, custom[f.id] ?? '']));
        const failed = await api<void>(`/clinics/${clinicId}/tasks/${r.id}/fields`, { method: 'PUT', body: JSON.stringify({ values }) }).then(() => false, () => true);
        if (failed) return { ...r, fieldsFailed: true };
      }
      return { ...r, fieldsFailed: false };
    },
    onSuccess: (r) => {
      toast(r.fieldsFailed
        ? { tone: 'error', message: 'The request is added, but not its details. Open it and use Edit details.' }
        : { tone: 'success', message: 'Request added. It is in the queue for the team.' });
      setDraft(blank); setCustom({}); setPicked(null); setPicking(false); setPrefilled(''); setError(null); onOpenChange(false);
      void queries.invalidateQueries({ queryKey: ['tasks', clinicId] });
    },
    onError: (e) => setError(e instanceof ApiFailure && e.body.issues?.length ? e.body.issues[0]!.message : 'That did not save. Try again.'),
  });
  return (
    <Panel open={open} onOpenChange={onOpenChange} side="right" className="max-w-xl" title="New request" description="Write down something for the team: a voicemail, a walk-in's question, a call you took. It joins the same queue as the assistant's."
      footer={(
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          {missing && <span className="mr-auto text-xs text-text-muted" id="new-request-missing">{missing}</span>}
          <Button loading={save.isPending} disabled={!!missing} aria-describedby={missing ? 'new-request-missing' : undefined} onClick={() => save.mutate()}>Add request</Button>
        </>
      )}>
      <div className="space-y-6">
        <fieldset className="space-y-2">
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">1 · What kind</legend>
          <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="Kind of request">
            {/* the same kinds as the filter; a new pet or patient to check is the assistant's own, with the record it is about */}
            {TASK_KIND_ORDER.map((k) => {
              const Icon = ICONS[k] ?? Phone;
              const off = k === 'review';
              return (
                <button key={k} type="button" disabled={off} aria-pressed={draft.kind === k} onClick={() => setDraft({ ...draft, kind: k })}
                  className={cn('focus-ring flex items-start gap-3 rounded-lg border border-border-strong bg-surface p-3 text-left text-sm hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-55',
                    draft.kind === k && 'border-primary bg-primary-soft ring-1 ring-primary hover:bg-primary-soft')}>
                  <Icon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                  <span><span className="block font-medium">{taskType(k, patientWord)}</span>
                    <span className="block text-xs text-text-muted">{off ? 'Added by the assistant, with the record it is about' : taskExplained(k, patientWord === 'pet')}</span></span>
                </button>
              );
            })}
            {topics.map((t) => (
              <button key={t} type="button" aria-pressed={draft.kind === `topic:${t}`} onClick={() => setDraft({ ...draft, kind: `topic:${t}` })}
                className={cn('focus-ring flex items-start gap-3 rounded-lg border border-border-strong bg-surface p-3 text-left text-sm hover:bg-surface-sunken',
                  draft.kind === `topic:${t}` && 'border-primary bg-primary-soft ring-1 ring-primary hover:bg-primary-soft')}>
                <Flag className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                <span><span className="block font-medium">{t}</span><span className="block text-xs text-text-muted">One of your own kinds</span></span>
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">2 · Who it is about</legend>
          {/* a record from the files, so the request belongs to that household; or nobody yet, named as typed */}
          {picked ? (
            <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2 text-sm" data-testid="picked-record">
              <span className="min-w-0 flex-1 truncate font-medium">{picked.name}</span>
              <Button size="sm" variant="ghost" onClick={() => { setPicked(null); setPicking(false); }}>Change</Button>
            </div>
          ) : picking ? (
            <div className="space-y-2 rounded-lg border border-border p-3">
              {/* the number on file goes in "Call back on" (note 2026-11-16 R1), editable, unless someone typed another */}
              <PatientPicker clinicId={clinicId} canAdd={false} onPick={(p) => {
                setPicked({ id: p.id, name: p.name }); setPicking(false);
                const onFile = p.phone ? phone(p.phone) : '';
                setDraft((d) => ({ ...d, name: '', callbackNumber: !d.callbackNumber.trim() || d.callbackNumber === prefilled ? onFile : d.callbackNumber }));
                setPrefilled(onFile);
              }} />
              <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>No {patientWord} yet</Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setPicking(true)}><Search /> Find the {patientWord} or owner</Button>
              <span className="text-xs text-text-muted">By name or phone. Or write who it is about below.</span>
            </div>
          )}
          {!picked && (
            <Field label="Name" hint={`Who it is about, when they are not on file yet. Optional.`}>
              {(p) => <Input {...p} autoComplete="off" maxLength={80} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />}
            </Field>
          )}
          <Field label="Call back on" hint="The number to reach them on, if there is one.">
            {(p) => <PhoneInput {...p} autoComplete="off" value={draft.callbackNumber} onValue={(callbackNumber) => setDraft({ ...draft, callbackNumber })} placeholder="(555) 555-0123" />}
          </Field>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">3 · Details</legend>
          {refill && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Medicine" hint="Optional.">{(p) => <Input {...p} maxLength={120} value={draft.medication} onChange={(e) => setDraft({ ...draft, medication: e.target.value })} />}</Field>
              <Field label="Pharmacy" hint="Or pick up at the clinic. Optional.">{(p) => <Input {...p} maxLength={120} value={draft.pharmacy} onChange={(e) => setDraft({ ...draft, pharmacy: e.target.value })} />}</Field>
            </div>
          )}
          {refill && <Alert tone="info">Only a {patientWord === 'pet' ? 'veterinarian' : 'prescriber'} marked as approving refills on the Team page decides it: sent, ready or not approved.</Alert>}
          <Field label="What it is about" hint="In a sentence, for whoever picks it up.">
            {(p) => <Textarea {...p} rows={3} maxLength={300} value={draft.reason} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} placeholder={requestExample(draft.kind, patientWord === 'pet')} />}
          </Field>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">4 · When</legend>
          <div className="grid items-end gap-4 sm:grid-cols-2">
            <label className="flex items-start gap-3 rounded-lg border border-border p-3 text-sm">
              <input type="checkbox" className="mt-0.5" checked={draft.urgent} onChange={(e) => setDraft({ ...draft, urgent: e.target.checked })} />
              <span><span className="block font-medium">Urgent</span><span className="block text-xs text-text-muted">It goes to the top for everyone</span></span>
            </label>
            <Field label="Due" hint="Optional.">{(p) => <Input {...p} type="date" value={draft.dueOn} onChange={(e) => setDraft({ ...draft, dueOn: e.target.value })} />}</Field>
          </div>
        </fieldset>
        {fields.length > 0 && (
          <fieldset className="space-y-2">
            <legend className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">5 · Your own fields</legend>
            <CustomFieldInputs idPrefix="new-req-cf" compact fields={fields} values={custom} onChange={(id, v) => setCustom((c) => ({ ...c, [id]: v }))} />
          </fieldset>
        )}
        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </Panel>
  );
}

/**
 * Requests as a viewer sees them: the number, the kind, when it came in, who has it and
 * whether it is urgent or due, read-only, with no names, numbers or details (the API sends
 * none). Says so, so an empty column never looks like missing data.
 */
function ViewerRequests({ clinicId, tz, patientWord }: { clinicId: string; tz: string; patientWord: string }) {
  const [status, setStatus] = useState<'open' | 'done'>('open');
  const list = useQuery({ queryKey: ['tasks', clinicId, 'viewer', status], queryFn: () => api<TaskList>(`/clinics/${clinicId}/tasks?status=${status}`), refetchInterval: SAFETY_POLL_MS, placeholderData: keepPreviousData });
  const rows = list.data?.tasks ?? [];
  return (
    <>
      <PageHeader title="Requests" description={<>What callers asked the team for, the newest first, read-only. Your role sees each request without names, phone numbers or details. Times are {zoneLabel(tz)}.</>} />
      <Card className="mb-4"><CardContent className="py-4">
        <Segmented label="Status" value={status} onValueChange={setStatus} options={[{ value: 'open', label: 'Open' }, { value: 'done', label: 'Done' }]} />
      </CardContent></Card>
      {list.isError && <Alert tone="danger" className="mb-4">Requests did not load. They try again every {SAFETY_POLL_WORDS}; refresh if it keeps failing.</Alert>}
      {list.isPending ? <Card className="space-y-2 p-4"><Skeleton className="h-10" /><Skeleton className="h-10" /></Card> : !rows.length ? (
        <Card><Empty title={status === 'open' ? 'Nothing waiting' : 'Nothing closed yet'}>{status === 'open' ? 'Requests appear here as calls come in.' : 'Requests the team marks done appear here.'}</Empty></Card>
      ) : (
        <Card>
          <ul className="divide-y divide-border" data-testid="viewer-requests">
            {rows.map((t) => {
              const Icon = ICONS[t.type] ?? Phone;
              return (
                <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-sm">
                  <Icon className="size-4 shrink-0 text-primary" aria-hidden />
                  <span className="font-medium">{requestNumber(t.number)}</span>
                  <span data-testid="request-kind">{requestKind(t, patientWord)}</span>
                  {t.urgent && <Badge tone="danger">{t.origin === 'emergency' ? 'Emergency' : 'Urgent'}</Badge>}
                  <span className="text-text-muted">came in {clinicTime(t.createdAt, tz)}</span>
                  <span className="ml-auto text-text-muted">{t.status === 'done' ? `Done${t.doneByName ? ` by ${personName(t.doneByName)}` : ''}` : t.assigneeName ? `With ${personName(t.assigneeName)}` : 'Nobody has it yet'}{t.dueOn ? ` · due ${dayTitle(t.dueOn)}` : ''}</span>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </>
  );
}
