import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  allowedCpus, loadRuntimeProfiles, startRuntime, verifyRuntimeReport, workerCpuSets, writeRuntimeReceipts,
} from './ci-runtime.ts';
import { formatResults, testsIdentity } from '../src/results.ts';
import type { TestsIdentity } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';

const repo = fileURLToPath(new URL('../', import.meta.url));

// The identity of the tests that run here: this checkout, in the repository of the workflow.
export function checkoutIdentity(): TestsIdentity {
  const testsCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== testsCommit)
    throw new Error('Test checkout commit mismatch');
  return testsIdentity(`https://github.com/${process.env.GITHUB_REPOSITORY}`, testsCommit);
}

// Writes the verified reports of a shard's profiles as one file with its checksum.
export async function writeShard(
  output: string, identity: TestsIdentity, completed: Omit<ReturnType<typeof verifyRuntimeReport>, 'receipts'>[],
): Promise<void> {
  const coverage = completed
    .map((item) => item.coverage)
    .sort((a, b) => a.program.localeCompare(b.program, 'en') || a.role.localeCompare(b.role));
  const results = JSON.parse(
    formatResults(
      identity,
      completed.flatMap((item) => item.result.results),
    ),
  );
  const labels = completed.flatMap((item) => item.labels);
  const content = JSON.stringify({ result: results, labels, coverage, trials: completed.map((item) => item.trials) });
  await mkdir(output, { recursive: true, mode: 0o700 });
  await writeFile(join(output, 'shard.json'), content, { mode: 0o600 });
  await writeFile(join(output, 'shard.json.sha256'), `${sha256(content)}  shard.json\n`, { mode: 0o600 });
}

async function runShard(indexPath: string, output: string, expected: string[], receipts?: string): Promise<void> {
  const identity = checkoutIdentity();
  const profiles = await loadRuntimeProfiles(repo, indexPath, expected, identity, Boolean(receipts));
  const completed: ReturnType<typeof verifyRuntimeReport>[] = [];
  profiles.sort((left, right) => Number(right.role === 'sender') - Number(left.role === 'sender'));
  let cursor = 0;
  const cpuSets = workerCpuSets(allowedCpus(await readFile('/proc/self/status', 'utf8')), 2);
  async function worker(cpus: string) {
    while (cursor < profiles.length) {
      const profile = profiles[cursor++];
      const trial = startRuntime(profile, cpus);
      trial.child.stderr?.pipe(process.stderr, { end: false });
      const { stdout } = await trial;
      const { receipts: packed, ...report } = verifyRuntimeReport(profile, identity, stdout);
      completed.push(report);
      // Receipts are diagnostics; a problem with them never costs the verified result.
      if (receipts) {
        await writeRuntimeReceipts(profile, receipts, packed).catch(() =>
          console.warn(`Could not keep the receipts for ${profile.id}.${profile.role}`));
      }
    }
  }
  const workers = await Promise.allSettled(cpuSets.map(worker));
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
  await writeShard(output, identity, completed);
}

if (import.meta.main) {
  const receipts = process.env.CONFORMANCE_RECEIPTS;
  const [index, output, ...ids] = process.argv.slice(2);
  if (!index || !output || !ids.length)
    throw new Error('Expected build index, output folder and shard program IDs');
  await runShard(index, resolve(output), ids, receipts ? resolve(receipts) : undefined);
}
