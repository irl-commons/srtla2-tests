import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { LINK_ACK, select, srtPacket, wireType } from '../wire.ts';
import {
  add,
  all,
  array,
  counter,
  defaultLists,
  entries,
  enumerate,
  equal,
  has,
  iterable,
  length,
  sorted,
  subtract,
  toSet,
  truth,
  subset,
} from '../operations.ts';
import { numbers, packetShape, readTimed, registered, beforeLimit } from './fixtures.ts';

const OTHER = [201, 202, 202, 203, 201, 204, 207, 204, 203, 208];
const RULE = 'ACK-01';
const SAMPLE = {
  a: [101, 105, 101, 103, 105, 101, 107, 108, 108, 103],
  b: [201, 202, 202, 203, 201, 204, 207, 204, 203, 208],
};
const SEQUENCES = [101, 105, 101, 103, 105, 101, 107, 108, 108, 103];
const ENTRIES = [
  305419896, 305419897, 305419898, 305419899, 305419900, 305419901, 305419902, 305419903, 305419904,
  305419905,
];
const TIMING = false;
const REPLY_WINDOW = 3.7;
const CONTROL = 0.3;
const TIMING_2 = true;
const ORDERING = false;
const SEQUENCES_2 = [201, 203, 202, 202, 204, 207, 204, 209, 208, 206];
const ORDERING_2 = true;

async function ackOrder(
  {
    other,
    rule,
    sample,
    sequences,
  }: { other: number[]; rule: string; sample: Record<string, number[]>; sequences: number[] },
  s: Script,
  vectors: Vectors,
) {
  let expected;
  let link;
  let valid;
  await registered(s, vectors, { both: true });
  for (const [i, seq] of enumerate(sequences)) {
    s.send('a', srtPacket(seq, equal(i, 2) ? 67108864 : 0));
    s.send('b', srtPacket(other[i]));
  }
  const packets = await s.read('batches', 3.7);
  const acks = select(packets, LINK_ACK, null, { rules: [rule] });
  require(truth(
    acks,
  ), 'a typed ACK to inspect', `${packetShape(packets)}. No reply deadline in the draft`, { setup: true });
  const listed = defaultLists<number>();
  for (const item of iterable(acks)) {
    listed[item.link].push(...numbers(item.data));
  }
  for (const item of entries(listed)) {
    let entries;
    [link, entries] = item;
    expected = (sample[link] ?? []).slice(0, length(entries));
    valid = equal(rule, 'ACK-01') ? equal(counter(entries), counter(expected)) : equal(entries, expected);
    require(truth(valid), 'link-local ACK entries with repeats and required ordering', { [link]: entries });
  }
  require(all(iterable(sample).map((link) => has(listed, link))), 'a typed ACK on both links', sorted(
    listed,
  ), { setup: true });
}

