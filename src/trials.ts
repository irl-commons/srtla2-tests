import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProfileKey } from './coverage.ts';
import { clip, countAttempts, detailLimit, eventLoopLimitNs, extraAttemptsPerCase, hostVetoed, retriesPerProfile, runs } from './live.ts';
import type { CaseRuns } from './live.ts';
import { inconclusiveReasons } from './oracle.ts';
import type { InconclusiveReason, Outcome, Status } from './oracle.ts';
import type { TestsIdentity } from './results.ts';
import { sha256 } from './spec.ts';
import { suite } from './suite.ts';

interface TrialDiagnostic {
  status: Status;
  reason: InconclusiveReason | null;
  max_event_loop_delay_ns: number | null;
  // For a trial that did not pass: the expectation that decided it and the scrubbed outcome text.
  label?: string | null;
  detail?: string | null;
  // The last read window, and for an exited program the exit time and the window open then.
  step?: string | null;
  exit_seconds?: number | null;
  exit_step?: string | null;
}

interface TrialWithControl extends TrialDiagnostic {
  counted: boolean;
  control?: TrialDiagnostic;
}

export interface ProfileTrials extends ProfileKey {
  cases: Record<string, TrialWithControl[]>;
}

function summarize(outcome: Outcome): TrialDiagnostic {
  const explained = outcome.status !== 'passed' && outcome.status !== 'observation';
  return {
    status: outcome.status,
    reason: outcome.reason ?? null,
    max_event_loop_delay_ns: outcome.maxEventLoopDelayNs ?? null,
    label: explained && outcome.label ? clip(outcome.label, 200) : null,
    detail: explained && outcome.detail ? clip(outcome.detail) : null,
    step: outcome.step ? clip(outcome.step, 80) : null,
    exit_seconds: outcome.exit?.at_seconds ?? null,
    exit_step: outcome.exit?.step ? clip(outcome.exit.step, 80) : null,
  };
}

function attemptsOf(record: CaseRuns) {
  return record.attempts ?? record.rounds.map((round) => ({ ...round, counted: true }));
}

const asOutcome = ({ reason, control }: TrialWithControl) => ({
  reason: reason ?? undefined,
  control: control ? { status: control.status, detail: '', reason: control.reason ?? undefined } : undefined,
});

// Attempts stop at three clean trials, at the case limit or when the profile has no re-runs left
// (cases run in suite order), and the counted ones follow countAttempts.
function checkAttempts(trials: readonly TrialWithControl[], retriesLeft: number): number {
  const vetoed = trials.map((trial) => hostVetoed(asOutcome(trial)));
  const clean = vetoed.filter((veto) => !veto).length;
  const cleanBeforeLast = vetoed.slice(0, -1).filter((veto) => !veto).length;
  const expected = countAttempts(trials.map(asOutcome));
  const used = trials.length - runs;
  if (
    trials.length > runs + extraAttemptsPerCase ||
    used > retriesLeft ||
    (trials.length > runs && cleanBeforeLast >= runs) ||
    (clean < runs && trials.length < runs + extraAttemptsPerCase && used < retriesLeft) ||
    trials.some((trial, index) => trial.counted !== expected[index])
  ) throw new Error('Invalid case attempts');
  return used;
}

// A trial runs only after its fresh control passed; otherwise it records the missing control.
function checkControl(trial: TrialDiagnostic, control: TrialDiagnostic): void {
  if (control.status === 'passed') return;
  const mirrored = control.status === 'not applicable' || control.status === 'not testable';
  if (
    trial.status !== (mirrored ? control.status : 'inconclusive') ||
    trial.reason !== (mirrored ? null : 'control_unavailable')
  ) throw new Error('Invalid trial diagnostic');
}

export function diagnosticsFor(profile: ProfileKey, cases: readonly CaseRuns[]): ProfileTrials {
  const direct = new Map(cases.map((test) => [test.case, test]));
  return {
    ...profile,
    cases: Object.fromEntries(suite.filter((test) => test.role === profile.role).map((test) => [
      test.name,
      attemptsOf(direct.get(test.name)!).map((trial) => ({
        ...summarize(trial),
        counted: trial.counted,
        ...(trial.control ? { control: summarize(trial.control) } : {}),
      })),
    ])),
  };
}

