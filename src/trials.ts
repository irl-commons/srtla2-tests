import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProfileKey } from './coverage.ts';
import { eventLoopLimitNs, runs } from './live.ts';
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
}

interface TrialWithControl extends TrialDiagnostic {
  control?: TrialDiagnostic;
}

export interface ProfileTrials extends ProfileKey {
  cases: Record<string, TrialWithControl[]>;
}

function summarize(outcome: Outcome): TrialDiagnostic {
  return {
    status: outcome.status,
    reason: outcome.reason ?? null,
    max_event_loop_delay_ns: outcome.maxEventLoopDelayNs ?? null,
  };
}

export function diagnosticsFor(profile: ProfileKey, cases: readonly CaseRuns[]): ProfileTrials {
  const direct = new Map(cases.map((test) => [test.case, test.rounds]));
  return {
    ...profile,
    cases: Object.fromEntries(suite.filter((test) => test.role === profile.role).map((test) => [
      test.name,
      direct.get(test.name)!.map((trial) => ({
        ...summarize(trial),
        ...(trial.control ? { control: summarize(trial.control) } : {}),
      })),
    ])),
  };
}

const statuses = new Set<Status>(['passed', 'failed', 'inconclusive', 'not testable', 'not applicable', 'observation']);
const reasons = new Set(inconclusiveReasons);

function trialDiagnostic(input: unknown): TrialDiagnostic {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid trial diagnostic');
  const { status, reason, max_event_loop_delay_ns: delay } = input as TrialDiagnostic;
  if (
    !statuses.has(status) ||
    (status === 'inconclusive' ? reason === null || !reasons.has(reason) : reason !== null) ||
    (delay !== null && (!Number.isSafeInteger(delay) || delay < 0)) ||
    (reason === 'event_loop_delay' && (delay === null || delay <= eventLoopLimitNs)) ||
    ((status === 'passed' || status === 'failed' || status === 'not testable') &&
      delay !== null && delay > eventLoopLimitNs)
  ) throw new Error('Invalid trial diagnostic');
  return { status, reason, max_event_loop_delay_ns: delay };
}

export function verifyProfileTrials(expected: ProfileKey, input: unknown): ProfileTrials {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Missing profile trials');
  const { program, role, cases } = input as ProfileTrials;
  const tests = suite.filter((test) => test.role === expected.role);
  if (program !== expected.program || role !== expected.role ||
      !cases || typeof cases !== 'object' || Array.isArray(cases) ||
      Object.keys(cases).length !== tests.length) throw new Error('Incomplete profile trials');

  const checked: ProfileTrials['cases'] = {};
  for (const test of tests) {
    const trials = cases[test.name];
    if (!Array.isArray(trials) || trials.length !== runs) throw new Error('Incomplete case diagnostics');
    checked[test.name] = trials.map((trial) => {
      const current = trialDiagnostic(trial);
      if (!test.control) return current;
      return { ...current, control: trialDiagnostic(trial.control) };
    });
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
    tests: identity, results_sha256: resultsDigest, event_loop_limit_ns: eventLoopLimitNs, profiles,
  }, null, 2) + '\n';
  const path = join(directory, 'trials.json');
  await writeFile(path, content, { mode: 0o600 });
  await writeFile(path + '.sha256', `${sha256(content)}  trials.json\n`, { mode: 0o600 });
}
