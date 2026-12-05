import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCoverage, checkRuleRows } from '../src/coverage.ts';
import { rowsFor } from '../src/results.ts';
import { givesRow, suite } from '../src/suite.ts';

test('merge rejects missing profiles, missing cases and incomplete repetitions', () => {
  const profile = { program: 'BELABOX_srtla', role: 'receiver' } as const;
  const cases = Object.fromEntries(
    suite.filter((item) => item.role === profile.role).map((item) => [item.name, 3]),
  );
  assert.doesNotThrow(() => checkCoverage([profile], [{ ...profile, cases }]));
  assert.throws(() => checkCoverage([profile], []), /planned program roles/);
  assert.throws(
    () => checkCoverage([profile], [{ ...profile, role: 'sender', cases }]),
    /profile coverage/,
  );
  const name = Object.keys(cases)[0];
  const missing = { ...cases };
  delete missing[name];
  assert.throws(
    () => checkCoverage([profile], [{ ...profile, cases: missing }]),
    /Incomplete case coverage/,
  );
  assert.throws(
    () => checkCoverage([profile], [{ ...profile, cases: { ...cases, [name]: 2 } }]),
    /Incomplete case coverage/,
  );
});

test('the final merger requires both applicable rule rows and three trials for every case', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { mergeShards } = await import('../scripts/ci-merge.ts');
  const { sha256 } = await import('../src/spec.ts');
  const { testsIdentity } = await import('../src/results.ts');
  const root = await mkdtemp(join(tmpdir(), 'srtla-shard-'));
  const programs = join(root, 'programs');
  const program = 'BELABOX_srtla';
  const commit = '37862da3d0c13b46956efd3f88877053293d97d6';
  try {
    await mkdir(join(programs, program), { recursive: true });
    await writeFile(
      join(programs, program, 'program.json'),
      JSON.stringify({ commit, profiles: { receiver: {} } }),
    );
    const roleCases = suite.filter((item) => item.role === 'receiver');
    const cases = Object.fromEntries(roleCases.map((item) => [item.name, 3]));
    const rules = [...new Set(roleCases.filter(givesRow).flatMap((item) => item.rules))];
    const pack = {
      result: {
        tests: testsIdentity('https://github.com/example/tests', 'a'.repeat(40)),
        results: rules.map((rule) => ({
          program,
          role: 'receiver',
          commit,
          rule,
          verdict: 'pass',
          runs: 3,
          date: '2026-12-04',
        })),
      },
      coverage: [{ program, role: 'receiver', cases }],
    };
    const path = join(root, 'shard-1', 'shard.json');
    await mkdir(join(root, 'shard-1'));
    const writeShard = async () => {
      const payload = JSON.stringify(pack);
      await writeFile(path, payload);
      await writeFile(path + '.sha256', `${sha256(payload)}  shard.json\n`);
    };
    const output = join(root, 'results.json');
    const name = roleCases[0].name;
    delete cases[name];
    await writeShard();
    await assert.rejects(mergeShards(programs, root, output), /Incomplete case coverage/);
    cases[name] = 3;
    await writeFile(join(programs, program, 'start.receiver.json'), '{}');
    const row = pack.result.results.pop()!;
    await writeShard();
    await assert.rejects(mergeShards(programs, root, output), /Incomplete rule rows/);
    pack.result.results.push(row);
    await writeShard();
    await mergeShards(programs, root, output);
    await writeFile(join(programs, program, 'start.receiver.json'), '{"srt_endpoint":"internal"}');
    await assert.rejects(mergeShards(programs, root, output), /Incomplete rule rows/);
    const internalRules = new Set(
      roleCases.filter((item) => givesRow(item) && !item.external).flatMap((item) => item.rules),
    );
    pack.result.results = pack.result.results.filter((item) => internalRules.has(item.rule));
    await writeShard();
    await mergeShards(programs, root, output);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('the rows the writer gives a receiver pass the merge check, the measured SEC-06 row included', () => {
  const profile = { name: 'BELABOX_srtla', role: 'receiver', commit: '37862da3d0c13b46956efd3f88877053293d97d6' } as const;
  const measurement = { sent: 2000, answered: 2000, drops_from_second: null, answered_after_pause: true, slow_seconds: [] };
  const cases = suite.filter((item) => item.role === 'receiver').map((item) => ({
    case: item.name,
    rules: item.rules,
    observe: item.observe,
    rounds: Array.from({ length: 3 }, () => (item.observe
      ? { status: 'observation' as const, detail: '', ...(item.measured ? { measurement } : {}) }
      : { status: 'passed' as const, detail: '' })),
  }));
  const rows = rowsFor(profile, cases, '2026-12-06');
  assert.ok(rows.some((row) => row.rule === 'SEC-06' && row.verdict === 'inconclusive'));
  assert.doesNotThrow(() => checkRuleRows({ program: profile.name, role: profile.role }, {}, rows));
});
