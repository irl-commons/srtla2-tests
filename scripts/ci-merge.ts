import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkCoverage, checkRuleRows } from '../src/coverage.ts';
import type { ProfileCoverage } from '../src/coverage.ts';
import { writeResults } from '../src/results.ts';
import type { Results } from '../src/results.ts';
import { sha256 } from '../src/spec.ts';
import { declaration, plan } from './ci-plan.ts';

export async function mergeShards(packageRoot: string, shardRoot: string, output: string): Promise<void> {
  const expected = await plan(packageRoot);
  const shards = [];
  for (const { shard, programs } of expected) {
    const path = join(shardRoot, `shard-${shard}`, 'shard.json');
    const data = await readFile(path);
    const digest = (await readFile(path + '.sha256', 'utf8')).split(/\s/)[0];
    if (sha256(data) !== digest) throw new Error(`Results shard ${shard} digest mismatch`);
    const pack: { result: Results; coverage: ProfileCoverage[] } = JSON.parse(data.toString('utf8'));
    const roles = (await Promise.all(programs.map((id) => declaration(packageRoot, id)))).flatMap(
      (program) => program.roles.map((role) => ({ program: program.id, role })),
    );
    checkCoverage(roles, pack.coverage);
    for (const profile of roles) {
      const start = JSON.parse(
        await readFile(join(packageRoot, profile.program, `start.${profile.role}.json`), 'utf8'),
      );
      checkRuleRows(profile, start, pack.result.results);
    }
    if (
      pack.result.results.some(
        (row) => !roles.some((role) => role.program === row.program && role.role === row.role),
      )
    ) {
      throw new Error(`Unexpected result rows in shard ${shard}`);
    }
    shards.push(pack.result);
  }
  const identity = shards[0].tests;
  if (
    shards.some(
      ({ tests }) =>
        tests.repository !== identity.repository ||
        tests.commit !== identity.commit ||
        tests.spec !== identity.spec,
    )
  ) {
    throw new Error('Results refer to different test identities');
  }
  await writeResults(
    output,
    identity,
    shards.flatMap((shard) => shard.results),
  );
}

if (import.meta.main) {
  const [shardRoot, output] = process.argv.slice(2);
  if (!shardRoot || !output) throw new Error('Expected shard directory and results file');
  await mergeShards('programs', shardRoot, output);
}
