import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { checkRuleRows } from '../src/coverage.ts';
import { idPattern, shaPattern } from '../src/profile.ts';
import { formatLabels, formatResults, writeResults } from '../src/results.ts';
import type { ResultRow, Results, RowLabel, TestsIdentity } from '../src/results.ts';
import { REQUIREMENTS_DIGEST, sha256 } from '../src/spec.ts';
import type { BuildGroup, Declaration } from './ci-plan.ts';
import { declaration, plan } from './ci-plan.ts';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const runtimeInputs = [
  '.node-version', 'scripts/ci-runtime.ts',
  'programs/.node-version', 'programs/Dockerfile', 'programs/ubuntu.sources',
  'programs/apt-install.sh', 'programs/build.ts', 'programs/build-in-container.ts',
  'programs/common.sh', 'programs/launch.ts',
];
// What builds and starts a program on a Windows or macOS runner. The compiler comes with the
// runner image and is not in the key: a run with a reuse source keeps such a row until one
// of these inputs changes, and a scheduled run tests every program again.
const nativeInputs = [
  '.node-version', 'scripts/ci-runtime.ts', 'scripts/host-loopback.sh',
  'programs/common.sh', 'programs/native.sh', 'programs/native.ts',
];

interface ReuseManifest {
  version: 1;
  results_sha256: string;
  reuse_keys: Record<string, string>;
  not_run: string[];
}

async function filesUnder(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() && !entry.isDirectory())) {
    throw new Error('Reuse inputs must be regular files and directories');
  }
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

async function hashFiles(root: string, paths: string[]): Promise<string> {
  const digests = await Promise.all(paths.sort().map(async (path) => [relative(root, path), sha256(await readFile(path))]));
  return sha256(JSON.stringify(digests));
}

export async function reuseKeys(
  packageRoot: string, programs: readonly Declaration[], runnerRoot = repositoryRoot,
): Promise<Map<string, string>> {
  const suite = await filesUnder(join(runnerRoot, 'src'));
  const hashInputs = (inputs: string[]) =>
    hashFiles(runnerRoot, [...inputs.map((path) => join(runnerRoot, path)), ...suite]);
  const container = await hashInputs(runtimeInputs);
  const native = programs.some(({ runner }) => runner) ? await hashInputs(nativeInputs) : '';
  return new Map(await Promise.all(programs.map(async ({ id, commit, runner }) => {
    const root = join(packageRoot, id);
    const recipe = await hashFiles(root, await filesUnder(root));
    return [id, sha256(JSON.stringify([commit, REQUIREMENTS_DIGEST, runner ? native : container, recipe]))] as const;
  })));
}

export async function readChecked(path: string): Promise<{ text: string; digest: string }> {
  const [data, checksum] = await Promise.all([readFile(path), readFile(path + '.sha256', 'utf8')]);
  const digest = sha256(data);
  if (checksum !== `${digest}  ${basename(path)}\n`) throw new Error(`Checksum mismatch for ${basename(path)}`);
  return { text: data.toString('utf8'), digest };
}

export async function verifyProgramRows(
  packageRoot: string, programs: readonly Declaration[], rows: ResultRow[], identity: TestsIdentity,
): Promise<void> {
  formatResults(identity, rows);
  const expected = new Map(programs.map((program) => [program.id, program]));
  if (rows.some((row) => {
    const program = expected.get(row.program);
    return !program || row.commit !== program.commit || !program.roles.includes(row.role);
  })) throw new Error('Unexpected program, role, or commit in result rows');

  for (const { id, roles } of programs) {
    for (const role of roles) {
      const start = JSON.parse(await readFile(join(packageRoot, id, `start.${role}.json`), 'utf8'));
      checkRuleRows({ program: id, role }, start, rows);
    }
  }
}

export async function importRows(
  packageRoot: string, programs: readonly Declaration[], directory: string,
  repository: string, sourceCommit: string, runnerRoot = repositoryRoot,
): Promise<ResultRow[]> {
  const [results, metadata] = await Promise.all([
    readChecked(join(directory, 'results.json')), readChecked(join(directory, 'reuse.json')),
  ]);
  const { tests, results: rows }: Results = JSON.parse(results.text);
  const manifest: ReuseManifest = JSON.parse(metadata.text);
  if (
    tests.repository !== repository || tests.commit !== sourceCommit ||
    !/^[a-f0-9]{64}$/.test(tests.spec) || !Array.isArray(rows) || manifest.version !== 1 ||
    manifest.results_sha256 !== results.digest || !Array.isArray(manifest.not_run) ||
    !manifest.reuse_keys || typeof manifest.reuse_keys !== 'object' || Array.isArray(manifest.reuse_keys)
  ) throw new Error('Invalid source results or reuse manifest');

  const keys = Object.entries(manifest.reuse_keys);
  if (
    keys.some(([id, key]) => !idPattern.test(id) || !/^[a-f0-9]{64}$/.test(key) || manifest.not_run.includes(id)) ||
    manifest.not_run.some((id) => !idPattern.test(id)) ||
    new Set(manifest.not_run).size !== manifest.not_run.length ||
    rows.some((row) => !Object.hasOwn(manifest.reuse_keys, row.program)) ||
    keys.some(([id]) => !rows.some((row) => row.program === id))
  ) throw new Error('Invalid program coverage in the reuse manifest');
  if (tests.spec !== REQUIREMENTS_DIGEST) return [];

  const expected = await reuseKeys(packageRoot, programs, runnerRoot);
  const matched = programs.filter(({ id }) => manifest.reuse_keys[id] === expected.get(id));
  const ids = new Set(matched.map(({ id }) => id));
  const reusable = rows.filter(({ program }) => ids.has(program));
  await verifyProgramRows(packageRoot, matched, reusable, tests);
  return JSON.parse(formatResults(tests, reusable)).results;
}

