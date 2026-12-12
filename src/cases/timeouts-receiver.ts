import type { Case, Script } from '../oracle.ts';
import { NotApplicable, NotTestable, require } from '../oracle.ts';
import type { Packet, Peer, Vectors } from '../wire.ts';
import {
  KEEPALIVE,
  LINK_ACK,
  REG1,
  REG2,
  REG3,
  REG_NGP,
  header,
  keepaliveResponse,
  select,
  shortResponse,
  srtPacket,
} from '../wire.ts';
import {
  add,
  any,
  array,
  bytes,
  enumerate,
  equal,
  firstMatch,
  format,
  has,
  iterable,
  length,
  max,
  multiply,
  range,
  reversed,
  round,
  subtract,
  truth,
} from '../operations.ts';
import {
  awaitTime,
  create,
  expectShort,
  join,
  numbers,
  packetShape,
  readTimed,
  beforeLimit,
  registerForTest,
  probeForm,
} from './fixtures.ts';
import { lengthForms, withLengths } from './keepalive-lengths.ts';

const LIMIT = 4;
const RULE = 'TMO-04';
const REPLY_WINDOW = 3.7;
const TIMING_MARGIN = 0.05;
const CONTROL = 0.3;
const LIMIT_2 = 10;
const AGE = 3.6;
const MEMBERSHIP_WINDOW = 0.85;
const REGISTRATION_DATA_WINDOW = 1.25;
const PENDING_KEEPALIVE_WINDOW = 1;
const AGE_2 = 9.6;
const FORM = 'keepalive-bare';
const SILENT = false;
const REFRESH_AT = [2.55, 5.1, 7.65, 10.2];
const MEMBERSHIP_AGE = 11;
const ENDPOINT_REFRESH_AT = [...REFRESH_AT, 12.75, 15.3];
// Cover a ten-second expiry followed by a five-second cleanup interval.
const ENDPOINT_LOOKUP_AGE = 16;
const FORM_2 = 'keepalive-timestamp';
const FORM_3 = 'keepalive-bare-padded';
const FORM_4 = 'keepalive-timestamp-padded';
const FORM_5 = 'keepalive-extended';
const FORM_6 = 'silence';
const SILENT_2 = true;
const INITIAL = Buffer.from('0000019100000000000000e60000000174657374', 'hex');

function validOffer(packet: Packet, request: Buffer) {
  return (
    equal(length(packet.data), 258) &&
    equal(packet.data.slice(0, 130), add(header(REG2), request.slice(2, 130)))
  );
}

async function rxPending({ limit, rule }: { limit: number; rule: string }, s: Script, vectors: Vectors) {
  let controlWorks;
  const request = vectors['reg1'];
  const sent = s.transport.elapsed();
  s.send('a', request);
  const offers = await readTimed(s, 'pending-offer', 1.4);
  const match = firstMatch(
    iterable(offers).filter(([at, p]) => at >= sent && equal(p.link, 'a') && validOffer(p, request)),
    null,
  );
  require(match, 'a matching offer for the pending group', packetShape(
    iterable(offers).map(([_, p]) => p),
  ), { setup: true });
  const [offered, group] = match;
  const anchor = equal(rule, 'TMO-04') ? offered : sent;
  const until = add(anchor, limit) - 0.35;
  await s.read('pending-idle', max(0, subtract(until, s.transport.elapsed())));
  const age = subtract(s.transport.elapsed(), anchor);
  require(age < subtract(limit, TIMING_MARGIN), 'probe sent within the pending-group floor', age, {
    setup: true,
    reason: 'fixture_timing',
  });
  const joinSent = s.transport.elapsed();
  s.send('a', group.data);
  const response = (await s.read('pending-join', REPLY_WINDOW)).filter((packet) => packet.receivedAt >= joinSent);
  const known = any(select(response, REG3, 'a', { rules: [rule] }).map((p) => shortResponse(p.data, REG3)));
  const unknown = select(response, REG_NGP, 'a', { rules: [rule] });
  const control = add(add(header(REG1), bytes(range(128, 256))), bytes(128));
  const controlSent = s.transport.elapsed();
  s.send('b', control);
  const freshOffers = (await s.read('control-offer', 1.2)).filter((packet) => packet.receivedAt >= controlSent);
  const accepted = firstMatch(
    iterable(freshOffers).filter((p) => equal(p.link, 'b') && validOffer(p, control)),
    null,
  );
  controlWorks = false;
  if (accepted) {
    const controlJoinSent = s.transport.elapsed();
    s.send('b', accepted.data);
    controlWorks = any(
      (await s.read('control-join', CONTROL)).map((p) =>
        p.receivedAt >= controlJoinSent && equal(p.link, 'b') && shortResponse(p.data, REG3)),
    );
  }
  if (truth(known) && !truth(unknown)) {
    return;
  }
  require(truth(controlWorks), 'a fresh registration succeeds after the pending probe', packetShape(
    freshOffers,
  ), { setup: true });
  require(truth(known) || truth(unknown), 'a REG3 or REG_NGP for the pending group', packetShape(
    response,
  ), { setup: true });
  require(truth(known) && !truth(unknown), 'the pending group still known', packetShape(response));
}

