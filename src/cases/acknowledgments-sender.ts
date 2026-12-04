import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { LINK_ACK, REG2, header, srtPacket } from '../wire.ts';
import { add, bytes, has, iterable, length, pack, range, sum, truth, subset } from '../operations.ts';
import { echo, packetShape, primeSender, regPackets } from './fixtures.ts';

const ACKNOWLEDGE = false;
const PAYLOADS = new Set([
  Buffer.from('0000014a00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000014b00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000014c00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000014d00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000014e00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000014f00000000000000e60000000174657374', 'hex'),
  Buffer.from('0000015000000000000000e60000000174657374', 'hex'),
  Buffer.from('0000015100000000000000e60000000174657374', 'hex'),
  Buffer.from('0000015200000000000000e60000000174657374', 'hex'),
]);
const SEQS = [330, 331, 332, 333, 334, 335, 336, 337, 338];
const ACKNOWLEDGE_2 = true;

async function txMissingAck(
  { acknowledge, payloads, seqs }: { acknowledge: boolean; payloads: Set<Buffer>; seqs: number[] },
  s: Script,
  vectors: Vectors,
) {
  let ack;
  let traffic: Packet[];
  const target = await primeSender(s, vectors);
  const primingAck = add(add(header(LINK_ACK), bytes(2)), pack('!I', 99));
  s.send(target.link, primingAck, { peer: target.peer });
  echo(s, await s.read('priming-ack', 0.2));
  for (const seq of iterable(seqs)) {
    s.send('endpoint', srtPacket(seq));
  }
  const sent = await s.read('nine-packets', 0.6);
  echo(s, sent);
  require(subset(
    payloads,
    new Set(sent.filter((packet) => packet.link === target.link).map((packet) => packet.data)),
  ), 'nine packets on the confirmed path', packetShape(sent), { setup: true });
  if (truth(acknowledge)) {
    ack = add(add(header(LINK_ACK), bytes(2)), pack('!9I', ...seqs));
    s.send(target.link, ack, { peer: target.peer });
  }
  const counts = [];
  for (const i of range(5)) {
    traffic = await s.read(`still-live-${i}`, 0.75);
    echo(s, traffic);
    counts.push([
      length(regPackets(traffic, REG2)),
      sum(iterable(traffic).map((p) => has(payloads, p.data))),
    ]);
  }
  s.note(`Observed REG2 and repeated SRT counts: ${counts}`);
}

export const cases: readonly Case[] = [
  {
    name: 'tx-without-ack',
    role: 'sender',
    rules: ['ACK-04'],
    observe: true,
    external: true,
    play: (s, vectors) =>
      txMissingAck({ acknowledge: ACKNOWLEDGE, payloads: PAYLOADS, seqs: SEQS }, s, vectors),
  },
  {
    name: 'tx-with-ack',
    role: 'sender',
    rules: ['ACK-04'],
    observe: true,
    external: true,
    play: (s, vectors) =>
      txMissingAck({ acknowledge: ACKNOWLEDGE_2, payloads: PAYLOADS, seqs: SEQS }, s, vectors),
  },
];
