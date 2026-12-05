import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { checkWorkflow, receiptsStep, withoutReceiptsStep } from '../programs/check-workflow.ts';
import { runtimeArgs, writeRuntimeReceipts } from '../scripts/ci-runtime.ts';

const pack = (files: unknown) => gzipSync(JSON.stringify(files)).toString('base64');

test('the host writes returned receipts into a folder per profile and rejects unsafe names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-receipts-'));
  try {
    const profile = { id: 'example_program', role: 'sender' as const };
    await writeRuntimeReceipts(profile, root, pack({ 'tx-reg1-length.1.json': '{"status":"passed"}\n' }));
    const folder = join(root, 'example_program.sender');
    assert.deepEqual(await readdir(folder), ['tx-reg1-length.1.json']);
    assert.equal(await readFile(join(folder, 'tx-reg1-length.1.json'), 'utf8'), '{"status":"passed"}\n');
    for (const files of [
      { '../escape.1.json': '{}' }, { 'tx-a.1.json/x': '{}' }, { 'tx-a.1.json': 'not json' }, ['x'],
    ]) {
      await assert.rejects(writeRuntimeReceipts({ ...profile, id: 'other_program' }, root, pack(files)));
    }
    await assert.rejects(writeRuntimeReceipts(profile, root, 'not base64!'), /Invalid receipts/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('receipts travel on stdout only when the runtime asks for them', () => {
  const runtime = {
    repo: '/repo', launcher: '/repo/programs/launch.ts', parentNamespace: 'net:[1]', uid: 1001, gid: 1001,
    identity: { repository: 'https://github.com/example/tests', commit: 'a'.repeat(40), spec: 'b'.repeat(64) },
  };
  const program = { id: 'example_program', role: 'sender' as const, commit: 'c'.repeat(40), start: '/s', artifact: '/a', image: 'sha256:x' };
  assert.ok(!runtimeArgs(runtime, program).includes('--stdout-receipts'));
  const args = runtimeArgs({ ...runtime, receipts: true }, program);
  assert.equal(args.at(-1), '--stdout-receipts');
  assert.ok(!args.some((arg) => arg.includes('readonly') === false && arg.startsWith('type=bind')));
});

test('the build job upload gate allows only the exact receipts step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-gate-'));
  const job = (steps: string[]) => ['jobs:', '  conformance:', '    steps:', ...steps.map((line) => '      ' + line)].join('\n');
  const check = async (steps: string[]) => {
    const path = join(root, 'workflow.yml');
    await writeFile(path, job(steps));
    return () => checkWorkflow(path, 'conformance');
  };
  try {
    assert.doesNotThrow(await check(['- run: echo build', ...receiptsStep]));
    assert.throws(await check([...receiptsStep, ...receiptsStep]), /upload operation/);
    assert.throws(await check([...receiptsStep.slice(0, -1), '    retention-days: 28']), /upload operation/);
    assert.throws(await check([...receiptsStep, '    overwrite: true']), /upload operation/);
    assert.throws(await check(receiptsStep.map((line) => line.replace('conformance-receipts/', 'program-builds-1/'))), /upload operation/);
    assert.equal(withoutReceiptsStep('- run: x'), '- run: x');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
