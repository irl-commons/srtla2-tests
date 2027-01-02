import { require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { REG3, select, srtPacket } from '../wire.ts';
import type { Role, Vectors } from '../wire.ts';
import { echo, expectShort, packetShape, primeSender, registered, txConfirmedLinks } from './fixtures.ts';

function marker(size: number, sequence: number): Buffer {
  const payload = Buffer.alloc(size, 'x');
  srtPacket(sequence).copy(payload, 0, 0, Math.min(size, 16));
  return payload;
}

async function familyPayload(
  role: Role,
  s: Script,
  vectors: Vectors,
  maxBytes: number,
  label: string,
): Promise<void> {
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
  for (const size of [16, maxBytes]) {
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
  require(!missing.length, `full ${label} SRT payloads through ${maxBytes} bytes`, missing);
}

async function receiverMixedFamilyJoin(s: Script, vectors: Vectors): Promise<void> {
  const group = await registered(s, vectors);
  s.send('b', group);
  expectShort(await s.read('join-b-v6', 0.5), 'b', REG3, ['REG-05']);

  const upstream = marker(1452, 1452);
  s.send('b', upstream);
  const upPackets = await s.read('mixed-up', 0.5);
  const upMatch = select(upPackets, null, 'endpoint', { rules: ['OPS-02'] });
  require(
    upMatch.some((packet) => packet.data.subarray(0, upstream.length).equals(upstream)),
    'full 1452-byte IPv6 SRT payload forwarded across mixed-family group',
    packetShape(upMatch),
    { rule: 'OPS-02' },
  );

  const downstream = marker(1452, 1453);
  s.send('endpoint', downstream);
  const downPackets = await s.read('mixed-down', 0.5);
  const downMatch = select(downPackets, null, 'b', { rules: ['OPS-02'] });
  require(
    downMatch.some((packet) => packet.data.subarray(0, downstream.length).equals(downstream)),
    'full 1452-byte return SRT payload delivered on mixed-family IPv6 link',
    packetShape(downMatch),
    { rule: 'OPS-02' },
  );
}

async function senderMixedFamilyJoin(s: Script, vectors: Vectors): Promise<void> {
  const [, peers] = await txConfirmedLinks(s, vectors);
  const upstream = marker(1452, 1452);
  s.send('endpoint', upstream);
  const upPackets = await s.read('mixed-up', 0.65);
  echo(s, upPackets);
  const upMatch = select(upPackets, null, null, { rules: ['OPS-02'] }).filter(
    (packet) => packet.link === 'a' || packet.link === 'b',
  );
  require(
    upMatch.some((packet) => packet.data.subarray(0, upstream.length).equals(upstream)),
    'full 1452-byte SRT payload carried on mixed-family sender group',
    packetShape(upMatch),
    { rule: 'OPS-02' },
  );

  const downstream = marker(1452, 1453);
  s.send('b', downstream, { peer: peers.b });
  const downPackets = await s.read('mixed-down', 0.5);
  echo(s, downPackets);
  const downMatch = select(downPackets, null, 'endpoint', { rules: ['OPS-02'] });
  require(
    downMatch.some((packet) => packet.data.subarray(0, downstream.length).equals(downstream)),
    'full 1452-byte return SRT payload accepted from IPv6 sibling link',
    packetShape(downMatch),
    { rule: 'OPS-02' },
  );
}

export const cases: readonly Case[] = [
  ...(['receiver', 'sender'] as const).map((role) => ({
    name: `${role}-ipv4-payload`,
    role,
    rules: ['OPS-02'],
    external: true,
    play: (s: Script, vectors: Vectors) => familyPayload(role, s, vectors, 1472, 'IPv4'),
  })),
  ...(['receiver', 'sender'] as const).map((role) => ({
    name: `${role}-ipv6-payload`,
    role,
    rules: ['OPS-02'],
    external: true,
    family: 'ipv6' as const,
    play: (s: Script, vectors: Vectors) => familyPayload(role, s, vectors, 1452, 'IPv6'),
  })),
  {
    name: 'receiver-mixed-family-join',
    role: 'receiver',
    rules: ['REG-05', 'OPS-02'],
    external: true,
    family: 'mixed',
    play: receiverMixedFamilyJoin,
  },
  {
    name: 'sender-mixed-family-join',
    role: 'sender',
    rules: ['REG-05', 'OPS-02'],
    external: true,
    family: 'mixed',
    play: senderMixedFamilyJoin,
  },
];
