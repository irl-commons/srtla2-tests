#!/usr/bin/env node
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import {
  closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync,
} from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

type Profile = {
  argv: string[];
  env?: Record<string, string>;
  files?: Record<string, string>;
  start_delay?: number;
  udp_bind: string[];
  bind_settings?: Record<string, string>;
  bind_peer?: { argv: string[]; udp_bind: string[] };
};
type Socket = [string | null, number];
type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
type Running = { child: ChildProcess; stopped: Exit | undefined; exit: Promise<Exit> };

function absent(error: unknown): boolean {
  return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function format(template: string, values: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Unknown profile placeholder {${key}}`);
    return values[key];
  });
}

function prepare(profile: Profile, artifacts: string, scratch: string, settings: string[]) {
  const values: Record<string, string> = {
    host: '127.0.0.1', listen_port: '17000', input_port: '17001', endpoint_port: '17002',
    link_a: '127.0.0.2', link_b: '127.0.0.3', links: '2',
  };
  for (const assignment of settings) {
    const separator = assignment.indexOf('=');
    const key = assignment.slice(0, separator);
    if (separator <= 0 || !Object.hasOwn(values, key)) throw new Error(`Unknown setting ${assignment}`);
    values[key] = assignment.slice(separator + 1);
  }
  if (!['1', '2'].includes(values.links)) throw new Error('--set links must be 1 or 2.');
  const links = [values.link_a, values.link_b].slice(0, Number(values.links));
  Object.assign(values, {
    artifact_dir: artifacts, scratch, links_file: join(scratch, 'links.txt'),
    link_addrs: links.join(','), link_lines: links.join('\n'),
  });
  for (const [file, contents] of Object.entries(profile.files ?? {})) {
    if (basename(file) !== file || ['', '.', '..'].includes(file)) throw new Error(`Expected filename: ${file}`);
    writeFileSync(join(scratch, file), format(contents, values));
  }
  const argv = profile.argv.map(value => format(value, values));
  const env = { ...process.env };
  for (const [key, value] of Object.entries(profile.env ?? {})) env[key] = format(value, values);
  return { argv, env, values };
}

function run(argv: string[], options: SpawnOptions): Running {
  const child = spawn(argv[0], argv.slice(1), options);
  const running: Running = {
    child,
    stopped: undefined,
    exit: new Promise(resolveExit => {
      child.once('error', error => {
        running.stopped = { code: 1, signal: null, error };
        resolveExit(running.stopped);
      });
      child.once('exit', (code, signal) => {
        running.stopped = { code, signal };
        resolveExit(running.stopped);
      });
    }),
  };
  return running;
}

function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-group, signal);
    return true;
  } catch (error) {
    if (!absent(error)) throw error;
    return false;
  }
}

async function live(argv: string[], env: NodeJS.ProcessEnv, scratch: string) {
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const [, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const detached = Number(pgrp) !== process.pid;
  const running = run(argv, { cwd: scratch, env, stdio: 'inherit', detached });
  const group = detached ? running.child.pid : process.pid;
  let termination: Promise<void> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  function forward(signal: NodeJS.Signals) {
    if (!group || termination) return;
    if (detached) {
      termination = new Promise(resolveExit => {
        killTimer = setTimeout(() => {
          signalGroup(group, 'SIGKILL');
          resolveExit();
        }, 200);
      });
    } else {
      // The runner owns this process group and performs the final kill.
      termination = Promise.resolve();
    }
    signalGroup(group, signal);
  }
  const onTerm = () => forward('SIGTERM');
  const onInt = () => forward('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  try {
    const result = await running.exit;
    if (result.error) throw result.error;
    if (detached && termination && group && signalGroup(group, 0)) await termination;
    process.exitCode = result.signal ? 128 + constants.signals[result.signal] : result.code ?? 1;
  } finally {
    clearTimeout(killTimer);
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
}

function udpSockets(pid: number): Socket[] {
  const descriptors = `/proc/${pid}/fd`;
  const inodes = new Set<string>();
  for (const fd of readdirSync(descriptors)) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(descriptors, fd)));
      if (match) inodes.add(match[1]);
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }

  const sockets: Socket[] = [];
  for (const family of ['udp', 'udp6']) {
    let table: string;
    try {
      table = readFileSync(`/proc/net/${family}`, 'utf8');
    } catch (error) {
      if (absent(error)) continue;
      throw error;
    }
    for (const row of table.trimEnd().split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      if (!inodes.has(fields[9])) continue;
      const [address, port] = fields[1].split(':');
      const ip = family === 'udp' ? [...Buffer.from(address, 'hex').reverse()].join('.') : address;
      sockets.push([ip, Number.parseInt(port, 16)]);
    }
  }
  return sockets;
}

async function waitForBind(running: Running, bindings: string[], log: string, timeout: number) {
  const expected: Socket[] = bindings.map(binding => {
    const separator = binding.lastIndexOf(':');
    return [separator < 0 ? null : binding.slice(0, separator), Number(binding.slice(separator + 1))];
  });
  const started = performance.now();
  let observed: Socket[] = [];
  const pid = running.child.pid;
  while (pid && !running.stopped && performance.now() - started < timeout) {
    try {
      observed = udpSockets(pid);
    } catch (error) {
      if (!absent(error)) throw error;
      break;
    }
    if (expected.every(([ip, port]) => observed.some(([actualIp, actualPort]) =>
      port === actualPort && (ip === null || ip === actualIp)))) {
      await delay(250);
      if (!running.stopped) {
        return { udp_bind: expected, seconds: Math.round(performance.now() - started) / 1000 };
      }
      break;
    }
    await delay(50);
  }
  throw new Error(`Expected UDP sockets ${JSON.stringify(expected)}, observed ${JSON.stringify(observed)}; `
    + `exit=${JSON.stringify(running.stopped)}\n${readFileSync(log, 'utf8')}`);
}

async function checkBind(
  profile: Profile, argv: string[], env: NodeJS.ProcessEnv, values: Record<string, string>, scratch: string,
) {
  const running: Running[] = [];
  async function check(command: string[], bindings: string[], filename: string, timeout: number) {
    const log = join(scratch, filename);
    const fd = openSync(log, 'w');
    let child: Running;
    try {
      child = run(command, { cwd: scratch, env, stdio: ['ignore', fd, fd], detached: true });
    } finally {
      closeSync(fd);
    }
    running.push(child);
    return waitForBind(child, bindings.map(binding => format(binding, values)), log, timeout);
  }
  try {
    if (profile.bind_peer) {
      await check(profile.bind_peer.argv.map(arg => format(arg, values)),
        profile.bind_peer.udp_bind, 'peer.log', 5_000);
    }
    const result = await check(argv, profile.udp_bind, 'process.log', (10 + (profile.start_delay ?? 0)) * 1000);
    console.log(JSON.stringify(result));
  } finally {
    for (const { child, exit } of running.reverse()) {
      if (!child.pid || !signalGroup(child.pid, 'SIGTERM')) continue;
      const timer = setTimeout(() => signalGroup(child.pid!, 'SIGKILL'), 3_000);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
        signalGroup(child.pid, 'SIGKILL');
      }
    }
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      scratch: { type: 'string' },
      set: { type: 'string', multiple: true, default: [] },
      'check-bind': { type: 'boolean' },
    },
  });
  if (positionals.length !== 2) throw new Error('Provide a start profile and artifact directory.');
  const profile: Profile = JSON.parse(readFileSync(positionals[0], 'utf8'));
  const artifacts = resolve(positionals[1]);
  if (values['check-bind']) {
    const scratch = mkdtempSync(join(tmpdir(), 'program-profile-'));
    try {
      const defaults = Object.entries(profile.bind_settings ?? {}).map(([key, value]) => `${key}=${value}`);
      const prepared = prepare(profile, artifacts, scratch, [...defaults, ...values.set]);
      await checkBind(profile, prepared.argv, prepared.env, prepared.values, scratch);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } else {
    if (!values.scratch) throw new Error('--scratch is required when running a profile.');
    const scratch = resolve(values.scratch);
    mkdirSync(scratch, { recursive: true });
    const { argv, env } = prepare(profile, artifacts, scratch, values.set);
    await live(argv, env, scratch);
  }
}

try {
  await main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
