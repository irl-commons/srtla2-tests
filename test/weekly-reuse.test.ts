import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mergeWeekly, optionalPrograms, packWeeklyShard, successfulShardJobs } from '../scripts/ci-merge.ts';
import { declaration, plan } from '../scripts/ci-plan.ts';
import { importLabels, importRows, readChecked, remainingGroups, reuseKeys } from '../scripts/ci-reuse.ts';
import { resultsArtifact, uploadStep } from '../scripts/ci-reuse-source.ts';
import { testsIdentity } from '../src/results.ts';
import type { ResultRow } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';
import { givesRow, suite } from '../src/suite.ts';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const repository = 'https://github.com/example/tests';
const first = testsIdentity(repository, 'a'.repeat(40));
const second = testsIdentity(repository, 'b'.repeat(40));
const pins = {
  BELABOX_srtla: '37862da3d0c13b46956efd3f88877053293d97d6',
  OpenIRL_srtla: '2b19d400d88f2a35ad225d2ea048c04335e69803',
  'e04_go-srtla': '8a3b55ba562891ddc6d272cb015e136035bbffc8',
};
// A program that runs on a macOS runner, for the tests that add it to the fixtures.
const native = { id: 'eerimoq_moblin', commit: '88799ee3549e1ee5b0c5421c31c55718bfb5d06d', runner: 'macos-26' };
const commits: Record<string, string> = { ...pins, [native.id]: native.commit };
const cases = suite.filter((item) => item.role === 'receiver');
const coverage = Object.fromEntries(cases.map(({ name }) => [name, 3]));
const rules = [...new Set(cases.filter(givesRow).flatMap((item) => item.rules))];
const trial = {
  status: 'passed', reason: null, max_event_loop_delay_ns: 12_000_000,
  label: null, detail: null, step: null, exit_seconds: null, exit_step: null,
};
const directTrials = Object.fromEntries(cases.map(({ name, control }) => [
  name, Array.from({ length: 3 }, () => ({ ...trial, counted: true, ...(control ? { control: trial } : {}) })),
]));

async function fixtures(root: string) {
  const packageRoot = join(root, 'programs');
  for (const [id, commit] of Object.entries(pins)) {
    const dir = join(packageRoot, id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'program.json'), JSON.stringify({ commit, profiles: { receiver: {} } }));
    await writeFile(join(dir, 'start.receiver.json'), '{}');
  }
  return packageRoot;
}

async function nativeFixture(packageRoot: string) {
  const dir = join(packageRoot, native.id);
  await mkdir(dir);
  await writeFile(join(dir, 'program.json'), JSON.stringify({
    commit: native.commit, profiles: { receiver: {} }, runner: native.runner,
  }));
  await writeFile(join(dir, 'start.receiver.json'), '{}');
}

// With a label, ACK-02 fails and ACK-01 is blocked by it.
const verdictFor = (rule: string, labelled: boolean) =>
  !labelled ? 'pass' : rule === 'ACK-02' ? 'fail' : rule === 'ACK-01' ? 'inconclusive' : 'pass';
const blocked = (program: string) =>
  ({ program, role: 'receiver', rule: 'ACK-01', label: 'blocked', blocked_by: ['ACK-02'] }) as const;

function pack(program: string, identity: typeof first, date: string, trials = directTrials, labelled = false) {
  const rows: ResultRow[] = rules.map((rule) => ({
    program, role: 'receiver', commit: commits[program], rule, verdict: verdictFor(rule, labelled), runs: 3, date,
  }));
  const text = JSON.stringify({
    result: { tests: identity, results: rows }, labels: labelled ? [blocked(program)] : [],
    coverage: [{ program, role: 'receiver', cases: coverage }],
    trials: [{ program, role: 'receiver', cases: trials }],
  });
  return packWeeklyShard(text);
}

test('selective reruns keep carried successes and use the newest conclusion for rerun shards', () => {
  const job = (shard: number, run_attempt: number, id: number, conclusion: string | null) => ({
    name: `Conformance shard ${shard}`, run_attempt, id, conclusion,
  });
  const pages = [
    { jobs: [job(2, 2, 20, 'failure'), job(3, 1, 13, 'success'), job(4, 2, 21, 'success')] },
    { jobs: [job(1, 1, 11, 'success'), job(2, 1, 12, 'success'), job(3, 2, 22, 'cancelled')] },
    { jobs: [job(4, 1, 14, 'failure'), job(5, 1, 15, 'success'), job(5, 2, 23, null)] },
  ];
  assert.deepEqual(successfulShardJobs(pages), ['Conformance shard 1', 'Conformance shard 4']);
});

