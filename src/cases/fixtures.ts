import { Inconclusive, require } from '../oracle.ts';
import type { Script } from '../oracle.ts';
import {
  header,
  keepaliveResponse,
  KEEPALIVE,
  REG1,
  REG2,
  REG3,
  select,
  shortResponse,
  srtPacket,
} from '../wire.ts';
import type { Packet, Peer, Vectors } from '../wire.ts';
import { equal } from '../operations.ts';

export const witnessWindow = 3;

const receiverReply = 0.3;
const senderStartup = 1.5;
const senderPoll = 0.55;

export function packetShape(packets: readonly Packet[]): [string, string, number][] {
  return packets.map((packet) => [
    packet.link,
    packet.data.subarray(0, 4).toString('hex'),
    packet.data.length,
  ]);
}

export function hasData(packets: readonly Packet[], payload: Buffer, link: string): boolean {
  return packets.some((packet) => packet.link === link && packet.data.equals(payload));
}

export function samePath(packet: Packet, registered: Packet): boolean {
  return packet.link === registered.link && equal(packet.peer, registered.peer);
}

export function numbers(data: Buffer): number[] {
  const count = Math.max(0, Math.floor((data.length - 4) / 4));
  return Array.from({ length: count }, (_, i) => data.readUInt32BE(4 + i * 4));
}

export async function readTimed(s: Script, step: string, seconds: number): Promise<[number, Packet][]> {
  const traffic = await s.read(step, seconds);
  const started = s.trace.at(-1)!.at_seconds;
  return traffic.map((packet) => [started + packet.offset, packet]);
}

export async function awaitTime(s: Script, step: string, when: number): Promise<Packet[]> {
  return s.read(step, Math.max(0, when - s.transport.elapsed()));
}

export function expectShort(
  packets: readonly Packet[],
  link: string,
  kind: number,
  rules: readonly string[],
  { setup = false } = {},
): void {
  const replies = select(packets, kind, null, { rules });
  require(replies.length > 0 &&
    replies.every(
      (packet) => packet.link === link && shortResponse(packet.data, kind),
    ), `0x${kind.toString(16).padStart(4, '0')} on ${link}`, replies.map((packet) => [
    packet.link,
    packet.data.toString('hex'),
  ]), { setup });
}

export async function create(s: Script, request: Buffer, step = 'create', link = 'a'): Promise<Buffer> {
  s.send(link, request);
  const replies = select(await s.read(step, receiverReply), REG2, link);
  const offer = replies.find(
    (packet) => packet.data.length === 258 && packet.data.subarray(2, 130).equals(request.subarray(2, 130)),
  );
  require(offer, 'a 258-byte REG2 with the original Sender ID', replies.map((packet) =>
    packet.data.toString('hex'),
  ), { setup: true });
  return offer.data;
}

export async function join(s: Script, group: Buffer, link = 'a'): Promise<void> {
  s.send(link, group);
  expectShort(await s.read(`join-${link}`, receiverReply), link, REG3, [], { setup: true });
}

export async function registered(s: Script, vectors: Vectors, { both = false } = {}): Promise<Buffer> {
  const group = await create(s, vectors['reg1']);
  await join(s, group);
  if (both) await join(s, group, 'b');
  return group;
}

export function offer(request: Packet, vectors: Vectors): Buffer {
  require(request.data.length === 258, 'a 258-byte REG1 for setup', request.data.length, { setup: true });
  return Buffer.concat([header(REG2), request.data.subarray(2, 130), vectors['reg2'].subarray(130)]);
}

export function regPackets(packets: readonly Packet[], kind: number): Packet[] {
  return select(packets, kind).filter((packet) => packet.data.length === 258);
}

export async function reg1(s: Script, vectors: Vectors): Promise<[Packet, Packet[], Packet[]]> {
  const start = await s.read('start', senderStartup);
  let requests = select(start, REG1);
  if (requests.length) return [requests.at(-1)!, start, requests];

  const probe = select(start, REG2)[0];
  require(probe, 'a REG1 or REG2 probe during startup', [], { setup: true });
  s.send(probe.link, vectors['reg-ngp'], { peer: probe.peer });
  requests = select(await s.read('after-probe', senderStartup), REG1);
  require(requests.length, 'REG1 after REG_NGP for setup', [], { setup: true });
  return [requests.at(-1)!, start, requests];
}

export async function registration(
  s: Script,
  vectors: Vectors,
  { both = false } = {},
): Promise<[Buffer, Packet[]]> {
  const [request] = await reg1(s, vectors);
  const group = offer(request, vectors);
  s.send(request.link, group, { peer: request.peer });
  const required = both ? ['a', 'b'] : [request.link];
  const joins = select(await s.read('join', senderStartup), REG2);
  const good = new Map(
    joins.filter((packet) => packet.data.equals(group)).map((packet) => [packet.link, packet]),
  );
  require(required.every((link) => good.has(link)), `REG2 with the offered group on ${required}`, [
    ...good.keys(),
  ].sort(), { setup: true });
  return [group, required.map((link) => good.get(link)!)];
}

