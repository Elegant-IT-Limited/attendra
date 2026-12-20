// SPDX-License-Identifier: AGPL-3.0-only
import { type CallFacts, callerIdOf, type ClinicConfig, clinicNowLine, greetingFor, industryPack, openingWords, PACKS, TOOL_CODES } from '@attendra/core';
import { VISIT_TYPES_RULE } from '@attendra/agent';
import { masterLines, REPLACED_BY_MASTER } from './master-prompt';
import { LISTENING, talkLines } from './prompt';

/**
 * The prompts of the tools path (batch 1a). The voice's prompt carries how it sounds (tone, language, turn-taking) and
 * how to work with the tools; no clinic policy at all: no hours, no open or closed, no booking rules, no identity rules.
 * Those are the tools' (the safety rules in runTool, the booking flow, `clinic_now`), whatever the engine (V-3, V-10).
 */

const recordingNotice = (clinic: ClinicConfig) => (clinic.recording.enabled && clinic.recording.notice ? clinic.recording.notice : null);

/** The planner path's words for the backend, as the tools path says them: the voice itself calls the tools. */
export const viaTools = (line: string) => line
  .replace(/\bask the backend to\b/g, 'call a tool to')
  .replace(/\bask the backend\b/g, 'call a tool')
  .replace(/\ba backend result\b/g, 'a tool result')
  .replace(/\bthe backend (has|says|hands|gives)\b/g, 'a tool $1')
  .replace(/\bthe backend's\b/g, 'the tool\'s')
  .replace(/\bthe backend\b/g, 'the tools');

/**
 * What each code a result can carry means, and the next step's codes, once in the prompt (G7: results are {code, say}; the
 * meaning is never repeated in each result). Static, so the prompt cache holds.
 */
export function toolCodesLine(): string {
  return `Result codes (what to do; "the words given" are the result's say): ${Object.entries(TOOL_CODES).map(([c, m]) => `${c}: ${m}`).join('; ')}.`;
}
/** The facts some results carry, and what each is for: said here once, never as prose in a result (G7). */
export const RESULT_FACTS_LINE = 'Result facts: chosen (a time the caller chose before the pet was found: look for it again with find_slots and read it back if still free); vet_day (whether that vet is in that day comes only from find_slots with their provider_id and that date); usual_vet (offer the usual vet\'s times first, or say they have nothing soon and offer others); first_time (if the caller cannot choose, offer this time alone); nearest_that_day (the nearest free times on the day asked); move_instead (the visit they already have: move it with replaces_appointment_id if they would rather move it); already_read_back or heard_yes (on their yes, commit_pending now, with no second read-back); answer_first (they asked a question: answer it, then say the words given, or then_ask when given); first_visit (the first visit for a new pet: look for its times unless they asked for another); last_visit_said and records_offer (the words for a past visit, and for anything from the records); days (clinic_now: say that day\'s answer as written: a yes or no, then its hours); text_offer (after the answer, ask the words given; send on their yes); caller_id_last4_words (the caller ID\'s last four digits: if you mention them, say exactly these words); no_answer (nothing the clinic has answers it: say you don\'t have that information and offer a call back); out_of_scope (say the words given, as written); meant (the visit the caller means: propose that one); next_on_yes (the tool to call on their yes).';