async function rxResponseTiming({ rule }: { rule: string }, s: Script, vectors: Vectors) {
  let elapsed;
  let heartbeat;
  let packet;
  async function probe(step: string, payload: Buffer, matches: (packet: Packet) => boolean) {
    const start = s.transport.elapsed();
    s.send('a', payload);
    const packets = await readTimed(s, step, REPLY_WINDOW);
    return firstMatch(
      iterable(packets)
        .filter(([at, p]) => at >= start && equal(p.link, 'a') && truth(matches(p)))
        .map(([at, p]) => [subtract(at, start), p] as const),
      null,
    );
  }
  const offered = await probe('reg1', vectors['reg1'], (p) => validOffer(p, vectors['reg1']));
  require(offered, 'a matching offer to time or use for registration', [], { setup: true });
  const joined = await probe('reg2', offered[1].data, (p) => shortResponse(p.data, REG3));
  heartbeat = null;
  if (truth(joined)) {
    heartbeat = await probe('keepalive', vectors['keepalive-timestamp'], (p) => keepaliveResponse(p.data));
  }
  for (const [name, answer] of [
    ['REG1', offered],
    ['REG2', joined],
    ['KEEPALIVE', heartbeat],
  ] as const) {
    if (answer !== null) {
      [elapsed, packet] = answer;
      packet.rules.add(rule);
      beforeLimit(elapsed, 1, `an answer to ${name} within one second`);
    }
  }
  // Without a KEEPALIVE answer only, the timing depends on KA-02.
  require(!truth(joined) || truth(heartbeat), 'a KEEPALIVE answer to time', [], { setup: true });
  require(truth(joined) && truth(heartbeat), 'an attributable answer to each type under test', {
    REG1: true,
    REG2: truth(joined),
    KEEPALIVE: truth(heartbeat),
  }, { setup: true });
}

async function timingWitness(s: Script, began: number, age: number) {
  const elapsed = subtract(s.transport.elapsed(), began);
  require(elapsed < add(age, 0.2), 'membership probe within its timing window', round(elapsed, 6), {
    setup: true,
    reason: 'fixture_timing',
  });
  s.note(`membership probe at ${format(elapsed, '.3f')} s from registration stimulus`);
}

interface DataProbeOptions {
  rule?: string;
  window?: number;
  endpointOnly?: boolean;
}

function ackWitness(data: Buffer, sequences: number[]): boolean {
  if (data.length < 8 || data.length > 44 || data.length % 4 !== 0 ||
    data.readUInt16BE() !== LINK_ACK || data.readUInt16BE(2) !== 0) return false;
  const entries = numbers(data);
  return entries.every((seq) => seq < 0x80000000) && entries.some((seq) => sequences.includes(seq));
}

// Forwarded copies of the ten probe packets from `start` on, or a link ACK on the link that names one.
function membershipWitnesses(traffic: readonly Packet[], link: string, start: number, endpointOnly = false): Packet[] {
  const sequences = array(range(start, add(start, 10)));
  const payloads = new Set(iterable(sequences).map((seq) => srtPacket(seq)));
  return iterable(traffic).filter(
    (p) =>
      (equal(p.link, 'endpoint') && has(payloads, p.data)) ||
      (!endpointOnly && p.link === link && ackWitness(p.data, sequences)),
  );
}

