import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { checkIdentity, idPattern } from '../src/profile.ts';
import type { Role } from '../src/wire.ts';

export interface BuildGroup {
  shard: number;
  programs: string[];
}
export interface Declaration {
  id: string;
  commit: string;
  roles: Role[];
}

export async function declaration(root: string, id: string): Promise<Declaration> {
  if (!idPattern.test(id)) throw new Error('Invalid program ID');
  const program = JSON.parse(await readFile(join(root, id, 'program.json'), 'utf8'));
  const roles = Object.keys(program.profiles ?? {}) as Role[];
  if (roles.length === 0 || roles.some((role) => role !== 'sender' && role !== 'receiver')) {
    throw new Error(`Invalid program role in ${id}`);
  }
  for (const role of roles) checkIdentity(id, role, program.commit);
  return { id, commit: program.commit, roles };
}

export async function plan(root: string, shardCount = 4): Promise<BuildGroup[]> {
  const programs = [];
  for (const candidate of await readdir(root, { withFileTypes: true })) {
    if (!candidate.isDirectory() || !idPattern.test(candidate.name)) continue;
    const files = await readdir(join(root, candidate.name));
    if (files.includes('program.json')) programs.push(await declaration(root, candidate.name));
  }
  if (!programs.length) throw new Error('No pinned program profiles found');
  const total = (program: Declaration): number =>
    program.roles.reduce((minutes, role) => minutes + (role === 'sender' ? 34 : 21), 0);
  programs.sort((a, b) => total(b) - total(a) || a.id.localeCompare(b.id, 'en'));
  const shards = Array.from({ length: Math.min(shardCount, programs.length) }, (_, i) => ({
    shard: i + 1,
    programs: [] as string[],
    weight: 0,
  }));
  for (const program of programs) {
    const next = shards.reduce((a, b) => (a.weight <= b.weight ? a : b));
    next.programs.push(program.id);
    next.weight += total(program);
  }
  return shards.map(({ shard, programs }) => ({ shard, programs }));
}

if (import.meta.main) {
  console.log(JSON.stringify({ include: await plan(process.argv[2] ?? 'programs') }));
}
