// SPDX-License-Identifier: AGPL-3.0-only
'use client';
import { asE164, localDateOf, NUMBER_NAMES, providerName, RETENTION_CHOICES, callingCode, defaultTalkStyle, hasPreview, listedVapiVoice, PREVIEW_VOICES, type TalkStyle, VAPI_VOICE_MODEL, VAPI_VOICES, vapiVoiceOf, type ClinicConfig, type Terms, clinicWarnings, countryCopy, emergencyNumberFor, voiceLabel, DEFAULT_RECORDING_NOTICE, noticeIsSentence, openingWords, noProviderWarnings, SETTINGS_LIMITS, greetingFollowingNames, type Language, websiteWithScheme } from '@attendra/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SHOW_MENU_LINKS } from '@/lib/flags';
import { PhoneInput } from '@/components/ui/phone-input';
import { VisitMoreOptions } from '@/components/settings/visit-options';
import { AssistantSection, LocalNames, StaleGreeting } from '@/components/settings/assistant';
import { BookingRulesSection } from '@/components/settings/booking-rules';
import { EmptyNote, Field, Item, SaveIssues, Section, TeamOnly } from '@/components/settings/section';
import { SettingsHeader } from '@/components/settings/settings-nav';
import { SpecialDaysEditor } from '@/components/settings/special-days';
import { moved, Sortable } from '@/components/ui/sortable';
import { TimeZonePicker } from '@/components/settings/time-zone-picker';
import { VoicePreview } from '@/components/settings/voice-preview';
import { ConflictsAlert } from '@/components/schedule/conflicts-alert';
import { StrandedDialog, strandedOf } from '@/components/schedule/stranded-dialog';
import type { StrandedVisits } from '@attendra/api/contracts';
import { Switch } from '@/components/ui/controls';
import { Button } from '@/components/ui/button';
import { type Conflict, SettingsConflict } from '@/components/settings/settings-conflict';
import { Alert, Skeleton } from '@/components/ui/feedback';
import { FormIssues, Input, Select, Textarea } from '@/components/ui/input';
import { useToast } from '@/components/ui/toast';
import { api, ApiFailure, apiTagged, useClinic } from '@/lib/api';
import { clinicTime, DAYS, dayTitle, phone, visitTypeName } from '@/lib/format';
import { useActiveSection } from '@/lib/scroll-spy';
import { cn } from '@/lib/utils';
import { useTerms } from '@/lib/terms';

type Day = '0' | '1' | '2' | '3' | '4' | '5' | '6';
type ListKey = 'routing' | 'faqs' | 'offers' | 'requestTopics' | 'customFields' | 'vipCallers' | 'menuLinks' | 'visitTypes';
type T = Terms & { title: (t: keyof Terms) => string };

/** The parts of this page, in order, for its own menu. */
const PARTS: { id: string; label: (t: T) => string }[] = [
  { id: 'greeting-voice', label: () => 'Greeting and voice' },
  { id: 'assistant', label: () => 'Assistant and languages' },
  { id: 'hours', label: () => 'Opening hours' },
  { id: 'holidays', label: () => 'Holidays and special days' },
  { id: 'visits', label: () => 'Visit types' },
  { id: 'booking', label: () => 'Booking rules' },
  { id: 'transfers', label: () => 'Transfers' },
  { id: 'vip', label: () => 'VIP callers' },
  { id: 'answers', label: () => 'Common questions' },
  { id: 'offers', label: () => 'Offers' },
  { id: 'links', label: () => 'Menu links' },
  { id: 'records', label: () => 'Call records' },
  { id: 'numbers', label: () => 'Phone numbers' },
];

/** Where a save problem is, in the page's words rather than the setting's path. */
function issueLabel(path: string) {
  const top = path.split('.')[0] ?? '';
  const names: Record<string, string> = {
    greeting: 'Greeting', name: 'Clinic name', routing: 'Transfers', visitTypes: 'Visit types', faqs: 'Common questions', offers: 'Offers',
    requestTopics: 'Kinds of request (Settings > Fields and lists)', customFields: 'Fields (Settings > Fields and lists)', vipCallers: 'VIP callers', menuLinks: 'Menu links', emergencies: 'Emergencies (Settings > Emergencies)',
    hours: 'Opening hours', holidays: 'Holidays', specialDays: 'Special days', assistantName: 'Assistant name', emergencyNumber: 'Emergency number', languages: 'Languages', retentionDays: 'Call records',
    address: 'Address', website: 'Website', industry: 'Kind of practice', timezone: 'Time zone', voice: 'Voice', primaryLanguage: 'Languages', afterHours: 'After hours',
    booking: 'Booking rules', talk: 'How the assistant talks', greetings: 'Greetings', texting: 'Texting', emergencyTransferEnabled: 'Transfer emergencies to on-call', recording: 'Call records', phoneNumbers: 'Phone numbers', providers: 'Doctors and veterinarians',
    emergencyReview: 'Emergency list review',
  };
  return names[top] ?? (top || 'Settings');
}
/** The settings card a save problem belongs in, by the setting's top key. */
const SECTION_OF: Record<string, string> = {
  greeting: 'greeting-voice', greetings: 'greeting-voice', name: 'greeting-voice', address: 'greeting-voice', website: 'greeting-voice', voice: 'greeting-voice', talk: 'greeting-voice',
  recording: 'records', retentionDays: 'records', routing: 'transfers', visitTypes: 'visits', faqs: 'answers', offers: 'offers',
  vipCallers: 'vip', menuLinks: 'links', emergencyTransferEnabled: 'greeting-voice', hours: 'hours',
  holidays: 'holidays', specialDays: 'holidays', assistantName: 'assistant', emergencyNumber: 'assistant', country: 'assistant', languages: 'assistant', primaryLanguage: 'assistant',
  booking: 'booking', texting: 'your-texts', phoneNumbers: 'numbers',
};

/** The clinic's talk settings with defaults, so one change keeps the other two. */
const talkOf = (c: ClinicConfig): TalkStyle => ({ pace: c.talk?.pace ?? 'normal', style: c.talk?.style ?? defaultTalkStyle(c.industry), acknowledgements: c.talk?.acknowledgements ?? true });

/** A row nobody has typed in yet: the button that made it points to it again instead of adding another, and Save leaves it out. */
const BLANK = {
  named: (x: { name: string }) => !x.name.trim(),
  /** Empty, or only the country code the new row started with. A SIP address (sip:frontdesk@pbx…) is never blank. */
  number: (n: string, c: { phoneNumbers: string[] }) => {
    if (/^sips?:\S/i.test(n.trim())) return false;
    const d = n.replace(/\D/g, '');
    return !d || d === (callingCode(c.phoneNumbers[0] ?? '') ?? '');
  },
};

