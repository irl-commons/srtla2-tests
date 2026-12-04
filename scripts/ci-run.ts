import { execFile, execFileSync } from 'node:child_process';
import { readFile, readlink, realpath, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { declaration } from './ci-plan.ts';
import { formatResults, testsIdentity } from '../src/results.ts';
import { checkCoverage } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import type { Role } from '../src/wire.ts';
import { sha256 } from '../src/spec.ts';
import { writeFile } from 'node:fs/promises';
import type { Results } from '../src/results.ts';

interface BuildEntry {
  commit: string;
  artifact_dir: string;
  image_id: string;
  recipe_digest: string;
}

const repo = fileURLToPath(new URL('../', import.meta.url));
const root = join(repo, 'programs');
const uid = process.getuid!();
const gid = process.getgid!();

const exec = promisify(execFile);

async function runShard(indexPath: string, output: string, expected: string[]): Promise<void> {
  const parentNamespace = await readlink('/proc/self/ns/net');
  const buildRoot = await realpath(dirname(indexPath));
  const index: Record<string, BuildEntry> = JSON.parse(await readFile(indexPath, 'utf8'));
  if (
    !index ||
    typeof index !== 'object' ||
    Array.isArray(index) ||
    Object.keys(index).length !== expected.length ||
    new Set(expected).size !== expected.length ||
    expected.some((id) => !Object.hasOwn(index, id))
  ) {
    throw new Error('Build index program set differs from the shard');
  }
  const testsCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== testsCommit)
    throw new Error('Test checkout commit mismatch');
  const identity = testsIdentity(`https://github.com/${process.env.GITHUB_REPOSITORY}`, testsCommit);
  const launcher = join(root, 'launch.ts');
  if (!uid || !gid) throw new Error('The workflow must use an unprivileged host user');
  const profiles: { id: string; role: Role; commit: string; args: string[] }[] = [];
  for (const [id, row] of Object.entries(index)) {
    const program = await declaration(root, id);
    if (
      !row ||
      row.commit !== program.commit ||
      typeof row.artifact_dir !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(row.image_id) ||
      !/^[0-9a-f]{64}$/.test(row.recipe_digest)
    )
      throw new Error(`Invalid build identity for ${id}`);
    const expectedDir = join(id, `${row.commit}-${row.recipe_digest}`);
    if (row.artifact_dir !== expectedDir)
      throw new Error(`Build directory differs from the index identity for ${id}`);
    const artifact = await realpath(resolve(buildRoot, row.artifact_dir));
    const contained = relative(buildRoot, artifact);
    if (contained !== expectedDir || isAbsolute(contained)) {
      throw new Error('Build artifact outside the output directory');
    }
    for (const role of program.roles) {
      const start = join(root, id, `start.${role}.json`);
      const mount = (source: string, target: string) => [
        '--mount',
        `type=bind,source=${source},target=${target},readonly`,
      ];
      profiles.push({
        id,
        role,
        commit: row.commit,
        args: [
          'run',
          '--rm',
          '--init',
          '--network',
          'none',
          '--user',
          '0:0',
          '--memory',
          '1g',
          '--cpus',
          '1',
          '--pids-limit',
          '256',
          '--cap-drop',
          'ALL',
          '--cap-add',
          'CHOWN',
          '--cap-add',
          'DAC_OVERRIDE',
          '--cap-add',
          'SETUID',
          '--cap-add',
          'SETGID',
          '--cap-add',
          'KILL',
          '--env',
          `CONFORMANCE_WORKER_ID=${uid}:${gid}`,
          '--security-opt',
          'no-new-privileges',
          '--env',
          `CONFORMANCE_PARENT_NET=${parentNamespace}`,
          ...mount(process.execPath, '/conformance-node'),
          ...mount(join(repo, 'src'), '/suite/src'),
          ...mount(join(repo, 'spec'), '/suite/spec'),
          ...mount(launcher, '/launch.ts'),
          ...mount(start, '/start.json'),
          ...mount(artifact, '/artifacts'),
          '--entrypoint',
          '/conformance-node',
          row.image_id,
          '/suite/src/cli.ts',
          'run-built',
          '--profile',
          '/start.json',
          '--program',
          id,
          '--role',
          role,
          '--program-commit',
          row.commit,
          '--artifact-dir',
          '/artifacts',
          '--launcher',
          '/launch.ts',
          '--repository',
          identity.repository,
          '--tests-commit',
          identity.commit,
          '--stdout',
        ],
      });
    }
  }
  const completed: { result: Results; coverage: ProfileCoverage }[] = [];
  profiles.sort((left, right) => Number(right.role === 'sender') - Number(left.role === 'sender'));
  let cursor = 0;
  async function worker() {
    while (cursor < profiles.length) {
      const { id, role, commit, args } = profiles[cursor++];
      const trial = exec('docker', args, { maxBuffer: 1024 * 1024 });
      trial.child.stderr?.pipe(process.stderr, { end: false });
      const { stdout } = await trial;
      const report: { result: Results; coverage: ProfileCoverage } = JSON.parse(stdout);
      const { tests, results } = report.result;
      if (
        tests.repository !== identity.repository ||
        tests.commit !== identity.commit ||
        tests.spec !== identity.spec ||
        !Array.isArray(results) ||
        !results.length ||
        results.some((row) => row.program !== id || row.role !== role || row.commit !== commit)
      ) {
        throw new Error(`Unexpected result identity for ${id}.${role}`);
      }
      checkCoverage([{ program: id, role }], [report.coverage]);
      completed.push(report);
    }
  }
  const workers = await Promise.allSettled([worker(), worker()]);
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
  const coverage = completed
    .map((item) => item.coverage)
    .sort((a, b) => a.program.localeCompare(b.program, 'en') || a.role.localeCompare(b.role));
  const results = JSON.parse(
    formatResults(
      identity,
      completed.flatMap((item) => item.result.results),
    ),
  );
  const content = JSON.stringify({ result: results, coverage });
  await mkdir(output, { recursive: true, mode: 0o700 });
  await writeFile(join(output, 'shard.json'), content, { mode: 0o600 });
  await writeFile(join(output, 'shard.json.sha256'), `${sha256(content)}  shard.json\n`, { mode: 0o600 });
}

if (import.meta.main) {
  const [index, output, ...ids] = process.argv.slice(2);
  if (!index || !output || !ids.length)
    throw new Error('Expected build index, output folder and shard program IDs');
  await runShard(index, resolve(output), ids);
}
