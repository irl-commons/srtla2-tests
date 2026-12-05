import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mergeWeekly, packWeeklyShard, successfulShardJobs } from '../scripts/ci-merge.ts';
import { declaration, plan } from '../scripts/ci-plan.ts';
import { importLabels, importRows, readChecked, remainingGroups, reuseKeys } from '../scripts/ci-reuse.ts';
import { testsIdentity } from '../src/results.ts';
import type { ResultRow } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';
import { suite } from '../src/suite.ts';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const repository = 'https://github.com/example/tests';
const first = testsIdentity(repository, 'a'.repeat(40));
const second = testsIdentity(repository, 'b'.repeat(40));
const pins = {
  BELABOX_srtla: '37862da3d0c13b46956efd3f88877053293d97d6',
  OpenIRL_srtla: '2b19d400d88f2a35ad225d2ea048c04335e69803',
  'e04_go-srtla': '8a3b55ba562891ddc6d272cb015e136035bbffc8',
};
const cases = suite.filter((item) => item.role === 'receiver');
const coverage = Object.fromEntries(cases.map(({ name }) => [name, 3]));
const rules = [...new Set(cases.filter((item) => !item.observe).flatMap((item) => item.rules))];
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

// With a label, ACK-02 fails and ACK-01 is blocked by it.
const verdictFor = (rule: string, labelled: boolean) =>
  !labelled ? 'pass' : rule === 'ACK-02' ? 'fail' : rule === 'ACK-01' ? 'inconclusive' : 'pass';
const blocked = (program: string) =>
  ({ program, role: 'receiver', rule: 'ACK-01', label: 'blocked', blocked_by: ['ACK-02'] }) as const;

function pack(program: keyof typeof pins, identity: typeof first, date: string, trials = directTrials, labelled = false) {
  const rows: ResultRow[] = rules.map((rule) => ({
    program, role: 'receiver', commit: pins[program], rule, verdict: verdictFor(rule, labelled), runs: 3, date,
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
    const program = group.programs[0] as keyof typeof pins;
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
        [key(passing)]: pack(passing.programs[0] as keyof typeof pins, first, originalDate, directTrials, true),
        [key(failed)]: pack(failed.programs[0] as keyof typeof pins, first, originalDate),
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
        [key(failed)]: pack(failed.programs[0] as keyof typeof pins, second, nextDate),
        [key(corrupt)]: pack(corrupt.programs[0] as keyof typeof pins, second, nextDate),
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
