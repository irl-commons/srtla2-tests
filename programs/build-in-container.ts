#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Program = {
  name: string;
  role: string[];
  source: string;
  commit: string;
  image_target: string;
  toolchain: { rust?: string };
  source_locks: Record<string, string>;
  submodules?: Record<string, string>;
  patches: { file: string }[];
  profiles: Record<string, { profile: string; artifact: string }>;
};

const name = process.argv[2];
const recipe = join('/recipes', name);
const program: Program = JSON.parse(readFileSync(join(recipe, 'program.json'), 'utf8'));
const source = '/work/source';

Object.assign(process.env, {
  SOURCE_COMMIT: program.commit,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C.UTF-8',
  TZ: 'UTC',
});
if (program.toolchain.rust) process.env.RUST_TOOLCHAIN = program.toolchain.rust;
mkdirSync(process.env.HOME!, { recursive: true });

function git(args: string[], cwd = source): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

execFileSync('bash', [
  '-c', 'source /recipes/common.sh; fetch_commit "$@"', '--',
  program.source, program.commit, source,
], { stdio: 'inherit' });
process.env.SOURCE_DATE_EPOCH = git(['show', '-s', '--format=%ct', 'HEAD']);

for (const [file, digest] of Object.entries(program.source_locks)) {
  const actual = createHash('sha256').update(readFileSync(join(source, file))).digest('hex');
  if (actual !== digest) throw new Error(`Source lock mismatch for ${file}`);
}
for (const [path, pin] of Object.entries(program.submodules ?? {})) {
  const [mode, kind, commit] = git(['ls-tree', 'HEAD', '--', path]).split(/\s+/);
  if (mode !== '160000' || kind !== 'commit' || commit !== pin) {
    throw new Error(`Unexpected gitlink for ${path}`);
  }
  execFileSync('git', ['submodule', 'update', '--init', '--depth=1', '--', path], {
    cwd: source, stdio: 'inherit',
  });
  if (git(['rev-parse', 'HEAD'], join(source, path)) !== pin) {
    throw new Error(`Submodule pin mismatch for ${path}`);
  }
}
for (const { file } of program.patches) git(['apply', join(recipe, file)]);

process.chdir(source);
process.execve('/bin/bash', ['bash', join(recipe, 'build.sh')], process.env);
