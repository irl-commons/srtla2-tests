import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../programs/apt-install.sh', import.meta.url));

async function install(mode: string) {
  const folder = await mkdtemp(join(tmpdir(), 'srtla-apt-'));
  const commands = join(folder, 'commands');
  const pauses = join(folder, 'pauses');
  try {
    await writeFile(commands, '');
    await writeFile(pauses, '');
    await writeFile(
      join(folder, 'apt-get'),
      `#!/bin/sh
case " $* " in
  *" update "*) step=update ;;
  *" install "*) step=install ;;
  *) exit 99 ;;
esac
attempt=$(grep -c "^$step " "$APT_FIXTURE_COMMANDS" || true)
printf '%s %s\\n' "$step" "$*" >> "$APT_FIXTURE_COMMANDS"
case "$APT_FIXTURE_MODE" in
  transient) if [ "$attempt" -ge 1 ]; then exit 0; fi ;;
  late) if [ "$attempt" -ge 3 ]; then exit 0; fi ;;
esac
url=https://snapshot.ubuntu.com/ubuntu/20261130T000000Z/dists/noble/InRelease
if [ "$step" = install ]; then
  url=https://snapshot.ubuntu.com/ubuntu/20261130T000000Z/pool/main/g/gcc-defaults/gcc.deb
fi
status=503
case "$APT_FIXTURE_MODE" in
  forbidden) status=403 ;;
  other-host) url=https://example.com/noble/InRelease ;;
esac
printf 'E: Failed to fetch %s  %s\\n' "$url" "$status" >&2
exit 100
`,
      { mode: 0o700 },
    );
    await writeFile(join(folder, 'sleep'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$APT_FIXTURE_PAUSES"\n', {
      mode: 0o700,
    });
    const result = spawnSync('bash', [installer, 'gcc', 'make'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${folder}:${process.env.PATH}`,
        APT_FIXTURE_MODE: mode,
        APT_FIXTURE_COMMANDS: commands,
        APT_FIXTURE_PAUSES: pauses,
      },
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      commands: (await readFile(commands, 'utf8')).trimEnd().split('\n'),
      pauses: (await readFile(pauses, 'utf8')).trim(),
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('a snapshot 503 retries the same update and install commands once', async () => {
  const result = await install('transient');
  assert.equal(result.status, 0, result.output);
  const options = '-o Acquire::Retries=8 -o Acquire::https::Timeout=30';
  const update = `update ${options} -o APT::Update::Error-Mode=any update`;
  const packages = `install ${options} install -y --no-install-recommends gcc make`;
  assert.deepEqual(result.commands, [update, update, packages, packages]);
  assert.equal(result.pauses, '30\n30');
});

test('a snapshot 503 can recover after waiting through all three delays', async () => {
  const result = await install('late');
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.commands.map((command) => command.split(' ')[0]), [
    'update', 'update', 'update', 'update', 'install', 'install', 'install', 'install',
  ]);
  assert.equal(result.pauses, '30\n60\n120\n30\n60\n120');
});

test('a persistent snapshot 503 gives up after the last retry', async () => {
  const result = await install('persistent');
  assert.equal(result.status, 100, result.output);
  assert.equal(result.commands.length, 4);
  assert.ok(result.commands.every((command) => command === result.commands[0]));
  assert.equal(result.pauses, '30\n60\n120');
});

for (const mode of ['forbidden', 'other-host']) {
  test(`an APT failure from ${mode} is reported immediately`, async () => {
    const result = await install(mode);
    assert.equal(result.status, 100, result.output);
    assert.equal(result.commands.length, 1);
    assert.equal(result.pauses, '');
  });
}
