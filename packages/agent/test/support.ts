import { type ClinicConfig, DEMO_CLINIC, type DomainEvent, type Messenger, Texting, zonedInstant } from '@attendra/core';
import { CallRepository, createPhiCipher, PostgresAuditLog, PostgresPatientDirectory, PostgresTaskQueue, seedDemo } from '@attendra/db';
import { openTestDatabase, TEST_DATA_KEY } from '@attendra/db/testing';
import { createLogger } from '@attendra/observability';
import { BuiltinScheduler } from '@attendra/scheduling';
import { Writable } from 'node:stream';
import { type ActionRecorder, CallAgent, CallState, type Planner, type PlannerInput, ScriptedPlanner, type ScriptedStep, type ToolResult } from '../src';

// Monday 28 September 2026, 8 pm in Denver: after hours, the case the product is for.
export const NOW = zonedInstant('2026-09-28', '20:00', DEMO_CLINIC.timezone);
export const quietLogger = createLogger({ name: 'test', destination: new Writable({ write: (_c, _e, done) => done() }) });

/** Hands each delegation the next scripted plan, like a model deciding turn by turn. */
class PlanQueue implements Planner {
  readonly queue: Planner[] = [];
  plan(input: PlannerInput, execute: Parameters<Planner['plan']>[1]) {
    const next = this.queue.shift();
    if (!next) throw new Error('test forgot to queue a plan');
    return next.plan(input, execute);
  }
}

/**
 * A fresh database with the Maple Street demo clinic in it, or another demo clinic's seed (Riverbend's pets).
 * The agent's backend gets `t.db`: with ATTENDRA_TEST_AS=service the services' role, which sees no row
 * without a clinic set. A test's own checks on the tables (`select ... from tasks`) read through `t.owner`.
 */
export async function world(seed: typeof seedDemo = seedDemo) {
  const t = await openTestDatabase();
  const cipher = createPhiCipher(TEST_DATA_KEY);
  const { patientIds, clinic } = await seed(t.db, cipher);
  const sms: { to: string; template: string; language?: string; when?: string }[] = [];
  const messenger: Messenger = { async sendTemplate(_clinic, m) { sms.push({ to: m.to, template: m.template, language: m.language, when: m.vars.when }); return { status: 'sent', messageId: `sms-${sms.length}` }; } };
  const events: DomainEvent[] = [];
  const backend = {
    events: { emit: async (_clinicId: string, e: DomainEvent) => { events.push(e); } },
    patients: new PostgresPatientDirectory(t.db, cipher),
    scheduler: new BuiltinScheduler(t.db, 'voice-agent', cipher),
    tasks: new PostgresTaskQueue(t.db, cipher),
    audit: new PostgresAuditLog(t.db),
    messenger,
  };
  const calls = new CallRepository(t.db, cipher);
  let n = 0;

  /** With `record`, tool actions are written to the call record the way the voice service writes them. */
  async function call(callerNumber: string | null = '+13035550147', opts: { record?: boolean; clinic?: ClinicConfig; actions?: ActionRecorder; reload?: () => Promise<ClinicConfig | null>; channel?: 'phone' | 'web'; history?: string | null; now?: Date } = {}) {
    const callId = await calls.open(clinic.id, `live_test_${++n}`, callerNumber);
    const state = new CallState();
    const plans = new PlanQueue();
    const actions: ActionRecorder | undefined = opts.actions ?? (opts.record
      ? { record: (a) => calls.recordAction(clinic.id, callId, { tool: a.tool, argsRedacted: a.argsRedacted, result: a.result, taskRevision: a.revision, patientId: a.patientId }) }
      : undefined);
    const agent = new CallAgent(state, { clinic: opts.clinic ?? clinic, reloadClinic: opts.reload, callId, callerNumber, now: () => opts.now ?? NOW, channel: opts.channel, history: opts.history ?? null }, backend, plans, quietLogger, actions);
    let clock = 0;
    let delegations = 0;
    const delegate = async (steps: ScriptedStep[], planner?: Planner, emit?: Parameters<CallAgent['onDelegation']>[1]) => {
      const scripted = new ScriptedPlanner(steps);
      plans.queue.push(planner ?? scripted);
      const out = await agent.onDelegation(`item_${++delegations}`, emit);
      // errors are the refusal codes runTool returned, in call order
      return Object.assign(out, { errors: scripted.results.map((r) => r.data.error ?? null), results: scripted.results });
    };
    return {
      state, agent, callId,
      /** A whole caller turn, with timestamps that move forward like a real call. */
      caller: (text: string) => { clock += 1000; return agent.onCallerTranscript(text, clock, clock + 900); },
      assistant: (text: string) => { clock += 1000; agent.onAgentTranscript(text, clock, clock + 900); },
      /** The read-back of the change on the table, as the voice says it (its day and time), then any words after it. */
      readBack: (after = '') => { clock += 1000; agent.onAgentTranscript(`${state.pending!.readback}. ${after}`.trim(), clock, clock + 900); },
      /** GPT-Live delegates; the next scripted plan answers. */
      delegate,
      /**
       * A write that reads itself back first (CF1: a pet or patient added, a request): the step, and when it comes back
       * read back (confirm_action), the read-back said, the caller's yes, and the same step with caller_answer yes. Any
       * other result (a detail still missing, a pet already on file) is returned as it came.
       */
      confirm: async (step: ScriptedStep, yes = 'Yes.') => {
        const first = await delegate([step]);
        if (first.errors[0] !== 'confirm_action') return first;
        clock += 1000; agent.onAgentTranscript(String(first.results[0]!.data.say ?? ''), clock, clock + 900);
        clock += 1000; agent.onCallerTranscript(yes, clock, clock + 900);
        const args = (results: ToolResult[]) => ({ ...(typeof step.args === 'function' ? step.args(results) : step.args), caller_answer: 'yes' });
        return delegate([{ tool: step.tool, args }]);
      },
    };
  }
  return { t, backend, patientIds, call, sms, events, clinic };
}

/** The clinic with texting on, as once its texting registration is approved: confirmations go out only then. */
export const textingOn = (c: ClinicConfig): ClinicConfig => ({ ...c, texting: { ...Texting.parse({}), ...c.texting, enabled: true } });