/** Which rows of each list Save keeps: the rows nobody has typed in are left out. */
const KEPT = (c: ClinicConfig) => ({
  visitTypes: (v: ClinicConfig['visitTypes'][number]) => !BLANK.named(v),
  routing: (r: ClinicConfig['routing'][number]) => !BLANK.number(r.uri, c),
  vipCallers: (v: NonNullable<ClinicConfig['vipCallers']>[number]) => !!v.name.trim() || !BLANK.number(v.phone, c),
  faqs: (f: ClinicConfig['faqs'][number]) => !!(f.question.trim() || f.answer.trim()),
  offers: (o: NonNullable<ClinicConfig['offers']>[number]) => !!(o.title.trim() || o.details.trim()),
  requestTopics: (t: NonNullable<ClinicConfig['requestTopics']>[number]) => !BLANK.named(t),
  customFields: (f: NonNullable<ClinicConfig['customFields']>[number]) => !!f.label.trim(),
  menuLinks: (l: NonNullable<ClinicConfig['menuLinks']>[number]) => !!l.label.trim() || !/^(https?:\/\/)?$/.test(l.url.trim()),
  phoneNumbers: (n: string) => !!n.trim(),
});

/** The settings without rows left empty, so a forgotten new row never blocks a save. */
function withoutBlankRows(c: ClinicConfig): ClinicConfig {
  const k = KEPT(c);
  return {
    ...c,
    visitTypes: c.visitTypes.filter(k.visitTypes),
    routing: c.routing.filter(k.routing),
    vipCallers: c.vipCallers?.filter(k.vipCallers),
    faqs: c.faqs.filter(k.faqs),
    offers: c.offers?.filter(k.offers),
    requestTopics: c.requestTopics?.filter(k.requestTopics),
    customFields: c.customFields?.filter(k.customFields),
    menuLinks: c.menuLinks?.filter(k.menuLinks),
    phoneNumbers: c.phoneNumbers.filter(k.phoneNumbers),
    website: c.website === undefined ? undefined : websiteWithScheme(c.website),
  };
}

/**
 * A refused setting's path as the form has it (D2): the server counts the rows Save sent, the form counts every row,
 * blank ones too, so `faqs.1.question` is the second row typed in, wherever it is in the list.
 */
function draftPath(path: string, c: ClinicConfig): string {
  const [top = '', index, ...rest] = path.split('.');
  const keep = (KEPT(c) as Record<string, (x: never) => boolean>)[top];
  const list = (c as unknown as Record<string, unknown[] | undefined>)[top];
  if (!keep || !list || index === undefined || !/^\d+$/.test(index)) return path;
  const kept = list.map((x, i) => [x, i] as const).filter(([x]) => keep(x as never)).map(([, i]) => i);
  return [top, String(kept[Number(index)] ?? index), ...rest].join('.');
}

/** The server's words as a sentence under a field. */
const sentence = (m: string) => `${m.charAt(0).toUpperCase()}${m.slice(1)}${/[.!?]$/.test(m) ? '' : '.'}`;
const under = (issue: string, path: string) => issue === path || issue.startsWith(`${path}.`);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'new';
const newId = (prefix: string, name: string) => `${prefix}_${slug(name)}_${Math.random().toString(36).slice(2, 6)}`;

