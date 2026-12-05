import type { Case, Script } from '../oracle.ts';
import { NotApplicable, require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { REG1, REG2, wireType } from '../wire.ts';
import {
  add,
  any,
  equal,
  iterable,
  length,
  min,
  setDefault,
  subtract,
  truth,
  values,
  zip,
} from '../operations.ts';
import { offer, packetShape, readTimed } from './fixtures.ts';

const JOINING = false;
const KIND = 37376;
const RULE = 'ERR-03';
const TIMING_MARGIN = 0.05;
const JOINING_2 = true;
const KIND_2 = 37377;

async function firstRequests(s: Script, v: Vectors) {
  const traffic = await readTimed(s, 'first-requests', 2.4);
  if (any(iterable(traffic).map(([_, p]) => equal(wireType(p.data), REG1)))) {
    return traffic;
  }
  const probes = iterable(traffic)
    .filter(([_, p]) => equal(wireType(p.data), REG2) && equal(length(p.data), 258))
    .map(([_, p]) => p);
  require(truth(probes), 'an initial REG1 or valid REG2 probe', packetShape(
    iterable(traffic).map(([_, p]) => p),
  ), { setup: true });
  const probe = probes[0];
  const sent = s.transport.elapsed();
  s.send(probe.link, v['reg-ngp'], { peer: probe.peer });
  return (await readTimed(s, 'after-start-probe', 2.4)).filter(([received]) => received >= sent);
}

async function txRetrySpacing(
  { joining, kind, rule }: { joining: boolean; kind: number; rule: string },
  s: Script,
  vectors: Vectors,
) {
  let stimulus;
  const first = await firstRequests(s, vectors);
  const requests = iterable(first).filter(([at, p]) => equal(wireType(p.data), REG1));
  require(truth(requests), 'the initial REG1', packetShape(iterable(first).map(([_, p]) => p)), {
    setup: true,
  });
  const initial = requests.at(-1)![1];
  stimulus = initial.data;
  if (truth(joining)) {
    stimulus = offer(initial, vectors);
    s.send(initial.link, stimulus, { peer: initial.peer });
  }
  const silent = await readTimed(s, 'unanswered-registration', 14);
  const traffic = truth(joining) ? silent : add(first, silent);
  const byPath: Record<string, [number, Packet][]> = {};
  for (const [at, packet] of iterable(traffic)) {
    if (equal(wireType(packet.data), kind) && equal(packet.data, stimulus)) {
      setDefault(byPath, packet.link, [] as [number, Packet][]).push([at, packet]);
    }
  }
  const pairs = values(byPath).flatMap((repeats) => zip(repeats, repeats.slice(1)));
  // The rule limits how often a sender repeats. A sender that never repeats on a link within the
  // window is outside its condition.
  if (!truth(pairs)) {
    throw new NotApplicable(
      `No repeat of the same unanswered registration on one link. Saw ${JSON.stringify(packetShape(iterable(traffic).map(([_, p]) => p)))}`,
      'no repeat of the same unanswered registration on one link',
    );
  }
  const gaps = [];
  for (const [[previous, one], [current, two]] of iterable(pairs)) {
    one.rules.add(rule);
    two.rules.add(rule);
    gaps.push(subtract(current, previous));
  }
  require(min(gaps) >= 1 - TIMING_MARGIN, 'registration repeats at least one second apart', gaps);
  require(min(gaps) >= 1, 'a repeat interval outside the timing margin', gaps, {
    setup: true,
    reason: 'timing_margin',
  });
}

export const cases: readonly Case[] = [
  {
    name: 'tx-reg1-timer-retry-spacing',
    role: 'sender',
    rules: ['ERR-03'],
    play: (s, vectors) => txRetrySpacing({ joining: JOINING, kind: KIND, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-reg2-timer-retry-spacing',
    role: 'sender',
    rules: ['ERR-03'],
    play: (s, vectors) => txRetrySpacing({ joining: JOINING_2, kind: KIND_2, rule: RULE }, s, vectors),
  },
];
