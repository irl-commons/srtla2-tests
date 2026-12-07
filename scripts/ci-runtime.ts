import { execFile } from 'node:child_process';
import { mkdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { checkCoverage } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import { checkIdentity, idPattern, runnerPattern } from '../src/profile.ts';
import { formatLabels } from '../src/results.ts';
import type { Results, RowLabel, TestsIdentity } from '../src/results.ts';
import { verifyProfileTrials } from '../src/trials.ts';
import type { Role } from '../src/wire.ts';

const exec = promisify(execFile);

export interface Declaration {
  id: string;
  commit: string;
  roles: Role[];
  imageTarget?: string;
  // The Windows or macOS runner of a program that cannot run in the Linux container.
  runner?: string;
}

export async function declaration(root: string, id: string): Promise<Declaration> {
  if (!idPattern.test(id)) throw new Error('Invalid program ID');
  const program = JSON.parse(await readFile(join(root, id, 'program.json'), 'utf8'));
  const roles = Object.keys(program.profiles ?? {}) as Role[];
  if (roles.length === 0 || roles.some((role) => role !== 'sender' && role !== 'receiver')) {
    throw new Error(`Invalid program role in ${id}`);
  }
  for (const role of roles) checkIdentity(id, role, program.commit);
  if (program.runner === undefined) return { id, commit: program.commit, roles, imageTarget: program.image_target };
  if (typeof program.runner !== 'string' || !runnerPattern.test(program.runner) || program.image_target !== undefined) {
    throw new Error(`Invalid runner in ${id}`);
  }
  return { id, commit: program.commit, roles, runner: program.runner };
}

interface BuildEntry {
  commit: string;
  artifact_dir: string;
  image_id: string;
  recipe_digest: string;
}

export interface Runtime {
  repo: string;
  launcher: string;
  parentNamespace: string;
  uid: number;
  gid: number;
  identity: TestsIdentity;
  // Ask the runner to return its packet receipts with the report.
  receipts?: boolean;
}

export interface ProgramRuntime {
  id: string;
  role: Role;
  commit: string;
  start: string;
  artifact: string;
  image: string;
}

export function runtimeArgs(runtime: Runtime, program: ProgramRuntime): string[] {
  const { repo, launcher, parentNamespace, uid, gid, identity } = runtime;
  const { id, role, commit, start, artifact, image } = program;
  const mount = (source: string, target: string) => [
    '--mount',
    `type=bind,source=${source},target=${target},readonly`,
  ];
  return [
    'run',
    '--rm',
    '--init',
    '--network',
    'none',
    '--user',
    '0:0',
    '--memory',
    '1g',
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
    image,
    '/suite/src/cli.ts',
    'run-built',
    '--profile',
    '/start.json',
    '--program',
    id,
    '--role',
    role,
    '--program-commit',
    commit,
    '--artifact-dir',
    '/artifacts',
    '--launcher',
    '/launch.ts',
    '--repository',
    identity.repository,
    '--tests-commit',
    identity.commit,
    '--stdout',
    ...(runtime.receipts ? ['--stdout-receipts'] : []),
  ];
}

export interface RuntimeProfile {
  id: string;
  role: Role;
  commit: string;
  args: string[];
}

export async function loadRuntimeProfiles(
  repo: string, indexPath: string, expected: string[], identity: TestsIdentity, receipts = false,
): Promise<RuntimeProfile[]> {
  const root = join(repo, 'programs');
  const uid = process.getuid!();
  const gid = process.getgid!();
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
  const launcher = join(root, 'launch.ts');
  if (!uid || !gid) throw new Error('The workflow must use an unprivileged host user');
  const profiles: RuntimeProfile[] = [];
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
      const args = runtimeArgs(
        { repo, launcher, parentNamespace, uid, gid, identity, receipts },
        { id, role, commit: row.commit, start, artifact, image: row.image_id },
      );
      profiles.push({ id, role, commit: row.commit, args });
    }
  }
  return profiles;
}

// The CPUs this process may use, from the Cpus_allowed_list line of /proc/self/status.
export function allowedCpus(status: string): number[] {
  const list = /^Cpus_allowed_list:\s*(\S+)\s*$/m.exec(status)?.[1];
  if (!list || !/^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(list)) throw new Error('Cannot read the allowed CPU list');
  return list.split(',').flatMap((range) => {
    const [first, last = first] = range.split('-').map(Number);
    return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
  });
}

// Each concurrent profile gets its own cores. A CPU quota (--cpus) pauses the whole container,
// including the runner's event loop, once a multi-threaded program start uses it up.
export function workerCpuSets(cpus: readonly number[], workers: number): string[] {
  const size = Math.floor(cpus.length / workers);
  if (size < 1) throw new Error(`Need at least one CPU per profile worker, found ${cpus.length} for ${workers}`);
  return Array.from({ length: workers }, (_, worker) => cpus.slice(worker * size, (worker + 1) * size).join(','));
}

export function dockerArgs({ args }: RuntimeProfile, cpus: string): string[] {
  if (args[0] !== 'run') throw new Error('Expected docker run arguments');
  return ['run', '--cpuset-cpus', cpus, ...args.slice(1)];
}

export function startRuntime(profile: RuntimeProfile, cpus: string) {
  return exec('docker', dockerArgs(profile, cpus), { maxBuffer: maxReportBytes });
}

const maxReportBytes = 64 * 1024 * 1024;
const maxReceiptBytes = 256 * 1024 * 1024;
const receiptName = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[1-9]\d?\.json$/;

// Writes the receipts a runner returned into <folder>/<program>.<role>/, one file per trial attempt.
export async function writeRuntimeReceipts({ id, role }: Pick<RuntimeProfile, 'id' | 'role'>, folder: string, packed: unknown) {
  if (typeof packed !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(packed)) throw new Error(`Invalid receipts for ${id}.${role}`);
  const files: unknown = JSON.parse(gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: maxReceiptBytes }).toString('utf8'));
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error(`Invalid receipts for ${id}.${role}`);
  const target = join(folder, `${id}.${role}`);
  await mkdir(target, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) {
    if (!receiptName.test(name) || typeof text !== 'string') throw new Error(`Invalid receipts for ${id}.${role}`);
    JSON.parse(text);
    await writeFile(join(target, name), text, { mode: 0o600, flag: 'wx' });
  }
}

export function verifyRuntimeReport({ id, role, commit }: RuntimeProfile, identity: TestsIdentity, stdout: string) {
  const report: {
    result: Results; labels?: RowLabel[]; coverage: ProfileCoverage; trials: unknown; receipts?: unknown;
  } = JSON.parse(stdout);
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
  const profile = { program: id, role };
  checkCoverage([profile], [report.coverage]);
  // The runner always reports labels, an empty list included; a missing list is a broken runner.
  const { labels } = report;
  if (!Array.isArray(labels)) throw new Error(`Unexpected row labels for ${id}.${role}`);
  formatLabels(identity, '0'.repeat(64), results, labels);
  return { ...report, labels, trials: verifyProfileTrials(profile, report.trials) };
}