export default function Settings() {
  const { clinicId } = useParams<{ clinicId: string }>();
  const terms = useTerms(clinicId);
  const { can, clinic } = useClinic(clinicId);
  // the assistant's own numbers, to tell them from the clinic's line in the list of numbers
  const meta = useQuery({ queryKey: ['settings-meta', clinicId], queryFn: () => api<{ assistantNumbers?: string[] }>(`/clinics/${clinicId}/settings/meta`) });
  const assistantNumbers = new Set(meta.data?.assistantNumbers ?? []);
  const queries = useQueryClient();
  const toast = useToast();
  // what the last save refused, shown in its own card too; cleared by the next save
  const [issues, setIssues] = useState<{ path: string; message: string }[]>([]);
  // the paths a field on the page shows (D2): those problems are said under the field, the rest in their card, once
  const claimed = useRef(new Map<string, number>());
  const claim = useCallback((path: string) => {
    claimed.current.set(path, (claimed.current.get(path) ?? 0) + 1);
    return () => { const n = (claimed.current.get(path) ?? 1) - 1; if (n > 0) claimed.current.set(path, n); else claimed.current.delete(path); };
  }, []);
  const formIssues = useMemo(() => ({ at: (path: string) => { const i = issues.find((x) => under(x.path, path)); return i && sentence(i.message); }, claim }), [issues, claim]);
  const onAField = (path: string) => [...claimed.current.keys()].some((k) => under(path, k));
  const unplaced = issues.filter((i) => !SECTION_OF[i.path.split('.')[0] ?? ''] && !onAField(i.path));
  const issuesFor = (sectionId: string) => issues.filter((i) => SECTION_OF[i.path.split('.')[0] ?? ''] === sectionId && !onAField(i.path)).map((i) => i.message);
  // after a refused save the cursor goes to the first field marked, opening "More options" if it is inside one
  useEffect(() => {
    if (!issues.length) return;
    const first = document.querySelector<HTMLElement>('[data-settings-form] [aria-invalid="true"], [data-testid="section-issues"]');
    const details = first?.closest('details');
    if (details && !details.open) details.open = true;
    first?.scrollIntoView({ block: 'center' });
    first?.focus({ preventScroll: true });
  }, [issues]);
  // its own copy with the version it was read at, read fresh each time the page opens and
  // never swapped under a draft: a save is refused if someone else saved since
  const loaded = useQuery({ queryKey: ['settings-versioned', clinicId], queryFn: () => apiTagged<ClinicConfig>(`/clinics/${clinicId}/settings`), gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false });
  const saved = { ...loaded, data: loaded.data?.body };
  const [draft, setDraft] = useState<ClinicConfig | null>(null);
  const [conflict, setConflict] = useState<Conflict<ClinicConfig> | null>(null);
  const [newHoliday, setNewHoliday] = useState('');
  useEffect(() => { if (saved.data && !draft) setDraft(saved.data); }, [saved.data, draft]);
  const pet = draft?.industry === 'vet';
  const parts = PARTS.filter((part) => part.id !== 'links' || SHOW_MENU_LINKS);
  // the section being read, highlighted in the menu as the page scrolls
  const reading = useActiveSection(draft ? parts.map((p) => p.id) : []);
  const keep = (config: ClinicConfig, etag: string | null) => {
    queries.setQueryData(['settings-versioned', clinicId], { body: config, etag });
    queries.setQueryData(['settings', clinicId], config);
  };
  // a new row goes to the top of its list, under the button that made it: bring it into view and put the cursor in its first field
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => {
    if (!added) return;
    const el = document.getElementById(added);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el?.querySelector<HTMLInputElement>('input, select, textarea')?.focus({ preventScroll: true });
    // a brief outline, so the eye finds the row the button pointed to
    el?.classList.add('ring-2', 'ring-primary');
    // not cleared when `added` resets below: the outline must still come off
    if (el) setTimeout(() => el.classList.remove('ring-2', 'ring-primary'), 1200);
    setAdded(null);
  }, [added, draft]);
  /** One empty row at a time: with an empty one already there, the button takes you to it instead of adding another. */
  const addOrFocus = <T,>(list: T[], blank: (x: T) => boolean, idOf: (x: T, i: number) => string, add: () => void) => {
    const i = list.findIndex(blank);
    if (i >= 0) setAdded(idOf(list[i]!, i));
    else add();
  };

  // a save that would leave booked visits outside the hours: the "move or keep" list, and what was being saved
  const [stranded, setStranded] = useState<{ visits: StrandedVisits; config: ClinicConfig } | null>(null);
  const save = useMutation({
    // with keep, the visits the server listed stay where they are (audited there)
    mutationFn: ({ config, keep: keepStranded }: { config: ClinicConfig; keep?: boolean }) => apiTagged<ClinicConfig>(`/clinics/${clinicId}/settings${keepStranded ? '?keepStranded=true' : ''}`, {
      method: 'PUT', body: JSON.stringify(config), headers: loaded.data?.etag ? { 'if-match': loaded.data.etag } : {},
    }),
    onMutate: () => setConflict(null),
    onSuccess: ({ body: config, etag }) => {
      keep(config, etag);
      setStranded(null);
      void queries.invalidateQueries({ queryKey: ['schedule-conflicts', clinicId] });
      // the clinic's name and time zone also come with who you are, for every other page
      void queries.invalidateQueries({ queryKey: ['me'] });
      setDraft(config);
      setIssues([]);
      toast({ tone: 'success', message: 'Saved. The next call uses these settings.' });
    },
    onError: (e, { config }) => {
      const visits = strandedOf(e);
      if (visits) { setStranded({ visits, config }); return; }
      setStranded(null);
      if (!(e instanceof ApiFailure)) { setIssues([{ path: '', message: 'The settings did not reach the server. Check your connection and press Save changes again.' }]); return; }
      if (e.status === 409 && e.body.error === 'settings_changed') {
        const b = e.body as unknown as { current: ClinicConfig; version: number; updatedAt: string | null; updatedBy: { name: string } | null };
        setConflict({ theirs: b.current, version: b.version, updatedAt: b.updatedAt, updatedBy: b.updatedBy });
        return;
      }
      // each problem under its field, or in its card (D2): never a dialog to find and close
      const sent = e.body.issues ?? [{ path: '', message: e.message }];
      setIssues(sent.map((i) => ({ path: draftPath(i.path, config), message: i.message })));
    },
  });

  if (saved.isError) return <><SettingsHeader clinicId={clinicId} /><Alert tone="danger">The clinic settings did not load. Refresh the page; if it keeps failing, check that the API is running.</Alert></>;
  if (!draft) return <><SettingsHeader clinicId={clinicId} /><Skeleton className="h-96" /></>;
  const c = draft;
  const set = (patch: Partial<ClinicConfig>) => setDraft({ ...c, ...patch });
  // a new clinic or assistant name moves the greetings with it, shown before saving (note 52 B3): each greeting that
  // says the saved names follows them; one edited by hand since the save keeps its words (StaleGreeting points at it)
  const was = saved.data ? { clinicName: saved.data.name, assistantName: saved.data.assistantName } : null;
  const rename = (patch: Pick<Partial<ClinicConfig>, 'name' | 'assistantName'>) => {
    const base = saved.data;
    if (!base || !was) return set(patch);
    const before = { clinicName: c.name, assistantName: c.assistantName };
    const after = { clinicName: patch.name ?? c.name, assistantName: 'assistantName' in patch ? patch.assistantName : c.assistantName };
    // still the saved greeting moved to the names in the form: it follows them on
    const follows = (savedText: string | undefined, text: string | undefined) => savedText !== undefined && text === greetingFollowingNames(savedText, was, before);
    const greeting = follows(base.greeting, c.greeting) ? greetingFollowingNames(base.greeting, was, after) : c.greeting;
    const greetings = c.greetings && Object.fromEntries(Object.entries(c.greetings).map(([l, t]) => {
      const savedText = base.greetings?.[l as Language];
      return [l, follows(savedText, t) ? greetingFollowingNames(savedText!, was, after) : t];
    })) as ClinicConfig['greetings'];
    set({ ...patch, greeting, ...(greetings ? { greetings } : {}) });
  };
  const followedRename = !!was && !!saved.data && (c.name !== saved.data.name || (c.assistantName ?? '') !== (saved.data.assistantName ?? ''))
    && c.greeting !== saved.data.greeting && c.greeting === greetingFollowingNames(saved.data.greeting, was, { clinicName: c.name, assistantName: c.assistantName });
  const dirty = JSON.stringify(c) !== JSON.stringify(saved.data);
  const writable = can('settings:write');
  // the clinic's own date, for the days that must be today or later (holidays, special days, an offer's end)
  const todayHere = localDateOf(new Date(), c.timezone);

  const windows = (d: Day) => c.hours[d] ?? [];
  const setWindows = (d: Day, w: { open: string; close: string }[]) => set({ hours: { ...c.hours, [d]: w } });

  const upd = <K extends ListKey>(key: K, i: number, patch: Partial<NonNullable<ClinicConfig[K]>[number]>) =>
    set({ [key]: ((c[key] ?? []) as object[]).map((x, j) => (j === i ? { ...x, ...patch } : x)) } as Partial<ClinicConfig>);
  const remove = <K extends ListKey>(key: K, i: number) => set({ [key]: ((c[key] ?? []) as object[]).filter((_, j) => j !== i) } as Partial<ClinicConfig>);
  const visit = (i: number, patch: Partial<ClinicConfig['visitTypes'][number]>) => upd('visitTypes', i, patch);
  // shown as a plain phone number; stored as the tel: address a transfer dials (a sip: address is kept as typed)
  const shownUri = (uri: string) => (uri.startsWith('tel:') ? uri.slice(4) : uri);
  // as typed while typing; as E.164 once the field is left (and again on save), so a half-typed number is never rewritten
  // a SIP address as typed, and the start of one while it is being typed ("si"); anything else is a number, kept as tel:+…
  const storedUri = (v: string, done = false) => (/^sips?:/i.test(v.trim()) || (!done && !!v.trim() && 'sips:'.startsWith(v.trim().toLowerCase())) ? v.trim() : `tel:${done ? asE164(c, v) : v.replace(/[^\d+()\s.-]/g, '')}`);

  return (
    <FormIssues.Provider value={formIssues}>
    <SaveIssues.Provider value={issuesFor}>
      <SettingsHeader clinicId={clinicId} />
      {!writable && <Alert className="mb-6">You can read these settings. A practice manager or owner can change them.</Alert>}
      <StrandedDialog clinicId={clinicId} clinic={c} stranded={stranded?.visits ?? null} pending={save.isPending}
        onKeep={() => stranded && save.mutate({ config: stranded.config, keep: true })} onClose={() => setStranded(null)} />
      {conflict && saved.data && (
        <SettingsConflict base={saved.data} mine={c} conflict={conflict} label={issueLabel} timeLabel={(iso) => clinicTime(iso, c.timezone)}
          onResolved={(next) => { keep(conflict.theirs, `"v${conflict.version}"`); setDraft(next); setConflict(null); }} />
      )}
      <div className="lg:grid lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-8">
        <nav aria-label="On this page" className="hidden lg:block">
          <ul className="sticky top-6 space-y-0.5 text-sm">
            {parts.map((part) => (
              <li key={part.id}>
                <a href={`#${part.id}`} aria-current={reading === part.id ? 'location' : undefined}
                  className={cn('focus-ring block rounded-md border-l-2 px-2.5 py-1.5', reading === part.id
                    ? 'border-primary bg-primary-soft font-medium text-primary' : 'border-transparent text-text-muted hover:bg-surface-sunken hover:text-text')}>
                  {part.label(terms)}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      <fieldset disabled={!writable || save.isPending} className="min-w-0 space-y-6 pb-24 max-md:pb-44" data-settings-form>
        <Section id="greeting-voice" title="Greeting and voice" description="Callers must hear that they are talking to an AI assistant. The greeting cannot be saved without it.">
          <Field label="Clinic name" htmlFor="name" path="name"><Input id="name" required maxLength={100} autoComplete="off" value={c.name} onChange={(e) => rename({ name: e.target.value })} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Address" htmlFor="address" path="address" hint="Given to callers who ask where you are."><Input id="address" maxLength={200} autoComplete="off" value={c.address ?? ''} placeholder="e.g. 400 Main Street, Denver" onChange={(e) => set({ address: e.target.value || undefined })} /></Field>
            {/* kept as typed, with or without https:// (it was taken off while typing, then demanded: 2026-11-16); the scheme is added when the field is left and on save */}
            <Field label="Website" htmlFor="website" path="website" hint="Optional. With or without https://."><Input id="website" type="url" inputMode="url" maxLength={200} autoComplete="off" value={c.website ?? ''} placeholder="https://" onChange={(e) => set({ website: e.target.value || undefined })} onBlur={(e) => { const kept = websiteWithScheme(e.target.value); if (kept !== c.website) set({ website: kept }); }} /></Field>
          </div>
          <Field label="Greeting" htmlFor="greeting" path="greeting" hint={`${c.greeting.length}/400. Mention "AI assistant", "virtual receptionist" or similar.`}>
            <Textarea id="greeting" value={c.greeting} maxLength={SETTINGS_LIMITS.greeting} onChange={(e) => set({ greeting: e.target.value })} />
          </Field>
          {followedRename && <p className="text-sm text-text-muted" data-testid="greeting-followed" role="status">The greeting now says the new name. Read it, then save.</p>}
          <StaleGreeting text={c.greeting} language={c.primaryLanguage} clinic={c} onFix={(greeting) => set({ greeting })} />
          {clinicWarnings(c).filter((w) => w.path !== 'routing').map((w) => <Alert key={w.path} tone="warn">{w.message}</Alert>)}
          <div className="grid gap-4 sm:grid-cols-2">
            {c.voiceEngine === 'vapi' ? (
              // the location answers on Vapi (note 46): its voice is one of the ElevenLabs voices; the OpenAI voice is kept for
              // when it switches back to Attendra
              <div className="min-w-0 space-y-1.5">
                <label htmlFor="voice" className="block text-sm font-medium">Voice</label>
                <div className="flex items-start gap-2">
                  <Select id="voice" aria-describedby="voice-hint" value={vapiVoiceOf(c).voiceId}
                    onChange={(e) => set({ vapi: { ...c.vapi, voice: { provider: '11labs', voiceId: e.target.value, model: VAPI_VOICE_MODEL } } })}>
                    {/* one set by the operator that is not listed stays selected */}
                    {!listedVapiVoice(vapiVoiceOf(c).voiceId) && <option value={vapiVoiceOf(c).voiceId}>{vapiVoiceOf(c).voiceId} (set by Attendra)</option>}
                    {VAPI_VOICES.map((v) => <option key={v.voiceId} value={v.voiceId}>{v.name}, {v.kind === 'female' ? 'a woman\'s voice' : 'a man\'s voice'}, {v.sound}</option>)}
                  </Select>
                  <VoicePreview clinicId={clinicId} voice={`11labs:${vapiVoiceOf(c).voiceId}`} />
                </div>
                <p id="voice-hint" className="text-xs text-text-muted" data-testid="vapi-voice-hint">
                  This location answers on Vapi, our backup voice service, so its voice is an ElevenLabs voice. Listen plays ElevenLabs&apos; own sample of it. Your Attendra voice, {voiceLabel(c.voice)}, is kept for when it moves back.
                </p>
              </div>
            ) : (
            <div className="min-w-0 space-y-1.5">
              <label htmlFor="voice" className="block text-sm font-medium">Voice</label>
              <div className="flex items-start gap-2">
                <Select id="voice" aria-describedby="voice-hint" value={c.voice} onChange={(e) => set({ voice: e.target.value })}>
                  {/* a voice saved before this list keeps working, and stays selected */}
                  {/* only voices that can be heard here are offered; a clinic that already uses another keeps it */}
                  {!hasPreview(c.voice) && <option value={c.voice}>{voiceLabel(c.voice)} (no preview)</option>}
                  {PREVIEW_VOICES.map((v) => <option key={v} value={v}>{voiceLabel(v)}</option>)}
                </Select>
                <VoicePreview clinicId={clinicId} voice={c.voice} />
              </div>
              <p id="voice-hint" className="text-xs text-text-muted">How the assistant sounds on the phone. Listen plays your saved greeting in the voice chosen here: save a changed greeting first to hear it.</p>
            </div>
            )}
            <Field label="Time zone" htmlFor="tz" path="timezone" hint="Times on every page, the opening hours and read-backs use it.">
              <TimeZonePicker id="tz" value={c.timezone} onChange={(timezone) => set({ timezone })} disabled={!writable || save.isPending} />
            </Field>
          </div>
          <div className="space-y-4 border-t border-border pt-5" id="talk">
            <div>
              <h3 className="text-sm font-medium">How the assistant talks</h3>
              <p className="text-xs text-text-muted">It always sounds like a friendly front desk: short turns, everyday words. These set its pace and manner. They never change what it may do. Hear the difference in a test call.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Pace" htmlFor="talk-pace">
                <Select id="talk-pace" value={c.talk?.pace ?? 'normal'} onChange={(e) => set({ talk: { ...talkOf(c), pace: e.target.value as TalkStyle['pace'] } })}>
                  <option value="relaxed">Relaxed</option><option value="normal">Normal</option><option value="brisk">Brisk</option>
                </Select>
              </Field>
              <Field label="Style" htmlFor="talk-style">
                <Select id="talk-style" value={c.talk?.style ?? defaultTalkStyle(c.industry)} onChange={(e) => set({ talk: { ...talkOf(c), style: e.target.value as TalkStyle['style'] } })}>
                  <option value="warm">Warm and chatty</option><option value="efficient">Friendly and efficient</option><option value="professional">Calm and professional</option>
                </Select>
              </Field>
            </div>
            <Switch id="talk-acks" label="Small acknowledgements" checked={c.talk?.acknowledgements ?? true} disabled={!writable || save.isPending}
              hint={'"Sure", "Got it", "One moment while I check": no silence while it looks something up.'}
              onCheckedChange={(v) => set({ talk: { ...talkOf(c), acknowledgements: v } })} />
          </div>
          <div className="space-y-4 border-t border-border pt-5">
            {/* a person's emergency at a medical practice; an animal's emergency is Settings > Emergencies alone (batch 1e) */}
            {!pet && <Switch id="emergency-transfer" label="Transfer emergencies to on-call" checked={c.emergencyTransferEnabled} onCheckedChange={(v) => set({ emergencyTransferEnabled: v })}
              hint={`After the emergency script (${emergencyNumberFor(c)}), ring the on-call number from Transfers. The script itself always plays and cannot be turned off.`} disabled={!writable || save.isPending} />}
            <Switch id="recording" label="Record calls" checked={c.recording.enabled} onCheckedChange={(v) => set({ recording: { ...c.recording, enabled: v } })}
              hint={countryCopy(c).recordingHint} disabled={!writable || save.isPending} />
            {c.recording.enabled && (<>
              <Field label="Recording notice" htmlFor="notice" hint={c.recording.notice?.trim() && !noticeIsSentence(c.recording.notice)
                ? 'Write it as a full sentence, ending with a full stop: it is said right after the greeting\'s first words, before "How can I help you today?".'
                : 'Said right after the clinic\'s and the assistant\'s names, before the question, so every caller hears it.'}>
                <div className="flex flex-wrap gap-2">
                  <Input id="notice" aria-describedby="notice-hint" className="min-w-0 flex-1" maxLength={300} autoComplete="off" value={c.recording.notice ?? ''} placeholder={DEFAULT_RECORDING_NOTICE.en} onChange={(e) => set({ recording: { ...c.recording, notice: e.target.value } })} />
                  {(c.recording.notice ?? '') !== DEFAULT_RECORDING_NOTICE.en && (
                    <Button type="button" size="sm" variant="outline" onClick={() => set({ recording: { ...c.recording, notice: DEFAULT_RECORDING_NOTICE.en } })}>Use the default</Button>
                  )}
                </div>
              </Field>
              <p className="text-sm text-text-muted" data-testid="opening-preview">Callers hear: &ldquo;{openingWords(c.greeting, c.recording.notice || null)}&rdquo;</p>
            </>)}
          </div>
        </Section>

        <AssistantSection c={c} set={set} rename={rename} disabled={!writable || save.isPending} />

        <Section id="hours" title="Opening hours" description={c.afterHours === 'requests'
          ? 'Outside these hours the assistant still answers and takes requests and callbacks, but books nothing. It transfers only to numbers set for closed hours under Transfers.'
          : 'Outside these hours the assistant still answers, takes callbacks and books. It transfers only to numbers set for closed hours under Transfers.'}>
          <div className="divide-y divide-border rounded-lg border border-border">
            {(['1', '2', '3', '4', '5', '6', '0'] as Day[]).map((d) => (
              <div key={d} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5">
                <span className="w-24 text-base font-medium">{DAYS[Number(d)]}</span>
                {/* on a phone the times go under the day's name, and a window wraps to two lines rather than past the card */}
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2 max-md:basis-full">
                  {windows(d).length === 0 && <span className="text-base text-text-muted">Closed</span>}
                  {windows(d).map((w, i) => (
                    <span key={i} className="flex flex-wrap items-center gap-1.5">
                      <Input type="time" aria-label={`${DAYS[Number(d)]} opens`} className="w-32 max-md:w-36" value={w.open} onChange={(e) => setWindows(d, windows(d).map((x, j) => (j === i ? { ...x, open: e.target.value } : x)))} />
                      <span className="text-sm text-text-muted">to</span>
                      <Input type="time" aria-label={`${DAYS[Number(d)]} closes`} className="w-32 max-md:w-36" value={w.close} onChange={(e) => setWindows(d, windows(d).map((x, j) => (j === i ? { ...x, close: e.target.value } : x)))} />
                      <Button type="button" size="icon" variant="ghost" className="text-text-muted hover:text-danger" aria-label={`Remove these ${DAYS[Number(d)]} hours`} onClick={() => setWindows(d, windows(d).filter((_, j) => j !== i))}><Trash2 /></Button>
                    </span>
                  ))}
                </div>
                {/* the day in the name too: seven buttons that all read "More hours" say nothing to a screen reader */}
                <Button type="button" size="sm" variant="ghost" aria-label={`${windows(d).length ? 'More hours' : 'Open this day'}, ${DAYS[Number(d)]}`} onClick={() => setWindows(d, [...windows(d), windows(d).length ? { open: '13:00', close: '17:00' } : { open: '08:00', close: '17:00' }])}>
                  <Plus /> {windows(d).length ? 'More hours' : 'Open this day'}
                </Button>
              </div>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {/* with the hours, where it belongs: what a caller gets while the clinic is closed */}
            <Field label="While you are closed" htmlFor="after-hours" hint="Book: a caller at night books the next open times, like at the desk. Take requests: nothing is booked while you are closed; the team calls back in the morning.">
              <Select id="after-hours" value={c.afterHours} onChange={(e) => set({ afterHours: e.target.value as ClinicConfig['afterHours'] })}>
                <option value="book">Book visits for your open hours, at any time of day</option>
                <option value="requests">Take requests; the team books in the morning</option>
              </Select>
            </Field>
          </div>
        </Section>

        <Section id="holidays" title="Holidays and special days" description="Days that differ from the weekly hours: a holiday, closed all day, or a special day, closed with a reason or open shorter hours. Nothing is offered outside them, and the assistant tells callers. Adding one never moves a visit already booked: the Schedule lists any to move.">
          <ConflictsAlert clinicId={clinicId} />
          <div className="flex flex-wrap gap-2">
            {/* a holiday is a day to come: a past one closes nothing */}
            <Input type="date" aria-label="Holiday date" className="w-44" min={todayHere} value={newHoliday} onChange={(e) => setNewHoliday(e.target.value)}
              aria-invalid={(!!newHoliday && newHoliday < todayHere) || undefined} aria-describedby={newHoliday && newHoliday < todayHere ? 'holiday-past' : undefined} />
            <Button type="button" variant="outline" disabled={!newHoliday || newHoliday < todayHere || c.holidays.includes(newHoliday) || !!c.specialDays?.some((d) => d.date === newHoliday)} onClick={() => { set({ holidays: [...c.holidays, newHoliday].sort() }); setNewHoliday(''); }}><Plus /> Add holiday</Button>
          </div>
          {!!newHoliday && newHoliday < todayHere && <p id="holiday-past" className="text-xs font-medium text-danger">Pick today or a day to come.</p>}
          {c.holidays.length === 0 ? <EmptyNote>No holidays set. Pick a date above and press Add holiday: the assistant then books nothing that day and tells callers you are closed.</EmptyNote> : (
            <div className="flex flex-wrap gap-2">
              {c.holidays.map((h) => (
                <span key={h} className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-sunken/60 py-1 pl-3 pr-1.5 text-sm">
                  {dayTitle(h, 'short')} {h.slice(0, 4)}
                  <button type="button" aria-label={`Remove ${h}`} className="focus-ring rounded-full p-0.5 text-text-muted hover:text-danger" onClick={() => set({ holidays: c.holidays.filter((x) => x !== h) })}><X className="size-3.5" /></button>
                </span>
              ))}
            </div>
          )}
          <h3 className="pt-2 text-base font-medium">Special days</h3>
          <SpecialDaysEditor today={todayHere} days={c.specialDays ?? []} holidays={c.holidays} providers={c.providers.filter((p) => !p.placeholder).map((p) => ({ id: p.id, name: providerName(p) }))} onChange={(specialDays) => set({ specialDays })} />
        </Section>

        <Section id="visits" title="Visit types" description="What callers can book. The assistant offers these by name and books the minutes you set."
          action={<Button type="button" size="sm" variant="outline" onClick={() => addOrFocus(c.visitTypes, BLANK.named, (v) => `item-${v.id}`, () => { const id = newId('vt', 'visit'); set({ visitTypes: [{ id, name: '', minutes: 20, audience: 'all' }, ...c.visitTypes] }); setAdded(`item-${id}`); })}><Plus /> Visit type</Button>}>
          <Sortable items={c.visitTypes} keyOf={(v) => v.id} label={(v) => v.name} disabled={!writable || save.isPending} onMove={(f, t) => set({ visitTypes: moved(c.visitTypes, f, t) })} className="space-y-5">
          {(v, i, handle) => {
            // the same words the server sends with the list of vets: a visit type nobody does can't be booked. On its own
            // card, as it is typed (note 2026-11-16 V2: under the whole list, a new type at the top showed nothing)
            const nobody = noProviderWarnings(c).find((w) => w.visitTypeId === v.id);
            return (
            <Item handle={handle} id={`item-${v.id}`} removeLabel={`Remove ${v.name || 'this visit type'}`} onRemove={() => set({
              visitTypes: c.visitTypes.filter((_, j) => j !== i),
              // taken off every provider who offered it, on the server too
              providers: c.providers.map((p) => ({ ...p, visitTypeIds: p.visitTypeIds.filter((id) => id !== v.id) })),
            })}>
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_7rem]">
                  <Field label="Name" path={`visitTypes.${i}.name`} hint={v.name && visitTypeName(v.name) !== v.name ? `Your team sees "${visitTypeName(v.name)}" on the schedule; the assistant says it as typed.` : undefined}><Input value={v.name} maxLength={60} placeholder="e.g. Dental cleaning" onChange={(e) => visit(i, { name: e.target.value })} /></Field>
                  <Field label="Minutes" path={`visitTypes.${i}.minutes`} error={Number.isInteger(v.minutes) && v.minutes >= 5 && v.minutes <= 240 ? undefined : 'Type the minutes, 5 to 240.'}>
                    <Input type="number" inputMode="numeric" min={5} max={240} step={5} value={Number.isNaN(v.minutes) ? '' : v.minutes} onChange={(e) => visit(i, { minutes: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
                  </Field>
                </div>
                {c.languages.some((l) => l !== 'en') && <div className="grid gap-4 sm:grid-cols-2"><LocalNames thing={v} languages={c.languages} what="Visit type" onChange={(names) => visit(i, { names })} /></div>}
                <Field label="What it includes" path={`visitTypes.${i}.description`} hint="Optional. Said when a caller asks what it includes.">
                  <Input maxLength={300} value={v.description ?? ''} placeholder={pet ? 'e.g. Core vaccines and a full check-up' : 'e.g. A full check-up and any tests due'}
                    onChange={(e) => visit(i, { description: e.target.value || undefined })} />
                </Field>
                <VisitMoreOptions v={v} path={`visitTypes.${i}`} pet={pet} onChange={(patch) => visit(i, patch)} disabled={!writable || save.isPending} />
                {nobody && <Alert tone="warn">{nobody.message}. Choose who does it on the {terms.title('providers')} page.</Alert>}
              </div>
            </Item>
            );
          }}
          </Sortable>
          <p className="text-sm text-text-muted">
            {terms.title('providers')} have a page of their own, where you add them, set their hours and days off, and choose which visits each one does.{' '}
            <Link className="font-medium text-primary hover:underline" href={`/c/${clinicId}/doctors`}>Open {terms.title('providers')}</Link>
          </p>
        </Section>

        <BookingRulesSection c={c} set={set} disabled={!writable || save.isPending} terms={terms} />

        <Section id="transfers" title="Transfers" description="Where the assistant sends a caller who asks for a person, and when. It transfers only to these numbers. Once the call is passed on, that line's own phone system handles it, voicemail included; if the transfer itself fails, the assistant stays on and offers a callback."
          action={<Button type="button" size="sm" variant="outline" onClick={() => addOrFocus(c.routing, (r) => BLANK.number(r.uri, c), (_r, i) => `item-routing-${i}`, () => { set({ routing: [{ target: 'front_desk', uri: `tel:+${callingCode(c.phoneNumbers[0] ?? '') ?? ''}`, when: 'open', priority: 0 }, ...c.routing] }); setAdded('item-routing-0'); })}><Plus /> Transfer number</Button>}>
          {clinicWarnings(c).filter((w) => w.path === 'routing').map((w) => <Alert key={w.path} tone="warn">{w.message}</Alert>)}
          {c.routing.length === 0 && <EmptyNote>No transfer numbers yet. Callers who ask for a person get a callback request.</EmptyNote>}
          <Sortable items={c.routing} keyOf={(_r, i) => String(i)} label={(r) => shownUri(r.uri)} disabled={!writable || save.isPending} onMove={(f, t) => set({ routing: moved(c.routing, f, t) })} className="space-y-5">
          {(r, i, handle) => (
            <Item handle={handle} id={`item-routing-${i}`} removeLabel="Remove this transfer number" onRemove={() => remove('routing', i)}>
              <div className="grid gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_minmax(0,11rem)]">
                <Field label="Who it reaches" path={`routing.${i}.target`}>
                  <Select value={r.target} onChange={(e) => upd('routing', i, { target: e.target.value as typeof r.target })}>
                    <option value="front_desk">Front desk</option><option value="billing">Billing</option><option value="on_call">On-call {terms.provider}</option>
                  </Select>
                </Field>
                <Field label="Phone number" path={`routing.${i}.uri`} hint="With the country code.">
                  <PhoneInput mode="transfer" autoComplete="off" maxLength={200} value={shownUri(r.uri)} placeholder={countryCopy(c).phone.e164} onValue={(v) => upd('routing', i, { uri: storedUri(v) })} onBlur={(e) => upd('routing', i, { uri: storedUri(e.target.value, true) })} />
                </Field>
                <Field label="When" path={`routing.${i}.when`}>
                  <Select value={r.when} onChange={(e) => upd('routing', i, { when: e.target.value as typeof r.when })}>
                    <option value="open">While open</option><option value="closed">While closed</option><option value="always">Always</option>
                  </Select>
                </Field>
              </div>
            </Item>
          )}
          </Sortable>
        </Section>

        <Section id="vip" title="VIP callers" description="Callers who should always reach a person. While your front desk number (under Transfers) takes calls, the assistant greets them, says it is connecting them, and passes the call to that number. If the transfer does not go through, the assistant stays on and offers a callback; if it rings and nobody answers, your own phone system takes it from there. Outside front desk hours the assistant answers them as usual."
          action={<Button type="button" size="sm" variant="outline" disabled={(c.vipCallers?.length ?? 0) >= 50} onClick={() => addOrFocus(c.vipCallers ?? [], (v) => !v.name.trim() && BLANK.number(v.phone, c), (_v, i) => `item-vip-${i}`, () => { set({ vipCallers: [{ name: '', phone: '' }, ...(c.vipCallers ?? [])] }); setAdded('item-vip-0'); })}><Plus /> VIP caller</Button>}>
          {!c.routing.some((r) => r.target === 'front_desk') && !!c.vipCallers?.length && <Alert tone="warn">Add a front desk number under Transfers, or VIP callers reach the assistant like anyone else.</Alert>}
          {!c.vipCallers?.length && <EmptyNote>No VIP callers yet. Add a partner clinic or anyone who should always reach a person, with VIP caller above.</EmptyNote>}
          <Sortable items={(c.vipCallers ?? [])} keyOf={(_v, i) => String(i)} label={(v) => v.name} disabled={!writable || save.isPending} onMove={(f, t) => set({ vipCallers: moved(c.vipCallers ?? [], f, t) })} className="space-y-5">
          {(v, i, handle) => (
            <Item handle={handle} id={`item-vip-${i}`} removeLabel="Remove VIP caller" onRemove={() => remove('vipCallers', i)}>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Who" path={`vipCallers.${i}.name`}><Input maxLength={60} autoComplete="off" value={v.name} placeholder="e.g. Partner clinic" onChange={(e) => upd('vipCallers', i, { name: e.target.value })} /></Field>
                <Field label="Phone number" path={`vipCallers.${i}.phone`} hint="As you would dial it."><PhoneInput value={v.phone} autoComplete="off" placeholder={countryCopy(c).phone.local || countryCopy(c).phone.e164} onValue={(phone) => upd('vipCallers', i, { phone })} onBlur={(e) => upd('vipCallers', i, { phone: asE164(c, e.target.value) })} /></Field>
              </div>
            </Item>
          )}
          </Sortable>
        </Section>

        <Section id="answers" title="Answers to common questions" description="The assistant answers from these, in your words, and does not make up the rest."
          action={<Button type="button" size="sm" variant="outline" onClick={() => addOrFocus(c.faqs, (f) => !f.question.trim() && !f.answer.trim(), (f) => `item-${f.id}`, () => { const id = newId('faq', 'question'); set({ faqs: [{ id, question: '', answer: '' }, ...c.faqs] }); setAdded(`item-${id}`); })}><Plus /> Question</Button>}>
          {c.faqs.length === 0 && <EmptyNote>No answers yet. Add the questions callers ask most, like parking, payment or what to bring.</EmptyNote>}
          <Sortable items={c.faqs} keyOf={(f) => f.id} label={(f) => f.question} disabled={!writable || save.isPending} onMove={(f, t) => set({ faqs: moved(c.faqs, f, t) })} className="space-y-5">
          {(f, i, handle) => (
            <Item handle={handle} id={`item-${f.id}`} removeLabel="Remove question" onRemove={() => remove('faqs', i)}>
              <div className="space-y-4">
                <Field label="Question" path={`faqs.${i}.question`}><Input maxLength={SETTINGS_LIMITS.faqQuestion} value={f.question} placeholder="e.g. Where do I park?" onChange={(e) => upd('faqs', i, { question: e.target.value })} /></Field>
                <Field label="Answer" path={`faqs.${i}.answer`} hint={`${f.answer.length}/${SETTINGS_LIMITS.faqAnswer}`}><Textarea maxLength={SETTINGS_LIMITS.faqAnswer} value={f.answer} placeholder="e.g. Free parking behind the building, entrance on 5th Street." onChange={(e) => upd('faqs', i, { answer: e.target.value })} /></Field>
              </div>
            </Item>
          )}
          </Sortable>
        </Section>

        <Section id="offers" title="Offers and announcements" description="What you are running now, like a vaccine clinic or a dental month. The assistant tells callers who ask, only between the dates you set."
          action={<Button type="button" size="sm" variant="outline" onClick={() => addOrFocus(c.offers ?? [], (o) => !o.title.trim() && !o.details.trim(), (o) => `item-${o.id}`, () => { const id = newId('offer', 'offer'); set({ offers: [{ id, title: '', details: '' }, ...(c.offers ?? [])] }); setAdded(`item-${id}`); })}><Plus /> Offer</Button>}>
          {!c.offers?.length && <EmptyNote>No offers running. Add one with Offer above, with its dates: the assistant mentions it only between them.</EmptyNote>}
          <Sortable items={(c.offers ?? [])} keyOf={(o) => o.id} label={(o) => o.title} disabled={!writable || save.isPending} onMove={(f, t) => set({ offers: moved(c.offers ?? [], f, t) })} className="space-y-5">
          {(o, i, handle) => (
            <Item handle={handle} id={`item-${o.id}`} removeLabel="Remove offer" onRemove={() => remove('offers', i)}>
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem_10rem]">
                  <Field label="Title" path={`offers.${i}.title`}><Input maxLength={80} autoComplete="off" value={o.title} placeholder="e.g. Saturday vaccine clinic" onChange={(e) => upd('offers', i, { title: e.target.value })} /></Field>
                  <Field label="From" path={`offers.${i}.from`} hint="Optional."><Input type="date" value={o.from ?? ''} onChange={(e) => upd('offers', i, { from: e.target.value || undefined })} /></Field>
                  <Field label="To" path={`offers.${i}.to`} hint="Optional."><Input type="date" value={o.to ?? ''} min={o.from && o.from > todayHere ? o.from : todayHere} onChange={(e) => upd('offers', i, { to: e.target.value || undefined })} /></Field>
                </div>
                <Field label="Details" path={`offers.${i}.details`} hint={`${o.details.length}/400`}><Textarea maxLength={400} value={o.details} placeholder="e.g. Core vaccines for dogs and cats, 9 to 1, no appointment needed." onChange={(e) => upd('offers', i, { details: e.target.value })} /></Field>
              </div>
            </Item>
          )}
          </Sortable>
        </Section>

        {/* Fields and lists has one entry point: its own tab in the row above (it was also a part of this page) */}

        {SHOW_MENU_LINKS && (
        <Section id="links" title="Links in your menu" description="Shortcuts for your team, not for callers: your practice software, a lab portal, a form. Each shows in this dashboard's menu on the left, for everyone at the clinic, and opens in a new tab. The assistant does not use them; links it may text a caller are under Texting."
          action={<Button type="button" size="sm" variant="outline" disabled={(c.menuLinks?.length ?? 0) >= 8} onClick={() => addOrFocus(c.menuLinks ?? [], (l) => !l.label.trim() && /^(https?:\/\/)?$/.test(l.url.trim()), (_l, i) => `item-link-${i}`, () => { set({ menuLinks: [{ label: '', url: 'https://' }, ...(c.menuLinks ?? [])] }); setAdded('item-link-0'); })}><Plus /> Link</Button>}>
          <TeamOnly />
          {!c.menuLinks?.length && <EmptyNote>No links yet. Add your practice software or a lab portal with Link above: it shows in everyone&apos;s menu.</EmptyNote>}
          <Sortable items={(c.menuLinks ?? [])} keyOf={(_l, i) => String(i)} label={(l) => l.label} disabled={!writable || save.isPending} onMove={(f, t) => set({ menuLinks: moved(c.menuLinks ?? [], f, t) })} className="space-y-5">
          {(l, i, handle) => (
            <Item handle={handle} id={`item-link-${i}`} removeLabel="Remove link" onRemove={() => remove('menuLinks', i)}>
              <div className="grid gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
                <Field label="Label" path={`menuLinks.${i}.label`}><Input maxLength={30} autoComplete="off" value={l.label} placeholder="e.g. Practice software" onChange={(e) => upd('menuLinks', i, { label: e.target.value })} /></Field>
                <Field label="Web address" path={`menuLinks.${i}.url`} hint="Starts with https://"><Input type="url" maxLength={500} autoComplete="off" value={l.url} placeholder="https://" onChange={(e) => upd('menuLinks', i, { url: e.target.value })} /></Field>
              </div>
            </Item>
          )}
          </Sortable>
        </Section>
        )}

        <Section id="records" title="Call records" description="Transcripts and call summaries are deleted once they are older than this. The call itself stays in the list, with its outcome, and the audit log keeps how many were deleted.">
          <Field label="Keep transcripts and summaries for" htmlFor="retention" path="retentionDays" hint="One year unless you choose otherwise; three years at most. Your own records system keeps the medical record.">
            <Select id="retention" className="w-48" value={String(c.retentionDays)} onChange={(e) => set({ retentionDays: Number(e.target.value) })}>
              {[...new Set([...RETENTION_CHOICES, c.retentionDays])].sort((a, b) => a - b).map((d) => <option key={d} value={d}>{d % 365 === 0 ? `${d / 365} year${d === 365 ? '' : 's'}` : d === 180 ? '6 months' : `${d} days`}</option>)}
            </Select>
          </Field>
        </Section>

        <Section id="numbers" title="Phone numbers" description={`${NUMBER_NAMES.assistant}: where calls reach the assistant${clinic?.accountLinks.length ? '; to get or change it, open Phone number under Account in the menu' : '; your Attendra operator sets it up'}. ${NUMBER_NAMES.ownLine}: the number clients call today and texts show; you forward it to the assistant number, and "Check my forwarding" calls it.`}>
          <ul className="space-y-2">
            {c.phoneNumbers.map((n, i) => (assistantNumbers.has(n) ? (
              <li key={`a-${n}`} className="flex flex-wrap items-center gap-3 rounded-md border border-border bg-surface-sunken/60 px-3 py-2 text-sm">
                <span className="font-medium tabular-nums">{phone(n)}</span>
                <span className="text-text-muted">{NUMBER_NAMES.assistant}: calls to it reach the assistant</span>
              </li>
            ) : (
              <li key={`own-${i}`} className="flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2 text-sm">
                {/* typed as the clinic writes it; kept as +1… so forwarding checks and texts can use it */}
                <OwnLine stored={n} shown={n ? phone(n) : ''} disabled={!writable} placeholder={/^\+1\d{10}$/.test(c.phoneNumbers[0] ?? '') ? `(${c.phoneNumbers[0]!.slice(2, 5)}) 555-0100` : countryCopy(c).phone.local}
                  onDone={(typed) => { const v = typed.trim() ? asE164(c, typed) : ''; if (v !== n) set({ phoneNumbers: c.phoneNumbers.map((x, j) => (j === i ? v : x)) }); }} />
                <span className="text-text-muted">{NUMBER_NAMES.ownLine}: forward it to the assistant number</span>
                {writable && <Button type="button" size="sm" variant="ghost" onClick={() => set({ phoneNumbers: c.phoneNumbers.filter((_, j) => j !== i) })}>Remove</Button>}
              </li>
            )))}
            {/* no own line yet: said, not left out (note 2026-11-16 N1) */}
            {!c.phoneNumbers.some((n) => n && !assistantNumbers.has(n)) && !c.phoneNumbers.includes('') && (
              <li className="flex flex-wrap items-center gap-3 rounded-md border border-dashed border-border px-3 py-2 text-sm" data-testid="own-line-not-set">
                <span className="text-text-muted">{NUMBER_NAMES.ownLine}: {NUMBER_NAMES.notSet}</span>
              </li>
            )}
          </ul>
          {writable && c.phoneNumbers.filter((n) => !assistantNumbers.has(n)).length < 3 && (
            <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => {
              // an empty row already there gets the cursor, like the other lists; otherwise a new one
              const empty = document.querySelector<HTMLInputElement>('input[data-own-line=""]');
              if (empty) { empty.focus(); return; }
              set({ phoneNumbers: [...c.phoneNumbers, ''] });
              setTimeout(() => document.querySelector<HTMLInputElement>('input[data-own-line=""]')?.focus(), 0);
            }}><Plus /> {NUMBER_NAMES.ownLine}</Button>
          )}
        </Section>
      </fieldset>
      </div>

      {writable && dirty && (
        <div className="fixed inset-x-0 bottom-0 z-10 border-t border-border bg-surface/95 backdrop-blur max-md:bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] md:left-16 xl:left-60">
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 md:px-8">
            {issues.length
              ? (
                <div className="min-w-0 text-sm font-medium text-danger" role="status" data-testid="settings-not-saved">
                  {/* a problem with no field or card on this page (another settings page's list, the connection) is said here, by name */}
                  {unplaced.length
                    ? unplaced.map((i) => <p key={`${i.path}:${i.message}`}>Not saved: {i.path ? `${issueLabel(i.path)}: ` : ''}{sentence(i.message)}</p>)
                    : <p>Not saved: {issues.length === 1 ? 'one setting needs' : `${issues.length} settings need`} a change, marked in red above.</p>}
                </div>
              )
              : <p className="text-sm text-text-muted">You have unsaved changes.</p>}
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setDraft(saved.data ?? null)}>Discard</Button>
              <Button onClick={() => save.mutate({ config: withoutBlankRows(c) })} disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save changes'}</Button>
            </div>
          </div>
        </div>
      )}
    </SaveIssues.Provider>
    </FormIssues.Provider>
  );
}

/**
 * One of the clinic's own lines, typed as the clinic writes it and kept as +1… once the field is left, so forwarding
 * checks and texts can use it. Letters are dropped with a note (PhoneInput); a save from elsewhere shows here.
 */
function OwnLine({ stored, shown, disabled, placeholder, onDone }: { stored: string; shown: string; disabled: boolean; placeholder: string; onDone: (typed: string) => void }) {
  const [typed, setTyped] = useState(shown);
  useEffect(() => setTyped(shown), [shown]);
  return (
    <span className="inline-flex flex-col gap-1">
      <PhoneInput aria-label={NUMBER_NAMES.ownLine} data-own-line={stored} autoComplete="off" className="h-8 w-48 tabular-nums" value={typed} disabled={disabled}
        placeholder={placeholder} onValue={setTyped} onBlur={(e) => onDone(e.target.value)} />
    </span>
  );
}
