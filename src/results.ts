import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { CaseRuns } from './live.ts';
import { runs } from './live.ts';
import type { Measurement, Outcome } from './oracle.ts';
import type { Profile } from './profile.ts';
import { checkIdentity, idPattern, shaPattern } from './profile.ts';
import { requirements, REQUIREMENTS_DIGEST, sha256 } from './spec.ts';
import { caseApplies, suite } from './suite.ts';
import type { Role } from './wire.ts';

type Verdict = 'pass' | 'fail' | 'inconclusive';
export interface ResultRow {
  program: string;
  role: Role;
  commit: string;
  rule: string;
  verdict: Verdict;
  runs: number;
  date: string;
}
// Why an inconclusive row could not be decided, when the trials show it. The verdict stays
// "inconclusive"; the label explains it and lives in labels.json beside results.json.
export const rowLabels = ['not observable', 'not exercised', 'blocked', 'measured'] as const;
export type RowLabelKind = (typeof rowLabels)[number];
export interface RowLabel {
  program: string;
  role: Role;
  rule: string;
  label: RowLabelKind;
  // For "blocked": the failed rules this row's cases need.
  blocked_by?: string[];
  // For "not exercised", and for "measured" when a trial exited: the earliest exit, in seconds after the trial started.
  exits_after_seconds?: number;
  // For "measured": what each trial counted, for a rule that names no number to judge it by.
  measurements?: Measurement[];
}
export interface TestsIdentity {
  repository: string;
  commit: string;
  spec: string;
}
export interface Results {
  tests: TestsIdentity;
  results: ResultRow[];
}

function caseVerdict(test: CaseRuns, rule: string): Verdict | undefined {
  if (
    test.observe ||
    test.rounds.every((round) => round.status === 'not applicable' || round.status === 'observation')
  ) {
    return;
  }
  if (test.rounds.length !== runs) throw new Error('A verdict requires three trials');
  if (test.rounds.every((round) => round.status === 'passed')) return 'pass';
  if (
    test.rounds.every(
      (round) => round.status === 'failed' && (!round.failedRule || round.failedRule === rule),
    )
  )
    return 'fail';
  return 'inconclusive';
}

type TrialKind = 'untestable' | 'exited' | 'unexercised' | 'open';

function trialKind(round: Outcome): TrialKind {
  if (round.status === 'not testable') return 'untestable';
  if (round.status === 'not applicable') return 'unexercised';
  if (round.status !== 'inconclusive') return 'open';
  if (round.reason === 'program_exited') return 'exited';
  if (round.reason === 'not_exercised') return 'unexercised';
  if (round.reason === 'control_unavailable' && round.control?.reason === 'not_exercised') return 'unexercised';
  return 'open';
}

function blockedBy(test: CaseRuns, failed: ReadonlySet<string>): string[] | undefined {
  const fixture = suite.find((item) => item.name === test.case);
  const needs = fixture?.needs ?? [];
  const packets = fixture?.neededPackets ?? [];
  const missing = test.rounds.every((round) => round.status === 'inconclusive' &&
    round.reason === 'missing_witness' && packets.includes(round.label ?? ''));
  const blocking = needs.filter((rule) => failed.has(rule));
  return missing && blocking.length ? blocking : undefined;
}