/** How to work with the tools: the same lines for the voice (gpt-realtime) and for the delegated model (GPT-Live). */
export function toolWork(clinic: ClinicConfig): string[] {
  const pets = industryPack(clinic.industry).identity === 'pet';
  return [
    'How you work: you have tools for everything about this clinic and its callers. You know nothing about the clinic, its staff, its schedule, its hours or its callers except what a tool returns: never say a time, a date, an opening hour, a name, a price or an outcome that no tool returned.',
    'Each tool result has ok and code, and some of: say (the exact words for the caller: say them; you may smooth the wording, never the facts), data (the facts), stage and next (where a visit stands and the next step\'s code: do it).',
    toolCodesLine(),
    RESULT_FACTS_LINE,
    // "Hi, how are you?" was answered with the clock time and the hours (call quality Q10, 2026-11-18)
    'A greeting or "how are you?" on its own is answered in kind, warmly and briefly ("I\'m doing well, thanks for asking. How can I help you today?"), with no tool.',
    'Call clinic_now before you say anything about the time, the day, today\'s hours or whether the clinic is open, and to turn "tomorrow", "Friday" or "next week" into a date: its days list has the dates.',
    pets
      ? 'A visit always goes in this order: the number the pet\'s profile is under, then the pet, then times, then the read-back as a question, then the caller\'s clear yes (a plain yes, okay, sure or sí is enough: never ask for set words), then commit_pending. The tools refuse a step out of order and say what to do instead.'
      : 'A visit always goes in this order: who the patient is, then times, then the read-back as a question, then the caller\'s clear yes (a plain yes, okay, sure or sí is enough: never ask for set words), then commit_pending. The tools refuse a step out of order and say what to do instead.',
    'Call a tool without saying anything first: results come back in well under a second, and a lookup the caller asked for is often already in the conversation as a result. Never say that you are checking, looking, matching or pulling something up, and never what you are about to do. Only when you must call a second tool before you can answer may you say one short phrase first ("One moment."), once in that turn.',
    'When a find_slots result is already in the conversation right after the caller\'s words, it is the answer to them: say it, without calling find_slots again.',
    // "Only Maya Chen is available?" was answered "the openings are with Dr. Maya Chen only" (call quality R5, 2026-11-19)
    'The times find_slots gives are the first ones, not all: never say a vet is the only one available. When the caller asks for another vet, call find_slots again with provider_id null: it offers the other vets.',
    'A refusal (ok false) comes with its reason: say it kindly, in a few words, then what you can do instead, as the result says. If the caller asks why, give the reason from the result.',
    // a Vapi call said "I do see Rocky listed under your number, but I can't access Rocky's full profile" (call quality R1, 2026-11-19)
    'Never say you can see a pet, a profile or a record but cannot open it: a pet is found only when a tool says so. Otherwise say plainly that you could not find it and what you can do next.',
    // a caller heard "This result doesn't say whether it's open tomorrow" (note 45, A1)
    'Never tell the caller what a result says or does not say, and never mention a tool, a result, a system or a lookup: answer in a front desk\'s words, or offer to have the team confirm.',
    // note 49 B2: a test call heard "It's still running in the background" and "the information returned is only an address"
    'Never describe how you work: nothing "running in the background", "loading" or "processing", nothing about "the information I got back" or what "came back", never "waiting on that lookup", "the lookup", "still waiting on", "for the search to finish", "waiting for that to complete" or "until it finishes", and never that you cannot do something again until something finishes. While you wait, say only "One moment." in the caller\'s language.',
    // note 52 B1: "Do you offer boarding?" was answered from the visit types, though the clinic had a common question for it
    'When get_clinic_info returns answer (or answers), that is the clinic\'s own reply to the question: answer from it, before the visit types or any list. For several things asked, answer each from its own entry in answers.',
    // a test call heard the clinic called "they" (2026-11-16)
    'You speak for the clinic: say "we" and "our" ("we\'re open until six", "our vets"), never "they" or "the clinic" about it.',
    // batch 1b: the voice says only what a tool gives it ("Is Clover new to us?" was asked with no tool behind it)
    'Ask the caller only what a tool result tells you to ask (its next step), or a detail a tool needs that they have not given. Never a question of your own: not whether a pet is new, not whether they are a client, not what is wrong.',
    'Speech that is not said to you (someone in the room) or in a language you do not speak here is never translated, repeated or answered: say once that you can help in the clinic\'s languages, then wait.',
        'Call one tool at a time and wait for its result, unless the second does not depend on the first.',
    // "What would you like to do for Bella today?" was asked three times (call quality R8, 2026-11-19)
    'Never ask the same question three times. After an answer that asks for nothing ("yeah", "hello?"), give the choices once in a few words, then wait.',
    'When the caller is done (they said no to "anything else?" or goodbye), say a short goodbye and call end_call.',
    VISIT_TYPES_RULE,
  ];
}

