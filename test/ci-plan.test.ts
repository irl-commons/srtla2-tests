import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { plan } from '../scripts/ci-plan.ts';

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
