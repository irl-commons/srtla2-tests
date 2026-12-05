import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CaseRuns } from '../src/live.ts';
import type { Status } from '../src/oracle.ts';
import { formatResults, rowsFor, testsIdentity, writeResults } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';

const profile = {
  name: 'BELABOX_srtla',
  role: 'sender',
  commit: '37862da3d0c13b46956efd3f88877053293d97d6',
} as const;
const date = '2026-12-04';

function trial(name: string, rules: string[], statuses: Status[], observe = false): CaseRuns {
  return {
    case: name,
    rules,
    observe,
    rounds: statuses.map((status) => ({ status, detail: 'private fixture detail' })),
  };
}

test('one row per rule with unanimous cases and failure precedence', () => {
  const cases = [
    trial('pass', ['REG-02', 'REG-03'], ['passed', 'passed', 'passed']),
    trial('split', ['REG-02', 'REG-01'], ['passed', 'failed', 'passed']),
    trial('fail', ['REG-02'], ['failed', 'failed', 'failed']),
    trial('obs', ['REG-04'], ['observation', 'observation', 'observation'], true),
    trial('na', ['REG-05'], ['not applicable', 'not applicable', 'not applicable']),
  ];
  assert.deepEqual(
    Object.fromEntries(rowsFor(profile, cases, date).map((row) => [row.rule, row.verdict])),
    { 'REG-01': 'inconclusive', 'REG-02': 'fail', 'REG-03': 'pass', 'REG-05': 'inconclusive' },
  );
});

test('results identify the requirements file by its SHA-256 digest', async () => {
  const [requirements, manifest] = await Promise.all([
    readFile(new URL('../spec/registry/requirements.json', import.meta.url)),
    readFile(new URL('../spec/SHA256SUMS', import.meta.url)),
  ]);
  const identity = testsIdentity('https://github.com/example/tests', 'a'.repeat(40));
  assert.equal(JSON.parse(formatResults(identity, [])).tests.spec, sha256(requirements));
  assert.throws(
    () => formatResults({ ...identity, spec: sha256(manifest) }, []),
    /Results spec digest mismatch/,
  );
});

test('result validation requires the trial date to be a string', () => {
  const identity = testsIdentity('https://github.com/example/tests', 'a'.repeat(40));
  const [row] = rowsFor(profile, [trial('pass', ['REG-02'], ['passed', 'passed', 'passed'])], date);
  assert.throws(() => formatResults(identity, [{ ...row, date: [date] as unknown as string }]), /Invalid.*result row/);
});

test('results serialize the fixed schema in stable order with a sha256sum sidecar', async () => {
  const identity = testsIdentity('https://github.com/example/tests', 'a'.repeat(40));
  const folder = await mkdtemp(join(tmpdir(), 'srtla-results-'));
  const output = join(folder, 'results.json');
  try {
    const rows = rowsFor(
      profile,
      [trial('pass', ['REG-03', 'REG-01'], ['passed', 'passed', 'passed'])],
      date,
    );
    await writeResults(output, identity, rows);
    const raw = await readFile(output, 'utf8');
    assert.deepEqual(JSON.parse(raw), {
      tests: identity,
      results: ['REG-01', 'REG-03'].map((rule) => ({
        program: profile.name,
        role: profile.role,
        commit: profile.commit,
        rule,
        verdict: 'pass',
        runs: 3,
        date,
      })),
    });
    assert.equal(await readFile(output + '.sha256', 'utf8'), `${sha256(raw)}  results.json\n`);
    await assert.rejects(writeResults(output, identity, [rows[0], rows[0]]), /duplicate/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
