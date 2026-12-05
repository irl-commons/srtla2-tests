import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { SRT_DATA, select, srtPacket, wireType } from '../wire.ts';
import { all, any, describe, equal, iterable, range, truth } from '../operations.ts';
import { confirm, echo, hasData, packetShape, primeSender, registration, samePath } from './fixtures.ts';
import { lengthForms, withLengths } from './keepalive-lengths.ts';

const STEP = 0.6;
const REPLY = 0.3;
const INPUTS: [string, Buffer][] = [
  [
    'control-first',
    Buffer.from(
      '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000000',
      'hex',
    ),
  ],
  [
    'control-repeat',
    Buffer.from(
      '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000000',
      'hex',
    ),
  ],
  ['data-first', Buffer.from('000002bf11223344000000e60000000174657374', 'hex')],
  ['data-repeat', Buffer.from('000002bf11223344000000e60000000174657374', 'hex')],
];
const RULE = 'DATA-04';
const AFTER = Buffer.from('000002be00000000000000e60000000174657374', 'hex');
const BEFORE = Buffer.from('000002bd00000000000000e60000000174657374', 'hex');
const STIMULUS = Buffer.from(
  '9201000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9fa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedfe0e1e2e3e4e5e6e7e8e9eaebecedeeeff0f1f2f3f4f5f6f7f8f9fafbfcfdfeff',
  'hex',
);
const STIMULUS_2 = Buffer.from('9202', 'hex');
const STIMULUS_3 = Buffer.from('9202000000000000000000000000000000000000000000000000000000000000', 'hex');
const STIMULUS_4 = Buffer.from('9210', 'hex');
const STIMULUS_5 = Buffer.from('9210000000000000000000000000000000000000000000000000000000000000', 'hex');
const STIMULUS_6 = Buffer.from('9211', 'hex');
const STIMULUS_7 = Buffer.from('9211000000000000000000000000000000000000000000000000000000000000', 'hex');
const AFTER_2 = Buffer.from(
  '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000001',
  'hex',
);
const BEFORE_2 = Buffer.from(
  '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000000',
  'hex',
);
const STIMULUS_8 = Buffer.from('9100000012345678', 'hex');
const STIMULUS_9 = Buffer.from('9000', 'hex');
const STIMULUS_10 = Buffer.from('90000000018bcfe56800', 'hex');
const STIMULUS_11 = Buffer.from('9000000000000000000000000000000000000000000000000000000000000000', 'hex');
const STIMULUS_12 = Buffer.from('90000000018bcfe5680000000000000000000000000000000000000000000000', 'hex');
const STIMULUS_13 = Buffer.from(
  '90000000018bcfe56800c01f00010000000700004e200000000c0000002d0000000300098968',
  'hex',
);

async function registeredOnly(s: Script, vectors: Vectors) {
  const [_, joins] = await registration(s, vectors, { both: true });
  s.send('endpoint', srtPacket(54));
  const early = select(await s.read('unregistered', STEP), SRT_DATA, null, { rules: ['DATA-01'] });
  require(!truth(early), 'no data before any REG3', iterable(early).map((item) => item.link));
  const [registered] = joins;
  confirm(s, [registered], vectors['reg3']);
  const ready = await s.read('ready', STEP);
  const earlyData = select(ready, SRT_DATA, null, { rules: ['DATA-01'] });
  require(earlyData.every((packet) =>
    samePath(packet, registered),
  ), `data only on the confirmed link ${registered.link}`, packetShape(earlyData));
  echo(s, ready);
  for (const seq of range(55, 59)) {
    s.send('endpoint', srtPacket(seq));
  }
  const traffic = select(await s.read('registered', STEP), SRT_DATA, null, { rules: ['DATA-01'] });
  require(traffic.every((packet) =>
    samePath(packet, registered),
  ), `data only on the confirmed link ${registered.link}`, packetShape(traffic));
  require(traffic.some((packet) =>
    [55, 56, 57, 58].some((seq) => packet.data.equals(srtPacket(seq))),
  ), 'a forwarded SRT marker on the confirmed link', packetShape(traffic), { setup: true });
}

async function txPathSelection(s: Script, vectors: Vectors) {
  const [_, joins] = await registration(s, vectors, { both: true });
  confirm(s, joins, vectors['reg3']);
  await s.read('settled', REPLY);
  for (const seq of range(120, 124)) {
    s.send('endpoint', srtPacket(seq));
  }
  const traffic = select(await s.read('selection', STEP), SRT_DATA);
  s.note(`data path sequence: ${describe(iterable(traffic).map((p) => p.link))}`);
}