const statuses = new Set<Status>(['passed', 'failed', 'inconclusive', 'not testable', 'not applicable', 'observation']);
const reasons = new Set(inconclusiveReasons);

const text = (value: unknown, limit: number) =>
  value === null || (typeof value === 'string' && value.length > 0 && value.length <= limit && clip(value, limit) === value);

function trialDiagnostic(input: unknown): TrialDiagnostic {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid trial diagnostic');
  const {
    status, reason, max_event_loop_delay_ns: delay, label = null, detail = null, step = null,
    exit_seconds: exitSeconds = null, exit_step: exitStep = null,
  } = input as TrialDiagnostic;
  const explained = status !== 'passed' && status !== 'observation';
  if (
    (explained && (!text(label, 200) || !text(detail, detailLimit))) || !text(step, 80) || !text(exitStep, 80) ||
    (exitSeconds !== null && (typeof exitSeconds !== 'number' || !Number.isFinite(exitSeconds) || exitSeconds < 0)) ||
    ((exitSeconds !== null || exitStep !== null) && reason !== 'program_exited') ||
    (exitStep !== null && exitSeconds === null) ||
    !statuses.has(status) ||
    (status === 'inconclusive' ? reason === null || !reasons.has(reason) : reason !== null) ||
    (delay !== null && (!Number.isSafeInteger(delay) || delay < 0)) ||
    (reason === 'event_loop_delay' && (delay === null || delay <= eventLoopLimitNs)) ||
    ((status === 'passed' || status === 'failed' || status === 'not testable' || status === 'not applicable') &&
      delay !== null && delay > eventLoopLimitNs)
  ) throw new Error('Invalid trial diagnostic');
  // A passed trial or an observation carries no explanation; anything there is dropped.
  return {
    status, reason, max_event_loop_delay_ns: delay,
    label: explained ? label : null, detail: explained ? detail : null, step,
    exit_seconds: exitSeconds, exit_step: exitStep,
  };
}

export function verifyProfileTrials(expected: ProfileKey, input: unknown): ProfileTrials {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Missing profile trials');
  const { program, role, cases } = input as ProfileTrials;
  const tests = suite.filter((test) => test.role === expected.role);
  if (program !== expected.program || role !== expected.role ||
      !cases || typeof cases !== 'object' || Array.isArray(cases) ||
      Object.keys(cases).length !== tests.length) throw new Error('Incomplete profile trials');

  const checked: ProfileTrials['cases'] = {};
  let retriesLeft = retriesPerProfile;
  for (const test of tests) {
    const trials = cases[test.name];
    if (!Array.isArray(trials) || trials.length < runs) throw new Error('Incomplete case diagnostics');
    checked[test.name] = trials.map((trial) => {
      if (!trial || typeof trial.counted !== 'boolean') throw new Error('Invalid trial diagnostic');
      const current = { ...trialDiagnostic(trial), counted: trial.counted };
      if (!test.control) return current;
      const control = trialDiagnostic(trial.control);
      checkControl(current, control);
      return { ...current, control };
    });
    retriesLeft -= checkAttempts(checked[test.name], retriesLeft);
  }
  return { program, role, cases: checked };
}

export async function writeTrialDiagnostics(
  directory: string,
  identity: TestsIdentity,
  resultsDigest: string,
  profiles: ProfileTrials[],
): Promise<void> {
  profiles.sort((a, b) => a.program.localeCompare(b.program, 'en') || a.role.localeCompare(b.role));
  const content = JSON.stringify({
    tests: identity, results_sha256: resultsDigest, event_loop_limit_ns: eventLoopLimitNs,
    extra_attempts_per_case: extraAttemptsPerCase, retries_per_profile: retriesPerProfile, profiles,
  }, null, 2) + '\n';
  const path = join(directory, 'trials.json');
  await writeFile(path, content, { mode: 0o600 });
  await writeFile(path + '.sha256', `${sha256(content)}  trials.json\n`, { mode: 0o600 });
}
