import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import {
  KEEPALIVE,
  LINK_ACK,
  REG1,
  REG2,
  REG3,
  REG_NAK,
  header,
  keepaliveResponse,
  select,
  srtPacket,
} from '../wire.ts';
import {
  add,
  all,
  any,
  bytes,
  counter,
  equal,
  iterable,
  length,
  multiply,
  pad,
  subtract,
  truth,
  writeInteger,
} from '../operations.ts';
import { create, expectShort, join, numbers, packetShape, registered } from './fixtures.ts';

const REPLY = 0.3;
const SECOND_ID = Buffer.from(
  'fffefdfcfbfaf9f8f7f6f5f4f3f2f1f0efeeedecebeae9e8e7e6e5e4e3e2e1e0dfdedddcdbdad9d8d7d6d5d4d3d2d1d0cfcecdcccbcac9c8c7c6c5c4c3c2c1c0bfbebdbcbbbab9b8b7b6b5b4b3b2b1b0afaeadacabaaa9a8a7a6a5a4a3a2a1a09f9e9d9c9b9a999897969594939291908f8e8d8c8b8a89888786858483828180',
  'hex',
);
const RULE = 'FMT-05';
const ACK_SEQUENCES = [
  305419896, 305419897, 305419898, 305419899, 305419900, 305419901, 305419902, 305419903, 305419904,
  305419905,
];
const LONG_REPLY = 3.7;
const REG1_2 = true;
const SIZE = 2;
const CONTROL = 0.3;
const SIZE_2 = 257;
const SIZE_3 = 259;
const REG1_3 = false;

async function rxNoRegNak(s: Script, vectors: Vectors) {
  async function check(step: string) {
    const naks = select(await s.read(step, REPLY), REG_NAK, null, { rules: ['FMT-04'] });
    require(!truth(naks), 'no REG_NAK', iterable(naks).map((item) => item.link));
  }
  s.send('b', vectors['reg2']);
  await check('unknown');
  const group = await create(s, vectors['reg1']);
  await join(s, group);
  s.send('a', group);
  await check('repeat');
  s.send('a', vectors['reg1']);
  await check('already-in-group');
  const second = await create(s, add(add(header(REG1), SECOND_ID), bytes(128)), 'second', 'b');
  s.send('a', second);
  await check('other-group');
  s.send('b', second.slice(0, -1));
  await check('bad-length');
  const extras = s.trace
    .filter((step) => step.action === 'read')
    .flatMap((step) => select(step['packets'], REG_NAK, null, { rules: ['FMT-04'] }));
  require(!truth(extras), 'no REG_NAK', iterable(extras).map((item) => item.link));
}

async function ackFormat({ rule }: { rule: string }, s: Script, vectors: Vectors) {
  let seen;
  let seq;
  await registered(s, vectors);
  for (seq of iterable(ACK_SEQUENCES)) {
    s.send('a', srtPacket(seq));
  }
  const replies = select(await s.read('ack', 3.7), LINK_ACK, 'a', { rules: [rule] });
  require(truth(replies), 'an ACK to inspect', 'no typed ACK, no draft deadline', { setup: true });
  if (equal(rule, 'FMT-05')) {
    require(all(
      iterable(replies).map((item) => equal(item.data.slice(2, 4), Buffer.from('0000', 'hex'))),
    ), 'Reserved equal to zero', iterable(replies).map((item) => item.data.slice(2, 4).toString('hex')));
  } else {
    seen = counter(iterable(replies).flatMap((item) => numbers(item.data).map((seq) => seq)));
    require(all(
      iterable(replies).map((item) => length(item.data) >= 8 && equal(length(item.data) % 4, 0)),
    ) &&
      !truth(
        subtract(seen, counter(ACK_SEQUENCES)),
      ), 'an unpadded list of transmitted sequence numbers', iterable(replies).map((item) =>
      item.data.toString('hex'),
    ));
  }
}

async function rxKeepaliveClock(s: Script, vectors: Vectors) {
  let again: Packet[];
  let replies: Packet[];
  await registered(s, vectors);
  const now = s.wallMillis();
  const control = add(header(KEEPALIVE), writeInteger(now, 8, 'big'));
  s.send('a', control);
  const answers = select(await s.read('current-clock', LONG_REPLY), KEEPALIVE, 'a');
  require(any(
    iterable(answers).map((p) => keepaliveResponse(p.data)),
  ), 'current-clock control answer', 'no KEEPALIVE response, no draft deadline', { setup: true });
  for (const [label, stamp] of [
    ['past', now - multiply(7, 86400000)],
    ['future', add(now, multiply(7, 86400000))],
  ] as const) {
    s.send('a', add(header(KEEPALIVE), writeInteger(stamp, 8, 'big')));
    replies = select(await s.read(label, LONG_REPLY), KEEPALIVE, 'a', { rules: ['FMT-07'] });
    s.send('a', control);
    again = select(await s.read(`control-${label}`, REPLY), KEEPALIVE, 'a');
    if (!any(iterable(replies).map((p) => keepaliveResponse(p.data)))) {
      require(any(
        iterable(again).map((p) => keepaliveResponse(p.data)),
      ), 'working current-clock control', packetShape(again), { setup: true });
      require(false, `KEEPALIVE handled the same with a ${label} clock`, 'silence bracketed by same-length current-clock replies');
    }
  }
}

