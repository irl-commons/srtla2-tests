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

export const HOST = '127.0.0.1';
export const LINK_HOSTS = ['127.0.0.2', '127.0.0.3'] as const;
const LINK_NAMES = ['a', 'b'] as const;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_CAPTURE_PACKETS = 4096;

async function bind(address: string, port = 0): Promise<Socket> {
  const socket = createSocket('udp4');
  socket.bind(port, address);
  try {
    await once(socket, 'listening');
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function freePort(): Promise<number> {
  const socket = await bind(HOST);
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(resolve));
  return port;
}

interface Datagram {
  link: string;
  data: Buffer;
  peer: Peer;
  received: number;
}

export class Loopback implements Transport {
  private readonly role: Role;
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

  private constructor(role: Role) {
    this.role = role;
  }

  static async open(role: Role, links: number, session?: SessionOptions): Promise<Loopback> {
    const wire = new Loopback(role);
    if (role === 'receiver' && session) wire.session = new SrtSession(session);
    try {
      if (role === 'receiver') {
        for (const link of LINK_NAMES.slice(0, links)) await wire.addSocket(link);
        wire.listenPort = await freePort();
      } else {
        wire.listenPort = (await wire.addSocket('wire')).address().port;
      }
      wire.endpointPort = (await wire.addSocket('endpoint')).address().port;
      do {
        wire.inputPort = await freePort();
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
    const known = LINK_HOSTS.findIndex((host) => host === peer[0]);
    const key = known >= 0 ? peer[0] : peer.join(':');
    const seen = this.senderPaths.get(key);
    if (seen) return seen;
    const used = new Set(this.senderPaths.values());
    const preferred = LINK_NAMES[known];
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
    if (!source.address.startsWith('127.')) {
      this.error ??= new Inconclusive('Packet source outside IPv4 loopback', 'transport_error');
      return;
    }
    const peer: Peer = [source.address, source.port];
    const name = link === 'wire' ? this.route(peer) : link;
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
    if (this.role === 'receiver') {
      socket = this.sockets.get(link);
      if (!socket && /^extra-\d+$/.test(link)) socket = await this.addSocket(link);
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
      target = link === 'endpoint' ? (peer ?? knownPeer) : [HOST, this.listenPort];
    } else if (link === 'endpoint') {
      socket = this.sockets.get(link);
      target = [HOST, this.inputPort];
    } else if (link === 'alternate') {
      socket = this.sockets.get(link) ?? (await this.addSocket(link));
      target = peer ?? undefined;
    } else {
      socket = this.sockets.get('wire');
      target = peer ?? knownPeer;
    }
    if (!socket || !target || !target[0].startsWith('127.')) {
      throw new Inconclusive('No IPv4 loopback peer', 'transport_error');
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
    const socket = this.sockets.get('wire')!;
    const { address, port } = socket.address();
    this.sockets.delete('wire');
    await new Promise<void>((resolve) => socket.close(resolve));
    await delay(Math.round(seconds * 1000));
    try {
      await this.addSocket('wire', address, port);
    } catch {
      this.error ??= new Inconclusive('Could not reopen the listening socket', 'transport_error');
    }
  }

  async close(): Promise<void> {
    await this.outgoing;
    await Promise.all(
      [...this.sockets.values()].map((socket) => new Promise<void>((resolve) => socket.close(resolve))),
    );
  }
}