export function confirm(s: Script, joins: readonly Packet[], answer: Buffer): void {
  for (const packet of joins) s.send(packet.link, answer, { peer: packet.peer });
}

export function echo(s: Script, packets: readonly Packet[], answer: Buffer | null = null): void {
  for (const packet of select(packets, KEEPALIVE)) {
    if (keepaliveResponse(packet.data)) s.send(packet.link, answer ?? packet.data, { peer: packet.peer });
  }
}

export async function readySender(s: Script, vectors: Vectors): Promise<Packet> {
  const [, joins] = await registration(s, vectors);
  confirm(s, joins, vectors['reg3']);
  const target = joins[0];
  for (let i = 0; i < 8; i++) {
    const packets = await s.read(`ready-${i}`, senderPoll);
    const heartbeats = select(packets, KEEPALIVE, target.link);
    echo(s, heartbeats);
    if (heartbeats.some((packet) => keepaliveResponse(packet.data))) return target;
  }
  throw new Inconclusive(
    'Expected a sender KEEPALIVE after REG3 before any SRT stimulus. Saw no registered-state witness',
  );
}

export async function primeSender(s: Script, vectors: Vectors): Promise<Packet> {
  const target = await readySender(s, vectors);
  const control = srtPacket(99);
  s.send('endpoint', control);
  const packets = await s.read('local-input', 0.65);
  echo(s, packets);
  require(hasData(
    packets,
    control,
    target.link,
  ), 'local SRT input reaches the registered link', packetShape(packets), { setup: true });
  return target;
}

export function beforeLimit(elapsed: number, limit: number, description: string): void {
  const reported = Number(elapsed.toFixed(6));
  require(elapsed <= limit + 0.05, description, reported);
  require(elapsed <= limit, description + ' outside timing margin', reported, { setup: true });
}

export async function registerForTest(
  s: Script,
  vectors: Vectors,
  method: number,
  { sameAddress = false } = {},
): Promise<[number, Buffer]> {
  const source = method === REG1 || sameAddress ? 'a' : 'b';
  let began = s.transport.elapsed();
  const group = await create(s, vectors['reg1'], 'original-offer', source);
  if (method === REG2) {
    began = s.transport.elapsed();
    s.send('a', group);
    expectShort(await s.read('original-join', 0.45), 'a', REG3, [], { setup: true });
  }
  return [began, group];
}

export function probeForm(s: Script, vectors: Vectors, form: string): Buffer {
  const value = vectors[form];
  if (!['keepalive-timestamp', 'keepalive-timestamp-padded', 'keepalive-extended'].includes(form)) {
    return value;
  }
  const stamp = Buffer.alloc(8);
  stamp.writeBigUInt64BE(BigInt(s.wallMillis()));
  return Buffer.concat([value.subarray(0, 2), stamp, value.subarray(10)]);
}

export async function firstAttempt(s: Script, vectors: Vectors): Promise<[Packet[], Packet]> {
  const traffic: Packet[] = [];
  for (let i = 0; i < 24; i++) {
    traffic.push(...(await s.read(`startup-${i}`, 0.125)));
    const request = regPackets(traffic, REG1).at(-1);
    if (request) return [traffic, request];

    const probes = new Map(regPackets(traffic, REG2).map((packet) => [packet.link, packet]));
    if (!probes.size) continue;
    for (const packet of probes.values()) {
      s.send(packet.link, vectors['reg-ngp'], { peer: packet.peer });
    }
    for (let step = 0; step < 25; step++) {
      traffic.push(...(await s.read(`after-first-probe-${step}`, 0.1)));
      const next = regPackets(traffic, REG1)[0];
      if (next) return [traffic, next];
    }
    require(false, 'the first REG1 following startup probes', packetShape(traffic), { setup: true });
  }
  require(false, 'a startup probe or REG1', packetShape(traffic), { setup: true });
}

export async function txConfirmedLinks(
  s: Script,
  vectors: Vectors,
): Promise<[Buffer, Record<string, Peer | null>]> {
  const [group, joins] = await registration(s, vectors, { both: true });
  confirm(s, joins, vectors['reg3']);
  const peers = Object.fromEntries(joins.map((packet) => [packet.link, packet.peer]));
  const active = new Set<string>();
  for (let i = 0; i < 3; i++) {
    const traffic = await s.read(`registered-${i}`, 1.1);
    const heartbeats = select(traffic, KEEPALIVE).filter(
      (packet) =>
        Object.hasOwn(peers, packet.link) &&
        equal(packet.peer, peers[packet.link]) &&
        keepaliveResponse(packet.data),
    );
    echo(s, heartbeats);
    for (const packet of heartbeats) active.add(packet.link);
  }
  require(Object.keys(peers).every((link) => active.has(link)), 'both confirmed links emit KEEPALIVE', [
    ...active,
  ].sort(), { setup: true });
  return [group, peers];
}