async function dataProbe(s: Script, link: string, step: string, start: number, {
  rule, window = MEMBERSHIP_WINDOW, endpointOnly = false,
}: DataProbeOptions = {}) {
  const sequences = array(range(start, add(start, 10)));
  const payloads = new Set(iterable(sequences).map((seq) => srtPacket(seq)));
  for (const seq of iterable(sequences)) {
    s.send(link, srtPacket(seq));
  }
  const traffic = await s.read(step, window);
  const witnesses = membershipWitnesses(traffic, link, start, endpointOnly);
  if (rule) {
    for (const p of iterable(witnesses)) {
      p.rules.add(rule);
    }
  }
  return truth(witnesses);
}

// A live SRT endpoint answers while data flows. Without that, a receiver may treat the endpoint as
// lost and end the group, which says nothing about link timers ({{endpoint}}).
// The group's socket is the one that forwarded a probe of the given read.
function forwardingPeer(s: Script, step: string, start: number): Peer | undefined {
  const payloads = array(range(start, add(start, 10))).map((seq) => srtPacket(seq));
  const read = s.trace.findLast((event) => event.action === 'read' && event.step === step);
  if (read?.action !== 'read') return undefined;
  return read.packets.find((p) => p.link === 'endpoint' && p.peer && payloads.some((data) => equal(p.data, data)))
    ?.peer ?? undefined;
}

// DATA-06 lets a receiver pad a short SRT datagram from the endpoint with zero bytes.
function returned(data: Buffer, payload: Buffer): boolean {
  return data.length >= payload.length && data.subarray(0, payload.length).equals(payload) &&
    data.subarray(payload.length).every((byte) => byte === 0);
}

async function healthyControl(s: Script, options: DataProbeOptions = {}) {
  const request = add(add(header(REG1), bytes(reversed(range(128)))), bytes(128));
  const link = 'extra-0';
  const group = await create(s, request, 'fresh-offer', link);
  s.send(link, group);
  expectShort(await s.read('fresh-join', 0.45), link, REG3, [], { setup: true });
  return await dataProbe(s, link, 'fresh-data', 700, options);
}

async function rejoinControl(s: Script, group: Buffer) {
  s.send('a', group);
  const replies = select(await s.read('rejoin', 1.2), REG3, 'a');
  if (any(iterable(replies).map((p) => shortResponse(p.data, REG3)))) {
    return await dataProbe(s, 'a', 'rejoined-data', 900, { window: REGISTRATION_DATA_WINDOW });
  }
  return false;
}

// A receiver registers a link when it accepts REG2, and may already register the address of the REG1.
// The REG1-only cases apply only to a receiver that does. Data right after REG1 shows that it did. If
// that data gets no witness, the receiver is asked twice more before the case is set aside as not
// applicable: a KEEPALIVE with a time stamp on the address of the REG1 must stay unanswered, and the
// data sent right after REG1 must not show up late, while data after REG2 does.
async function rxReg1MembershipControl(s: Script, vectors: Vectors) {
  const [, group] = await registerForTest(s, vectors, REG1);
  if (await dataProbe(s, 'a', 'immediate-data', 700, { window: REGISTRATION_DATA_WINDOW })) return;

  const probe = Buffer.from(vectors['keepalive-timestamp']);
  probe.writeBigUInt64BE(BigInt(s.wallMillis(-20000)), 2);
  s.send('a', probe);
  const pending = await s.read('pending-keepalive', PENDING_KEEPALIVE_WINDOW);
  const answered = select(pending, KEEPALIVE, 'a').filter((p) => p.data.subarray(0, 10).equals(probe.subarray(0, 10)));

  s.send('a', group);
  const join = await s.read('confirmed-control-join', 1.2);
  expectShort(join, 'a', REG3, [], { setup: true });
  require(await dataProbe(s, 'a', 'confirmed-control-data', 800, { window: REGISTRATION_DATA_WINDOW }),
    'a forwarding or link ACK witness after REG2', [], { setup: true });
  const late = membershipWitnesses(
    [...pending, ...join, ...(s.trace.findLast((e) => e.action === 'read')?.packets ?? [])], 'a', 700,
  );
  if (answered.length || late.length) {
    throw new NotTestable('The data path is observable after REG2, but the REG1-only control gives no membership witness');
  }
  throw new NotApplicable('The receiver did not register the address of the REG1: data right after it got no witness, ' +
    'a KEEPALIVE there got no answer, and data after REG2 was forwarded');
}

