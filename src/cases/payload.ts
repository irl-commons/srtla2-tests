import { require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { select, srtPacket } from '../wire.ts';
import type { Role, Vectors } from '../wire.ts';
import { echo, packetShape, primeSender, registered } from './fixtures.ts';

function marker(size: number, sequence: number): Buffer {
  const payload = Buffer.alloc(size, 'x');
  srtPacket(sequence).copy(payload, 0, 0, Math.min(size, 16));
  return payload;
}

async function ipv4Payload(role: Role, s: Script, vectors: Vectors): Promise<void> {
  const target = role === 'sender' ? await primeSender(s, vectors) : undefined;
  if (role === 'receiver') await registered(s, vectors);
  const local = target ? 'endpoint' : 'a';
  const remote = target?.link ?? 'endpoint';
  const paths = [
    [local, remote],
    [remote, local],
  ];
  const missing = [];
  let i = 0;
  for (const size of [16, 1472]) {
    for (const [direction, [source, destination]] of paths.entries()) {
      const payload = marker(size, size + direction);
      s.send(source, payload);
      const packets = await s.read(`payload-${i++}`, 0.5);
      if (target) echo(s, packets);
      const matching = select(packets, null, destination, { rules: ['OPS-02'] });
      if (!matching.some((packet) => packet.data.subarray(0, payload.length).equals(payload))) {
        missing.push([source, destination, payload.length, packetShape(matching)]);
      }
    }
  }
  require(!missing.length, 'full IPv4 SRT payloads through 1472 bytes', missing);
}

export const cases: readonly Case[] = (['receiver', 'sender'] as const).map((role) => ({
  name: `${role}-ipv4-payload`,
  role,
  rules: ['OPS-02'],
  external: true,
  play: (s, vectors) => ipv4Payload(role, s, vectors),
}));