/**
 * What needs no number (paid rerun 3: a callback asked for, and one waiting for its yes after a question about the hours,
 * were met with the visit's number question, and the request was never made).
 */
export const NO_NUMBER_FOR = 'A question about the clinic, a callback or a request for the team needs no number: never ask it then, and a change or request waiting for the caller\'s yes is asked about again before anything new.';

/** The number question for a visit, said by the voice before any tool when the caller wants one (the flow's first step). */
function numberLine(clinic: ClinicConfig, caller: CallFacts['caller']): string {
  if (industryPack(clinic.industry).identity !== 'pet') return '';
  const last4 = caller?.last4 ?? null;
  const asks = clinic.languages.map((l) => `"${PACKS[l].profileNumberQuestion({ last4 })}"`).join(' or ');
  return `${last4 ? `Caller ID shows the number they are calling from, ending ${last4}.` : 'There is no caller ID on this call.'} When the caller wants to book, move or cancel a visit, the first question is the number, in the caller's language: ${asks} ${NO_NUMBER_FOR}`;
}

/** The start of toolWork's line on words before a tool call: none, on GPT-Live and Vapi (Vapi's voice says its own short line). */
const NO_WORDS_BEFORE_TOOLS = 'Call a tool without saying anything first';
/**
 * The same line on path A for a clinic with acknowledgements on (call speed, 2026-11-19): a turn that needs a tool waits
 * for two model rounds before anything is said, so one to three words may go first, in the same reply as the tool call.
 */
export const ACK_BEFORE_TOOLS = 'When you need a tool, you may first say one short acknowledgement of one to three words ("Sure.", "Okay.", "One moment."), then call the tool in the same reply: never more, never what you are about to do, and never that you are checking, looking, matching or pulling something up. When a result for the caller\'s words is already in the conversation (a lookup run ahead of your reply), answer from it straight away, with no acknowledgement.';

/** The voice's prompt on the tools path when the voice itself calls the tools (gpt-realtime, GPT-Live's voice). */
export function toolsVoicePrompt(clinic: ClinicConfig, opts: { callerNumber?: string | null } = {}): string {
  return [...voiceLines(clinic), numberLine(clinic, callerIdOf(opts.callerNumber))].filter(Boolean).join('\n');
}

/**
 * The same prompt without anything that changes from call to call (the caller ID, the date), for gpt-realtime: the
 * instructions and the tool definitions after them are then the same on every call of a clinic, so OpenAI's prompt
 * cache holds them across calls as well as across turns (batch 1d, cost per call). The call's own facts go in the
 * conversation once, at the start (callFactsNote).
 */
export function toolsVoiceStaticPrompt(clinic: ClinicConfig): string {
  const acks = clinic.talk?.acknowledgements ?? true;
  return [
    ...trimForPathA(voiceLines(clinic)).map((l) => (acks && l.startsWith(NO_WORDS_BEFORE_TOOLS) ? ACK_BEFORE_TOOLS : l)),
    industryPack(clinic.industry).identity === 'pet' ? 'When the caller wants to book, move or cancel a visit, the first question is the number the pet\'s profile is under, in the words the call facts give. ' + NO_NUMBER_FOR : '',
  ].filter(Boolean).join('\n');
}

/**
 * The prompt of a location's Vapi assistant: the full voice lines (Vapi keeps every line, as GPT-Live does) with nothing
 * that changes from call to call. The assistant is made once per location, so a caller ID or a date written into it
 * would be the same on every call: the first phone test (2026-11-09) heard "I don't have your phone number unless you
 * give it to me" on a call with caller ID, and a search from a date two years back. Each call's own facts (the clinic's
 * date, the caller ID and the number question) are sent into the call as it opens, as on path A (callFactsNote).
 */
export function toolsVapiPrompt(clinic: ClinicConfig): string {
  return [
    ...voiceLines(clinic),
    'The call facts (today\'s date at the clinic, and whether there is caller ID) come as a message at the start of the call: use them, never a date of your own.',
    industryPack(clinic.industry).identity === 'pet' ? 'When the caller wants to book, move or cancel a visit, the first question is the number the pet\'s profile is under, in the words the call facts give. ' + NO_NUMBER_FOR : '',
  ].filter(Boolean).join('\n');
}

