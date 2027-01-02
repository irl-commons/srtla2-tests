import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import type { AddressFamily } from './loopback.ts';
import type { Role } from './wire.ts';

export interface Profile {
  name: string;
  role: Role;
  commit: string;
  argv: string[];
  binary?: string;
  binary_sha256?: string;
  env?: Record<string, string>;
  files?: Record<string, string>;
  cwd?: string;
  artifact_dir?: string;
  launcher?: string;
  start_profile?: string;
  links?: 1 | 2;
  address_families?: AddressFamily[];
  srt_input?: 'internal';
  srt_endpoint?: 'internal';
  // The receiver accepts SRT data only on a connection it accepted; open one per group.
  srt_session?: { streamid: string; latency_ms?: number };
  start_delay?: number;
  ready_log_contains?: string;
  udp_bind?: string[];
}

interface ManifestEntry {
  profile: string;
  binary: string;
  sha256: string;
  profile_sha256: string;
}

export const shaPattern = /^[0-9a-f]{40}$/;
// A GitHub-hosted Windows or macOS runner label, such as windows-2025 or macos-26, in the recipe
// of a program that cannot run in the Linux container. The weekly workflow starts a job on
// this label, so nothing else may stand there.
export const runnerPattern = /^(?:windows|macos)-\d+(?:-[a-z0-9]+)*$/;
const binaryPattern = /^[0-9a-f]{64}$/;
export const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

const registry = new Map(
  (await readFile(new URL('../spec/program-ids.txt', import.meta.url), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [id, roles, commit] = line.split(' ');
      if (!idPattern.test(id) || !shaPattern.test(commit))
        throw new Error('Invalid program registry entry');
      return [id, { roles: roles.split(','), commit }];
    }),
);

export function checkIdentity(name: string, role: Role, commit: string): void {
  const entry = registry.get(name);
  if (!entry || !entry.roles.includes(role) || entry.commit !== commit) {
    throw new Error(`Program identity differs from the registry for ${name}.${role}`);
  }
}

function validate(profile: Profile): void {
  if (
    !idPattern.test(profile.name) ||
    !['sender', 'receiver'].includes(profile.role) ||
    !Array.isArray(profile.argv) ||
    !profile.argv.length ||
    profile.argv.some((value) => typeof value !== 'string')
  ) {
    throw new Error('Invalid launch profile');
  }
  checkIdentity(profile.name, profile.role, profile.commit);
  if (profile.links !== undefined && profile.links !== 1 && profile.links !== 2) {
    throw new Error('Launch profile must have one or two links');
  }
  if (profile.address_families !== undefined) {
    const allowed = new Set<AddressFamily>(['ipv4', 'ipv6', 'mixed']);
    if (
      !Array.isArray(profile.address_families) ||
      !profile.address_families.length ||
      new Set(profile.address_families).size !== profile.address_families.length ||
      profile.address_families.some((family) => !allowed.has(family))
    ) {
      throw new Error('Invalid address_families setting');
    }
  }
  const session = profile.srt_session;
  if (
    session !== undefined &&
    (profile.role !== 'receiver' ||
      profile.srt_endpoint !== 'internal' ||
      typeof session.streamid !== 'string' ||
      !/^[\x21-\x7e]{1,512}$/.test(session.streamid) ||
      (session.latency_ms !== undefined &&
        (!Number.isInteger(session.latency_ms) || session.latency_ms < 0 || session.latency_ms > 0xffff)))
  ) {
    throw new Error('Invalid SRT session settings');
  }
  const startup = profile.start_delay ?? 1;
  if (!Number.isFinite(startup) || startup < 0.45 || startup > 5)
    throw new Error('Invalid startup interval');
}

export async function loadBuiltProfile(
  path: string,
  name: string,
  role: Role,
  commit: string,
  artifactDir: string,
  launcher: string,
): Promise<Profile> {
  const start = JSON.parse(await readFile(path, 'utf8'));
  const profile: Profile = {
    ...start,
    name,
    role,
    commit,
    artifact_dir: artifactDir,
    launcher,
    start_profile: path,
  };
  validate(profile);
  if (!isAbsolute(artifactDir) || !isAbsolute(launcher) || !isAbsolute(path)) {
    throw new Error('Artifact, launcher, and start profile must use absolute paths');
  }
  const template = profile.argv[0];
  const plugin =
    template === 'gst-launch-1.0' &&
    profile.argv.includes('srtlasink') &&
    profile.env?.GST_PLUGIN_PATH === '{artifact_dir}/lib';
  const suffix = plugin ? '/lib/libgstsrtla.so' : template.slice('{artifact_dir}'.length);
  if (!plugin && !template.startsWith('{artifact_dir}/')) {
    throw new Error('The launch profile must select an executable inside the indexed artifact');
  }
  const root = await realpath(artifactDir);
  const executable = await realpath(resolve(root, '.' + suffix));
  const contained = relative(root, executable);
  if (!contained || contained === '..' || contained.startsWith('../') || isAbsolute(contained)) {
    throw new Error('Executable resolves outside the indexed artifact');
  }
  await access(executable, plugin ? constants.R_OK : constants.X_OK);
  return profile;
}

export async function loadProfile(
  path: string,
  manifestPath: string,
  manifestDigest: string,
): Promise<Profile> {
  if (
    !manifestPath ||
    !binaryPattern.test(manifestDigest) ||
    (await fileDigest(manifestPath)) !== manifestDigest
  ) {
    throw new Error('Startup manifest digest mismatch');
  }
  if (dirname(resolve(path)) !== dirname(resolve(manifestPath))) {
    throw new Error('The startup manifest and profile must share a directory');
  }
  const manifest: ManifestEntry[] = JSON.parse(await readFile(manifestPath, 'utf8'));
  const listed = manifest.filter((row) => row.profile === basename(path));
  if (listed.length !== 1 || (await fileDigest(path)) !== listed[0].profile_sha256) {
    throw new Error('Startup profile digest mismatch');
  }
  const profile: Profile = JSON.parse(await readFile(path, 'utf8'));
  if (['launcher', 'start_profile', 'artifact_dir'].some((key) => Object.hasOwn(profile, key))) {
    throw new Error('Local profile has launcher fields');
  }
  validate(profile);
  profile.binary = listed[0].binary;
  profile.binary_sha256 = listed[0].sha256;
  if (!isAbsolute(profile.binary) || !binaryPattern.test(profile.binary_sha256)) {
    throw new Error('Startup binary identity is missing');
  }
  const direct = profile.argv[0] === profile.binary;
  const shell =
    profile.argv[0] === '/bin/sh' &&
    profile.argv[1] === '-c' &&
    profile.argv.length === 3 &&
    profile.argv[2].endsWith(`; exec ${profile.binary} {scratch}/mediamtx.yml`);
  const plugin =
    profile.argv[0] === '/usr/bin/gst-launch-1.0' &&
    profile.argv.includes('srtlasink') &&
    basename(profile.binary) === 'libgstsrtla.so' &&
    profile.env?.GST_PLUGIN_PATH === dirname(profile.binary);
  if (!direct && !shell && !plugin) throw new Error('Startup argv does not select the manifested binary');
  await checkBinary(profile);
  return profile;
}

export async function checkBinary(profile: Profile): Promise<void> {
  if (!profile.binary || (await fileDigest(profile.binary)) !== profile.binary_sha256) {
    throw new Error(`Startup binary digest mismatch for ${profile.name}.${profile.role}`);
  }
}
