#!/usr/bin/env node
// Builds a pinned program on this machine and runs its trials here, for a recipe that names a
// Windows or macOS `runner` and cannot run in the Linux container. See programs/native.md.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { idPattern, runnerPattern } from '../src/profile.ts';
import type { Results } from '../src/results.ts';
import { checkCurrentWorkflow } from './check-workflow.ts';

const ROOT = import.meta.dirname;
const REPO = resolve(ROOT, '..');

export type NativeProgram = {
  name: string;
  role: string[];
  source: string;
  commit: string;
  licence: string;
  // The GitHub-hosted runner label the recipe is written for.
  runner: string;
  toolchain: Record<string, string>;
  // The command that prints the compiler's version. Its first line goes into the build receipt.
  toolchain_version?: string[];
  source_locks: Record<string, string>;
  patches: { file: string }[];
  profiles: Record<string, { profile: string; artifact: string }>;
};

type StartProfile = { argv: string[]; env?: Record<string, string>; [key: string]: unknown };

// Git Bash and the native Windows tools both take forward slashes.
const posix = (path: string) => path.replaceAll('\\', '/');
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function loadProgram(id: string): NativeProgram {
  if (!idPattern.test(id)) throw new Error('Invalid program ID');
  const program: NativeProgram = JSON.parse(readFileSync(join(ROOT, id, 'program.json'), 'utf8'));
  if (program.name !== id) throw new Error(`Program name differs from its directory: ${id}`);
  if (typeof program.runner !== 'string' || !runnerPattern.test(program.runner)) {
    throw new Error(`${id} names no Windows or macOS runner. Build it with programs/build.ts`);
  }
  return program;
}

// The local startup profile of src/cli.ts run, from a start profile written for the launcher.
export function localProfile(program: NativeProgram, role: string, start: StartProfile, artifacts: string) {
  const place = (value: string) => value.replaceAll('{artifact_dir}', artifacts);
  const entry = program.profiles[role];
  if (!entry) throw new Error(`${program.name} has no ${role} profile`);
  const binary = join(artifacts, entry.artifact);
  if (start.argv[0] !== `{artifact_dir}/${entry.artifact}`) {
    throw new Error('The start profile must start the declared artifact');
  }
  const { udp_bind: _bind, ...kept } = start;
  return {
    binary,
    profile: {
      ...kept,
      name: program.name,
      role,
      commit: program.commit,
      argv: [binary, ...start.argv.slice(1).map(place)],
      ...(start.env
        ? { env: Object.fromEntries(Object.entries(start.env).map(([key, value]) => [key, place(value)])) }
        : {}),
    },
  };
}

// One printable line of at most 200 characters, for text that a tool on the runner printed.
export function oneLine(text: string): string {
  return (text.split(/\r?\n/).find((line) => line.trim()) ?? '').replace(/[^\x20-\x7e]/g, '?').trim().slice(0, 200);
}

