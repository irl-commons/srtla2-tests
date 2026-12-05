import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { runCases } from './live.ts';
import { verifyNetworkIsolation } from './netns.ts';
import { fileDigest, loadBuiltProfile, loadProfile } from './profile.ts';
import type { Role } from './wire.ts';
import { formatResults, labelsFor, rowsFor, testsIdentity, writeResults } from './results.ts';
import type { Results } from './results.ts';
import { suite } from './suite.ts';
import { diagnosticsFor } from './trials.ts';

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: 'string' },
    program: { type: 'string' },
    role: { type: 'string' },
    'program-commit': { type: 'string' },
    'tests-commit': { type: 'string' },
    'artifact-dir': { type: 'string' },
    launcher: { type: 'string' },
    manifest: { type: 'string' },
    'manifest-sha256': { type: 'string' },
    repository: { type: 'string' },
    output: { type: 'string' },
    stdout: { type: 'boolean' },
    receipts: { type: 'string' },
    'stdout-receipts': { type: 'boolean' },
    case: { type: 'string', multiple: true },
  },
});

function required(value: string | undefined, option: string): string {
  if (!value) throw new Error(`Missing --${option}`);
  return value;
}

function gitHead(): string {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
}

async function main(): Promise<void> {
  const [command, ...args] = positionals;
  if (command === 'list') {
    for (const test of suite) console.log([test.name, test.role, ...test.rules].join(' '));
    return;
  }
  if (command === 'run' || command === 'run-built') {
    verifyNetworkIsolation();
    const path = required(options.profile, 'profile');
    const profile =
      command === 'run'
        ? await loadProfile(
            path,
            required(options.manifest, 'manifest'),
            required(options['manifest-sha256'], 'manifest-sha256'),
          )
        : await loadBuiltProfile(
            path,
            required(options.program, 'program'),
            required(options.role, 'role') as Role,
            required(options['program-commit'], 'program-commit'),
            required(options['artifact-dir'], 'artifact-dir'),
            required(options.launcher, 'launcher'),
          );
    const file = options.output;
    const stdout = options.stdout;
    if (file && stdout) throw new Error('Choose a file or stdout for result export');
    const exporting = Boolean(file || stdout);
    if (exporting && options.case?.length)
      throw new Error('Result exports require the full applicable suite');
    const commit =
      command === 'run-built'
        ? required(options['tests-commit'], 'tests-commit')
        : exporting
          ? gitHead()
          : '';
    const identity = exporting
      ? testsIdentity(required(options.repository, 'repository'), commit)
      : undefined;
    const date = new Date().toISOString().slice(0, 10);
    if (options['stdout-receipts'] && (!stdout || options.receipts))
      throw new Error('Receipts on stdout need --stdout and no receipt folder');
    const kept = options['stdout-receipts'] ? new Map<string, string>() : undefined;
    const cases = await runCases(profile, kept ?? options.receipts, options.case);
    if (identity) {
      const rows = rowsFor(profile, cases, date);
      if (stdout) {
        const coverage = {
          program: profile.name,
          role: profile.role,
          cases: Object.fromEntries(cases.map((item) => [item.case, item.rounds.length])),
        };
        const trials = diagnosticsFor({ program: profile.name, role: profile.role }, cases);
        // Receipts travel compressed; the host writes them, so the program never gets a writable mount.
        const receipts = kept && gzipSync(JSON.stringify(Object.fromEntries(kept))).toString('base64');
        const labels = labelsFor(profile, cases, rows);
        console.log(JSON.stringify({
          result: JSON.parse(formatResults(identity, rows)), labels, coverage, trials, ...(receipts ? { receipts } : {}),
        }));
      } else if (file) await writeResults(file, identity, rows);
    }
    return;
  }
  if (command === 'merge' && args.length) {
    const output = required(options.output, 'output');
    const shards: Results[] = [];
    for (const path of args) {
      const expected = (await readFile(path + '.sha256', 'utf8')).split(/\s/)[0];
      if ((await fileDigest(path)) !== expected) throw new Error('Results shard digest mismatch');
      shards.push(JSON.parse(await readFile(path, 'utf8')));
    }
    const identity = shards[0].tests;
    if (
      shards.some(
        ({ tests }) =>
          tests.repository !== identity.repository ||
          tests.commit !== identity.commit ||
          tests.spec !== identity.spec,
      )
    )
      throw new Error('Results shards refer to different test identities');
    await writeResults(
      output,
      identity,
      shards.flatMap((shard) => shard.results),
    );
    return;
  }
  throw new Error('Expected list, run, run-built or merge');
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
