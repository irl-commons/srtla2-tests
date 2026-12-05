import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { plan } from '../scripts/ci-plan.ts';
import { allowedCpus, dockerArgs, runtimeArgs, workerCpuSets } from '../scripts/ci-runtime.ts';

test('build planning keeps both roles together and rejects a different source pin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-plan-'));
  const box = 'BELABOX_srtla';
  const receiver = 'OpenIRL_srtla';
  const boxFile = join(root, box, 'program.json');
  try {
    await mkdir(join(root, box));
    await mkdir(join(root, receiver));
    await writeFile(
      boxFile,
      JSON.stringify({
        commit: '37862da3d0c13b46956efd3f88877053293d97d6',
        profiles: { sender: {}, receiver: {} },
      }),
    );
    await writeFile(
      join(root, receiver, 'program.json'),
      JSON.stringify({
        commit: '2b19d400d88f2a35ad225d2ea048c04335e69803',
        profiles: { receiver: {} },
      }),
    );
    assert.deepEqual(await plan(root, 2), [
      { shard: 1, programs: [box] },
      { shard: 2, programs: [receiver] },
    ]);
    await writeFile(boxFile, JSON.stringify({ commit: 'a'.repeat(40), profiles: { sender: {} } }));
    await assert.rejects(plan(root, 2), /identity differs from the registry/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('the weekly plan gives the GStreamer build a dedicated shard', async () => {
  const root = fileURLToPath(new URL('../programs/', import.meta.url));
  const shards = await plan(root);
  assert.equal(shards.length, 5);
  assert.deepEqual(shards[4], { shard: 5, programs: ['ARV-Live_gst-plugin-srtla'], image: 'gst' });
  const programs = shards.flatMap((shard) => shard.programs).sort();
  assert.deepEqual(programs, (await plan(root, 1))[0].programs.toSorted());
  assert.ok(programs.includes('rainmanjam_polyemesis'));
});

test('each concurrent profile gets its own CPU set and no CPU quota', () => {
  assert.deepEqual(allowedCpus('Name:\tnode\nCpus_allowed_list:\t0-3\n'), [0, 1, 2, 3]);
  assert.deepEqual(allowedCpus('Cpus_allowed_list:\t4-5,8,10-11\n'), [4, 5, 8, 10, 11]);
  assert.throws(() => allowedCpus('Name:\tnode\n'), /CPU/);
  assert.deepEqual(workerCpuSets([0, 1, 2, 3], 2), ['0,1', '2,3']);
  assert.deepEqual(workerCpuSets([4, 5, 6, 7, 9], 2), ['4,5', '6,7']);
  assert.deepEqual(workerCpuSets([2, 3], 2), ['2', '3']);
  assert.throws(() => workerCpuSets([0], 2), /CPU/);
  const args = runtimeArgs(
    {
      repo: '/repo', launcher: '/repo/programs/launch.ts', parentNamespace: 'net:[1]', uid: 1001, gid: 1001,
      identity: { repository: 'https://github.com/example/tests', commit: 'a'.repeat(40), spec: 'b'.repeat(64) },
    },
    { id: 'example_program', role: 'sender', commit: 'c'.repeat(40), start: '/start.json', artifact: '/a', image: 'sha256:x' },
  );
  assert.ok(!args.includes('--cpus'));
  assert.ok(!args.includes('--cpuset-cpus'));
  const started = dockerArgs({ id: 'example_program', role: 'sender', commit: 'c'.repeat(40), args }, '2-3');
  assert.deepEqual(started.slice(0, 3), ['run', '--cpuset-cpus', '2-3']);
  assert.deepEqual(started.slice(3), args.slice(1));
});
