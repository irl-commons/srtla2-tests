import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket } from 'node:dgram';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Inconclusive } from './oracle.ts';
import type { Transport } from './oracle.ts';
import { SrtSession } from './srt-session.ts';
import type { SessionOptions } from './srt-session.ts';
import { Packet } from './wire.ts';
import type { Peer, Role } from './wire.ts';

export type AddressFamily = 'ipv4' | 'ipv6' | 'mixed';

export const HOST = '127.0.0.1';
export const LINK_HOSTS = ['127.0.0.2', '127.0.0.3'] as const;
export const HOST_V6 = '::1';
export const LINK_HOSTS_V6 = ['::2', '::3'] as const;
const LINK_NAMES = ['a', 'b'] as const;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_PACKETS = 4096;

export function isLoopbackAddress(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower.startsWith('127.') || lower.startsWith('::ffff:127.')) return true;
  return lower === '::1' || lower === '::2' || lower === '::3';
}

async function bind(address: string, port = 0): Promise<Socket> {
  const socket = address.includes(':')
    ? createSocket({ type: 'udp6', ipv6Only: true })
    : createSocket('udp4');
  socket.bind(port, address);
  try {
    await once(socket, 'listening');
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function freePort(address = HOST): Promise<number> {
  const socket = await bind(address);
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
}

async function freeDualPort(): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const v4 = await bind(HOST);
    const { port } = v4.address();
    try {
      const v6 = await bind(HOST_V6, port);
      await new Promise<void>((resolve) => v6.close(resolve));
      await new Promise<void>((resolve) => v4.close(resolve));
      return port;
    } catch {
      await new Promise<void>((resolve) => v4.close(resolve));
    }
  }
  throw new Inconclusive('Could not allocate a shared IPv4/IPv6 loopback port', 'transport_error');
}

interface Datagram {
  link: string;
  data: Buffer;
  peer: Peer;
  received: number;
}

export class Loopback implements Transport {
  private readonly role: Role;
  readonly family: AddressFamily;
  private readonly start = performance.now() / 1000;
  private readonly sockets = new Map<string, Socket>();
  private readonly peers = new Map<string, Peer>();
  private readonly senderPaths = new Map<string, string>();
  private inbox: Datagram[] = [];
  private outgoing = Promise.resolve();
  private captureBytes = 0;
  private capturePackets = 0;
  private error: Inconclusive | undefined;
  session: SrtSession | undefined;
  listenPort = 0;
  inputPort = 0;
  endpointPort = 0;

  private constructor(role: Role, family: AddressFamily) {
    this.role = role;
    this.family = family;
  }

  static async open(
    role: Role,
    links: number,
    session?: SessionOptions,
    family: AddressFamily = 'ipv4',
  ): Promise<Loopback> {
    const wire = new Loopback(role, family);
    if (role === 'receiver' && session) wire.session = new SrtSession(session);
    const primaryHost = family === 'ipv6' ? HOST_V6 : HOST;
    try {
      if (role === 'receiver') {
        if (family === 'mixed') {
          await wire.addSocket('a', HOST);
          if (links > 1) await wire.addSocket('b', HOST_V6);
          wire.listenPort = await freeDualPort();
        } else {
          for (const link of LINK_NAMES.slice(0, links)) await wire.addSocket(link, primaryHost);
          wire.listenPort = await freePort(primaryHost);
        }
      } else if (family === 'mixed') {
        const port = await freeDualPort();
        await wire.addSocket('wire', HOST, port);
        await wire.addSocket('wire6', HOST_V6, port);
        wire.listenPort = port;
      } else {
        wire.listenPort = (await wire.addSocket('wire', primaryHost)).address().port;
      }
      wire.endpointPort = (await wire.addSocket('endpoint', primaryHost)).address().port;
      do {
        wire.inputPort = await freePort(primaryHost);
      } while (wire.inputPort === wire.listenPort);
      return wire;
    } catch (error) {
      await wire.close();
      throw error;
    }
  }