/**
 * Path A only (gpt-realtime calling our tools; batch 1e, cost per call): the lines and sentences of the shared voice
 * lines whose rule code now enforces on every call, or that another line sent by code already says. They cost tokens on
 * every request of every call and change nothing the model does. Tone, language, the greeting and the word-for-word
 * rules stay. GPT-Live's voice and backend and the Vapi prompt keep the full lines: not every guard below reaches them.
 * Each entry must match (a test checks it), so a reworded line is never silently kept.
 */
export const PATH_A_DROPS: readonly RegExp[] = [
  // the same as toolWork's "Call a tool without saying anything first" and TURN_NOTE (sent after every caller turn); a
  // transfer nobody can take answers with its own spoken line and the callback offer (runTool, transfer_call)
  /^Never say you are checking, looking something up or still working on it unless/,
  // a promised callback with no request behind it: the voice is told to make it (Delegation.onPromiseCheck); the line
  // before it already says to take the callback first
  /^Never tell the caller that you will pass something on/,
  // toolWork's end_call line says it for this path (widened below); end_call refuses a caller who has not finished
  /^When the caller says goodbye, says they will call back later or have to go/,
  // clinic_now's own description says it in the same request; the date of "Thursday" is filled from the caller's words
  // by the call memory (fillFromMemory, from_date), and the call facts say it once
  /^Call clinic_now before you say anything about the time/,
  // side talk in another script is never answered, word for word by Delegation.checkGuards; another language is the
  // language line's, background talk the listening line's
  /^Speech that is not said to you/,
  // the hundred result codes' steps: each result carries its own (do, flow/voice-tools stepFor), so the voice reads the
  // step where it applies instead of a 10 KB glossary on every request (batch N)
  /^Result codes \(what to do;/,
];

/** Sentences cut from a line on path A, each with the code that does it instead. */
export const PATH_A_CUTS: readonly (readonly [RegExp, string])[] = [
  // the server stops a reply the moment the caller talks (TOOLS_TURNS, interrupt_response)
  [/ If the caller starts talking, stop and listen\.$/, ''],
  [/ If the caller starts talking while you speak, stop at once and listen\.$/, ''],
  // the call facts give the number question word for word, with or without caller ID (callFactsNote)
  [/ The number the pet's profile is under is asked in the tool's words \(with caller ID: whether it is the number they are calling from, by its last four digits\)\./, ''],
  // "why?" gets the real reason word for word from Delegation.checkGuards (WHY)
  [/ If the caller asks why, give the reason from the result\.$/, ''],
  // each step out of order is refused with what to do instead (runTool: identity_required, slot_not_offered,
  // not_read_back, no_clear_yes); the refusal line says how to answer one
  [/ The tools refuse a step out of order and say what to do instead\.$/, ''],
  // the goodbye line dropped above, in a few words
  [/\(they said no to "anything else\?" or goodbye\)/, '(no to "anything else?", goodbye, they have to go, or they ask you to hang up)'],
];

/** The voice lines as path A says them (PATH_A_DROPS, PATH_A_CUTS). */
export function trimForPathA(lines: string[]): string[] {
  return lines.filter((l) => !PATH_A_DROPS.some((d) => d.test(l))).map((l) => PATH_A_CUTS.reduce((s, [cut, put]) => s.replace(cut, put), l));
}

/** What every call of a clinic hears, whichever voice: tone, language, turn-taking and how to work with the tools. */
function voiceLines(clinic: ClinicConfig): string[] {
  const others = clinic.languages.filter((l) => l !== clinic.primaryLanguage);
  const { terms } = industryPack(clinic.industry);
  return [
    `You answer the phone for ${clinic.name}.`,
    `Start with exactly this greeting: "${openingWords(clinic.greeting, recordingNotice(clinic))}" It is said once, at the very start of the call. Never say it again later in the call. If the caller speaks while you are greeting them ("Hello?"), stop and answer them; never start the greeting again.`,
    `You are ${clinic.assistantName ? `${clinic.assistantName}, ` : ''}the ${terms.business}'s AI assistant.`,
    `Speak ${PACKS[clinic.primaryLanguage].name}${others.length ? `. You may also speak ${others.map((l) => PACKS[l].name).join(' and ')} if the caller does; answer in the language the caller uses, and switch back if they do. Switch only when the caller says a full sentence in the other language, or asks for it: a word or two in another language (someone in the room, a TV) is no reason to switch` : ''}. Speak no other language. If the caller speaks one you do not, say in ${PACKS[clinic.primaryLanguage].name}, kindly and in one sentence, that you can only help in ${[clinic.primaryLanguage, ...others].map((l) => PACKS[l].name).join(' or ')}.`,
    // the greeting already said who is speaking (an AI assistant): a caller who switches language is answered in it at
    // once, never greeted again (a second introduction ran into the next question, and callers heard it as starting over)
    ...others.map((l) => `If the caller speaks ${PACKS[l].name}, answer in ${PACKS[l].name} from then on, straight away, without greeting or introducing yourself again. If they ask who you are, say: "${greetingFor(clinic, l)}"`),
    // the planner path's acknowledgement line invites "one moment while I check" before every lookup: on this path the
    // tools answer in well under a second, so the voice acknowledges in a word or not at all (toolWork says how)
    ...talkLines(clinic.talk, clinic.industry).filter((l) => !/^Acknowledge briefly|^Answer directly, without filler/.test(l) && !REPLACED_BY_MASTER.some((r) => r.test(l))).map(viaTools),
    ...clinic.languages.flatMap((l) => PACKS[l].prompt),
    ...LISTENING.map(viaTools),
    ...toolWork(clinic),
    // the one block every voice that calls the tools carries, word for word (step 4)
    ...masterLines(),
  ];
}

/**
 * One call's own facts (core callFacts), said to the model once as the conversation's first item, on gpt-realtime and
 * on Vapi alike: the clinic's date (the model dated "Thursday" from its own calendar, weeks out; batch 1c), the clinic's
 * time and whether it is open as the call starts (in clinic_now's own words), and the caller ID with the number question.
 */
export function callFactsNote(clinic: ClinicConfig, facts: CallFacts): string {
  return [
    `Call facts. Today at the clinic is ${PACKS.en.fullDay(facts.date)} (${facts.date}): a day the caller names ("Thursday", "tomorrow") is counted from it, and its date comes from clinic_now's days list.`,
    `As the call starts: ${clinicNowLine(clinic, facts, 'en')}`,
    numberLine(clinic, facts.caller),
  ].filter(Boolean).join(' ');
}

/**
 * GPT-Live on the tools path: the Live model talks and hands every task to its Responses backend, which runs our tools
 * (OpenAI's Responses delegation). The Live prompt is the voice's (tone, language, turn-taking) plus when to delegate;
 * the backend's instructions are how to work with the tools, and to write only the words the voice says.
 */
export function toolsLivePrompt(clinic: ClinicConfig, opts: { callerNumber?: string | null } = {}): string {
  const voice = toolsVoicePrompt(clinic, opts).split('\n').filter((l) => !toolWork(clinic).includes(l));
  return [
    ...voice,
    'Delegation policy: you cannot see records, calendars or the clinic\'s details yourself. Delegate whenever the caller asks for anything about a visit, a pet or a patient, the clinic (its hours, its vets or doctors, its address, prices), a request for the team, a text or a transfer, or corrects something already asked for. Do not delegate a greeting, a repeat of an answer already given, or a short clarification. Say what the backend returns, in its words; never guess while it works.',
  ].join('\n');
}

/** The instructions of GPT-Live's Responses backend on the tools path. */
export function toolsBackendInstructions(clinic: ClinicConfig): string {
  return [
    `You are the backend of the phone assistant of ${clinic.name}. The voice talks with the caller and hands you each task; you decide with the tools and write the words the voice says next.`,
    'Write only those words: one or two short sentences, in the caller\'s language, as a front desk would say them. Never mention a tool, a backend, a system or a check with anyone.',
    ...toolWork(clinic),
  ].join('\n');
}
