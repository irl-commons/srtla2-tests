import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { CaseRuns } from './live.ts';
import { runs } from './live.ts';
import type { Profile } from './profile.ts';
import { checkIdentity, idPattern, shaPattern } from './profile.ts';
import { requirements, REQUIREMENTS_DIGEST, sha256 } from './spec.ts';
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

export function rowsFor(
  profile: Pick<Profile, 'name' | 'role' | 'commit'>,
  cases: readonly CaseRuns[],
  date: string,
): ResultRow[] {
  checkIdentity(profile.name, profile.role, profile.commit);
  const byRule = new Map<string, Verdict[]>();
  for (const test of cases) {
    for (const rule of test.rules) {
      const verdict = caseVerdict(test, rule);
      if (!verdict) continue;
      if (!requirements.has(rule)) throw new Error(`Unknown rule ${rule}`);
      if (!byRule.has(rule)) byRule.set(rule, []);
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
      : verdicts.every((result) => result === 'pass')
        ? 'pass'
        : 'inconclusive',
    runs,
    date,
  }));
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
