// Runs the trials of one program on the Windows or macOS runner it was built on, and writes
// the same result shard that ci-run.ts writes for a Linux shard.
import { resolve } from 'node:path';
import { loadProgram, reportFor } from '../programs/native.ts';
import type { Role } from '../src/wire.ts';
import { checkoutIdentity, writeShard } from './ci-run.ts';
import { declaration, verifyRuntimeReport, writeRuntimeReceipts } from './ci-runtime.ts';

async function runNativeShard(build: string, output: string, id: string, receipts?: string): Promise<void> {
  const identity = checkoutIdentity();
  const program = loadProgram(id);
  const { roles, commit } = await declaration(resolve(import.meta.dirname, '..', 'programs'), id);
  const completed = [];
  // The roles share the loopback of the runner, so they run one after the other.
  for (const role of roles.toSorted((left, right) => Number(right === 'sender') - Number(left === 'sender'))) {
    const profile = { id, role: role as Role, commit, args: [] };
    const stdout = await reportFor(program, role, build, identity.repository);
    const { receipts: packed, ...report } = verifyRuntimeReport(profile, identity, stdout);
    completed.push(report);
    // Receipts are diagnostics; a problem with them never costs the verified result.
    if (receipts) {
      await writeRuntimeReceipts(profile, receipts, packed).catch(() =>
        console.warn(`Could not keep the receipts for ${id}.${role}`));
    }
  }
  await writeShard(output, identity, completed);
}

if (import.meta.main) {
  const receipts = process.env.CONFORMANCE_RECEIPTS;
  const [build, output, id, ...rest] = process.argv.slice(2);
  if (!build || !output || !id || rest.length) throw new Error('Expected build folder, output folder and one program ID');
  await runNativeShard(resolve(build), resolve(output), id, receipts ? resolve(receipts) : undefined);
}
