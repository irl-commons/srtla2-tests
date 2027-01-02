import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileDigest, loadProfile } from '../src/profile.ts';
import type { Profile } from '../src/profile.ts';

test('a pinned local artifact must be the one selected by the start command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'srtla-profile-'));
  const binary = join(dir, 'pinned');
  const manifest = join(dir, 'manifest.json');
  const start = join(dir, 'start.json');
  try {
    await writeFile(binary, 'local fixture');
    const profile: Profile = {
      name: 'BELABOX_srtla',
      role: 'sender',
      commit: '37862da3d0c13b46956efd3f88877053293d97d6',
      argv: [binary],
    };
    const prepare = async () => {
      await writeFile(start, JSON.stringify(profile));
      await writeFile(
        manifest,
        JSON.stringify([
          {
            profile: basename(start),
            binary,
            sha256: await fileDigest(binary),
            profile_sha256: await fileDigest(start),
          },
        ]),
      );
      return fileDigest(manifest);
    };
    const digest = await prepare();
    assert.equal((await loadProfile(start, manifest, digest)).binary, binary);
    profile.argv = [join(dir, 'other')];
    const changed = await prepare();
    await assert.rejects(loadProfile(start, manifest, changed), /does not select the manifested binary/);
    profile.argv = [binary];
    Object.assign(profile, { launcher: join(dir, 'other'), start_profile: start, artifact_dir: dir });
    const withLauncher = await prepare();
    await assert.rejects(loadProfile(start, manifest, withLauncher), /local profile has launcher fields/i);
    delete profile.launcher;
    delete profile.start_profile;
    delete profile.artifact_dir;
    const beforeMutation = await prepare();
    await writeFile(binary, 'changed fixture');
    await assert.rejects(loadProfile(start, manifest, beforeMutation), /binary digest mismatch/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('address_families accepts valid unique families and rejects empty, duplicate, or unknown entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'srtla-profile-af-'));
  const binary = join(dir, 'pinned');
  const manifest = join(dir, 'manifest.json');
  const start = join(dir, 'start.json');
  try {
    await writeFile(binary, 'local fixture');
    const writeCase = async (address_families: unknown) => {
      const profile = {
        name: 'BELABOX_srtla',
        role: 'receiver',
        commit: '37862da3d0c13b46956efd3f88877053293d97d6',
        argv: [binary],
        address_families,
      };
      await writeFile(start, JSON.stringify(profile));
      await writeFile(
        manifest,
        JSON.stringify([
          {
            profile: basename(start),
            binary,
            sha256: await fileDigest(binary),
            profile_sha256: await fileDigest(start),
          },
        ]),
      );
      return fileDigest(manifest);
    };
    const good = await writeCase(['ipv4', 'ipv6', 'mixed']);
    const loaded = await loadProfile(start, manifest, good);
    assert.deepEqual(loaded.address_families, ['ipv4', 'ipv6', 'mixed']);

    for (const bad of [[], ['ipv4', 'ipv4'], ['ipv4', 'unix'], 'ipv6']) {
      const digest = await writeCase(bad);
      await assert.rejects(loadProfile(start, manifest, digest), /Invalid address_families/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
