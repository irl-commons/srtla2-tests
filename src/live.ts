import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';
import { Loopback } from './loopback.ts';
import { assess, Inconclusive, missingControl, scrubPaths } from './oracle.ts';
import type { Case, Outcome } from './oracle.ts';
import { startProgram, waitForProgram } from './program.ts';
import { checkBinary } from './profile.ts';
import type { Profile } from './profile.ts';
import { vectors } from './spec.ts';
import { caseApplies, paddingPairs, paddingTrialVerdict, reactionPairs, reactionVerdict, suite } from './suite.ts';

export const runs = 3;
export const eventLoopLimitNs = 50_000_000;
// A trial vetoed only for host timing is run again, within these limits.
export const extraAttemptsPerCase = 3;
export const retriesPerProfile = 24;

export interface Attempt extends Outcome {
  counted: boolean;
}

export interface CaseRuns {
  readonly case: string;
  readonly rules: readonly string[];
  readonly rounds: readonly Outcome[];
  readonly attempts?: readonly Attempt[];
  readonly observe?: boolean;
}

export function matchesRole(profile: Profile): Case[] {
  return suite.filter((test) => test.role === profile.role);
}

const pairArms = new Set<string>(Object.values(paddingPairs).flat());

export function withTimingGuard(outcome: Outcome, maxEventLoopDelayNs?: number): Outcome {
  if (maxEventLoopDelayNs === undefined) return outcome;
  if (
    maxEventLoopDelayNs > eventLoopLimitNs &&
    // A measured absence (not applicable) is as timing-dependent as a pass.
    (outcome.status === 'passed' || outcome.status === 'failed' || outcome.status === 'not testable' ||
      outcome.status === 'not applicable')
  ) {
    return {
      ...outcome,
      status: 'inconclusive',
      detail: 'Host timing exceeded the trial margin',
      reason: 'event_loop_delay',
      maxEventLoopDelayNs,
    };
  }
  return { ...outcome, maxEventLoopDelayNs };
}

// Reasons that come from the test host or harness, not from the program: a late harness step, a
// harness socket failure, or an event-loop stall. Such a trial is run again, whatever it showed.
export const harnessReasons: ReadonlySet<string> = new Set(['event_loop_delay', 'fixture_timing', 'transport_error']);

export function hostVetoed({ reason, control }: Pick<Outcome, 'reason' | 'control'>): boolean {
  return harnessReasons.has(reason ?? '') ||
    (reason === 'control_unavailable' && harnessReasons.has(control?.reason ?? ''));
}

// Clean attempts count first; vetoed attempts fill the remaining places only when too few are clean.
export function countAttempts<T extends Pick<Outcome, 'reason' | 'control'>>(attempts: readonly T[]): boolean[] {
  let vetoedPlaces = Math.max(0, runs - attempts.filter((attempt) => !hostVetoed(attempt)).length);
  return attempts.map((attempt) => !hostVetoed(attempt) || vetoedPlaces-- > 0);
}

export async function collectAttempts(
  run: (attempt: number) => Promise<Outcome>,
  budget: { retries: number },
): Promise<Attempt[]> {
  const outcomes: Outcome[] = [];
  let clean = 0;
  while (clean < runs && outcomes.length < runs + extraAttemptsPerCase) {
    if (outcomes.length >= runs) {
      if (budget.retries <= 0) break;
      budget.retries--;
    }
    const outcome = await run(outcomes.length + 1);
    outcomes.push(outcome);
    if (!hostVetoed(outcome)) clean++;
  }
  const counted = countAttempts(outcomes);
  return outcomes.map((outcome, index) => ({ ...outcome, counted: counted[index] }));
}

