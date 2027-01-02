import { ngpReaction, regErrReaction } from './registration-probe.ts';
import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { KEEPALIVE, LINK_ACK, REG1, REG2, REG_ERR, header, keepaliveResponse, select } from '../wire.ts';
import { add, any, equal, has, iterable, length, pad, range, truth } from '../operations.ts';
import { confirm, echo, offer, packetShape, regPackets, registration, firstAttempt } from './fixtures.ts';

const KIND = 37394;
const PADDED = false;
const FORM_2 = 'reg3';
const POLL = 0.55;
const FORM_3 = 'reg3-padded';
const FORM_4 = Buffer.from('9210', 'hex');
const FORM_5 = Buffer.from('9210000000000000000000000000000000000000000000000000000000000000', 'hex');

async function openPacket(
  { kind, padded }: { kind: number; padded: boolean },
  s: Script,
  vectors: Vectors,
) {
  let payload: Buffer;
  const [_, joins] = await registration(s, vectors);
  const target = joins[0];
  if (!equal(kind, REG_ERR)) {
    confirm(s, joins, vectors['reg3']);
  }
  payload = equal(kind, LINK_ACK) ? add(vectors['ack-1'], Buffer.from('00', 'hex')) : header(kind);
  if (truth(padded)) {
    payload = pad(payload, 32, Buffer.from('00', 'hex'));
  }
  s.send(target.link, payload, { peer: target.peer });
  s.note(`outgoing packets: ${packetShape(await s.read('after-open-packet', 2))}`);
}

async function reg3Arm({ form }: { form: string }, s: Script, vectors: Vectors) {
  let heartbeats: Packet[];
  let packets: Packet[];
  let registeredState;
  const [offered, joins] = await registration(s, vectors);
  const path = joins[0];
  const before = select(await s.read('without-reg3', 1.3), KEEPALIVE, path.link);
  require(!any(
    iterable(before).map((item) => keepaliveResponse(item.data)),
  ), 'no pre-confirmation KEEPALIVE on this path', packetShape(before), { setup: true });
  confirm(s, joins, vectors[form]);
  const retries = [];
  registeredState = false;
  for (const n of range(8)) {
    packets = await s.read(`after-reg3-${n}`, POLL);
    heartbeats = select(packets, KEEPALIVE, path.link, { rules: ['FMT-03'] });
    registeredState ||= any(iterable(heartbeats).map((item) => keepaliveResponse(item.data)));
    echo(s, heartbeats);
    if (n >= 2) {
      retries.push(...select(packets, REG2, path.link).filter((p) => equal(p.data, offered)));
    }
  }
  if (truth(registeredState)) {
    return;
  }
  require(!truth(retries), 'REG3 changed the pending registration state', packetShape(retries));
  require(false, 'an observable transition after REG3', 'no confirmation witness', { setup: true });
}

async function txRegerr({ form }: { form: Buffer }, s: Script, vectors: Vectors) {
  let request;
  [, request] = await firstAttempt(s, vectors);
  s.send(request.link, form, { peer: request.peer });
  const traffic = await s.read('after-refusal', 1.5);
  const registrations = iterable(traffic)
    .filter(
      (p) => equal(length(p.data), 258) && has(new Set([header(REG1), header(REG2)]), p.data.slice(0, 2)),
    )
    .map((p) => [p.link, p.data.slice(0, 2).toString('hex')]);
  s.note(`Registration after refusal: ${registrations}`);
  const later = regPackets(traffic, REG1);
  if (truth(later)) {
    request = later.at(-1)!;
  }
  const control = offer(request, vectors);
  s.send(request.link, control, { peer: request.peer });
  const joins = regPackets(await s.read('positive-control', 2.5), REG2);
  s.note(`Valid offer control adopted: ${any(iterable(joins).map((p) => equal(p.data, control)))}`);
}

export const cases: readonly Case[] = [
  {
    name: 'tx-ngp-bare-reaction',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    play: (s, vectors) => ngpReaction(s, vectors, false),
  },
  {
    name: 'tx-ngp-padded-reaction',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    play: (s, vectors) => ngpReaction(s, vectors, true),
  },
  {
    name: 'tx-regerr-bare-reaction',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    play: (s, vectors) => regErrReaction(s, vectors, false),
  },
  {
    name: 'tx-regerr-padded-reaction',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    play: (s, vectors) => regErrReaction(s, vectors, true),
  },
  {
    name: 'tx-observe-reg-nak',
    role: 'sender',
    rules: ['FMT-04'],
    links: 1,
    observe: true,
    play: (s, vectors) => openPacket({ kind: KIND, padded: PADDED }, s, vectors),
  },
  {
    name: 'tx-bare-reg3',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    external: true,
    play: (s, vectors) => reg3Arm({ form: FORM_2 }, s, vectors),
  },
  {
    name: 'tx-padded-reg3',
    role: 'sender',
    rules: ['FMT-03'],
    links: 1,
    external: true,
    play: (s, vectors) => reg3Arm({ form: FORM_3 }, s, vectors),
  },
  {
    name: 'tx-regerr-bare',
    role: 'sender',
    rules: ['FMT-03'],
    observe: true,
    play: (s, vectors) => txRegerr({ form: FORM_4 }, s, vectors),
  },
  {
    name: 'tx-regerr-padded',
    role: 'sender',
    rules: ['FMT-03'],
    observe: true,
    play: (s, vectors) => txRegerr({ form: FORM_5 }, s, vectors),
  },
];
