import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import {
  KEEPALIVE,
  LINK_ACK,
  REG1,
  REG2,
  REG3,
  REG_ERR,
  REG_NGP,
  header,
  keepaliveResponse,
  select,
  shortResponse,
  srtPacket,
  wireType,
} from '../wire.ts';
import {
  add,
  all,
  any,
  bytes,
  equal,
  has,
  iterable,
  multiply,
  sorted,
  toSet,
  truth,
  update,
  subset,
} from '../operations.ts';
import { create, expectShort, join, numbers, packetShape, registered, witnessWindow } from './fixtures.ts';
import { SILENCE } from './keepalive-receiver.ts';

const REPLY = 0.3;
const SECOND_ID = Buffer.from(
  'fffefdfcfbfaf9f8f7f6f5f4f3f2f1f0efeeedecebeae9e8e7e6e5e4e3e2e1e0dfdedddcdbdad9d8d7d6d5d4d3d2d1d0cfcecdcccbcac9c8c7c6c5c4c3c2c1c0bfbebdbcbbbab9b8b7b6b5b4b3b2b1b0afaeadacabaaa9a8a7a6a5a4a3a2a1a09f9e9d9c9b9a999897969594939291908f8e8d8c8b8a89888786858483828180',
  'hex',
);
const LONG_REPLY = 3.7;
const CONTROL = 'ip-path-1';
const LINKS = [
  'ip-path-1',
  'ip-path-2',
  'ip-path-3',
  'ip-path-4',
  'ip-path-5',
  'ip-path-6',
  'ip-path-7',
  'ip-path-8',
];
const RULE = 'REG-17';
const CONTROL_2 = 0.3;
const ACK_SEQUENCES = [
  305419896, 305419897, 305419898, 305419899, 305419900, 305419901, 305419902, 305419903, 305419904,
  305419905,
];

async function registrationReply(
  s: Script,
  vectors: Vectors,
  step: string,
  link: string,
  type: number,
  rule: string,
): Promise<void> {
  const replies = await s.read(step, witnessWindow);
  if (!select(replies, type).length) {
    const before = s.trace.length;
    const request = Buffer.from(vectors['reg1']);
    request[2] ^= 0x5a;
    const controlLink = 'extra-0';
    const group = await create(s, request, 'registration-control-offer', controlLink);
    s.send(controlLink, group);
    const control = await s.read('registration-control-join', witnessWindow);
    const late = s.trace
      .slice(before)
      .flatMap((event) => (event.action === 'read' ? select(event.packets, type, link) : []));
    if (!late.length) expectShort(control, controlLink, REG3, [], { setup: true });
    replies.push(...late);
  }
  expectShort(replies, link, type, [rule]);
}

async function rxUnknownGroup(s: Script, vectors: Vectors) {
  s.send('a', vectors['reg2']);
  await registrationReply(s, vectors, 'unknown', 'a', REG_NGP, 'REG-05');
}

async function rxAcceptLink(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  s.send('b', group);
  await registrationReply(s, vectors, 'accepted', 'b', REG3, 'REG-07');
}

async function rxRepeatReg2(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  s.send('a', group);
  await registrationReply(s, vectors, 'repeated', 'a', REG3, 'REG-08');
}

async function rxReg2OtherGroup(s: Script, vectors: Vectors) {
  await registered(s, vectors);
  const second = await create(s, add(add(header(REG1), SECOND_ID), bytes(128)), 'second', 'b');
  s.send('a', second);
  await registrationReply(s, vectors, 'other-group', 'a', REG_ERR, 'REG-10');
}

async function rxReg1SenderId(s: Script, vectors: Vectors) {
  s.send('a', vectors['reg1']);
  const offers = select(await s.read('offer', REPLY), REG2, 'a', { rules: ['REG-16'] });
  require(truth(offers), 'an accepted REG1 with a REG2 to inspect', [], { setup: true });
  require(all(
    iterable(offers).map((p) => equal(p.data.slice(2, 130), vectors['reg1'].slice(2, 130))),
  ), 'the REG1 Sender ID copied to bytes 2–129', packetShape(offers));
}

async function rxPendingGroupAddress(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  const newRequest = add(add(header(REG1), multiply(bytes([1]), 128)), bytes(128));
  await create(s, newRequest, 'other-reg1', 'b');
  s.send('b', group);
  s.note(
    `response to joining the first group from the second pending address: ${packetShape(await s.read('cross-group', REPLY))}`,
  );
}