async function rxRegistrationFloor(
  {
    age,
    method,
    rule,
  }: { age: number; method: number; rule: string },
  s: Script,
  vectors: Vectors,
) {
  const reg1Only = method === REG1;
  const [began, group] = await registerForTest(s, vectors, method);
  await awaitTime(s, 'silence-since-registration', add(began, age));
  await timingWitness(s, began, age);
  const known = await dataProbe(s, 'a', 'floor-data', 500, { rule, window: REGISTRATION_DATA_WINDOW });
  if (known) return;
  if (!reg1Only) {
    const restored = await rejoinControl(s, group);
    require(await healthyControl(s, { window: REGISTRATION_DATA_WINDOW }),
      'a fresh valid registration and data path', [], { setup: true });
    require(restored, 'same-path data restored by rejoining the original group', [], { setup: true });
  }
  require(false, 'membership after the registration-only silence', 'the delayed data got no forwarding or link ACK', {
    setup: reg1Only,
  });
}

// TMO-05 speaks against removing the group for silence in the first 10 seconds as well. A REG2 for
// the group before that time, answered with REG_NGP, shows the group already gone. Nothing had been
// sent to the SRT endpoint, so its loss cannot explain the removal.
async function rxGroupFloor({ age, rule }: { age: number; rule: string }, s: Script, vectors: Vectors) {
  const [began, group] = await registerForTest(s, vectors, REG2);
  await awaitTime(s, 'silence-since-registration', add(began, age));
  await timingWitness(s, began, age);
  const sent = s.transport.elapsed();
  s.send('a', group);
  const replies = select(await s.read('group-check', 1.2), null, 'a').filter((p) => p.receivedAt >= sent);
  const known = replies.filter((p) => shortResponse(p.data, REG3));
  const unknown = replies.filter((p) => shortResponse(p.data, REG_NGP));
  for (const p of [...known, ...unknown]) p.rules.add(rule);
  require(known.length + unknown.length > 0, 'a REG3 or REG_NGP for the group', packetShape(replies), { setup: true });
  require(!(known.length && unknown.length), 'one kind of answer for the group', packetShape(replies), { setup: true });
  // A REG_NGP that arrives after the floor may answer a REG2 handled after a lawful removal at 10 seconds.
  const floor = add(began, 10);
  const early = unknown.filter((p) => p.receivedAt < floor);
  require(early.length || !unknown.length, 'a REG_NGP before the 10-second floor', packetShape(unknown), { setup: true });
  require(!early.length, 'the group still known before the 10-second floor', packetShape(early));
}

async function rxLinkSibling(
  { form, rule, silent }: { form: string; rule: string; silent: boolean },
  s: Script,
  vectors: Vectors,
) {
  let endpoint: Peer | undefined;
  let last;
  let now;
  const [began, group] = await registerForTest(s, vectors, REG2, { sameAddress: true });
  await join(s, group, 'b');
  last = began;
  for (const [i, age] of enumerate(REFRESH_AT, 1)) {
    await awaitTime(s, `wait-${i}`, add(began, age));
    now = s.transport.elapsed();
    require(subtract(now, last) < 3.8, 'refresh inside the four-second floor', subtract(now, last), {
      setup: true,
      reason: 'fixture_timing',
    });
    last = now;
    if (!truth(silent)) {
      s.send('a', probeForm(s, vectors, form));
    }
    require(truth(
      await dataProbe(s, 'b', `sibling-${i}`, multiply(100, i)),
    ), 'a working sibling throughout', i, { setup: true });
    endpoint ??= forwardingPeer(s, `sibling-${i}`, multiply(100, i));
    if (endpoint) s.send('endpoint', srtPacket(add(900, i)), { peer: endpoint });
  }
  await awaitTime(s, 'wait-final', add(began, MEMBERSHIP_AGE));
  await timingWitness(s, began, MEMBERSHIP_AGE);
  require(subtract(s.transport.elapsed(), last) <
    3.8, 'final probe inside the last floor', 'late fixture', { setup: true, reason: 'fixture_timing' });
  const target = await dataProbe(s, 'a', 'target', 600, { rule });
  require(truth(
    await dataProbe(s, 'b', 'sibling-final', 500),
  ), 'original group still works on the sibling', 'no sibling data witness', { setup: true });
  s.send('a', group);
  expectShort(await s.read('rejoin', 0.45), 'a', REG3, [], { setup: true });
  require(truth(
    await dataProbe(s, 'a', 'restored', 800),
  ), 'data path after same-group rejoin', 'no data after rejoin', { setup: true });
  require(truth(await healthyControl(s)), 'a fresh valid registration and data path', [], {
    setup: true,
  });
  if (truth(silent)) {
    s.note(`Original link data after silence: ${target}`);
  } else {
    require(truth(target), `target still a member with ${form}`, 'only sibling data before rejoin');
  }
}

