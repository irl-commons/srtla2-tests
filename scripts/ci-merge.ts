import { existsSync, readFileSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { checkCoverage } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import { formatLabels, testsIdentity, writeLabels, writeResults } from '../src/results.ts';
import type { ResultRow, Results, RowLabel, TestsIdentity } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';
import { verifyProfileTrials, writeTrialDiagnostics } from '../src/trials.ts';
import type { ProfileTrials } from '../src/trials.ts';
import { declaration, plan } from './ci-plan.ts';
import type { Declaration } from './ci-plan.ts';
import { readChecked, remainingGroups, verifyProgramRows, writeWeeklyResults } from './ci-reuse.ts';

async function verifyShard(
  packageRoot: string, programs: string[], text: string, expected?: TestsIdentity,
): Promise<{ result: Results; labels: RowLabel[]; trials?: ProfileTrials[] }> {
  const pack: { result: Results; labels?: RowLabel[]; coverage: ProfileCoverage[]; trials?: ProfileTrials[] } =
    JSON.parse(text);
  const { tests, results } = pack.result;
  if (expected && (tests.repository !== expected.repository || tests.commit !== expected.commit || tests.spec !== expected.spec)) {
    throw new Error('Results refer to different test identities');
  }
  const declarations = await Promise.all(programs.map((id) => declaration(packageRoot, id)));
  const roles = declarations.flatMap((program) => program.roles.map((role) => ({ program: program.id, role })));
  checkCoverage(roles, pack.coverage);
  await verifyProgramRows(packageRoot, declarations, results, tests);
  const labels = pack.labels ?? [];
  if (!Array.isArray(labels)) throw new Error('Invalid shard row labels');
  formatLabels(tests, '0'.repeat(64), results, labels);
  if (pack.trials === undefined) return { result: pack.result, labels };
  const trials = pack.trials;
  if (!Array.isArray(trials) || trials.length !== roles.length) throw new Error('Incomplete shard diagnostics');
  return {
    result: pack.result,
    labels,
    trials: roles.map((profile) => verifyProfileTrials(profile, trials.find((entry) =>
      entry?.program === profile.program && entry.role === profile.role))),
  };
}

export async function mergeShards(packageRoot: string, shardRoot: string, output: string): Promise<void> {
  const shards = await plan(packageRoot);
  const rows: ResultRow[] = [];
  const labels: RowLabel[] = [];
  let identity: TestsIdentity | undefined;
  for (const { shard, programs, runner } of shards) {
    // A Windows or macOS shard comes from its own runner and may not be here.
    if (runner && !existsSync(join(shardRoot, `shard-${shard}`, 'shard.json'))) continue;
    const { text } = await readChecked(join(shardRoot, `shard-${shard}`, 'shard.json'));
    const verified = await verifyShard(packageRoot, programs, text, identity);
    identity = verified.result.tests;
    rows.push(...verified.result.results);
    labels.push(...verified.labels);
  }
  if (!identity) throw new Error('Expected at least one result shard');
  await writeResults(output, identity, rows);
  const { digest } = await readChecked(output);
  await writeLabels(join(dirname(output), 'labels.json'), identity, digest, rows, labels);
}

interface WeeklyInputs {
  identity: TestsIdentity;
  reused: ResultRow[];
  reusedLabels?: RowLabel[];
  successfulJobs: string[];
  packed: Record<string, string | undefined>;
}

const maxShardBytes = 4 * 1024 * 1024;
const maxEnvironmentStringBytes = 128 * 1024;

function packText(text: string): string | undefined {
  if (Buffer.byteLength(text) > maxShardBytes) return;
  const packed = `${sha256(text)}:${gzipSync(text).toString('base64')}`;
  return Buffer.byteLength(`SHARD_1=${packed}\0`) <= maxEnvironmentStringBytes ? packed : undefined;
}

// Trial explanations are diagnostics. When a shard would not fit, they are dropped (details
// first, then labels) before the verified rows are put at risk; the receipts keep them.
function withoutExplanations(text: string, fields: readonly string[]): string {
  const pack = JSON.parse(text);
  for (const profile of Array.isArray(pack.trials) ? pack.trials : []) {
    for (const trials of Object.values(profile?.cases ?? {})) {
      for (const trial of Array.isArray(trials) ? trials : []) {
        for (const entry of [trial, trial?.control]) {
          if (entry && typeof entry === 'object') for (const field of fields) if (field in entry) entry[field] = null;
        }
      }
    }
  }
  return JSON.stringify(pack);
}

export function packWeeklyShard(text: string): string {
  if (Buffer.byteLength(text) > maxShardBytes) throw new Error('Shard is too large to merge');
  for (const fields of [[], ['detail'], ['detail', 'label']]) {
    const packed = packText(fields.length ? withoutExplanations(text, fields) : text);
    if (packed) {
      if (fields.length) console.warn(`::warning::Shard trial ${fields.join(' and ')} fields dropped to fit the merge`);
      return packed;
    }
  }
  throw new Error('Compressed shard exceeds the Linux environment string limit');
}

interface WorkflowJob {
  id: number;
  name: string;
  run_attempt: number;
  conclusion: string | null;
}

// The shard jobs that succeeded, as "Conformance shard N". A Windows or macOS shard also has its
// runner in the job name, in brackets.
export function successfulShardJobs(pages: { jobs: WorkflowJob[] }[]): string[] {
  const latest = new Map<string, WorkflowJob>();
  for (const { jobs } of pages) {
    for (const job of jobs) {
      const name = /^(Conformance shard [1-9]\d*)(?: \((?:windows|macos)-[a-z0-9-]+\))?$/.exec(job.name)?.[1];
      if (!name) continue;
      const previous = latest.get(name);
      if (
        !previous || job.run_attempt > previous.run_attempt ||
        (job.run_attempt === previous.run_attempt && job.id > previous.id)
      ) latest.set(name, job);
    }
  }
  return [...latest].filter(([, job]) => job.conclusion === 'success').map(([name]) => name).sort();
}

// Which programs in the results ran on a Windows or macOS runner, and on which. Every other
// program ran in the Linux container. The rows in results.json stay as they are.
export function formatRunners(
  identity: TestsIdentity, resultsSha256: string, rows: readonly ResultRow[], programs: readonly Declaration[],
): string {
  const tested = new Set(rows.map((row) => row.program));
  const runners = Object.fromEntries(programs
    .filter(({ id, runner }) => runner && tested.has(id))
    .map(({ id, runner }) => [id, runner] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({ tests: identity, results_sha256: resultsSha256, runners }, null, 2) + '\n';
}

// The programs that a weekly run may leave without results and still succeed: those on a Windows
// or macOS runner, whose compiler changes with the runner image.
export async function optionalPrograms(packageRoot: string): Promise<string[]> {
  return (await plan(packageRoot)).filter((group) => group.runner).flatMap((group) => group.programs);
}

export async function mergeWeekly(packageRoot: string, output: string, input: WeeklyInputs): Promise<string[]> {
  const { identity, reused, reusedLabels = [], successfulJobs, packed } = input;
  const groups = await plan(packageRoot);
  const programs = await Promise.all(groups.flatMap((group) => group.programs.map((id) => declaration(packageRoot, id))));
  const reusedPrograms = new Set(reused.map((row) => row.program));
  await verifyProgramRows(packageRoot, programs.filter(({ id }) => reusedPrograms.has(id)), reused, identity);
  const rows = [...reused];
  const labels = [...reusedLabels];
  const trials: ProfileTrials[] = [];
  for (const { shard, programs: group } of remainingGroups(groups, reused)) {
    if (!successfulJobs.includes(`Conformance shard ${shard}`)) continue;
    try {
      const match = /^([a-f0-9]{64}):([A-Za-z0-9+/]+={0,2})$/.exec(packed[`SHARD_${shard}`] ?? '');
      if (!match) throw new Error('Missing or malformed shard output');
      const [, digest, encoded] = match;
      const data = gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: maxShardBytes });
      if (sha256(data) !== digest) throw new Error('Shard digest mismatch');
      const verified = await verifyShard(packageRoot, group, data.toString('utf8'), identity);
      if (!verified.trials) throw new Error('Missing shard diagnostics');
      rows.push(...verified.result.results);
      labels.push(...verified.labels);
      trials.push(...verified.trials);
    } catch {
      // Report only the shard ID. The invalid input could contain arbitrary text.
      console.warn(`::warning::Could not verify conformance shard ${shard}`);
    }
  }
  const missing = await writeWeeklyResults(packageRoot, programs, output, identity, rows);
  const { digest } = await readChecked(output);
  await writeLabels(join(dirname(output), 'labels.json'), identity, digest, rows, labels);
  await writeTrialDiagnostics(dirname(output), identity, digest, trials);
  const runners = formatRunners(identity, digest, rows, programs);
  await writeFile(join(dirname(output), 'runners.json'), runners, { mode: 0o600 });
  await writeFile(join(dirname(output), 'runners.json.sha256'), `${sha256(runners)}  runners.json\n`, { mode: 0o600 });
  return missing;
}

if (import.meta.main) {
  const [shardRoot, output] = process.argv.slice(2);
  if (!shardRoot || !output) throw new Error('Expected shard directory or --weekly and results file');
  if (shardRoot === '--pack-shard') {
    const { text } = await readChecked(output);
    console.log(packWeeklyShard(text));
  } else if (shardRoot === '--weekly') {
    if (!process.env.REUSED) throw new Error('Missing weekly plan');
    const { results: reused, labels: reusedLabels } =
      JSON.parse(gunzipSync(Buffer.from(process.env.REUSED, 'base64')).toString('utf8'));
    const successfulJobs = successfulShardJobs(JSON.parse(readFileSync(0, 'utf8')));
    const identity = testsIdentity(`https://github.com/${process.env.GITHUB_REPOSITORY}`, process.env.GITHUB_SHA ?? '');
    const notRun = await mergeWeekly('programs', output, {
      identity, reused, reusedLabels, successfulJobs, packed: process.env,
    });
    const optional = await optionalPrograms('programs');
    const required = notRun.filter((id) => !optional.includes(id));
    const skipped = notRun.filter((id) => optional.includes(id));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = [
        ...(required.length ? [`Programs without verified results: ${required.join(', ')}`] : []),
        ...(skipped.length ? [`Not run on their Windows or macOS runner: ${skipped.join(', ')}`] : []),
      ];
      if (lines.length) await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n\n') + '\n');
    }
    if (skipped.length) console.warn(`::warning::Not run on their Windows or macOS runner: ${skipped.join(', ')}`);
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `required_not_run=${JSON.stringify(required)}\n`);
  } else {
    await mergeShards('programs', shardRoot, output);
  }
}
