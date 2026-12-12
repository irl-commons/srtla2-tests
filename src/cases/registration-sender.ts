import { checkSenderCadence } from './sender-cadence.ts';
import { replyToProbe, unansweredProbeControl } from './registration-probe.ts';
import type { Case, Script } from '../oracle.ts';
import { NotApplicable, require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import {
  KEEPALIVE,
  LINK_ACK,
  REG1,
  REG2,
  REG_ERR,
  header,
  select,
  srtPacket,
  wireType,
} from '../wire.ts';
import {
  add,
  all,
  any,
  bytes,
  entries,
  equal,
  firstMatch,
  format,
  has,
  iterable,
  length,
  multiply,
  pad,
  range,
  reversed,
  round,
  sorted,
  startsWith,
  subtract,
  toSet,
  truth,
  update,
  values,
} from '../operations.ts';
import {
  awaitTime,
  confirm,
  echo,
  offer,
  packetShape,
  readTimed,
  reg1,
  regPackets,
  registration,
  txConfirmedLinks,
  firstAttempt,
} from './fixtures.ts';

const START = 1.5;
const KIND = 37393;
const PADDED = false;
const RULE = 'REG-14';
const TIMING_MARGIN = 0.05;
const CONTROL = Buffer.from('0000030c00000000000000e60000000174657374', 'hex');
const PHASE = 55;
const PHASE_2 = 245;
const PHASE_3 = 435;
const PHASE_4 = 625;
const PHASE_5 = 815;
const OBSERVED = false;
const SCENARIO = 'never-sent';
const OBSERVED_2 = true;
const SCENARIO_2 = 'probe-same';
const SCENARIO_3 = 'probe-different';
const SCENARIO_4 = 'same-id-move';
const SCENARIO_5 = 'new-id-late';
const SCENARIO_6 = 'post-reg1-probe';
const SCENARIO_7 = 'closed-path';
const NEVER_SENT = false;
const NEVER_SENT_2 = true;
const INTERRUPT = 1.5;
const RECOVERY_WATCH = 4;
const STORED_GROUP_LINGER = 1;

async function txReg1Length(s: Script, vectors: Vectors) {
  await reg1(s, vectors);
  const requests = s.trace.flatMap((event) =>
    event.action === 'read' ? select(event.packets, REG1, null, { rules: ['REG-01'] }) : [],
  );
  require(requests.every((packet) => packet.data.length === 258), '258-byte REG1', packetShape(requests));
}

async function txCompleteGroupId(s: Script, vectors: Vectors) {
  const [request, start, _] = await reg1(s, vectors);
  const valid = offer(request, vectors);
  const prior = new Set(select(start, REG2).map((item) => item.data));
  s.send(request.link, valid, { peer: request.peer });
  const replies = select(await s.read('complete-group', START), REG2, null, { rules: ['REG-03'] }).filter(
    (item) => !has(prior, item.data),
  );
  require(truth(replies), 'an emitted REG2 to inspect', packetShape(replies), { setup: true });
  require(all(
    iterable(replies).map((item) => equal(item.data, valid)),
  ), 'complete 256-byte group ID', packetShape(replies));
  require(equal(
    new Set(iterable(replies).map((item) => item.link)),
    new Set(['a', 'b']),
  ), 'a registration join on both paths', packetShape(replies), { setup: true });
}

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

async function firstMoveRequests(s: Script, v: Vectors) {
  const traffic: [number, Packet][] = [];
  const probes: Record<string, Packet> = {};
  for (const i of range(20)) {
    traffic.push(...(await readTimed(s, `candidate-${i}`, 0.12)));
    if (any(iterable(traffic).map(([_, p]) => equal(wireType(p.data), REG1)))) {
      return traffic;
    }
    update(
      probes,
      iterable(traffic)
        .filter(([_, p]) => equal(wireType(p.data), REG2) && equal(length(p.data), 258))
        .map(([_, p]): [string, Packet] => [p.link, p]),
    );
    if (length(probes) >= 2) {
      break;
    }
  }
  require(truth(probes), 'an initial REG1 or a startup REG2 probe', packetShape(
    iterable(traffic).map(([_, p]) => p),
  ), { setup: true });
  for (const probe of values(probes)) {
    s.send(probe.link, v['reg-ngp'], { peer: probe.peer });
  }
  return add(traffic, await readTimed(s, 'after-eligible-probes', 2.4));
}

// REG-14 only limits early moves. An unanswered REG1 that stays on its link for at least a second,
// while the other link is shown to work, keeps the rule; a later exit does not undo that.
function stayed(
  s: Script, rule: string, started: number, origin: Packet, others: readonly Packet[],
): void {
  require(any(iterable(others).map((p) => has(new Set(['a', 'b']), p.link) && !equal(p.link, origin.link))),
    'traffic on the second link, or a move of the unanswered REG1 to it', packetShape(others), { setup: true });
  const watched = s.transport.elapsed() - started;
  require(watched >= 1, 'one second after the unanswered REG1 inside the window', Number(watched.toFixed(3)),
    { setup: true });
  origin.rules.add(rule);
  s.note('The unanswered REG1 stayed on its link for the whole window');
  s.settle(started + 1);
}

async function txMoveWait({ rule }: { rule: string }, s: Script, vectors: Vectors) {
  const first = await firstMoveRequests(s, vectors);
  const traffic = add(first, await readTimed(s, 'wait-unanswered-reg1', 8));
  const requests = iterable(traffic).filter(([at, p]) => equal(wireType(p.data), REG1));
  require(truth(requests), 'an initial unanswered REG1', packetShape(
    iterable(traffic).map(([_, p]) => p),
  ), { setup: true });
  const [started, origin] = requests[0];
  const move = firstMatch(
    iterable(requests.slice(1)).filter(([at, p]) => !equal(p.link, origin.link)),
    null,
  );
  if (!move) return stayed(s, rule, started, origin, iterable(traffic).map(([_, p]) => p));
  const [at, target] = move;
  origin.rules.add(rule);
  target.rules.add(rule);
  const gap = subtract(at, started);
  require(gap >= 1 - TIMING_MARGIN, 'one second before the first REG1 move', gap);
  require(gap >= 1, 'a first REG1 move outside the timing margin', gap, { setup: true, reason: 'timing_margin' });
}

async function txRecoveryOrder({ rule }: { rule: string }, s: Script, vectors: Vectors) {
  const [group, _] = await txConfirmedLinks(s, vectors);
  const lost = s.transport.elapsed();
  const traffic = await readTimed(s, 'all-links-silent', 16);
  const attempts = iterable(traffic).filter(
    ([at, p]) => !equal(p.link, 'endpoint') && has(new Set([REG1, REG2]), wireType(p.data)),
  );
  require(truth(attempts), 'a registration attempt after the confirmed paths lost replies', packetShape(
    iterable(traffic).map(([_, p]) => p),
  ), { setup: true });
  const [started, initial] = attempts[0];
  // The evidence ends four seconds after the first attempt. A sender may give up after that, as BELABOX
  // does ten seconds after its last link failed, without undoing the verdict.
  const watched = add(started, RECOVERY_WATCH);
  const continued = iterable(traffic).filter(
    ([at, p]) => at >= started && at <= watched && equal(wireType(p.data), KEEPALIVE),
  );
  require(started >= add(lost, 1) &&
    started <= add(lost, 12) &&
    !truth(continued), 'registration recovery followed by four seconds without registered heartbeats', {
    recovery_seconds: round(subtract(started, lost), 3),
    heartbeats: packetShape(iterable(continued).map(([_, p]) => p)),
  }, { setup: true });
  s.settle(watched);
  initial.rules.add(rule);
  require(equal(initial.data, group), 'REG2 with the current group first in all-link recovery', packetShape(
    [initial],
  ));
}

async function txNewSocket(
  { control, rule }: { control: Buffer; rule: string },
  s: Script,
  vectors: Vectors,
) {
  let packets: Packet[];
  let payload: Buffer;
  const [group, peers] = await txConfirmedLinks(s, vectors);
  s.send('endpoint', control);
  packets = await s.read('data-before-silence', 0.7);
  echo(s, packets);
  require(any(
    iterable(packets).map((p) => equal(p.data, control) && has(values(peers), p.peer)),
  ), 'SRT flows on a confirmed original socket', packetShape(packets), { setup: true });
  // A path that goes away for a moment: the sender's next datagrams draw ICMP port unreachable,
  // which is the usual cause for a sender to open a replacement socket.
  // Every marker from here on counts, including the one sent into the interruption.
  const markers = [srtPacket(780)];
  s.send('endpoint', markers[0]);
  await s.interrupt('path-unreachable', INTERRUPT);
  const rejoined = toSet();
  const tested = toSet();
  const misses = [];
  for (const i of range(14)) {
    payload = srtPacket(add(781, i));
    markers.push(payload);
    s.send('endpoint', payload);
    packets = await s.read(`resume-${i}`, 1);
    for (const p of iterable(packets)) {
      if (!has(peers, p.link) || p.peer === null || peers[p.link] === null) {
        continue;
      }
      const old = peers[p.link]!;
      if (
        equal(p.peer, old) ||
        !equal(p.peer[0], old[0]) ||
        equal(old[0], peers[p.link === 'a' ? 'b' : 'a']![0])
      ) {
        continue;
      }
      if (equal(p.data, group)) {
        rejoined.add(p.peer);
        p.rules.add(rule);
        s.send(p.link, vectors['reg3'], { peer: p.peer });
      }
      if (markers.some((marker) => equal(p.data, marker))) {
        p.rules.add(rule);
        tested.add(p.peer);
        if (!has(rejoined, p.peer)) {
          misses.push(p.json());
        }
      }
    }
  }
  require(truth(tested), 'SRT on a replacement UDP socket of a confirmed logical path', sorted(rejoined), {
    setup: true,
  });
  require(!truth(misses), 'REG2 on the replacement socket before SRT', misses);
}

async function phaseProbes(s: Script, phase: number): Promise<[number, Record<string, Packet>]> {
  let anchor: number | null;
  const probes: Record<string, Packet> = {};
  anchor = null;
  for (const i of range(120)) {
    const traffic = await readTimed(s, `start-${i}`, 0.025);
    require(!truth(
      select(
        iterable(traffic).map(([_, p]) => p),
        REG1,
      ),
    ), 'two startup probes before any autonomous REG1', packetShape(iterable(traffic).map(([_, p]) => p)), {
      setup: true, reason: 'not_exercised',
    });
    for (const [at, p] of iterable(traffic)) {
      if (
        equal(p.data.slice(0, 2), header(REG2)) &&
        equal(length(p.data), 258) &&
        has(new Set(['a', 'b']), p.link)
      ) {
        if (anchor === null) {
          anchor = at;
        }
        probes[p.link] = p;
      }
    }
    if (equal(length(probes), 2)) {
      break;
    }
  }
  require(equal(length(probes), 2), 'two distinct startup probe paths', sorted(probes), { setup: true });
  const release = anchor! + phase / 1000;
  const traffic = await awaitTime(s, 'before-release', release);
  require(!truth(select(traffic, REG1)), 'no REG1 before the chosen probe-response phase', packetShape(
    traffic,
  ), { setup: true, reason: 'not_exercised' });
  require(subtract(s.transport.elapsed(), release) < 0.09, 'probe responses at the chosen phase', round(
    subtract(s.transport.elapsed(), release),
    6,
  ), { setup: true, reason: 'fixture_timing' });
  return [anchor!, probes];
}

async function txReg1Phase({ phase, rule }: { phase: number; rule: string }, s: Script, vectors: Vectors) {
  const [anchor, probes] = await phaseProbes(s, phase);
  const released = s.transport.elapsed();
  for (const [link, packet] of entries(probes)) {
    s.send(link, vectors['reg-ngp'], { peer: packet.peer });
  }
  s.note(`NGP release ${format(subtract(released, anchor), '.3f')} s after the first startup probe`);
  const traffic = await readTimed(s, 'unanswered-reg1', 8);
  const requests = iterable(traffic).filter(
    ([at, p]) => equal(p.data.slice(0, 2), header(REG1)) && equal(length(p.data), 258),
  );
  require(truth(requests), 'a first REG1 following the probe replies', packetShape(
    iterable(traffic).map(([_, p]) => p),
  ), { setup: true });
  const [began, original] = requests[0];
  s.note(`First REG1 ${format(subtract(began, anchor), '.3f')} s after the first startup probe`);
  const move = firstMatch(
    iterable(requests.slice(1)).filter(([at, p]) => !equal(p.link, original.link)),
    null,
  );
  if (!move) return stayed(s, rule, began, original, [...values(probes), ...iterable(traffic).map(([_, p]) => p)]);
  const [at, target] = move;
  const gap = subtract(at, began);
  for (const p of [original, target]) {
    p.rules.add(rule);
  }
  s.note(`First move ${format(gap, '.6f')} s after the unanswered REG1`);
  require(gap >= 0.95, 'one second before the first REG1 move', round(gap, 6));
  require(gap >= 1, 'an interval outside the timing margin', round(gap, 6), { setup: true, reason: 'timing_margin' });
}

function variantOffer(identifier: Buffer, v: Vectors, tag: number) {
  return add(add(add(header(REG2), identifier), bytes([tag])), v['reg2'].slice(131));
}

function senderId(packet: Packet) {
  return packet.data.slice(2, 130);
}

async function txAttempt(
  { observed, scenario }: { observed: boolean; scenario: string },
  s: Script,
  vectors: Vectors,
) {
  let candidate;
  let changed: boolean;
  let current;
  let identifiers: Set<Buffer>;
  let later;
  let match;
  let move;
  let probe;
  let probes: Packet[];
  let requests: Packet[];
  let target;
  let valid;
  let wanted: boolean;
  const [traffic, initial] = await firstAttempt(s, vectors);
  current = initial;
  target = current;
  candidate = null;
  if (truth(startsWith(scenario, 'probe-'))) {
    probes = [];
    for (const p of iterable(traffic)) {
      if (equal(p.data.slice(0, 2), header(REG1))) {
        break;
      }
      if (equal(p.data.slice(0, 2), header(REG2)) && equal(length(p.data), 258)) {
        probes.push(p);
      }
    }
    wanted = equal(scenario, 'probe-same');
    match = firstMatch(
      iterable(probes).filter((p) => equal(equal(senderId(p), senderId(initial)), wanted)),
      null,
    );
    require(match, 'the required probe-to-REG1 Sender ID relationship', length(probes), { setup: true });
    candidate = senderId(match);
  } else if (has(new Set(['same-id-move', 'new-id-late', 'closed-path', 'post-reg1-probe']), scenario)) {
    later = await s.read('attempt-transition', 7);
    if (equal(scenario, 'post-reg1-probe')) {
      probe = firstMatch(
        regPackets(later, REG2).filter((p) => !equal(senderId(p), senderId(initial))),
        null,
      );
      require(probe, 'an older REG1 followed by a distinct probe', packetShape(later), { setup: true });
      target = probe;
      candidate = senderId(probe);
    } else {
      changed = equal(scenario, 'new-id-late');
      requests = regPackets(later, REG1);
      // A sender that keeps its Sender ID in every REG1, and in every probe from its first REG1 on,
      // never starts a new attempt, so a REG2 for an earlier attempt cannot arise. Probes before
      // the first REG1 belong to the same attempt and may carry other IDs (REG-02).
      const sinceReg1 = traffic.slice(Math.max(0, traffic.findIndex((p) => equal(p.data.slice(0, 2), header(REG1)))));
      if (
        truth(changed) && truth(requests) &&
        [...regPackets(traffic, REG1), ...regPackets(sinceReg1, REG2), ...requests, ...regPackets(later, REG2)]
          .every((p) => equal(senderId(p), senderId(initial)))
      ) {
        throw new NotApplicable(
          `Every later REG1 kept the first Sender ID. Saw ${JSON.stringify(packetShape(later))}`,
          'no later attempt with a different Sender ID',
        );
      }
      move = firstMatch(
        iterable(requests).filter((p) =>
          truth(
            truth(changed)
              ? !equal(senderId(p), senderId(initial))
              : !equal(p.link, initial.link) && equal(senderId(p), senderId(initial)),
          ),
        ),
        null,
      );
      require(move, 'the required later REG1', packetShape(later), { setup: true });
      current = requests.at(-1)!;
      require(equal(current, move) ||
        (equal(current.link, move.link) &&
          equal(senderId(current), senderId(move))), 'a stable latest REG1 for the offer', packetShape(
        requests,
      ), { setup: true });
      if (truth(changed)) {
        require(!equal(
          senderId(current),
          senderId(initial),
        ), 'an attempt with a different Sender ID', packetShape(requests), { setup: true });
      }
      target = equal(scenario, 'closed-path') ? initial : current;
      candidate = senderId(initial);
    }
  } else {
    identifiers = new Set(
      add(regPackets(traffic, REG1), regPackets(traffic, REG2)).map((p) => senderId(p)),
    );
    candidate = firstMatch(
      range(205, 256)
        .filter((n) => !has(identifiers, multiply(bytes([n]), 128)))
        .map((n) => multiply(bytes([n]), 128)),
    );
  }
  const suspect = variantOffer(candidate, vectors, 213);
  s.send(target.link, suspect, { peer: target.peer });
  const after = await s.read('test-offer', 0.35);
  const tagged = regPackets(after, REG2).filter((p) => equal(p.data, suspect));
  if (truth(observed)) {
    s.note(`Joins with tagged offer: ${sorted(new Set(iterable(tagged).map((p) => p.link)))}`);
  }
  const unexpected = add(regPackets(after, REG1), regPackets(after, REG2)).filter(
    (p) => !equal(p.data, suspect) && equal(senderId(p), candidate),
  );
  if (!truth(observed)) {
    require(!truth(unexpected), 'no reissue of the challenged Sender ID', packetShape(unexpected), {
      setup: true,
    });
    require(!truth(tagged), 'no join using an ID outside the current attempt', packetShape(tagged));
  }
  const recent = regPackets(after, REG1);
  if (truth(recent)) {
    current = recent.at(-1)!;
  }
  if (!truth(tagged)) {
    valid = variantOffer(senderId(current), vectors, 166);
    s.send(current.link, valid, { peer: current.peer });
  } else {
    valid = suspect;
  }
  const confirms = regPackets(await s.read('positive-offer', 2.25), REG2);
  if (!truth(observed)) {
    require(!any(
      iterable(confirms).map((p) => equal(p.data, suspect)),
    ), 'no join using an ID outside the current attempt', packetShape(confirms));
  }
  require(any(
    add(tagged, confirms).map((p) => equal(p.data, valid)),
  ), 'a valid same-attempt join witness', packetShape(confirms), { setup: true });
  if (equal(scenario, 'closed-path')) {
    s.note(
      `Tagged join paths across both capture windows: ${sorted(
        new Set(
          add(tagged, confirms)
            .filter((p) => equal(p.data, suspect))
            .map((p) => p.link),
        ),
      )}`,
    );
  }
}

async function unsentId(s: Script) {
  const sent = new Set(
    s.trace
      .filter((step) => step.action === 'read')
      .flatMap((step) =>
        add(regPackets(step['packets'], REG1), regPackets(step['packets'], REG2)).map((p) => senderId(p)),
      ),
  );
  return firstMatch(
    range(205, 256)
      .filter((n) => !has(sent, multiply(bytes([n]), 128)))
      .map((n) => multiply(bytes([n]), 128)),
  );
}

async function txStoredGroup({ neverSent }: { neverSent: boolean }, s: Script, vectors: Vectors) {
  const [group, _] = await txConfirmedLinks(s, vectors);
  // The offer goes out a second after the first rejoin with the stored group, at the latest after 12 seconds
  // of silence. A sender may give up once all its links have failed for a while, as BELABOX does after ten
  // seconds, before an offer sent later could be judged.
  const traffic = await s.readUntil('silence', 12, (packets) =>
    regPackets(packets, REG2).some((p) => equal(p.data, group)), STORED_GROUP_LINGER);
  const retry = firstMatch(
    reversed(regPackets(traffic, REG2)).filter((p) => equal(p.data, group)),
    null,
  );
  require(retry, 'a rejoin with the stored group', packetShape(traffic), { setup: true });
  require(!truth(regPackets(traffic, REG1)) &&
    all(
      regPackets(traffic, REG2).map((p) => equal(p.data, group)),
    ), 'only stored-group retries before the offer', packetShape(traffic), { setup: true });
  const identifier = truth(neverSent) ? await unsentId(s) : senderId(retry);
  const changed = variantOffer(identifier, vectors, group[130] ^ 1);
  s.send(retry.link, changed, { peer: retry.peer });
  const after = await s.read('after-offer', 5);
  require(!truth(regPackets(after, REG1)) &&
    all(
      regPackets(after, REG2).map((p) => has(new Set([group, changed]), p.data)),
    ), 'no distinct probe before attribution', packetShape(after), { setup: true });
  const adopted = regPackets(after, REG2).filter((p) => equal(p.data, changed));
  if (truth(neverSent)) {
    require(!truth(adopted), 'no replacement group from a never-sent ID', packetShape(adopted));
  } else {
    s.note(
      `Paths that used the late current-attempt offer: ${sorted(new Set(iterable(adopted).map((p) => p.link)))}`,
    );
  }
  const liveRetries = regPackets(after, REG2).filter(
    (p) => equal(p.data, group) && equal(p.link, retry.link),
  );
  const replyTo = adopted.at(-1) ?? liveRetries.at(-1) ?? retry;
  s.send(replyTo.link, vectors['reg3'], { peer: replyTo.peer });
  const recovered = select(await s.read('stored-control', 3.7), KEEPALIVE, replyTo.link);
  require(truth(recovered), 'a working REG3 control', [], { setup: true });
}

export const cases: readonly Case[] = [
  { name: 'tx-reg1-length', role: 'sender', rules: ['REG-01'], links: 1, play: txReg1Length },
  { name: 'tx-complete-group-id', role: 'sender', rules: ['REG-03'], play: txCompleteGroupId },
  {
    name: 'tx-bare-ngp',
    role: 'sender',
    rules: ['REG-06'],
    links: 1,
    control: unansweredProbeControl,
    play: (s, vectors) => replyToProbe(s, vectors, false),
  },
  {
    name: 'tx-observe-unsolicited-reg-ngp',
    role: 'sender',
    rules: ['REG-06'],
    links: 1,
    observe: true,
    play: (s, vectors) => openPacket({ kind: KIND, padded: PADDED }, s, vectors),
  },
  {
    name: 'tx-no-reg2-keepalive',
    role: 'sender',
    rules: ['REG-11', 'KA-01'],
    links: 1,
    external: true,
    play: (s, vectors) => checkSenderCadence(s, vectors, true),
  },
  {
    name: 'tx-reg1-move-wait',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txMoveWait({ rule: RULE }, s, vectors),
  },
  {
    name: 'tx-recovery-reg2-first',
    role: 'sender',
    rules: ['REG-18'],
    play: (s, vectors) => txRecoveryOrder({ rule: 'REG-18' }, s, vectors),
  },
  {
    name: 'tx-replacement-socket-reg2-first',
    role: 'sender',
    rules: ['REG-12'],
    external: true,
    play: (s, vectors) => txNewSocket({ control: CONTROL, rule: 'REG-12' }, s, vectors),
  },
  {
    name: 'tx-reg1-phase-055ms',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txReg1Phase({ phase: PHASE, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-reg1-phase-245ms',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txReg1Phase({ phase: PHASE_2, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-reg1-phase-435ms',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txReg1Phase({ phase: PHASE_3, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-reg1-phase-625ms',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txReg1Phase({ phase: PHASE_4, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-reg1-phase-815ms',
    role: 'sender',
    rules: ['REG-14'],
    play: (s, vectors) => txReg1Phase({ phase: PHASE_5, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-attempt-never-sent',
    role: 'sender',
    rules: ['REG-02'],
    play: (s, vectors) => txAttempt({ observed: OBSERVED, scenario: SCENARIO }, s, vectors),
  },
  {
    name: 'tx-attempt-probe-same',
    role: 'sender',
    rules: ['REG-02'],
    observe: true,
    play: (s, vectors) => txAttempt({ observed: OBSERVED_2, scenario: SCENARIO_2 }, s, vectors),
  },
  {
    name: 'tx-attempt-probe-different',
    role: 'sender',
    rules: ['REG-02'],
    observe: true,
    play: (s, vectors) => txAttempt({ observed: OBSERVED_2, scenario: SCENARIO_3 }, s, vectors),
  },
  {
    name: 'tx-attempt-same-id-move',
    role: 'sender',
    rules: ['REG-02'],
    observe: true,
    play: (s, vectors) => txAttempt({ observed: OBSERVED_2, scenario: SCENARIO_4 }, s, vectors),
  },
  {
    name: 'tx-attempt-new-id-late',
    role: 'sender',
    rules: ['REG-02'],
    play: (s, vectors) => txAttempt({ observed: OBSERVED, scenario: SCENARIO_5 }, s, vectors),
  },
  {
    name: 'tx-attempt-post-reg1-probe',
    role: 'sender',
    rules: ['REG-02'],
    observe: true,
    play: (s, vectors) => txAttempt({ observed: OBSERVED_2, scenario: SCENARIO_6 }, s, vectors),
  },
  {
    name: 'tx-attempt-closed-path',
    role: 'sender',
    rules: ['REG-15'],
    observe: true,
    play: (s, vectors) => txAttempt({ observed: OBSERVED_2, scenario: SCENARIO_7 }, s, vectors),
  },
  {
    name: 'tx-confirmed-attempt-current-id',
    role: 'sender',
    rules: ['REG-15'],
    observe: true,
    play: (s, vectors) => txStoredGroup({ neverSent: NEVER_SENT }, s, vectors),
  },
  {
    name: 'tx-confirmed-attempt-never-sent',
    role: 'sender',
    rules: ['REG-02'],
    play: (s, vectors) => txStoredGroup({ neverSent: NEVER_SENT_2 }, s, vectors),
  },
];
