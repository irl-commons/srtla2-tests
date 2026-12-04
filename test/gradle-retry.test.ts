import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const retry = fileURLToPath(new URL('../programs/mesmerize08_NexusIRL/gradle-retry.sh', import.meta.url));
const pluginError = "- Plugin Repositories (could not resolve plugin artifact 'example.plugin:marker:1.0')";

for (const fixture of [
  { name: 'successful build', first: 0, message: 'BUILD SUCCESSFUL', last: 0, retries: false },
  { name: 'plugin repository failure', first: 1, message: pluginError, last: 0, retries: true },
  { name: 'dependency download failure', first: 1, message: "> Could not GET 'https://example.com/artifact.pom'.", last: 0, retries: true },
  { name: 'dependency metadata failure', first: 1, message: "> Could not HEAD 'https://example.com/artifact.pom'.", last: 0, retries: true },
  { name: 'persistent plugin repository failure', first: 1, message: pluginError, last: 17, retries: true },
  { name: 'compiler failure', first: 9, message: 'Compilation failed with an unresolved reference.', last: 9, retries: false },
  { name: 'log write failure after a plugin error', first: 1, message: pluginError, last: 28, retries: false, writerFails: true },
]) {
  test(`Gradle retry handles ${fixture.name}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'srtla-gradle-retry-'));
    try {
      const calls = join(root, 'calls');
      await writeFile(join(root, 'gradlew'), `#!/bin/sh
printf 'gradle %s\n' "$*" >> "$FIXTURE_CALLS"
if [ "$1" = --refresh-dependencies ]; then
    exit "$FIXTURE_RETRY_STATUS"
fi
printf '%s\n' "$FIXTURE_MESSAGE" >&2
exit "$FIXTURE_FIRST_STATUS"
`, { mode: 0o700 });
      await writeFile(join(root, 'sleep'), '#!/bin/sh\nprintf "sleep %s\\n" "$*" >> "$FIXTURE_CALLS"\n', { mode: 0o700 });
      if (fixture.writerFails) {
        await writeFile(join(root, 'tee'), '#!/bin/sh\ncat > "$1"\ncat "$1"\nexit 28\n', { mode: 0o700 });
      }
      const env = {
        ...process.env,
        PATH: `${root}:${process.env.PATH}`,
        FIXTURE_CALLS: calls,
        FIXTURE_MESSAGE: fixture.message,
        FIXTURE_FIRST_STATUS: String(fixture.first),
        FIXTURE_RETRY_STATUS: String(fixture.last),
      };
      const args = ['--no-daemon', ':tools:srtla-receiver:installDist'];
      const result = spawnSync('bash', [retry, ...args], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, fixture.last, result.stderr);
      assert.ok(result.stdout.includes(fixture.message));
      const expected = [`gradle ${args.join(' ')}`];
      if (fixture.retries) expected.push('sleep 10', `gradle --refresh-dependencies ${args.join(' ')}`);
      assert.equal(await readFile(calls, 'utf8'), expected.join('\n') + '\n');
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}