// Labels of the reused rows, from the source run's labels.json. A source without one (an older
// run) gives none; one that names other results or rows is refused.
export async function importLabels(directory: string, reused: readonly ResultRow[]): Promise<RowLabel[]> {
  const path = join(directory, 'labels.json');
  if (!reused.length || !await access(path).then(() => true, () => false)) return [];
  const [results, labels] = await Promise.all([readChecked(join(directory, 'results.json')), readChecked(path)]);
  const parsed: { tests: TestsIdentity; results_sha256: string; labels: RowLabel[] } = JSON.parse(labels.text);
  const { tests, results: rows }: Results = JSON.parse(results.text);
  if (parsed.results_sha256 !== results.digest || !Array.isArray(parsed.labels)) {
    throw new Error('Invalid source row labels');
  }
  if (formatLabels(tests, results.digest, rows, parsed.labels) !== labels.text) throw new Error('Invalid source row labels');
  const programs = new Set(reused.map(({ program }) => program));
  const kept = parsed.labels.filter(({ program }) => programs.has(program));
  formatLabels(tests, results.digest, reused, kept);
  return kept;
}

export function remainingGroups(groups: BuildGroup[], reused: ResultRow[]): BuildGroup[] {
  const reusedPrograms = new Set(reused.map((row) => row.program));
  return groups.map((group) => ({
    ...group, programs: group.programs.filter((program) => !reusedPrograms.has(program)),
  })).filter((group) => group.programs.length > 0);
}

export async function writeWeeklyResults(
  packageRoot: string, programs: readonly Declaration[], output: string,
  identity: TestsIdentity, rows: ResultRow[], runnerRoot = repositoryRoot,
): Promise<string[]> {
  const done = new Set(rows.map(({ program }) => program));
  const completed = programs.filter(({ id }) => done.has(id));
  const notRun = programs.filter(({ id }) => !done.has(id)).map(({ id }) => id).sort();
  await verifyProgramRows(packageRoot, completed, rows, identity);
  const keys = await reuseKeys(packageRoot, completed, runnerRoot);
  await writeResults(output, identity, rows);
  const { digest: results_sha256 } = await readChecked(output);
  const manifest: ReuseManifest = {
    version: 1, results_sha256, reuse_keys: Object.fromEntries([...keys.entries()].sort()), not_run: notRun,
  };
  const path = join(dirname(output), 'reuse.json');
  const text = JSON.stringify(manifest, null, 2) + '\n';
  await writeFile(path, text, { mode: 0o600 });
  await writeFile(path + '.sha256', `${sha256(text)}  reuse.json\n`, { mode: 0o600 });
  return notRun;
}

if (import.meta.main) {
  const [packageRoot, directory, sourceCommit] = process.argv.slice(2);
  if (!packageRoot || (!!directory !== !!sourceCommit) || (sourceCommit && !shaPattern.test(sourceCommit))) {
    throw new Error('Expected program package and, for reuse, artifact directory and full source commit');
  }
  const groups = await plan(packageRoot);
  const programs = await Promise.all(groups.flatMap((group) => group.programs.map((id) => declaration(packageRoot, id))));
  const repository = `https://github.com/${process.env.GITHUB_REPOSITORY}`;
  const reused = directory ? await importRows(packageRoot, programs, directory, repository, sourceCommit) : [];
  const labels = directory ? await importLabels(directory, reused) : [];
  const remaining = remainingGroups(groups, reused);
  const include = remaining.filter((group) => !group.runner);
  const native = remaining.filter((group) => group.runner);
  const outputs = [
    `matrix=${JSON.stringify({ include })}`, `has_work=${include.length > 0}`,
    `native_matrix=${JSON.stringify({ include: native })}`, `has_native=${native.length > 0}`,
    `needs_gst=${include.some((group) => group.image === 'gst')}`,
    `reused=${gzipSync(JSON.stringify({ results: reused, labels })).toString('base64')}`,
  ];
  console.log(outputs.join('\n'));
}