async function rxWrongRegistrationLength(
  { reg1, rule, size }: { reg1: boolean; rule: string; size: number },
  s: Script,
  vectors: Vectors,
) {
  let packets: Packet[];
  const request = truth(reg1) ? vectors['reg1'] : await registered(s, vectors);
  const invalid = pad(request.slice(0, size), size, Buffer.from('00', 'hex'));
  s.send('b', invalid);
  const traffic = await s.read('wrong-length', 0.65);
  const forbiddenType = truth(reg1) ? REG2 : REG3;
  const forbidden = select(traffic, forbiddenType, 'b', { rules: [rule] });
  require(!truth(forbidden), 'no acceptance for the wrong registration length', packetShape(forbidden));
  if (truth(reg1)) {
    await create(s, request, 'length-control', 'b');
  } else {
    s.send('b', vectors['keepalive-bare']);
    packets = select(await s.read('wrong-link', CONTROL), KEEPALIVE, 'b', { rules: [rule] });
    require(!truth(packets), 'no link created by the wrong REG2 length', packetShape(packets));
    await join(s, request, 'b');
  }
}

async function rxBadReg2OnLink(
  { rule, size }: { rule: string; size: number },
  s: Script,
  vectors: Vectors,
) {
  const group = await registered(s, vectors);
  s.send('a', pad(group.slice(0, size), size, Buffer.from('00', 'hex')));
  const replies = select(await s.read('wrong-length', 1.15), REG3, 'a', { rules: [rule] });
  s.send('a', group);
  expectShort(await s.read('valid-repeat', 0.65), 'a', REG3, [], { setup: true });
  require(!truth(replies), 'no REG3 for the wrong length on a registered link', packetShape(replies));
}

export const cases: readonly Case[] = [
  { name: 'rx-no-reg-nak', role: 'receiver', rules: ['FMT-04'], play: rxNoRegNak },
  {
    name: 'rx-ack-reserved',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['an ACK to inspect'],
    rules: ['FMT-05'],
    play: (s, vectors) => ackFormat({ rule: RULE }, s, vectors),
  },
  {
    name: 'rx-ack-no-padding',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['an ACK to inspect'],
    rules: ['FMT-06'],
    play: (s, vectors) => ackFormat({ rule: 'FMT-06' }, s, vectors),
  },
  {
    name: 'rx-keepalive-clock',
    role: 'receiver',
    rules: ['FMT-07'],
    needs: ['KA-02'],
    neededPackets: ['current-clock control answer'],
    play: rxKeepaliveClock,
  },
  {
    name: 'rx-reg1-length-2',
    role: 'receiver',
    rules: ['FMT-01'],
    play: (s, vectors) => rxWrongRegistrationLength({ reg1: REG1_2, rule: 'FMT-01', size: SIZE }, s, vectors),
  },
  {
    name: 'rx-reg1-length-257',
    role: 'receiver',
    rules: ['FMT-01'],
    play: (s, vectors) =>
      rxWrongRegistrationLength({ reg1: REG1_2, rule: 'FMT-01', size: SIZE_2 }, s, vectors),
  },
  {
    name: 'rx-reg1-length-259',
    role: 'receiver',
    rules: ['FMT-01'],
    play: (s, vectors) =>
      rxWrongRegistrationLength({ reg1: REG1_2, rule: 'FMT-01', size: SIZE_3 }, s, vectors),
  },
  {
    name: 'rx-reg2-length-2',
    role: 'receiver',
    rules: ['FMT-02'],
    play: (s, vectors) => rxWrongRegistrationLength({ reg1: REG1_3, rule: 'FMT-02', size: SIZE }, s, vectors),
  },
  {
    name: 'rx-reg2-length-257',
    role: 'receiver',
    rules: ['FMT-02'],
    play: (s, vectors) =>
      rxWrongRegistrationLength({ reg1: REG1_3, rule: 'FMT-02', size: SIZE_2 }, s, vectors),
  },
  {
    name: 'rx-reg2-length-259',
    role: 'receiver',
    rules: ['FMT-02'],
    play: (s, vectors) =>
      rxWrongRegistrationLength({ reg1: REG1_3, rule: 'FMT-02', size: SIZE_3 }, s, vectors),
  },
  {
    name: 'rx-registered-reg2-length-2',
    role: 'receiver',
    rules: ['FMT-08'],
    play: (s, vectors) => rxBadReg2OnLink({ rule: 'FMT-08', size: SIZE }, s, vectors),
  },
  {
    name: 'rx-registered-reg2-length-257',
    role: 'receiver',
    rules: ['FMT-08'],
    play: (s, vectors) => rxBadReg2OnLink({ rule: 'FMT-08', size: SIZE_2 }, s, vectors),
  },
  {
    name: 'rx-registered-reg2-length-259',
    role: 'receiver',
    rules: ['FMT-08'],
    play: (s, vectors) => rxBadReg2OnLink({ rule: 'FMT-08', size: SIZE_3 }, s, vectors),
  },
];
