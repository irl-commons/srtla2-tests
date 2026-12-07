import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { idPattern } from '../src/profile.ts';
import { declaration } from './ci-runtime.ts';
import type { Declaration } from './ci-runtime.ts';

export { declaration } from './ci-runtime.ts';
export type { Declaration } from './ci-runtime.ts';

export interface BuildGroup {
  shard: number;
  programs: string[];
  image?: 'gst';
  // The Windows or macOS runner of a group that does not run in the Linux container.
  runner?: string;
}

// The Linux shards come first, numbered from one. Each program that names a Windows or macOS
// runner then gets a group of its own on that runner, because its roles share the runner's
// loopback and run one after the other.
export async function plan(root: string, shardCount = 5): Promise<BuildGroup[]> {
  const declared = [];
  for (const candidate of await readdir(root, { withFileTypes: true })) {
    if (!candidate.isDirectory() || !idPattern.test(candidate.name)) continue;
    const files = await readdir(join(root, candidate.name));
    if (files.includes('program.json')) declared.push(await declaration(root, candidate.name));
  }
  if (!declared.length) throw new Error('No pinned program profiles found');
  const programs = declared.filter((program) => !program.runner);
  const native = declared.filter((program) => program.runner).sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const gstreamer = programs.filter((program) => program.imageTarget === 'gst');
  // A cold GStreamer image build can take longer than the trials in a regular shard.
  const isolateGstreamer = shardCount > 1 && gstreamer.length > 0 && gstreamer.length < programs.length;
  const regular = isolateGstreamer ? programs.filter((program) => program.imageTarget !== 'gst') : programs;
  const regularShards = Math.min(shardCount - Number(isolateGstreamer), regular.length);
  const total = (program: Declaration): number =>
    program.roles.reduce((minutes, role) => minutes + (role === 'sender' ? 34 : 21), 0);
  regular.sort((a, b) => total(b) - total(a) || a.id.localeCompare(b.id, 'en'));
  const shards = Array.from({ length: regularShards }, (_, i) => ({
    shard: i + 1,
    programs: [] as string[],
    weight: 0,
  }));
  for (const program of regular) {
    const next = shards.reduce((a, b) => (a.weight <= b.weight ? a : b));
    next.programs.push(program.id);
    next.weight += total(program);
  }
  const groups: BuildGroup[] = shards.map(({ shard, programs }) => ({ shard, programs }));
  if (isolateGstreamer) {
    groups.push({ shard: groups.length + 1, programs: gstreamer.map((program) => program.id).sort(), image: 'gst' });
  }
  for (const { id, runner } of native) groups.push({ shard: groups.length + 1, programs: [id], runner });
  return groups;
}

if (import.meta.main) {
  console.log(JSON.stringify({ include: await plan(process.argv[2] ?? 'programs') }));
}
