import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { REG3, SRT_ACK, SRT_ACK_PACKET, select, srtPacket } from '../wire.ts';
import { add, all, equal, iterable, min, pad, sorted, truth } from '../operations.ts';
import { expectShort, hasData, packetShape, registered, witnessWindow } from './fixtures.ts';

const DATA = Buffer.from('0000001700000000000000e60000000174657374', 'hex');
const REPLY = 0.3;
const DATA_2 = Buffer.from('0000006300000000000000e60000000174657374', 'hex');
const RULE = 'DATA-06';

async function forwarding({ data }: { data: Buffer }, s: Script, vectors: Vectors) {
  let forwarded: Packet[];
  let packets: Packet[];
  await registered(s, vectors);
  for (const [label, payload] of [
    ['data', data],
    ['control', SRT_ACK_PACKET],
  ] as const) {
    s.send('a', payload);
    packets = select(await s.read(label, witnessWindow), null, 'endpoint');
    forwarded = iterable(packets).filter((item) => equal(item.data, payload));
    if (!forwarded.length) {
      const probe = srtPacket(1800);
      s.send('a', probe);
      const control = select(await s.read('forwarding-control', witnessWindow), null, 'endpoint');
      forwarded = control.filter((packet) => packet.data.equals(payload));
      if (!forwarded.length) {
        require(hasData(
          control,
          probe,
          'endpoint',
        ), 'working SRT forwarding after the stimulus', packetShape(control), { setup: true });
      }
    }
    for (const packet of forwarded) packet.rules.add('DATA-02');
    require(truth(forwarded), `unchanged SRT ${label} ${payload.toString('hex')} at the endpoint`, iterable(
      packets,
    ).map((item) => item.data.toString('hex')));
  }
}

async function ackFanout({ data }: { data: Buffer }, s: Script, vectors: Vectors) {
  const group = await registered(s, vectors, { both: true });
  s.send('a', data);
  const first = select(await s.read('prime-endpoint', REPLY), null, 'endpoint');
  require(truth(first), 'an initialized SRT endpoint', [], { setup: true });
  s.send('endpoint', SRT_ACK_PACKET);
  const replies = select(await s.read('fanout', witnessWindow), SRT_ACK, null, { rules: ['DATA-03'] });
  const links = new Set(iterable(replies).map((item) => item.link));
  const paths = ['a', 'b'];
  function includeLate(packets: Packet[]) {
    for (const packet of packets) {
      if (!packet.data.equals(SRT_ACK_PACKET)) continue;
      links.add(packet.link);
      packet.rules.add('DATA-03');
    }
  }
  if (paths.some((link) => !links.has(link))) {
    const probe = Buffer.from(SRT_ACK_PACKET);
    probe[probe.length - 1] = 1;
    s.send('endpoint', probe);
    const control = await s.read('fanout-endpoint-control', witnessWindow);
    includeLate(control);
    if (paths.some((link) => !links.has(link))) {
      require(control.some(
        (packet) => paths.includes(packet.link) && packet.data.equals(probe),
      ), 'working reverse SRT route after the stimulus', packetShape(control), { setup: true });
    }
    for (const link of paths) {
      if (links.has(link)) continue;
      s.send(link, group);
      const control = await s.read(`fanout-link-control-${link}`, witnessWindow);
      includeLate(control);
      if (!links.has(link)) expectShort(control, link, REG3, [], { setup: true });
    }
  }
  require(equal(links, new Set(['a', 'b'])), 'SRT ACK on both registered links', sorted(links));
}

function marker(size: number, seq: number) {
  return pad(srtPacket(seq).slice(0, min(size, 16)), size, Buffer.from('78', 'hex'));
}

async function onward({ data, rule }: { data: Buffer; rule: string }, s: Script, vectors: Vectors) {
  let packets: Packet[];
  let payload: Buffer;
  let replies: Packet[];
  let reversePayload;
  await registered(s, vectors);
  s.send('a', data);
  require(hasData(await s.read('prime', REPLY), data, 'endpoint'), 'working endpoint', [], { setup: true });
  if (equal(rule, 'DATA-06')) {
    s.send('endpoint', SRT_ACK_PACKET);
    packets = select(await s.read('downstream', REPLY), 32770, 'a', { rules: [rule] });
    require(truth(packets), 'an SRT ACK to compare', [], { setup: true });
    require(all(
      iterable(packets).map((p) => equal(p.data, SRT_ACK_PACKET)),
    ), 'unchanged endpoint ACK', packetShape(packets));
    return;
  }
  for (const size of [16, 1499, 1500]) {
    payload = marker(size, add(102, size));
    s.send('a', payload);
    packets = select(await s.read(`size-${size}`, REPLY), null, 'endpoint', { rules: [rule] });
    require(hasData(packets, payload, 'endpoint'), `entire ${size}-byte SRT datagram`, packetShape(
      packets,
    ));
    reversePayload = marker(size, add(103, size));
    s.send('endpoint', reversePayload);
    replies = select(await s.read(`reverse-size-${size}`, REPLY), null, 'a', { rules: [rule] });
    require(hasData(
      replies,
      reversePayload,
      'a',
    ), `entire downstream ${size}-byte SRT datagram`, packetShape(replies));
  }
}

export const cases: readonly Case[] = [
  {
    name: 'rx-forward-unchanged',
    role: 'receiver',
    rules: ['DATA-02'],
    external: true,
    play: (s, vectors) => forwarding({ data: DATA }, s, vectors),
  },
  {
    name: 'rx-srt-ack-fanout',
    role: 'receiver',
    rules: ['DATA-03'],
    external: true,
    play: (s, vectors) => ackFanout({ data: DATA }, s, vectors),
  },
  {
    name: 'rx-endpoint-unchanged',
    role: 'receiver',
    rules: ['DATA-06'],
    external: true,
    play: (s, vectors) => onward({ data: DATA_2, rule: RULE }, s, vectors),
  },
];