test('a shard job on a Windows or macOS runner counts under its shard number', () => {
  const job = (name: string, run_attempt: number, id: number, conclusion: string | null) => ({ name, run_attempt, id, conclusion });
  const pages = [{
    jobs: [
      job('Conformance shard 6 (windows-2025)', 1, 16, 'success'),
      job('Conformance shard 7 (macos-26)', 1, 17, 'success'),
      job('Conformance shard 7 (macos-26)', 2, 27, 'failure'),
      job('Conformance shard 8 (macos-15-intel)', 1, 18, 'success'),
      job('Conformance shard 9 (ubuntu-24.04)', 1, 19, 'success'),
      job('Conformance shard 10 (windows-2025) again', 1, 20, 'success'),
    ],
  }];
  assert.deepEqual(successfulShardJobs(pages), ['Conformance shard 6', 'Conformance shard 8']);
});

test('a program on a Windows or macOS runner may be missing, and the results say where it ran', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-native-'));
  try {
    const packageRoot = await fixtures(root);
    await nativeFixture(packageRoot);
    const groups = await plan(packageRoot);
    const linux = groups.filter((group) => !group.runner);
    assert.deepEqual(groups.filter((group) => group.runner), [
      { shard: linux.length + 1, programs: [native.id], runner: native.runner },
    ]);
    assert.deepEqual(await optionalPrograms(packageRoot), [native.id]);
    const date = '2026-12-06';
    const jobs = linux.map((group) => `Conformance shard ${group.shard}`);
    const packed = Object.fromEntries(linux.map((group) => [`SHARD_${group.shard}`, pack(group.programs[0], first, date)]));
    const read = async (folder: string, file: string) => JSON.parse((await readChecked(join(folder, file))).text);

    const partial = join(root, 'partial');
    await mkdir(partial);
    assert.deepEqual(await mergeWeekly(packageRoot, join(partial, 'results.json'), {
      identity: first, reused: [], successfulJobs: jobs, packed,
    }), [native.id]);
    assert.deepEqual((await read(partial, 'reuse.json')).not_run, [native.id]);
    const partialResults = await readChecked(join(partial, 'results.json'));
    assert.deepEqual(await read(partial, 'runners.json'), { tests: first, results_sha256: partialResults.digest, runners: {} });

    const complete = join(root, 'complete');
    await mkdir(complete);
    const shard = linux.length + 1;
    assert.deepEqual(await mergeWeekly(packageRoot, join(complete, 'results.json'), {
      identity: first, reused: [], successfulJobs: [...jobs, `Conformance shard ${shard}`],
      packed: { ...packed, [`SHARD_${shard}`]: pack(native.id, first, date) },
    }), []);
    const results = await readChecked(join(complete, 'results.json'));
    assert.deepEqual(await read(complete, 'runners.json'), {
      tests: first, results_sha256: results.digest, runners: { [native.id]: native.runner },
    });
    // The rows keep their fields, so a reader of results.json alone needs no change.
    const rows: ResultRow[] = JSON.parse(results.text).results;
    assert.ok(rows.some((row) => row.program === native.id));
    assert.ok(rows.every((row) => Object.keys(row).join() === 'program,role,commit,rule,verdict,runs,date'));

    const programs = await Promise.all(Object.keys(commits).map((id) => declaration(packageRoot, id)));
    const reused = await importRows(packageRoot, programs, complete, repository, first.commit);
    assert.deepEqual(remainingGroups(groups, reused), []);
    assert.deepEqual(remainingGroups(groups, await importRows(packageRoot, programs, partial, repository, first.commit)),
      groups.filter((group) => group.runner));
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('a loaded shard fits in one Linux merge-job environment variable', () => {
  const delayed = { status: 'inconclusive', reason: 'event_loop_delay', max_event_loop_delay_ns: 150_000_000 };
  const delayedCases = Object.fromEntries(cases.map(({ name, control }) => [
    name, Array.from({ length: 3 }, () => ({ ...delayed, ...(control ? { control: delayed } : {}) })),
  ]));
  const profiles = Array.from({ length: 5 }, (_, i) => ({
    program: `example_${i}`, role: 'receiver', cases: delayedCases,
  }));
  const fields = profiles.flatMap(({ program }) => rules.map((rule) => ({
    program, role: 'receiver', commit: 'a'.repeat(40), rule, verdict: 'inconclusive', runs: 3, date: '2026-12-05',
  })));
  const packed = packWeeklyShard(JSON.stringify({ result: { tests: first, results: fields }, trials: profiles }));
  assert.ok(Buffer.byteLength(`SHARD_1=${packed}\0`) <= 128 * 1024, 'packed output exceeds MAX_ARG_STRLEN');
});

test('a shard sheds trial explanations before it exceeds the merge-job environment limit', () => {
  const explained = () => ({
    status: 'inconclusive', reason: 'missing_witness', max_event_loop_delay_ns: 12_000_000,
    label: 'a label ' + randomBytes(40).toString('hex'), detail: randomBytes(200).toString('hex'),
    step: 'start', exit_seconds: null, exit_step: null,
  });
  const profiles = Array.from({ length: 4 }, (_, i) => ({
    program: `example_${i}`, role: 'receiver',
    cases: Object.fromEntries(cases.map(({ name }) => [name, Array.from({ length: 3 }, explained)])),
  }));
  const packed = packWeeklyShard(JSON.stringify({ result: { tests: first, results: [] }, trials: profiles }));
  assert.ok(Buffer.byteLength(`SHARD_1=${packed}\0`) <= 128 * 1024);
  const [, encoded] = packed.split(':');
  const text = gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8');
  assert.equal(sha256(text), packed.split(':')[0]);
  const trial = JSON.parse(text).trials[0].cases[cases[0].name][0];
  assert.equal(trial.detail, null);
  assert.equal(trial.step, 'start');
});

test('the merge drops a shard that exceeds the uncompressed size limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-shard-limit-'));
  try {
    const packageRoot = await fixtures(root);
    const [group] = await plan(packageRoot);
    const program = group.programs[0];
    const compressed = pack(program, first, '2026-12-05').split(':')[1];
    const shard = gunzipSync(Buffer.from(compressed, 'base64')).toString() + ' '.repeat(4 * 1024 * 1024);
    const supplied = `${sha256(shard)}:${gzipSync(shard).toString('base64')}`;
    const missing = await mergeWeekly(packageRoot, join(root, 'results.json'), {
      identity: first, reused: [], successfulJobs: [`Conformance shard ${group.shard}`],
      packed: { [`SHARD_${group.shard}`]: supplied },
    });
    assert.deepEqual(missing, Object.keys(pins).sort());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('a partial result keeps verified shards and a later run combines retained and fresh rows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-reuse-'));
  try {
    const packageRoot = await fixtures(root);
    const groups = await plan(packageRoot);
    const programs = await Promise.all(Object.keys(pins).map((id) => declaration(packageRoot, id)));
    const [passing, failed, corrupt] = groups;
    const shard = (group: typeof passing) => `Conformance shard ${group.shard}`;
    const key = (group: typeof passing) => `SHARD_${group.shard}`;
    const source = join(root, 'source');
    await mkdir(source);
    const originalDate = '2026-12-04';
    const nextDate = '2026-12-05';
    const missing = await mergeWeekly(packageRoot, join(source, 'results.json'), {
      identity: first, reused: [], successfulJobs: [shard(passing), shard(corrupt)],
      packed: {
        [key(passing)]: pack(passing.programs[0], first, originalDate, directTrials, true),
        [key(failed)]: pack(failed.programs[0], first, originalDate),
        [key(corrupt)]: '0'.repeat(64) + ':e30=',
      },
    });
    assert.deepEqual(missing, [...failed.programs, ...corrupt.programs].sort());
    const metadata = JSON.parse((await readChecked(join(source, 'reuse.json'))).text);
    assert.deepEqual(metadata.not_run, missing);
    assert.deepEqual(Object.keys(metadata.reuse_keys), passing.programs);
    const file = await readChecked(join(source, 'results.json'));
    assert.equal(metadata.results_sha256, file.digest);
    assert.deepEqual(Object.keys(JSON.parse(file.text)), ['tests', 'results']);
    const firstTrials = JSON.parse((await readChecked(join(source, 'trials.json'))).text);
    assert.deepEqual(firstTrials, {
      tests: first, results_sha256: file.digest, event_loop_limit_ns: 50_000_000,
      extra_attempts_per_case: 3, retries_per_profile: 24,
      profiles: [{ program: passing.programs[0], role: 'receiver', cases: directTrials }],
    });

    const sourceLabels = JSON.parse((await readChecked(join(source, 'labels.json'))).text);
    assert.deepEqual(sourceLabels, { tests: first, results_sha256: file.digest, labels: [blocked(passing.programs[0])] });

    const reused = await importRows(packageRoot, programs, source, repository, first.commit);
    const reusedLabels = await importLabels(source, reused);
    assert.deepEqual(reusedLabels, [blocked(passing.programs[0])]);
    assert.ok(reused.length > 0);
    assert.ok(reused.every((row) => row.program === passing.programs[0] && row.date === originalDate));
    assert.deepEqual(remainingGroups(groups, reused), [failed, corrupt]);

    const target = join(root, 'target');
    await mkdir(target);
    assert.deepEqual(await mergeWeekly(packageRoot, join(target, 'results.json'), {
      identity: second, reused, reusedLabels, successfulJobs: [shard(failed), shard(corrupt)],
      packed: {
        [key(failed)]: pack(failed.programs[0], second, nextDate),
        [key(corrupt)]: pack(corrupt.programs[0], second, nextDate),
      },
    }), []);
    const complete = await importRows(packageRoot, programs, target, repository, second.commit);
    assert.deepEqual(await importLabels(target, complete), [blocked(passing.programs[0])]);
    assert.deepEqual(await importLabels(target, complete.filter((row) => row.program !== passing.programs[0])), []);
    assert.equal(complete.length, Object.keys(pins).length * rules.length);
    assert.deepEqual(remainingGroups(groups, complete), []);
    assert.ok(complete.every((row) => row.date === (row.program === passing.programs[0] ? originalDate : nextDate)));
    const secondTrials = JSON.parse((await readChecked(join(target, 'trials.json'))).text);
    assert.deepEqual(secondTrials.profiles.map(({ program }: { program: string }) => program).sort(),
      [...failed.programs, ...corrupt.programs].sort());

    const carried = join(root, 'carried');
    await mkdir(carried);
    assert.deepEqual(await mergeWeekly(packageRoot, join(carried, 'results.json'), {
      identity: second, reused: complete, successfulJobs: [], packed: {},
    }), []);
    assert.deepEqual(JSON.parse((await readChecked(join(carried, 'trials.json'))).text).profiles, []);

    await assert.rejects(importRows(packageRoot, programs, source, repository, second.commit), /Invalid source/);
    await appendFile(join(target, 'labels.json'), '\n');
    await assert.rejects(importLabels(target, complete), /Checksum mismatch/);
    await appendFile(join(source, 'results.json'), '\n');
    await assert.rejects(importRows(packageRoot, programs, source, repository, first.commit), /Checksum mismatch/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('reuse keys follow runtime and recipe inputs but ignore workflow and sharding edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-reuse-key-'));
  try {
    const packageRoot = await fixtures(root);
    const programs = await Promise.all(Object.keys(pins).map((id) => declaration(packageRoot, id)));
    const runner = join(root, 'runner');
    await mkdir(runner);
    for (const dir of ['.github', 'src', 'scripts', 'programs']) {
      await cp(join(repositoryRoot, dir), join(runner, dir), { recursive: true });
    }
    await cp(join(repositoryRoot, '.node-version'), join(runner, '.node-version'));
    const initial = await reuseKeys(packageRoot, programs, runner);
    for (const path of ['.github/workflows/weekly.yml', 'scripts/ci-plan.ts', 'scripts/ci-run.ts']) {
      await appendFile(join(runner, path), '\n');
    }
    assert.deepEqual(await reuseKeys(packageRoot, programs, runner), initial);
    const changed = programs[0];
    await appendFile(join(packageRoot, changed.id, 'start.receiver.json'), '\n');
    const recipeChange = await reuseKeys(packageRoot, programs, runner);
    assert.notEqual(recipeChange.get(changed.id), initial.get(changed.id));
    assert.ok(programs.slice(1).every(({ id }) => recipeChange.get(id) === initial.get(id)));
    for (const path of ['src/suite.ts', 'scripts/ci-runtime.ts', 'programs/ubuntu.sources']) {
      const file = join(runner, path);
      const original = await readFile(file);
      await appendFile(file, '\n');
      const changedKeys = await reuseKeys(packageRoot, programs, runner);
      assert.ok(programs.every(({ id }) => changedKeys.get(id) !== recipeChange.get(id)));
      await writeFile(file, original);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('the reuse key of a Windows or macOS program follows its own build inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-native-key-'));
  try {
    const packageRoot = await fixtures(root);
    await nativeFixture(packageRoot);
    const programs = await Promise.all(Object.keys(commits).map((id) => declaration(packageRoot, id)));
    const runner = join(root, 'runner');
    await mkdir(runner);
    for (const dir of ['src', 'scripts', 'programs']) {
      await cp(join(repositoryRoot, dir), join(runner, dir), { recursive: true });
    }
    await cp(join(repositoryRoot, '.node-version'), join(runner, '.node-version'));
    const initial = await reuseKeys(packageRoot, programs, runner);
    const changedBy = async (path: string) => {
      const file = join(runner, path);
      const original = await readFile(file);
      await appendFile(file, '\n');
      const keys = await reuseKeys(packageRoot, programs, runner);
      await writeFile(file, original);
      return programs.filter(({ id }) => keys.get(id) !== initial.get(id)).map(({ id }) => id).sort();
    };
    const linux = Object.keys(pins).sort();
    assert.deepEqual(await changedBy('programs/native.ts'), [native.id]);
    assert.deepEqual(await changedBy('scripts/host-loopback.sh'), [native.id]);
    assert.deepEqual(await changedBy('programs/Dockerfile'), linux);
    assert.deepEqual(await changedBy('programs/launch.ts'), linux);
    assert.deepEqual(await changedBy('programs/common.sh'), [...linux, native.id].sort());
    assert.deepEqual(await changedBy('src/program.ts'), [...linux, native.id].sort());
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('reuse takes the results only from the last attempt, and only if the final job uploaded them', async () => {
  const artifact = (name: string, expired = false) => ({ name, expired });
  const final = (conclusion: string | null, name = 'results') => ({
    name,
    steps: [{ name: 'Merge the verified result files', conclusion: 'success' }, { name: uploadStep, conclusion }],
  });
  const shard = { name: 'Conformance shard 6 (windows-2025)', steps: [{ name: uploadStep, conclusion: 'success' }] };
  const receipts = artifact('conformance-receipts-6-1');
  assert.equal(resultsArtifact(1, [receipts, artifact('conformance-results')], [shard, final('success')]), 'conformance-results');
  assert.equal(
    resultsArtifact(2, [artifact('conformance-results'), artifact('conformance-results-2')], [final('success')]),
    'conformance-results-2',
  );
  // The final job was cancelled, failed before its upload or never ran. An artifact of that
  // name is then not its own.
  for (const jobs of [[final('cancelled')], [final('failure')], [final('skipped')], [final(null)], [shard], []]) {
    assert.throws(() => resultsArtifact(1, [artifact('conformance-results')], jobs), /did not upload/);
  }
  assert.throws(() => resultsArtifact(1, [artifact('conformance-results')], [final('success'), final('success')]), /did not upload/);
  assert.throws(
    () => resultsArtifact(1, [artifact('conformance-results')], [{ name: 'results', steps: [...final('success').steps, ...final('success').steps] }]),
    /did not upload/,
  );
  // A later attempt without results does not fall back to an earlier attempt's artifact.
  assert.throws(() => resultsArtifact(2, [artifact('conformance-results')], [final('success')]), /last attempt/);
  assert.throws(() => resultsArtifact(1, [artifact('conformance-results-2')], [final('success')]), /last attempt/);
  assert.throws(() => resultsArtifact(1, [artifact('conformance-results', true)], [final('success')]), /last attempt/);
  // The weekly workflow gives the upload of its final job this name.
  const workflow = await readFile(join(repositoryRoot, '.github/workflows/weekly.yml'), 'utf8');
  const step = `      - name: ${uploadStep}\n        uses: actions/upload-artifact@`;
  assert.equal(workflow.split(step).length, 2);
  assert.ok(workflow.indexOf(step) > workflow.indexOf('\n  results:\n'));
});