async function trial(test: Case, profile: Profile, control?: Outcome): Promise<Outcome> {
  if (test.control && control?.status !== 'passed') {
    return missingControl(control);
  }
  if (!caseApplies(test, profile)) {
    return { status: 'not applicable', detail: 'Program owns its SRT endpoint' };
  }
  const links = test.links ?? 2;
  if (links > (profile.links ?? 2))
    return { status: 'inconclusive', detail: 'Required link unavailable', reason: 'links_unavailable' };
  if (!profile.launcher) await checkBinary(profile);
  const scratch = await mkdtemp(join(tmpdir(), 'srtla-trial-'));
  try {
    const wire = await Loopback.open(test.role, links, profile.srt_session, test.family ?? 'ipv4');
    try {
      const program = await startProgram(profile, wire, scratch, links);
      const running = () => program.child.exitCode === null && program.child.signalCode === null;
      let exitedAt: number | undefined;
      program.child.once('exit', () => (exitedAt ??= wire.elapsed()));
      try {
        if (!(await waitForProgram(program, profile, wire))) {
          return running()
            ? { status: 'inconclusive', detail: 'Startup did not reach ready state', reason: 'not_ready' }
            : {
                status: 'inconclusive',
                detail: 'Program exited before ready',
                reason: 'program_exited',
                ...(exitedAt !== undefined ? { exit: { at_seconds: Number(exitedAt.toFixed(3)), step: 'startup' } } : {}),
              };
        }
        const delay = monitorEventLoopDelay({ resolution: 10 });
        delay.enable();
        try {
          const outcome = await assess(test, wire, vectors, { control, running, exitedAt: () => exitedAt });
          return withTimingGuard(outcome, delay.count ? delay.max : undefined);
        } finally {
          delay.disable();
        }
      } finally {
        await program.stop();
      }
    } finally {
      await wire.close();
    }
  } catch (error) {
    if (error instanceof Inconclusive) return { status: 'inconclusive', detail: error.message, reason: error.reason };
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export const detailLimit = 400;

// Keeps what explains a trial that did not pass, without paths, traces or program output.
export function clip(text: string, limit = detailLimit): string {
  const clean = scrubPaths(text);
  return clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean;
}

// What a trial keeps after the run. The reaction stays, because the FMT-03 pairs compare it.
export function summary(
  { status, detail, label, step, exit, reason, failedRule, maxEventLoopDelayNs, reaction, measurement }: Outcome,
): Outcome {
  const explained = status !== 'passed' && status !== 'observation';
  return {
    status,
    detail: explained ? clip(detail) : '',
    ...(explained && label !== undefined ? { label: clip(label, 200) } : {}),
    ...(step !== undefined ? { step: clip(step, 80) } : {}),
    ...(exit ? { exit: { at_seconds: exit.at_seconds, step: exit.step === null ? null : clip(exit.step, 80) } } : {}),
    reason,
    failedRule,
    maxEventLoopDelayNs,
    ...(reaction ? { reaction } : {}),
    ...(measurement ? { measurement } : {}),
  };
}

function receipt(outcome: Outcome): Outcome {
  return {
    ...outcome,
    detail: scrubPaths(outcome.detail),
    ...(outcome.label !== undefined ? { label: scrubPaths(outcome.label) } : {}),
    ...(outcome.control ? { control: receipt(outcome.control) } : {}),
  };
}

// Receipts go to a new private folder, or into a map keyed by receipt filename.
export type ReceiptSink = string | Map<string, string>;

export async function runCases(
  profile: Profile,
  receipts?: ReceiptSink,
  only?: readonly string[],
): Promise<CaseRuns[]> {
  const wanted = new Set(only);
  for (const [pair, arms] of Object.entries(paddingPairs)) {
    if (wanted.delete(pair) || arms.some((arm) => wanted.has(arm))) for (const arm of arms) wanted.add(arm);
  }
  const tests = matchesRole(profile).filter((test) => wanted.size === 0 || wanted.has(test.name));
  if (!tests.length || (wanted.size && wanted.size !== tests.length))
    throw new Error('Unknown case for this role');
  if (typeof receipts === 'string') await mkdir(receipts, { mode: 0o700 });
  const result = [];
  const byName = new Map<string, CaseRuns>();
  const budget = { retries: retriesPerProfile };
  for (const test of tests) {
    const attempts = await collectAttempts(async (attempt) => {
      const control = test.control
        ? await trial({ ...test, observe: false, control: undefined, play: test.control }, profile)
        : undefined;
      const outcome = await trial(test, profile, control);
      const file = `${test.name}.${attempt}.json`;
      const text = JSON.stringify(receipt(outcome), null, 2) + '\n';
      if (typeof receipts === 'string') await writeFile(join(receipts, file), text, { mode: 0o600, flag: 'wx' });
      else receipts?.set(file, text);
      const note = hostVetoed(outcome) ? ' (test host or harness, run again if the limits allow)' : '';
      console.error(`${profile.name}.${profile.role} ${test.name} attempt ${attempt} ${outcome.status}${note}`);
      return { ...summary(outcome), ...(control ? { control: summary(control) } : {}) };
    }, budget);
    const rounds = attempts.filter((attempt) => attempt.counted);
    const record = { case: test.name, rules: test.rules, rounds, attempts, observe: test.observe };
    byName.set(test.name, record);
    result.push(
      pairArms.has(test.name)
        ? { ...record, rules: test.rules.filter((rule) => rule !== 'FMT-03') }
        : record,
    );
  }
  return [...result, ...pairRecords(byName)];
}

// FMT-03 pair verdicts from the counted rounds of both arms.
export function pairRecords(byName: ReadonlyMap<string, Pick<CaseRuns, 'rounds'>>): CaseRuns[] {
  const result: CaseRuns[] = [];
  for (const [name, [bare, padded]] of Object.entries(paddingPairs)) {
    const armA = byName.get(bare);
    const armB = byName.get(padded);
    if (!armA || !armB) continue;
    if (reactionPairs.has(name)) {
      result.push({
        case: name,
        rules: ['FMT-03'],
        rounds: armA.rounds.map((round, index) => reactionVerdict(round, armB.rounds[index])),
      });
      continue;
    }
    const status = paddingTrialVerdict(
      armA.rounds.map((round) => round.status),
      armB.rounds.map((round) => round.status),
    );
    result.push({
      case: name,
      rules: ['FMT-03'],
      rounds: armA.rounds.map(() => ({ status, detail: '' })),
    });
  }
  return result;
}