// Labels follow the trials of the cases that did not pass: only "not testable" clauses left
// (not observable), the condition never arose because the program exited or did not take the
// stimulus (not exercised), or the packet to judge depends on a rule the program failed (blocked).
export function labelsFor(
  profile: Pick<Profile, 'name' | 'role'>,
  cases: readonly CaseRuns[],
  rows: readonly ResultRow[],
): RowLabel[] {
  const failed = new Set(rows.filter((row) => row.verdict === 'fail').map((row) => row.rule));
  const labels: RowLabel[] = [];
  for (const row of rows) {
    if (row.verdict !== 'inconclusive') continue;
    const base = { program: profile.name, role: profile.role, rule: row.rule };
    const ruleCases = cases.filter((test) => test.rules.includes(row.rule));
    // A measured row carries the counts of each trial that has them. A trial in which the program exited keeps
    // none; the earliest such exit is given beside the counts, and a row with no counts at all is not exercised.
    if (ruleCases.length && ruleCases.every((test) => suite.find((item) => item.name === test.case)?.measured)) {
      const rounds = ruleCases.flatMap((test) => test.rounds);
      const measurements = rounds.flatMap((round) => (round.measurement ? [round.measurement] : []));
      const exits = rounds.flatMap((round) => (round.exit ? [round.exit.at_seconds] : []));
      const exited = exits.length ? { exits_after_seconds: Math.min(...exits) } : {};
      if (measurements.length) labels.push({ ...base, label: 'measured', measurements, ...exited });
      else if (exits.length) labels.push({ ...base, label: 'not exercised', ...exited });
      continue;
    }
    const judged = cases.filter((test) => test.rules.includes(row.rule) && caseVerdict(test, row.rule) !== undefined);
    if (!judged.length) {
      // Every case of the rule found its condition absent (see rowsFor).
      labels.push({ ...base, label: 'not exercised' });
      continue;
    }
    const open = judged.filter((test) => caseVerdict(test, row.rule) === 'inconclusive');
    if (!open.length) continue;
    const kinds = open.flatMap((test) => test.rounds.map(trialKind));
    if (kinds.every((kind) => kind === 'untestable')) {
      labels.push({ ...base, label: 'not observable' });
      continue;
    }
    if (kinds.every((kind) => kind !== 'open')) {
      const exits = open.flatMap((test) => test.rounds.flatMap((round) =>
        trialKind(round) === 'exited' && round.exit ? [round.exit.at_seconds] : []));
      labels.push({
        ...base, label: 'not exercised', ...(exits.length ? { exits_after_seconds: Math.min(...exits) } : {}),
      });
      continue;
    }
    const blocking = open.map((test) => blockedBy(test, failed));
    if (blocking.every((rules) => rules !== undefined)) {
      labels.push({ ...base, label: 'blocked', blocked_by: [...new Set(blocking.flat())].sort() });
    }
  }
  return labels;
}

export function rowsFor(
  profile: Pick<Profile, 'name' | 'role' | 'commit'> &
    Partial<Pick<Profile, 'srt_endpoint' | 'srt_input' | 'address_families'>>,
  cases: readonly CaseRuns[],
  date: string,
): ResultRow[] {
  checkIdentity(profile.name, profile.role, profile.commit);
  const byRule = new Map<string, Verdict[]>();
  for (const test of cases) {
    const listed = suite.find((item) => item.name === test.case);
    if (listed && !caseApplies(listed, profile)) continue;
    for (const rule of test.rules) {
      if (!requirements.has(rule)) throw new Error(`Unknown rule ${rule}`);
      // A rule whose every applicable case found its condition absent keeps an inconclusive row.
      if ((!test.observe || listed?.measured) && !byRule.has(rule)) {
        byRule.set(rule, []);
      }
      const verdict = caseVerdict(test, rule);
      if (!verdict) continue;
      byRule.get(rule)!.push(verdict);
    }
  }
  return [...byRule.entries()].map(([rule, verdicts]) => ({
    program: profile.name,
    role: profile.role,
    commit: profile.commit,
    rule,
    verdict: verdicts.includes('fail')
      ? 'fail'
      : verdicts.length && verdicts.every((result) => result === 'pass')
        ? 'pass'
        : 'inconclusive',
    runs,
    date,
  }));
}

const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0;
function validMeasurement(value: unknown): value is Measurement {
  if (!value || typeof value !== 'object') return false;
  const m = value as Record<string, unknown>;
  return Object.keys(m).sort().join() === 'answered,answered_after_pause,drops_from_second,sent,slow_seconds' &&
    count(m.sent) && count(m.answered) && (m.drops_from_second === null || count(m.drops_from_second)) &&
    typeof m.answered_after_pause === 'boolean' && Array.isArray(m.slow_seconds) && m.slow_seconds.every(count);
}
const copyMeasurement = (m: Measurement): Measurement => ({
  sent: m.sent, answered: m.answered, drops_from_second: m.drops_from_second,
  answered_after_pause: m.answered_after_pause, slow_seconds: [...m.slow_seconds],
});

const labelKey = (label: RowLabel) => [label.program, label.role, label.rule].join('\0');