function build(program: NativeProgram, out: string, jobs: number): void {
  checkCurrentWorkflow();
  const recipe = join(ROOT, program.name);
  const work = join(out, 'work');
  const artifacts = join(out, 'artifacts');
  const source = join(work, 'source');
  if (existsSync(work) || existsSync(artifacts)) throw new Error(`Use a fresh --out directory: ${out}`);
  mkdirSync(work, { recursive: true });
  mkdirSync(artifacts);
  // The build runs the program's own build scripts. Keep the workflow's command files and
  // tokens away from them.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:GITHUB|ACTIONS|RUNNER)_/.test(key)),
  );
  const env = {
    ...inherited,
    RECIPES: posix(ROOT),
    RECIPE: posix(recipe),
    OUT: posix(artifacts),
    WORK: posix(work),
    SOURCE_COMMIT: program.commit,
    JOBS: String(jobs),
    // Git for Windows converts line endings by default. The source locks and the build want
    // the bytes of the commit.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.autocrlf',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    TZ: 'UTC',
  };
  const bash = (script: string, args: string[], cwd: string) =>
    execFileSync('bash', ['-c', script, '--', ...args], { cwd, env, stdio: 'inherit' });
  console.log(`Building ${program.name} at ${program.commit}`);
  bash('source "$RECIPES/common.sh"; fetch_commit "$@"', [program.source, program.commit, posix(source)], work);
  for (const [file, digest] of Object.entries(program.source_locks)) {
    if (sha256(readFileSync(join(source, file))) !== digest) throw new Error(`Source lock mismatch for ${file}`);
  }
  for (const { file } of program.patches) {
    execFileSync('git', ['apply', posix(join(recipe, file))], { cwd: source, stdio: 'inherit' });
  }
  bash('bash "$RECIPE/build.sh"', [], source);
  // The runner image brings the compiler, so the receipt says which one built the artifacts.
  const [tool, ...toolArgs] = program.toolchain_version ?? [];
  const receipt = {
    program: program.name,
    commit: program.commit,
    runner: program.runner,
    platform: `${process.platform}/${process.arch}`,
    image: oneLine(`${process.env.ImageOS ?? ''} ${process.env.ImageVersion ?? ''}`),
    toolchain: tool ? oneLine(execFileSync(tool, toolArgs, { cwd: work, env, encoding: 'utf8' })) : '',
    artifacts: Object.fromEntries(
      Object.entries(program.profiles).map(([role, { artifact }]) => {
        const data = readFileSync(join(artifacts, artifact));
        return [role, { path: artifact, bytes: data.length, sha256: sha256(data) }];
      }),
    ),
  };
  writeFileSync(join(artifacts, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  console.log(JSON.stringify(receipt));
}

function summarize(report: { result: Results }): string {
  const groups = new Map<string, string[]>();
  for (const row of report.result.results) {
    groups.set(row.verdict, [...(groups.get(row.verdict) ?? []), row.rule]);
  }
  return ['pass', 'fail', 'inconclusive']
    .map((verdict) => {
      const rules = groups.get(verdict) ?? [];
      return `${verdict}: ${rules.length}${verdict === 'pass' || !rules.length ? '' : ` (${rules.join(' ')})`}`;
    })
    .join('\n');
}

// Writes the local profile of one role and its manifest, and returns the arguments that make
// src/cli.ts run that profile.
export function prepareProfile(program: NativeProgram, role: string, out: string): string[] {
  const artifacts = join(out, 'artifacts');
  const profiles = join(out, 'profiles');
  mkdirSync(profiles, { recursive: true });
  const start: StartProfile = JSON.parse(
    readFileSync(join(ROOT, program.name, program.profiles[role]?.profile ?? ''), 'utf8'),
  );
  const { binary, profile } = localProfile(program, role, start, artifacts);
  const profilePath = join(profiles, `${role}.json`);
  const manifestPath = join(profiles, `${role}.manifest.json`);
  const profileText = JSON.stringify(profile, null, 2) + '\n';
  writeFileSync(profilePath, profileText);
  const manifest = JSON.stringify([{
    profile: `${role}.json`, binary, sha256: sha256(readFileSync(binary)), profile_sha256: sha256(profileText),
  }], null, 2) + '\n';
  writeFileSync(manifestPath, manifest);
  return [
    join(REPO, 'src', 'cli.ts'), 'run',
    '--profile', profilePath, '--manifest', manifestPath, '--manifest-sha256', sha256(manifest),
  ];
}

const hostEnv = () => ({ ...process.env, CONFORMANCE_NETWORK: 'host' });
const maxReportBytes = 64 * 1024 * 1024;

// Runs the full suite for one role and returns the report the weekly runner verifies, with
// the packet receipts in it.
export async function reportFor(program: NativeProgram, role: string, out: string, repository: string): Promise<string> {
  const args = [...prepareProfile(program, role, out), '--repository', repository, '--stdout', '--stdout-receipts'];
  const child = promisify(execFile)(process.execPath, args, { cwd: REPO, env: hostEnv(), maxBuffer: maxReportBytes });
  child.child.stderr?.pipe(process.stderr, { end: false });
  return (await child).stdout;
}

// The suite creates the receipts folder and refuses one that exists, so that no receipt is
// overwritten. Every run of the trials with the same build folder gets a folder of its own:
// receipts-<role>, then receipts-<role>-2 and so on.
export function freshReceipts(out: string, role: string): string {
  for (let run = 1; ; run++) {
    const path = join(out, run === 1 ? `receipts-${role}` : `receipts-${role}-${run}`);
    if (!existsSync(path)) return path;
  }
}

async function trial(
  program: NativeProgram, role: string, out: string, cases: string[], repository: string | undefined,
): Promise<void> {
  const full = cases.length === 0;
  if (full && !repository) throw new Error('A full run needs --repository for its result identity');
  const receipts = freshReceipts(out, role);
  console.error(`Packet receipts: ${receipts}`);
  const args = [
    ...prepareProfile(program, role, out),
    '--receipts', receipts,
    ...(full ? ['--repository', repository!, '--stdout'] : cases.flatMap((name) => ['--case', name])),
  ];
  // A full run prints its report on standard output. A run of named cases prints nothing there.
  const reportPath = join(out, `${role}.report.json`);
  const sink = full ? createWriteStream(reportPath) : null;
  const child = spawn(process.execPath, args, {
    cwd: REPO,
    env: hostEnv(),
    stdio: ['ignore', sink ? 'pipe' : 'inherit', 'inherit'],
  });
  if (sink) child.stdout!.pipe(sink);
  const [code] = await once(child, 'close');
  if (sink && !sink.writableFinished) await once(sink, 'finish');
  if (code !== 0) throw new Error(`The ${role} trials of ${program.name} ended with exit code ${code}`);
  if (full) console.log(summarize(JSON.parse(readFileSync(reportPath, 'utf8'))));
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', default: 'native-builds' },
      jobs: { type: 'string', default: '2' },
      case: { type: 'string', multiple: true, default: [] },
      repository: { type: 'string' },
    },
  });
  const [command, id, role] = positionals;
  if (!id || !['build', 'trial'].includes(command)) {
    throw new Error('Usage: node programs/native.ts build <program> [--out DIR] [--jobs N]\n'
      + '       node programs/native.ts trial <program> <sender|receiver> [--out DIR] [--case NAME]... [--repository URL]');
  }
  const program = loadProgram(id);
  const out = resolve(values.out);
  if (command === 'build') {
    const jobs = Number(values.jobs);
    if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('--jobs must be a positive integer.');
    build(program, out, jobs);
  } else {
    if (role !== 'sender' && role !== 'receiver') throw new Error('Expected sender or receiver');
    await trial(program, role, out, values.case, values.repository);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
