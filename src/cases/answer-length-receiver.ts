import { Failure, require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { KEEPALIVE, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { longerAnswer, stampOf } from './answer-length.ts';

const isKeepalive = (p: Packet) => p.data.length >= 2 && wireType(p.data) === KEEPALIVE;
import { packetShape, registered } from './fixtures.ts';
import { keepaliveOfLength } from './keepalive-lengths.ts';

export { keepaliveOfLength };

const reply = 0.5;

// Shortest first: an answer that arrives before the next request can only pair with the requests sent so
// far, so judging it against the longest of them is exact, and a late answer can only make it more lenient.
export const keepaliveLengths = [2, 3, 10, 11, 32, 38, 100, 1400] as const;

// How long the suite listens, before its first request, for KEEPALIVEs that the receiver sends on its own.
const idle = 3;

// SEC-07: on a registered link, a quiet window first, then each KEEPALIVE from the shortest to the longest,
// then a REG2 for the group and a REG1 from the registered address. Fails on an answer longer than its
// request. Each KEEPALIVE of 10 bytes or more carries its own time stamp, so an answer that keeps it is
// matched to it exactly. If the receiver sends KEEPALIVE on its own, only such answers count, and the 2- and
// 3-byte KEEPALIVE are not judged. A pass needs an answer to the 10-byte KEEPALIVE and, from a receiver that
// sends no KEEPALIVE on its own, to the 2-byte one: the lengths that some receivers pad.
export async function rxAnswerLength(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  const quiet = !(await s.read('idle', idle)).some((p) => p.link === 'a' && isKeepalive(p));
  const answered = new Map<number, Packet[]>();
  for (const [i, length] of keepaliveLengths.entries()) {
    const request = keepaliveOfLength(length, i + 1);
    s.send('a', request);
    const stamp = stampOf(request);
    const answers = (await s.read(`keepalive-${length}`, reply))
      .filter((p) => p.link === 'a' && isKeepalive(p) && (quiet || (stamp !== undefined && stampOf(p.data) === stamp)));
    answered.set(length, answers);
  }
  s.send('a', group);
  await s.read('reg2', reply);
  s.send('a', vectors['reg1']);
  await s.read('reg1', reply);
  const longer = longerAnswer(s.trace, { quiet });
  if (longer) {
    const { answer, longestRequest } = longer;
    throw new Failure(`A ${answer.data.length}-byte answer to a ${longestRequest}-byte request on link ${answer.link}`,
      'SEC-07', 'no answer longer than its request');
  }
  for (const length of quiet ? [2, 10] : [10]) {
    require(answered.get(length)?.length, `an answer to the ${length}-byte KEEPALIVE`,
      packetShape(answered.get(length) ?? []), { setup: true });
  }
  if (!quiet) s.note('The receiver sends KEEPALIVE on its own; only answers that keep the time stamp were judged');
  s.note(`answer lengths: ${keepaliveLengths.map((length) => `${length}→${answered.get(length)?.map((p) => p.data.length).join('/') || '-'}`).join(' ')}`);
}

export const cases: readonly Case[] = [
  { name: 'rx-answer-length', role: 'receiver', rules: ['SEC-07'], play: rxAnswerLength },
];
