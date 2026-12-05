import { execFile } from 'node:child_process';
import { readFile, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { checkCoverage } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import { checkIdentity, idPattern } from '../src/profile.ts';
import type { Results, TestsIdentity } from '../src/results.ts';
import { verifyProfileTrials } from '../src/trials.ts';
import type { Role } from '../src/wire.ts';

const exec = promisify(execFile);

export interface Declaration {
  id: string;
  commit: string;
  roles: Role[];
  imageTarget?: string;
}

export async function declaration(root: string, id: string): Promise<Declaration> {
  if (!idPattern.test(id)) throw new Error('Invalid program ID');
  const program = JSON.parse(await readFile(join(root, id, 'program.json'), 'utf8'));
  const roles = Object.keys(program.profiles ?? {}) as Role[];
  if (roles.length === 0 || roles.some((role) => role !== 'sender' && role !== 'receiver')) {
    throw new Error(`Invalid program role in ${id}`);
  }
  for (const role of roles) checkIdentity(id, role, program.commit);
  return { id, commit: program.commit, roles, imageTarget: program.image_target };
}

interface BuildEntry {
  commit: string;
  artifact_dir: string;
  image_id: string;
  recipe_digest: string;
}

interface Runtime {
  repo: string;
  launcher: string;
  parentNamespace: string;
  uid: number;
  gid: number;
  identity: TestsIdentity;
}

interface ProgramRuntime {
  id: string;
  role: Role;
  commit: string;
  start: string;
  artifact: string;
  image: string;
}

function runtimeArgs(runtime: Runtime, program: ProgramRuntime): string[] {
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
  ];
}

export interface RuntimeProfile {
  id: string;
  role: Role;
  commit: string;
  args: string[];
}

export async function loadRuntimeProfiles(
  repo: string, indexPath: string, expected: string[], identity: TestsIdentity,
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
        { repo, launcher, parentNamespace, uid, gid, identity },
        { id, role, commit: row.commit, start, artifact, image: row.image_id },
      );
      profiles.push({ id, role, commit: row.commit, args });
    }
  }
  return profiles;
}

export function startRuntime({ args }: RuntimeProfile) {
  return exec('docker', args, { maxBuffer: 1024 * 1024 });
}

export function verifyRuntimeReport({ id, role, commit }: RuntimeProfile, identity: TestsIdentity, stdout: string) {
  const report: { result: Results; coverage: ProfileCoverage; trials: unknown } = JSON.parse(stdout);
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
  return { ...report, trials: verifyProfileTrials(profile, report.trials) };
}
