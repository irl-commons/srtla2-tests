import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  const shards = (await plan(root)).filter((shard) => !shard.runner);
  assert.equal(shards.length, 5);
  assert.deepEqual(shards[4], { shard: 5, programs: ['ARV-Live_gst-plugin-srtla'], image: 'gst' });
  const programs = shards.flatMap((shard) => shard.programs).sort();
  assert.deepEqual(programs, (await plan(root, 1))[0].programs.toSorted());
  assert.ok(programs.includes('rainmanjam_polyemesis'));
});

test('a program that names a Windows or macOS runner gets its own shard after the Linux shards', async () => {
  const root = fileURLToPath(new URL('../programs/', import.meta.url));
  const shards = await plan(root);
  assert.deepEqual(shards.filter((shard) => shard.runner), [
    { shard: 6, programs: ['abdulkadirozyurt_srtla-windows'], runner: 'windows-2025' },
    { shard: 7, programs: ['eerimoq_moblin'], runner: 'macos-26' },
  ]);
  assert.deepEqual(shards.map(({ shard }) => shard), shards.map((_, index) => index + 1));
  // The weekly workflow names an output and a merge input for every shard of the plan.
  const workflow = await readFile(new URL('../.github/workflows/weekly.yml', import.meta.url), 'utf8');
  for (const { shard, runner } of shards) {
    const job = runner ? 'native' : 'conformance';
    assert.ok(workflow.includes(`shard_${shard}: \${{ matrix.shard == ${shard} && steps.result.outputs.payload || '' }}`));
    assert.ok(workflow.includes(`SHARD_${shard}: \${{ needs.${job}.outputs.shard_${shard} }}`));
  }
  // Only a failed Windows or macOS job may leave the run green.
  const jobText = (name: string) => workflow.slice(workflow.indexOf(`\n  ${name}:\n`)).split(/\n  [\w-]+:\n/)[1];
  assert.ok(jobText('native').includes('\n    continue-on-error: true\n'));
  assert.ok(!jobText('conformance').includes('\n    continue-on-error:'));
  assert.ok(!jobText('results').includes('continue-on-error:'));
  // A program on these runners has the rights of its job. Its job starts after the runtime
  // image is in the cache, and the final job replaces a results artifact uploaded before it.
  assert.ok(jobText('native').startsWith('    needs: [plan, gst-image]\n'));
  assert.ok(jobText('gst-image').includes("needs.plan.outputs.has_native == 'true'"));
  // They start only if a lookup in the image job found the entry, also after a save.
  assert.ok(jobText('native').includes("&& needs.gst-image.outputs.in_cache == 'true' }}\n"));
  assert.ok(jobText('gst-image').includes(
    "      in_cache: ${{ steps.cached.outputs.cache-hit == 'true' || steps.confirm.outputs.cache-hit == 'true' }}\n",
  ));
  const lookups = jobText('gst-image').split('        uses: actions/cache/restore@').slice(1);
  assert.equal(lookups.length, 2);
  assert.ok(lookups.every((step) => step.includes('          key: ${{ needs.plan.outputs.gst_cache_key }}\n          lookup-only: true\n')));
  assert.ok(jobText('gst-image').indexOf('        id: confirm\n') > jobText('gst-image').indexOf('actions/cache/save@'));
  assert.ok(jobText('results').includes('\n          overwrite: true\n'));
  assert.ok(!jobText('native').includes('overwrite:') && !jobText('conformance').includes('overwrite:'));
});

test('a recipe may name only a hosted Windows or macOS runner, and no image with it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-runner-'));
  const id = 'eerimoq_moblin';
  const recipe = { commit: '88799ee3549e1ee5b0c5421c31c55718bfb5d06d', profiles: { receiver: {} } };
  const write = (extra: object) => writeFile(join(root, id, 'program.json'), JSON.stringify({ ...recipe, ...extra }));
  try {
    await mkdir(join(root, id));
    for (const runner of ['macos-26', 'macos-15-intel', 'windows-2025', 'windows-11-arm']) {
      await write({ runner });
      assert.deepEqual(await plan(root), [{ shard: 1, programs: [id], runner }]);
    }
    for (const runner of ['ubuntu-24.04', 'self-hosted', 'macos-latest', 'windows-2025 ', '', 26, ['macos-26']]) {
      await write({ runner });
      await assert.rejects(plan(root), /Invalid runner/);
    }
    await write({ runner: 'macos-26', image_target: 'base' });
    await assert.rejects(plan(root), /Invalid runner/);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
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