async function rxGroupEndpoint(
  { form, initial, rule, silent }: { form: string; initial: Buffer; rule: string; silent: boolean },
  s: Script,
  vectors: Vectors,
) {
  let last;
  let now;
  let payload: Buffer;
  let traffic: Packet[];
  const [_, group] = await registerForTest(s, vectors, REG2, { sameAddress: true });
  const initialSent = s.transport.elapsed();
  s.send('a', initial);
  const forwarded = select(await s.read('establish-endpoint', 0.4), null, 'endpoint').filter((p) =>
    equal(p.data, initial),
  );
  require(truth(forwarded), 'a live original group socket at the endpoint', [], { setup: true });
  const peer = forwarded[0].peer;
  const began = s.transport.elapsed();
  last = initialSent;
  for (const [i, age] of enumerate([0, ...ENDPOINT_REFRESH_AT])) {
    await awaitTime(s, `wait-${i}`, add(began, age));
    if (truth(i)) {
      now = s.transport.elapsed();
      require(subtract(now, last) < 3.8, 'refresh inside its floor', subtract(now, last), {
        setup: true,
        reason: 'fixture_timing',
      });
      last = now;
      if (!truth(silent)) {
        s.send('a', probeForm(s, vectors, form));
      }
    }
    payload = srtPacket(add(440, i));
    s.send('endpoint', payload, { peer: peer });
    traffic = await s.read(`endpoint-${i}`, 0.4);
    // A group that disappears can also stop forwarding on its original socket.
    // Use the initial return path as setup and the later lookup as evidence.
    if (i === 0 && !truth(silent)) {
      require(any(
        iterable(traffic).map((p) => equal(p.link, 'a') && returned(p.data, payload)),
      ), 'an initial return path from the original SRT endpoint', i, { setup: true });
    }
  }
  await awaitTime(s, 'wait-final', add(began, ENDPOINT_LOOKUP_AGE));
  await timingWitness(s, began, ENDPOINT_LOOKUP_AGE);
  require(subtract(s.transport.elapsed(), last) <
    3.8, 'group probe inside the last floor', 'late fixture', { setup: true, reason: 'fixture_timing' });
  s.send('b', group);
  traffic = select(await s.read('lookup', 0.8), null, 'b', { rules: [rule] });
  const known = any(iterable(traffic).map((p) => shortResponse(p.data, REG3)));
  const unknown = any(iterable(traffic).map((p) => shortResponse(p.data, REG_NGP)));
  require(await healthyControl(s, { endpointOnly: true }), 'a fresh valid registration and endpoint forwarding', [], {
    setup: true,
  });
  if (truth(silent)) {
    s.note(
      `Original group after silence: ${truth(known) ? 'known' : truth(unknown) ? 'unknown' : 'unresolved'}`,
    );
    return;
  }
  require(!equal(known, unknown), 'an unambiguous original group lookup', packetShape(traffic), {
    setup: true,
  });
  require(truth(known), `group still known with ${form}`, packetShape(traffic));
}