  elapsed(): number {
    return performance.now() / 1000 - this.start;
  }

  wallMillis(offset = 0): number {
    return Date.now() + offset;
  }

  get hasQueued(): boolean {
    return this.inbox.length > 0;
  }

  private route(peer: Peer): string {
    const lower = peer[0].toLowerCase();
    const expectedHosts: readonly string[] =
      this.family === 'ipv6'
        ? LINK_HOSTS_V6
        : this.family === 'mixed'
          ? [LINK_HOSTS[0], LINK_HOSTS_V6[0]]
          : LINK_HOSTS;
    const known = expectedHosts.findIndex((host) => host === lower);
    const key = known >= 0 ? lower : peer.join(':');
    const seen = this.senderPaths.get(key);
    if (seen) return seen;
    const used = new Set(this.senderPaths.values());
    const preferred =
      this.family === 'mixed' && known < 0
        ? lower.includes(':')
          ? 'b'
          : 'a'
        : LINK_NAMES[known];
    const label =
      preferred && !used.has(preferred)
        ? preferred
        : (LINK_NAMES.find((link) => !used.has(link)) ?? `other-${used.size + 1}`);
    this.senderPaths.set(key, label);
    return label;
  }

  private accept(link: string, data: Buffer, source: RemoteInfo): void {
    const received = this.elapsed();
    this.capturePackets++;
    this.captureBytes += data.length;
    if (this.captureBytes > MAX_CAPTURE_BYTES || this.capturePackets > MAX_CAPTURE_PACKETS) {
      this.error ??= new Inconclusive('Trial capture limit reached', 'capture_limit');
      return;
    }
    if (!isLoopbackAddress(source.address)) {
      this.error ??= new Inconclusive('Packet source outside loopback', 'transport_error');
      return;
    }
    const peer: Peer = [source.address, source.port];
    const name = link === 'wire' || link === 'wire6' ? this.route(peer) : link;
    this.peers.set(name, peer);
    if (this.session?.incoming(name, data)) return;
    this.inbox.push({ link: name, data, peer, received });
  }

  private async addSocket(link: string, address = HOST, port = 0): Promise<Socket> {
    const socket = await bind(address, port);
    this.sockets.set(link, socket);
    socket.on('error', () => {
      this.error ??= new Inconclusive('Loopback socket error', 'transport_error');
    });
    if (link !== 'alternate') socket.on('message', (data, address) => this.accept(link, data, address));
    return socket;
  }

  send(link: string, data: Buffer, peer: Peer | null): void {
    const knownPeer = this.peers.get(link);
    this.outgoing = this.outgoing
      .then(async () => {
        const session = this.session;
        const payload = session
          ? await session.outgoing(link, data, (path, request) => this.transmit(path, request, null, undefined))
          : data;
        await this.transmit(link, payload, peer, knownPeer);
      })
      .catch((error) => {
        this.error ??= error instanceof Inconclusive ? error : new Inconclusive('Loopback send failed', 'transport_error');
      });
  }

