import { readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { checkCoverage } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import { testsIdentity, writeResults } from '../src/results.ts';
import type { ResultRow, Results, TestsIdentity } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';
import { declaration, plan } from './ci-plan.ts';
import { readChecked, remainingGroups, verifyProgramRows, writeWeeklyResults } from './ci-reuse.ts';

async function verifyShard(
  packageRoot: string, programs: string[], text: string, expected?: TestsIdentity,
): Promise<Results> {
  const pack: { result: Results; coverage: ProfileCoverage[] } = JSON.parse(text);
  const { tests, results } = pack.result;
  if (expected && (tests.repository !== expected.repository || tests.commit !== expected.commit || tests.spec !== expected.spec)) {
    throw new Error('Results refer to different test identities');
  }
  const declarations = await Promise.all(programs.map((id) => declaration(packageRoot, id)));
  const roles = declarations.flatMap((program) => program.roles.map((role) => ({ program: program.id, role })));
  checkCoverage(roles, pack.coverage);
  await verifyProgramRows(packageRoot, declarations, results, tests);
  return pack.result;
}

export async function mergeShards(packageRoot: string, shardRoot: string, output: string): Promise<void> {
  const shards = await plan(packageRoot);
  const rows: ResultRow[] = [];
  let identity: TestsIdentity | undefined;
  for (const { shard, programs } of shards) {
    const { text } = await readChecked(join(shardRoot, `shard-${shard}`, 'shard.json'));
    const verified = await verifyShard(packageRoot, programs, text, identity);
    identity = verified.tests;
    rows.push(...verified.results);
  }
  if (!identity) throw new Error('Expected at least one result shard');
  await writeResults(output, identity, rows);
}

interface WeeklyInputs {
  identity: TestsIdentity;
  reused: ResultRow[];
  successfulJobs: string[];
  packed: Record<string, string | undefined>;
}

interface WorkflowJob {
  id: number;
  name: string;
  run_attempt: number;
  conclusion: string | null;
}

export function successfulShardJobs(pages: { jobs: WorkflowJob[] }[]): string[] {
  const latest = new Map<string, WorkflowJob>();
  for (const { jobs } of pages) {
    for (const job of jobs) {
      if (!/^Conformance shard [1-9]\d*$/.test(job.name)) continue;
      const previous = latest.get(job.name);
      if (
        !previous || job.run_attempt > previous.run_attempt ||
        (job.run_attempt === previous.run_attempt && job.id > previous.id)
      ) latest.set(job.name, job);
    }
  }
  return [...latest.values()].filter((job) => job.conclusion === 'success').map((job) => job.name).sort();
}

export async function mergeWeekly(packageRoot: string, output: string, input: WeeklyInputs): Promise<string[]> {
  const { identity, reused, successfulJobs, packed } = input;
  const groups = await plan(packageRoot);
  const programs = await Promise.all(groups.flatMap((group) => group.programs.map((id) => declaration(packageRoot, id))));
  const reusedPrograms = new Set(reused.map((row) => row.program));
  await verifyProgramRows(packageRoot, programs.filter(({ id }) => reusedPrograms.has(id)), reused, identity);
  const rows = [...reused];
  for (const { shard, programs: group } of remainingGroups(groups, reused)) {
    if (!successfulJobs.includes(`Conformance shard ${shard}`)) continue;
    try {
      const match = /^([a-f0-9]{64}):([A-Za-z0-9+/]+={0,2})$/.exec(packed[`SHARD_${shard}`] ?? '');
      if (!match) throw new Error('Missing or malformed shard output');
      const [, digest, encoded] = match;
      const data = Buffer.from(encoded, 'base64');
      if (sha256(data) !== digest) throw new Error('Shard digest mismatch');
      const verified = await verifyShard(packageRoot, group, data.toString('utf8'), identity);
      rows.push(...verified.results);
    } catch {
      // Report only the shard ID. The invalid input could contain arbitrary text.
      console.warn(`::warning::Could not verify conformance shard ${shard}`);
    }
  }
  return writeWeeklyResults(packageRoot, programs, output, identity, rows);
}

if (import.meta.main) {
  const [shardRoot, output] = process.argv.slice(2);
  if (!shardRoot || !output) throw new Error('Expected shard directory or --weekly and results file');
  if (shardRoot === '--weekly') {
    if (!process.env.REUSED) throw new Error('Missing weekly plan');
    const reused = JSON.parse(gunzipSync(Buffer.from(process.env.REUSED, 'base64')).toString('utf8'));
    const successfulJobs = successfulShardJobs(JSON.parse(readFileSync(0, 'utf8')));
    const identity = testsIdentity(`https://github.com/${process.env.GITHUB_REPOSITORY}`, process.env.GITHUB_SHA ?? '');
    const notRun = await mergeWeekly('programs', output, { identity, reused, successfulJobs, packed: process.env });
    if (notRun.length && process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `Programs without verified results: ${notRun.join(', ')}\n`);
    }
  } else {
    await mergeShards('programs', shardRoot, output);
  }
}
