import type { Case, Script } from '../oracle.ts';
import { REG2, REG3, REG_ERR, REG_NAK, REG_NGP, header, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';

// SEC-06 leaves the numbers to the receiver, and the suite has none yet. The case records how a receiver
// handles 250 REG2 per second from one source address for 8 seconds, about 30 senders with 8 links each,
// every link repeating once per second (ERR-03), and gives no verdict.
export const burst = { perSecond: 250, seconds: 8, ports: 64, batch: 5, pauseSeconds: 15, afterSeconds: 2 } as const;
// A second with fewer sends than this share of the rate is noted, since its counts are not comparable.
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

export interface BurstRecord {
  sent: number;
  answered: number;
  // Sends and answers in each second of the burst, counted from the first send.
  perSecond: { sent: number; answered: number }[];
  // Seconds from the first send to the first second whose answers fell short of its sends, or null.
  dropsFrom: number | null;
  answeredAfterPause: boolean;
  slowSeconds: number[];
}

export async function rxRegBurst(s: Script, _vectors: Vectors): Promise<BurstRecord> {
  const total = burst.perSecond * burst.seconds;
  const step = burst.batch / burst.perSecond;
  const sentAt: number[] = [];
  const answerAt: number[] = [];
  const take = (packets: Packet[]) => answerAt.push(...packets.filter(isAnswer).map((p) => p.receivedAt));
  for (let n = 0; n < total; n += burst.batch) {
    for (let k = n; k < Math.min(total, n + burst.batch); k++) {
      sentAt.push(s.transport.elapsed());
      s.send(`burst-${k % burst.ports}`, unknownGroup(k));
    }
    take(await s.read(`burst-${n / burst.batch}`, step));
  }
  take(await s.read('pause', burst.pauseSeconds));
  // Only an answer on the port that sent the REG2 after the pause, and that arrived once it was out.
  await s.flush();
  const resent = s.transport.elapsed();
  s.send('burst-0', unknownGroup(total));
  const after = (await s.read('after-pause', burst.afterSeconds))
    .filter((p) => p.link === 'burst-0' && isAnswer(p) && p.receivedAt >= resent);
  const start = sentAt[0];
  const inSecond = (times: number[], second: number) =>
    times.filter((at) => at >= start + second && at < start + second + 1).length;
  const perSecond = Array.from({ length: burst.seconds }, (_, second) => ({
    sent: inSecond(sentAt, second),
    // Answers that came after the burst count in its last second.
    answered: second === burst.seconds - 1
      ? answerAt.filter((at) => at >= start + second).length
      : inSecond(answerAt, second),
  }));
  // A shortfall of more than one batch, so that answers still on their way at a second's end do not count.
  const short = perSecond.findIndex(({ sent, answered }) => answered < sent - burst.batch);
  const record: BurstRecord = {
    sent: total,
    answered: answerAt.length,
    perSecond,
    dropsFrom: short < 0 ? null : short,
    answeredAfterPause: after.length > 0,
    slowSeconds: perSecond.flatMap(({ sent }, second) => (sent < burst.perSecond * rateFloor ? [second] : [])),
  };
  s.note(`REG2 burst from one address: ${JSON.stringify(record)}`);
  s.measurement = {
    sent: record.sent,
    answered: record.answered,
    drops_from_second: record.dropsFrom,
    answered_after_pause: record.answeredAfterPause,
    slow_seconds: record.slowSeconds,
  };
  return record;
}

export const cases: readonly Case[] = [
  { name: 'rx-reg-burst', role: 'receiver', rules: ['SEC-06'], observe: true, measured: true, play: async (s, vectors) => { await rxRegBurst(s, vectors); } },
];
