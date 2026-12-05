import { Failure, Inconclusive } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { REG2, REG3, REG_ERR, REG_NAK, REG_NGP, header, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';

// SEC-06 leaves the numbers to the receiver. The suite's threshold: a receiver that handles every one of
// 250 REG2 per second from one source address for 8 seconds has no limit in the sense of the rule.
// That is about 30 senders with 8 links each, every link repeating once per second (ERR-03).
export const burst = { perSecond: 250, seconds: 8, ports: 64, batch: 5, pauseSeconds: 15, afterSeconds: 2 } as const;
// The sends must keep at least this share of the rate in each second, or the trial says nothing.
const rateFloor = 0.9;

const answers = new Set([REG3, REG_ERR, REG_NGP, REG_NAK]);
const isAnswer = (packet: Packet) =>
  packet.link.startsWith('burst-') && packet.data.length >= 2 && answers.has(wireType(packet.data));

// A REG2 for a group that no receiver knows: 256 bytes of ID that start with a counter.
function unknownGroup(n: number): Buffer {
  const id = Buffer.alloc(256, 0x5a);
  id.writeUInt32BE(n);
  return Buffer.concat([header(REG2), id]);
}

export async function rxRegBurst(s: Script, _vectors: Vectors) {
  const total = burst.perSecond * burst.seconds;
  const step = burst.batch / burst.perSecond;
  const sentAt: number[] = [];
  let answered = 0;
  for (let n = 0; n < total; n += burst.batch) {
    for (let k = n; k < Math.min(total, n + burst.batch); k++) {
      sentAt.push(s.transport.elapsed());
      s.send(`burst-${k % burst.ports}`, unknownGroup(k));
    }
    answered += (await s.read(`burst-${n / burst.batch}`, step)).filter(isAnswer).length;
  }
  const start = sentAt[0];
  for (let second = 0; second < burst.seconds; second++) {
    const inSecond = sentAt.filter((at) => at >= start + second && at < start + second + 1).length;
    if (inSecond < burst.perSecond * rateFloor) {
      throw new Inconclusive(`The harness sent ${inSecond} REG2 in second ${second + 1} of the burst`, 'fixture_timing',
        'the burst at its paced rate');
    }
  }
  answered += (await s.read('pause', burst.pauseSeconds)).filter(isAnswer).length;
  s.note(`${answered} answers to ${total} REG2 from one address`);
  if (!answered) throw new Inconclusive('No answer to any REG2 of the burst', 'missing_witness', 'an answer to the burst');
  if (answered >= total) {
    throw new Failure(
      `Every one of ${total} REG2 from one address got an answer at ${burst.perSecond} per second for ${burst.seconds} seconds`,
      'SEC-06', 'a limit on REG1 and REG2 from one address');
  }
  s.send('burst-0', unknownGroup(total));
  const after = (await s.read('after-pause', burst.afterSeconds)).filter(isAnswer);
  if (!after.length) {
    throw new Inconclusive(`No answer to a REG2 ${burst.pauseSeconds} seconds after the burst`, 'missing_witness',
      'an answer after the pause');
  }
}

export const cases: readonly Case[] = [
  { name: 'rx-reg-burst', role: 'receiver', rules: ['SEC-06'], play: rxRegBurst },
];