export const cases: readonly Case[] = [
  {
    name: 'rx-pending-4s',
    role: 'receiver',
    rules: ['TMO-04'],
    play: (s, vectors) => rxPending({ limit: LIMIT, rule: RULE }, s, vectors),
  },
  {
    name: 'rx-pending-10s',
    role: 'receiver',
    rules: ['TMO-06'],
    play: (s, vectors) => rxPending({ limit: LIMIT_2, rule: 'TMO-06' }, s, vectors),
  },
  {
    name: 'rx-control-response-time',
    role: 'receiver',
    rules: ['TMO-07'],
    needs: ['KA-02'],
    neededPackets: ['a KEEPALIVE answer to time'],
    play: (s, vectors) => rxResponseTiming({ rule: 'TMO-07' }, s, vectors),
  },
  {
    name: 'rx-new-reg1-4s',
    role: 'receiver',
    rules: ['TMO-01'],
    control: rxReg1MembershipControl,
    play: (s, vectors) =>
      rxRegistrationFloor(
        { age: AGE, method: REG1, rule: 'TMO-01' },
        s,
        vectors,
      ),
  },
  {
    name: 'rx-new-reg1-10s',
    role: 'receiver',
    rules: ['TMO-05'],
    control: rxReg1MembershipControl,
    play: (s, vectors) =>
      rxRegistrationFloor(
        { age: AGE_2, method: REG1, rule: 'TMO-05' },
        s,
        vectors,
      ),
  },
  {
    name: 'rx-new-reg2-4s',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) =>
      rxRegistrationFloor(
        { age: AGE, method: REG2, rule: 'TMO-01' },
        s,
        vectors,
      ),
  },
  {
    name: 'rx-new-reg2-10s',
    role: 'receiver',
    rules: ['TMO-05'],
    play: (s, vectors) =>
      rxRegistrationFloor(
        { age: AGE_2, method: REG2, rule: 'TMO-05' },
        s,
        vectors,
      ),
  },
  {
    name: 'rx-group-reg2-10s',
    role: 'receiver',
    rules: ['TMO-05'],
    play: (s, vectors) => rxGroupFloor({ age: AGE_2, rule: 'TMO-05' }, s, vectors),
  },
  {
    name: 'rx-sibling-keepalive-bare',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form: FORM, rule: 'TMO-01', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-sibling-keepalive-timestamp',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form: FORM_2, rule: 'TMO-01', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-sibling-keepalive-bare-padded',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form: FORM_3, rule: 'TMO-01', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-sibling-keepalive-timestamp-padded',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form: FORM_4, rule: 'TMO-01', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-sibling-keepalive-extended',
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form: FORM_5, rule: 'TMO-01', silent: SILENT }, s, vectors),
  },
  ...lengthForms.filter((form) => form !== 'keepalive-len11').map((form): Case => ({
    name: `rx-sibling-${form}`,
    role: 'receiver',
    rules: ['TMO-01'],
    play: (s, vectors) => rxLinkSibling({ form, rule: 'TMO-01', silent: SILENT }, s, withLengths(vectors)),
  })),
  {
    name: 'rx-sibling-silence',
    role: 'receiver',
    rules: ['TMO-01'],
    observe: true,
    play: (s, vectors) => rxLinkSibling({ form: FORM_6, rule: 'TMO-01', silent: SILENT_2 }, s, vectors),
  },
  {
    name: 'rx-endpoint-keepalive-bare',
    role: 'receiver',
    rules: ['TMO-03'],
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM, initial: INITIAL, rule: 'TMO-03', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-endpoint-keepalive-timestamp',
    role: 'receiver',
    rules: ['TMO-03'],
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM_2, initial: INITIAL, rule: 'TMO-03', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-endpoint-keepalive-bare-padded',
    role: 'receiver',
    rules: ['TMO-03'],
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM_3, initial: INITIAL, rule: 'TMO-03', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-endpoint-keepalive-timestamp-padded',
    role: 'receiver',
    rules: ['TMO-03'],
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM_4, initial: INITIAL, rule: 'TMO-03', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-endpoint-keepalive-extended',
    role: 'receiver',
    rules: ['TMO-03'],
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM_5, initial: INITIAL, rule: 'TMO-03', silent: SILENT }, s, vectors),
  },
  {
    name: 'rx-endpoint-silence',
    role: 'receiver',
    rules: ['TMO-03'],
    observe: true,
    external: true,
    play: (s, vectors) =>
      rxGroupEndpoint({ form: FORM_6, initial: INITIAL, rule: 'TMO-03', silent: SILENT_2 }, s, vectors),
  },
];
