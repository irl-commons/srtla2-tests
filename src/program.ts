import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chown, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST, LINK_HOSTS, Loopback } from './loopback.ts';
import { Inconclusive } from './oracle.ts';
import type { Profile } from './profile.ts';

const cleanPath = '/usr/local/bin:/usr/bin:/bin';
const logLimit = 1024 * 1024;

function expand(template: string, fields: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (_match, field) => {
    if (!Object.hasOwn(fields, field)) throw new Error(`Unknown startup placeholder ${field}`);
    return fields[field];
  });
}

export interface Program {
  child: ChildProcess;
  output(): string;
  stop(): Promise<void>;
}

export async function startProgram(
  profile: Profile,
  wire: Loopback,
  scratch: string,
  links: number,
): Promise<Program> {
  const fields: Record<string, string> = {
    artifact_dir: profile.artifact_dir ?? '',
    host: HOST,
    link_a: LINK_HOSTS[0],
    link_b: LINK_HOSTS[1],
    listen_port: String(wire.listenPort),
    endpoint_port: String(profile.srt_endpoint === 'internal' ? wire.inputPort : wire.endpointPort),
    input_port: String(wire.inputPort),
    scratch,
    links_file: join(scratch, profile.files?.['links.txt'] == null ? 'links' : 'links.txt'),
  };
  let command: string[];
  let cwd = scratch;
  const env: Record<string, string> = { PATH: cleanPath, LANG: 'C.UTF-8', HOME: scratch, TMPDIR: scratch };
  if (profile.launcher && profile.start_profile && profile.artifact_dir) {
    const overrides = ['host', 'listen_port', 'input_port', 'endpoint_port', 'link_a', 'link_b'].flatMap(
      (key) => ['--set', `${key}=${fields[key]}`],
    );
    command = [
      process.execPath,
      profile.launcher,
      profile.start_profile,
      profile.artifact_dir,
      '--scratch',
      scratch,
      ...overrides,
      '--set',
      `links=${links}`,
    ];
  } else {
    if (!profile.files?.['links.txt']) {
      await writeFile(fields.links_file, LINK_HOSTS.slice(0, links).join('\n') + '\n', { mode: 0o600 });
    }
    for (const [file, contents] of Object.entries(profile.files ?? {})) {
      if (!/^[\w.\-]+$/.test(file) || file === '.' || file === '..')
        throw new Error('Invalid startup filename');
      const material =
        file === 'links.txt' && links === 1
          ? contents
              .split('\n')
              .filter((line) => !line.includes('{link_b}'))
              .join('\n')
          : contents;
      await writeFile(join(scratch, file), expand(material, fields), { mode: 0o600 });
    }
    command = profile.argv.map((value) => expand(value, fields));
    cwd = profile.cwd ? expand(profile.cwd, fields) : scratch;
    Object.assign(
      env,
      Object.fromEntries(
        Object.entries(profile.env ?? {}).map(([key, value]) => [key, expand(value, fields)]),
      ),
    );
  }
  const argv =
    process.env.CONFORMANCE_NESTED_PID === '1'
      ? ['unshare', '--pid', '--fork', '--kill-child', '--', ...command]
      : command;
  const worker = process.env.CONFORMANCE_WORKER_ID;
  let ownership: { uid: number; gid: number } | undefined;
  if (worker) {
    if (!/^[1-9]\d*:[1-9]\d*$/.test(worker) || process.getuid?.() !== 0) {
      throw new Error('Expected an unprivileged worker UID and GID');
    }
    const [uid, gid] = worker.split(':').map(Number);
    ownership = { uid, gid };
    await chown(scratch, uid, gid);
  }
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    env,
    ...ownership,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const exit = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      if (output.length < logLimit) output += chunk.slice(0, logLimit - output.length);
    });
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  const program: Program = {
    child,
    output: () => output,
    stop: async () => {
      signalGroup('SIGTERM');
      await Promise.race([exit, delay(250)]);
      signalGroup('SIGKILL');
      await exit;
    },
  };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    return program;
  } catch {
    await program.stop();
    throw new Inconclusive('Program could not be started', 'start_failed');
  }
}

function inductionReply(request: Buffer): Buffer | undefined {
  if (request.length !== 64 || request.readUInt16BE() !== 0x8000 || request.readUInt32BE(36) !== 1) return;
  const reply = Buffer.alloc(64);
  reply.writeUInt32BE(0x80000000, 0);
  reply.writeUInt32BE(request.readUInt32BE(40), 12);
  reply.writeUInt32BE(5, 16);
  reply.writeUInt16BE(0x4a17, 22);
  request.copy(reply, 24, 24, 36);
  reply.writeUInt32BE(1, 36);
  reply.writeUInt32BE(0x10203040, 40);
  reply.writeUInt32BE(0x50607080, 44);
  reply.set([127, 0, 0, 1], 48);
  return reply;
}

async function udpBound(port: number): Promise<boolean> {
  const address = port.toString(16).padStart(4, '0').toUpperCase();
  for (const file of ['/proc/net/udp', '/proc/net/udp6']) {
    const table = await readFile(file, 'ascii').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (
      table
        .split('\n')
        .slice(1)
        .some((line) =>
          line
            .trim()
            .split(/\s+/)[1]
            ?.endsWith(':' + address),
        )
    ) {
      return true;
    }
  }
  return false;
}

export async function waitForProgram(program: Program, profile: Profile, wire: Loopback): Promise<boolean> {
  const started = performance.now();
  const deadline = started + (profile.start_delay ?? (profile.srt_input === 'internal' ? 4 : 1)) * 1000;
  if (profile.role === 'sender' && profile.srt_input !== 'internal') return true;
  while (
    performance.now() < deadline &&
    program.child.exitCode === null &&
    program.child.signalCode === null
  ) {
    if (profile.role === 'sender') {
      if (wire.hasQueued) return true;
      await delay(20);
      continue;
    }
    const bound = await udpBound(wire.listenPort);
    const announced = !profile.ready_log_contains || program.output().includes(profile.ready_log_contains);
    if (bound && announced && performance.now() - started >= 450) return true;
    for (const packet of await wire.read('startup', 0.05)) {
      if (packet.link !== 'endpoint' || bound) continue;
      const reply = inductionReply(packet.data);
      if (reply) wire.send('endpoint', reply, packet.peer);
    }
  }
  return false;
}