async function rxAckBatch(
  { entries, rule, timing }: { entries: number[]; rule: string; timing: boolean },
  s: Script,
  vectors: Vectors,
) {
  let packet;
  let received;
  await registered(s, vectors);
  for (const seq of iterable(entries.slice(0, -1))) {
    s.send('a', srtPacket(seq));
  }
  const sent = s.transport.elapsed();
  s.send('a', srtPacket(entries.at(-1)!));
  const batch = await readTimed(s, 'ten-packets', REPLY_WINDOW);
  function matching(traffic: [number, Packet][], expected: number[]) {
    const counts = counter(expected);
    return iterable(traffic).filter(
      ([at, p]) => equal(p.link, 'a') && equal(counter(numbers(p.data)), counts),
    );
  }
  const proper = matching(batch, entries).filter(([at, p]) => at >= sent && equal(wireType(p.data), LINK_ACK));
  const malformed = matching(batch, entries).filter(([at, p]) => !equal(wireType(p.data), LINK_ACK));
  const expected = toSet(entries);
  const shorter = iterable(batch)
    .filter(
      ([_, p]) =>
        equal(p.link, 'a') &&
        equal(wireType(p.data), LINK_ACK) &&
        0 < length(numbers(p.data)) &&
        length(numbers(p.data)) < 10 &&
        subset(toSet(numbers(p.data)), expected),
    )
    .map(([_, p]) => p);
  require(!truth(shorter) ||
    truth(proper), 'ten packets since the previous ACK', 'a permitted partial ACK reset the count', {
    setup: true,
  });
  if (truth(timing)) {
    require(truth(proper), 'a ten-entry ACK to time', packetShape(iterable(batch).map(([_, p]) => p)), {
      setup: true,
    });
    [received, packet] = proper[0];
    packet.rules.add(rule);
    beforeLimit(subtract(received, sent), 1, 'an ACK within one second of packet ten');
    return;
  }
  s.send('a', srtPacket(add(entries.at(-1)!, 1)));
  const extra = await readTimed(s, 'eleventh-packet', CONTROL);
  const lateBatch = matching(extra, add(entries, [add(entries.at(-1)!, 1)])).filter(([at, p]) =>
    equal(wireType(p.data), LINK_ACK),
  );
  for ([, packet] of add(add(proper, malformed), lateBatch)) {
    packet.rules.add(rule);
  }
  require(truth(proper) ||
    truth(malformed) ||
    truth(lateBatch), 'a batch that establishes the trigger', packetShape(
    add(batch, extra).map(([_, p]) => p),
  ), { setup: true });
  require(truth(proper), 'a valid batch before another data packet', packetShape(
    add(malformed, lateBatch).map(([_, p]) => p),
  ));
}

async function rxAckEntries(
  { ordering, rule, sequences }: { ordering: boolean; rule: string; sequences: number[] },
  s: Script,
  vectors: Vectors,
) {
  let replies: Packet[];
  await registered(s, vectors);
  const listed = [];
  for (const [i, sequence] of enumerate(sequences)) {
    s.send('a', srtPacket(sequence, i));
    replies = select(await s.read(`arrival-${i}`, equal(i, 9) ? 1.8 : 0.045), LINK_ACK, 'a', {
      rules: [rule],
    });
    for (const p of iterable(replies)) {
      listed.push(...numbers(p.data));
    }
  }
  require(length(listed) >= 10, 'a complete typed ACK sample', listed, { setup: true });
  require(equal(counter(listed), counter(sequences)), 'one entry per receipt including repeats', listed, {
    setup: ordering,
  });
  if (truth(ordering)) {
    require(equal(listed, array(sequences)), 'ACK entries in the paced arrival order', listed);
  }
}

export const cases: readonly Case[] = [
  {
    name: 'rx-ack-repeats',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['a typed ACK to inspect', 'a typed ACK on both links'],
    rules: ['ACK-01'],
    play: (s, vectors) =>
      ackOrder({ other: OTHER, rule: RULE, sample: SAMPLE, sequences: SEQUENCES }, s, vectors),
  },
  {
    name: 'rx-ack-tenth-packet-trigger',
    role: 'receiver',
    rules: ['ACK-02'],
    play: (s, vectors) => rxAckBatch({ entries: ENTRIES, rule: 'ACK-02', timing: TIMING }, s, vectors),
  },
  {
    name: 'rx-ack-tenth-packet-time',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['a ten-entry ACK to time'],
    rules: ['ACK-06'],
    play: (s, vectors) => rxAckBatch({ entries: ENTRIES, rule: 'ACK-06', timing: TIMING_2 }, s, vectors),
  },
  {
    name: 'rx-ack-entries',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['a complete typed ACK sample'],
    rules: ['ACK-05'],
    play: (s, vectors) =>
      rxAckEntries({ ordering: ORDERING, rule: 'ACK-05', sequences: SEQUENCES_2 }, s, vectors),
  },
  {
    name: 'rx-ack-order',
    role: 'receiver',
    needs: ['ACK-02'],
    neededPackets: ['a complete typed ACK sample'],
    rules: ['ACK-07'],
    play: (s, vectors) =>
      rxAckEntries({ ordering: ORDERING_2, rule: 'ACK-07', sequences: SEQUENCES_2 }, s, vectors),
  },
];
