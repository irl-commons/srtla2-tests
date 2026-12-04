#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

type Program = { name: string; source: string; commit: string };
const root = import.meta.dirname;
const checkedAt = new Date().toISOString();
let failed = false;

console.log('program\tpinned\tdefault_branch\thead\tchecked_at_utc\tstatus');
for (const directory of readdirSync(root, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .sort((left, right) => left.name.localeCompare(right.name))) {
  let manifest: string;
  try {
    manifest = readFileSync(join(root, directory.name, 'program.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
    throw error;
  }
  const program: Program = JSON.parse(manifest);
  try {
    const refs = execFileSync('git', ['ls-remote', '--symref', '--exit-code', program.source, 'HEAD'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1];
    const head = /^([0-9a-f]{40})\tHEAD$/m.exec(refs)?.[1];
    if (!branch || !head) throw new Error('Remote did not report a default branch and commit.');
    const status = program.commit === head ? 'current' : 'different';
    console.log([program.name, program.commit, branch, head, checkedAt, status].join('\t'));
  } catch (error) {
    failed = true;
    console.error(`${program.name}: ${(error as Error).message}`);
    console.log([program.name, program.commit, '', '', checkedAt, 'unavailable'].join('\t'));
  }
}
process.exitCode = failed ? 1 : 0;