async function txRepeatedControl(
  { inputs, rule }: { inputs: [string, Buffer][]; rule: string },
  s: Script,
  vectors: Vectors,
) {
  let matching: Packet[];
  let packets: Packet[];
  const target = await primeSender(s, vectors);
  for (const [step, payload] of iterable(inputs)) {
    s.send(target.link, payload, { peer: target.peer });
    packets = await s.read(step, 0.65);
    echo(s, packets);
    matching = select(packets, wireType(payload), 'endpoint', { rules: [rule] });
    if (equal(step, 'control-repeat')) {
      require(all(
        iterable(matching).map((p) => equal(p.data, payload)),
      ), 'the repeated SRT control either unchanged or absent', packetShape(matching));
    } else {
      require(any(
        iterable(matching).map((p) => equal(p.data, payload)),
      ), 'unchanged SRT at the endpoint', packetShape(matching));
    }
  }
}

async function dataControl(s: Script, target: Packet, payload: Buffer, step: string) {
  s.send(target.link, payload, { peer: target.peer });
  const packets = await s.read(step, 0.65);
  echo(s, packets);
  require(hasData(packets, payload, 'endpoint'), 'valid SRT reaches the local endpoint', packetShape(
    packets,
  ), { setup: true });
}

async function txEndpointFilter(
  { after, before, rule, stimulus }: { after: Buffer; before: Buffer; rule: string; stimulus: Buffer },
  s: Script,
  vectors: Vectors,
) {
  const target = await primeSender(s, vectors);
  await dataControl(s, target, before, 'control-before');
  s.send(target.link, stimulus, { peer: target.peer });
  const traffic = select(await s.read('filtered-input', 0.65), null, 'endpoint', { rules: [rule] });
  const leaked = iterable(traffic).filter((p) => equal(p.data.slice(0, 2), stimulus.slice(0, 2)));
  await dataControl(s, target, after, 'control-after');
  require(!truth(leaked), 'no link-control datagram at the SRT endpoint', packetShape(leaked));
}

export const cases: readonly Case[] = [
  {
    name: 'tx-data-registered-only',
    role: 'sender',
    rules: ['DATA-01'],
    external: true,
    play: registeredOnly,
  },
  {
    name: 'tx-path-selection',
    role: 'sender',
    rules: ['DATA-01'],
    observe: true,
    external: true,
    play: txPathSelection,
  },
  {
    name: 'tx-forward-with-control-repeat',
    role: 'sender',
    rules: ['DATA-04'],
    external: true,
    play: (s, vectors) => txRepeatedControl({ inputs: INPUTS, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-filter-reg2',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS }, s, vectors),
  },
  {
    name: 'tx-filter-reg3',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_2 }, s, vectors),
  },
  {
    name: 'tx-filter-reg3-padded',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_3 }, s, vectors),
  },
  {
    name: 'tx-filter-reg-err',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_4 }, s, vectors),
  },
  {
    name: 'tx-filter-reg-err-padded',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_5 }, s, vectors),
  },
  {
    name: 'tx-filter-reg-ngp',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_6 }, s, vectors),
  },
  {
    name: 'tx-filter-reg-ngp-padded',
    role: 'sender',
    rules: ['DATA-07'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER, before: BEFORE, rule: 'DATA-07', stimulus: STIMULUS_7 }, s, vectors),
  },
  {
    name: 'tx-filter-ack-1',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_8 },
        s,
        vectors,
      ),
  },
  {
    name: 'tx-filter-keepalive-bare',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_9 },
        s,
        vectors,
      ),
  },
  {
    name: 'tx-filter-keepalive-timestamp',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_10 },
        s,
        vectors,
      ),
  },
  {
    name: 'tx-filter-keepalive-bare-padded',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_11 },
        s,
        vectors,
      ),
  },
  {
    name: 'tx-filter-keepalive-timestamp-padded',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_12 },
        s,
        vectors,
      ),
  },
  {
    name: 'tx-filter-keepalive-extended',
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter(
        { after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: STIMULUS_13 },
        s,
        vectors,
      ),
  },
  ...lengthForms.filter((form) => form !== 'keepalive-len11').map((form): Case => ({
    name: `tx-filter-${form}`,
    role: 'sender',
    rules: ['DATA-05'],
    external: true,
    play: (s, vectors) =>
      txEndpointFilter({ after: AFTER_2, before: BEFORE_2, rule: 'DATA-05', stimulus: withLengths(vectors)[form] }, s, vectors),
  })),
];