async function rxReg1InGroup(s: Script, vectors: Vectors) {
  await registered(s, vectors);
  const sent = s.transport.elapsed();
  s.send('a', vectors['reg1']);
  // Same-link control: a stamped KEEPALIVE, answered by its echo.
  const control = Buffer.from(vectors['keepalive-timestamp']);
  control.writeBigUInt64BE(BigInt(s.wallMillis(-30000)), 2);
  s.send('a', control);
  const traffic = await s.read('in-group', LONG_REPLY);
  const replies = select(traffic, null, 'a', { rules: ['REG-09'] }).filter((p) =>
    has(new Set([header(REG2), header(REG_ERR), header(REG3), header(REG_NGP)]), p.data.slice(0, 2)),
  );
  if (!replies.length) {
    const answered = select(traffic, KEEPALIVE, 'a').some((p) => keepaliveResponse(p.data) &&
      p.data.subarray(0, 10).equals(control.subarray(0, 10)) && p.receivedAt >= sent &&
      p.receivedAt - sent <= SILENCE);
    require(answered, `a KEEPALIVE echo for the same-link control within ${SILENCE} s`, packetShape(traffic), {
      setup: true,
    });
    require(false, `a registration response on the same link within ${SILENCE} s`,
      'no answer to REG1 while the same-link control was answered', { rule: 'REG-09' });
  }
  expectShort(replies, 'a', REG_ERR, ['REG-09']);
}

async function rxEightLinks(
  { control, links, rule }: { control: string; links: string[]; rule: string },
  s: Script,
  vectors: Vectors,
) {
  let link;
  let receipts: Packet[];
  const group = await create(s, vectors['reg1'], undefined, control);
  await join(s, group, control);
  for (link of iterable(links.slice(1))) {
    s.send(link, group);
  }
  const packets = await s.read('add-links', 1.5);
  s.send(control, group);
  expectShort(await s.read('group-control', CONTROL_2), control, REG3, [], { setup: true });
  const refusals = select(packets, null, null, { rules: [rule] }).filter(
    (p) => has(links.slice(1), p.link) && has(new Set([REG_ERR, REG_NGP]), wireType(p.data)),
  );
  require(!truth(refusals), 'all eight loopback addresses accepted in one group', packetShape(refusals));
  const silent = iterable(links.slice(1)).filter(
    (link) => !any(select(packets, null, link).map((p) => shortResponse(p.data, REG3))),
  );
  require(!truth(silent), 'confirmed registration on all eight links', silent, { setup: true });
  for (link of iterable(links)) {
    s.send(link, vectors['keepalive-bare']);
  }
  const live = await s.read('link-liveness', CONTROL_2);
  const active = new Set(
    select(live, KEEPALIVE, null, { rules: [rule] })
      .filter((p) => keepaliveResponse(p.data))
      .map((p) => p.link),
  );
  const missing = toSet(links).difference(active);
  if (truth(missing)) {
    for (link of sorted(missing)) {
      for (const sequence of iterable(ACK_SEQUENCES)) {
        s.send(link, srtPacket(sequence));
      }
    }
    receipts = select(await s.read('data-liveness', 1.5), LINK_ACK, null, { rules: [rule] });
    update(
      active,
      iterable(receipts)
        .filter((p) => any(numbers(p.data).map((seq) => has(ACK_SEQUENCES, seq))))
        .map((p) => p.link),
    );
  }
  require(subset(links, active), 'all eight registered links still answer together', sorted(active), {
    setup: true,
  });
}

export const cases: readonly Case[] = [
  { name: 'rx-unknown-group', role: 'receiver', rules: ['REG-05'], play: rxUnknownGroup },
  { name: 'rx-accept-link', role: 'receiver', rules: ['REG-07'], play: rxAcceptLink },
  { name: 'rx-repeat-reg2', role: 'receiver', rules: ['REG-08'], play: rxRepeatReg2 },
  { name: 'rx-reg2-other-group', role: 'receiver', rules: ['REG-10'], play: rxReg2OtherGroup },
  { name: 'rx-reg1-sender-id', role: 'receiver', rules: ['REG-16'], play: rxReg1SenderId },
  {
    name: 'rx-pending-group-address',
    role: 'receiver',
    rules: ['REG-10'],
    observe: true,
    play: rxPendingGroupAddress,
  },
  { name: 'rx-reg1-in-group', role: 'receiver', rules: ['REG-09'], play: rxReg1InGroup },
  {
    name: 'rx-register-eight-links',
    role: 'receiver',
    rules: ['REG-17'],
    play: (s, vectors) => rxEightLinks({ control: CONTROL, links: LINKS, rule: RULE }, s, vectors),
  },
];
