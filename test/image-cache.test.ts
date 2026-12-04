import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the image cache prepares and saves only the tagged GStreamer image', async () => {
  const root = await mkdtemp(join(tmpdir(), 'srtla-image-cache-'));
  const repository = fileURLToPath(new URL('../', import.meta.url));
  const calls = join(root, 'calls');
  const archive = join(root, 'image.tar');
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    IMAGE_CACHE_TEST_ROOT: root,
    GITHUB_ACTIONS: 'true',
    GITHUB_JOB: 'gst-image',
    GITHUB_WORKFLOW_REF: 'example/tests/.github/workflows/weekly.yml@refs/heads/main',
    GITHUB_WORKSPACE: repository,
  };
  try {
    await writeFile(join(root, 'docker'), `#!/bin/sh
printf '%s\n' "$*" >> "$IMAGE_CACHE_TEST_ROOT/calls"
case "$1 $2" in
  'image inspect') test -f "$IMAGE_CACHE_TEST_ROOT/built" && echo sha256:fixture ;;
  'build --platform') touch "$IMAGE_CACHE_TEST_ROOT/built" ;;
  'image save') test "$3" = --output && printf 'fixture' > "$4" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    const args = ['programs/build.ts', '--save-gstreamer-image', archive];
    execFileSync(process.execPath, args, { cwd: repository, env });
    const [inspect, build, recheck, save, ...extra] = (await readFile(calls, 'utf8')).trimEnd().split('\n');
    const tag = inspect.split(' ').at(-1);
    assert.match(tag ?? '', /^srtla-programs:gst-[0-9a-f]{24}$/);
    assert.match(build, new RegExp(`--target gst --tag ${tag} `));
    assert.equal(recheck, inspect);
    assert.equal(save, `image save --output ${archive} ${tag}`);
    assert.deepEqual(extra, []);
    assert.equal(await readFile(archive, 'utf8'), 'fixture');
    await writeFile(calls, '');
    execFileSync(process.execPath, args, { cwd: repository, env });
    assert.equal(await readFile(calls, 'utf8'), `${inspect}\n${save}\n`);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