// Labels name inconclusive rows of the results they sit beside, once each, and nothing else.
export function formatLabels(
  identity: TestsIdentity, resultsSha256: string, rows: readonly ResultRow[], labels: readonly RowLabel[],
): string {
  if (!/^[a-f0-9]{64}$/.test(resultsSha256)) throw new Error('Expected the digest of results.json');
  const verdicts = new Map(rows.map((row) => [key(row), row.verdict]));
  const seen = new Set<string>();
  const sorted = labels.map((entry) => {
    const { program, role, rule, label, blocked_by: blocked, exits_after_seconds: exits, measurements } = entry;
    const failed = (other: string) => verdicts.get([program, role, other].join('\0')) === 'fail';
    if (
      verdicts.get(labelKey(entry)) !== 'inconclusive' || seen.has(labelKey(entry)) ||
      !rowLabels.includes(label) ||
      (blocked !== undefined) !== (label === 'blocked') ||
      (blocked !== undefined && (
        !Array.isArray(blocked) || !blocked.length || blocked.some((other) => !failed(other)) ||
        blocked.some((other, index) => index > 0 && other <= blocked[index - 1])
      )) ||
      (exits !== undefined && ((label !== 'not exercised' && label !== 'measured') || typeof exits !== 'number' || !Number.isFinite(exits) || exits < 0)) ||
      (measurements !== undefined) !== (label === 'measured') ||
      (measurements !== undefined && (!Array.isArray(measurements) || !measurements.length || !measurements.every(validMeasurement)))
    ) throw new Error('Invalid or duplicate row label');
    seen.add(labelKey(entry));
    return {
      program, role, rule, label,
      ...(blocked ? { blocked_by: [...blocked] } : {}),
      ...(exits !== undefined ? { exits_after_seconds: exits } : {}),
      ...(measurements ? { measurements: measurements.map(copyMeasurement) } : {}),
    };
  }).sort((a, b) => (labelKey(a) < labelKey(b) ? -1 : labelKey(a) > labelKey(b) ? 1 : 0));
  const tests = testsIdentity(identity.repository, identity.commit);
  if (identity.spec !== tests.spec) throw new Error('Labels spec digest mismatch');
  return JSON.stringify({ tests, results_sha256: resultsSha256, labels: sorted }, null, 2) + '\n';
}

export async function writeLabels(
  path: string, identity: TestsIdentity, resultsSha256: string, rows: readonly ResultRow[], labels: readonly RowLabel[],
): Promise<void> {
  const content = formatLabels(identity, resultsSha256, rows, labels);
  await writeFile(path, content, { mode: 0o600 });
  await writeFile(path + '.sha256', `${sha256(content)}  ${basename(path)}\n`, { mode: 0o600 });
}

export function testsIdentity(repository: string, commit: string): TestsIdentity {
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('Expected the HTTPS GitHub test repository URL');
  }
  if (!shaPattern.test(commit)) throw new Error('Expected the full Git commit of the tests');
  return { repository, commit, spec: REQUIREMENTS_DIGEST };
}

const key = (row: ResultRow) => [row.program, row.role, row.rule].join('\0');
const compare = (a: ResultRow, b: ResultRow) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

export function formatResults(identity: TestsIdentity, rows: ResultRow[]): string {
  const keys = new Set<string>();
  if (identity.spec !== REQUIREMENTS_DIGEST) throw new Error('Results spec digest mismatch');
  testsIdentity(identity.repository, identity.commit);
  const sorted = rows
    .map((row) => {
      const { program, role, commit, rule, verdict, runs: count, date } = row;
      if (
        !idPattern.test(program) ||
        !['sender', 'receiver'].includes(role) ||
        !shaPattern.test(commit) ||
        !requirements.has(rule) ||
        !['pass', 'fail', 'inconclusive'].includes(verdict) ||
        count !== runs ||
        typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        keys.has(key(row))
      ) {
        throw new Error('Invalid or duplicate result row');
      }
      checkIdentity(program, role, commit);
      keys.add(key(row));
      return { program, role, commit, rule, verdict, runs: count, date };
    })
    .sort(compare);
  const tests = testsIdentity(identity.repository, identity.commit);
  return JSON.stringify({ tests, results: sorted }, null, 2) + '\n';
}

export async function writeResults(
  path: string,
  identity: TestsIdentity,
  rows: ResultRow[],
): Promise<void> {
  const content = formatResults(identity, rows);
  await writeFile(path, content, { mode: 0o600 });
  await writeFile(path + '.sha256', `${sha256(content)}  ${basename(path)}\n`, { mode: 0o600 });
}