  private async transmit(link: string, data: Buffer, peer: Peer | null, knownPeer: Peer | undefined): Promise<void> {
    knownPeer ??= this.peers.get(link);
    let socket: Socket | undefined;
    let target: Peer | undefined;
    const primaryHost = this.family === 'ipv6' ? HOST_V6 : HOST;
    if (this.role === 'receiver') {
      socket = this.sockets.get(link);
      if (!socket && /^extra-\d+$/.test(link)) socket = await this.addSocket(link, primaryHost);
      if (!socket && /^ip-path-[1-8]$/.test(link)) {
        socket = await this.addSocket(link, `127.0.0.${Number(link.slice(8)) + 3}`);
      }
      // One source address each, so a receiver's limit per source IP address (SEC-06)
      // cannot stand in for the group and link limits these links probe.
      if (!socket && /^host-(?:\d|1[0-6])$/.test(link)) {
        socket = await this.addSocket(link, `127.0.0.${Number(link.slice(5)) + 20}`);
      }
      // Many ports on one address, as behind a NAT, for the burst of the SEC-06 case.
      if (!socket && /^burst-(?:\d|[1-5]\d|6[0-3])$/.test(link)) socket = await this.addSocket(link, '127.0.0.40');
      const socketHost = this.family === 'mixed' && link === 'b' ? HOST_V6 : primaryHost;
      target = link === 'endpoint' ? (peer ?? knownPeer) : [socketHost, this.listenPort];
    } else if (link === 'endpoint') {
      socket = this.sockets.get(link);
      target = [primaryHost, this.inputPort];
    } else if (link === 'alternate') {
      const altHost = peer?.[0].includes(':') ? HOST_V6 : primaryHost;
      socket = this.sockets.get(link) ?? (await this.addSocket(link, altHost));
      target = peer ?? undefined;
    } else {
      target = peer ?? knownPeer;
      socket =
        this.family === 'mixed' && target?.[0].includes(':')
          ? this.sockets.get('wire6')
          : this.sockets.get('wire');
    }
    if (!socket || !target || !isLoopbackAddress(target[0])) {
      throw new Inconclusive('No loopback peer', 'transport_error');
    }
    await new Promise<void>((resolve, reject) => {
      socket!.send(data, target![1], target![0], (error) => (error ? reject(error) : resolve()));
    });
  }

  async read(_step: string, seconds: number): Promise<Packet[]> {
    const started = this.elapsed();
    await this.outgoing;
    await delay(Math.max(0, Math.round((started + seconds - this.elapsed()) * 1000)));
    if (this.error) throw this.error;
    const queued = this.inbox;
    this.inbox = [];
    return queued.map(({ link, data, peer, received }) => new Packet(link, data, received, peer));
  }

  async flush(): Promise<void> {
    await this.outgoing;
  }

  async readPulsed(step: string, seconds: number, every: number, tick: () => void): Promise<Packet[]> {
    const end = this.elapsed() + seconds;
    while (this.elapsed() < end) {
      tick();
      await delay(Math.max(0, Math.round(Math.min(every, end - this.elapsed()) * 1000)));
    }
    return this.read(step, 0);
  }

  async readUntil(
    step: string, seconds: number, done: (packets: readonly Packet[]) => boolean, linger: number,
  ): Promise<Packet[]> {
    let end = this.elapsed() + seconds;
    let held = false;
    while (this.elapsed() < end) {
      await delay(Math.max(0, Math.round(Math.min(0.1, end - this.elapsed()) * 1000)));
      if (!held && done(this.inbox.map(({ link, data, peer, received }) => new Packet(link, data, received, peer)))) {
        held = true;
        end = Math.min(end, this.elapsed() + linger);
      }
    }
    return this.read(step, 0);
  }

  // Sender trials only: with the listening socket closed, the kernel answers the sender's
  // datagrams with ICMP port unreachable, as when the far end of a path goes away for a moment.
  async interrupt(seconds: number): Promise<void> {
    if (this.role !== 'sender') throw new Error('Only a sender trial can interrupt its listening socket');
    await this.outgoing;
    const keys = ['wire', 'wire6'].filter((key) => this.sockets.has(key));
    const saved = keys.map((key) => {
      const socket = this.sockets.get(key)!;
      const { address, port } = socket.address();
      this.sockets.delete(key);
      return { key, socket, address, port };
    });
    await Promise.all(saved.map(({ socket }) => new Promise<void>((resolve) => socket.close(resolve))));
    await delay(Math.round(seconds * 1000));
    try {
      for (const { key, address, port } of saved) await this.addSocket(key, address, port);
    } catch {
      this.error ??= new Inconclusive('Could not reopen the listening socket', 'transport_error');
    }
  }

  async close(): Promise<void> {
    await this.outgoing;
    const sockets = [...this.sockets.values()];
    this.sockets.clear();
    await Promise.all(
      sockets.map((socket) => new Promise<void>((resolve) => socket.close(resolve))),
    );
  }
}
