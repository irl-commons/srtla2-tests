import { Failure, require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { KEEPALIVE, header, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { longerAnswer } from './answer-length.ts';
import { packetShape, registered } from './fixtures.ts';

const reply = 0.5;

// A KEEPALIVE of the given length: the type, then a time stamp that tells the requests apart where the
// length leaves room for one, then a fixed pattern.
export function keepaliveOfLength(length: number, stamp: number): Buffer {
  const data = Buffer.alloc(length, 0xa5);
  header(KEEPALIVE).copy(data);
  if (length >= 10) data.writeBigUInt64BE(BigInt(stamp), 2);
  return data;
}

// Shortest first: an answer that arrives before the next request can only pair with the requests sent so
// far, so judging it against the longest of them is exact, and a late answer can only make it more lenient.
export const keepaliveLengths = [2, 3, 10, 11, 32, 38, 100, 1400] as const;

// SEC-07: on a registered link, each KEEPALIVE from the shortest to the longest, then a REG2 for the group
// and a REG1 from the registered address. Fails on an answer longer than its request. A pass needs answers
// to the 2- and 10-byte KEEPALIVE, the lengths that some receivers pad.
export async function rxAnswerLength(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  const answered = new Map<number, Packet[]>();
  for (const [i, length] of keepaliveLengths.entries()) {
    s.send('a', keepaliveOfLength(length, i + 1));
    const answers = (await s.read(`keepalive-${length}`, reply))
      .filter((p) => p.link === 'a' && p.data.length >= 2 && wireType(p.data) === KEEPALIVE);
    answered.set(length, answers);
  }
  s.send('a', group);
  await s.read('reg2', reply);
  s.send('a', vectors['reg1']);
  await s.read('reg1', reply);
  const longer = longerAnswer(s.trace);
  if (longer) {
    const { answer, longestRequest } = longer;
    throw new Failure(`A ${answer.data.length}-byte answer to a ${longestRequest}-byte request on link ${answer.link}`,
      'SEC-07', 'no answer longer than its request');
  }
  for (const length of [2, 10]) {
    require(answered.get(length)?.length, `an answer to the ${length}-byte KEEPALIVE`,
      packetShape(answered.get(length) ?? []), { setup: true });
  }
  s.note(`answer lengths: ${keepaliveLengths.map((length) => `${length}→${answered.get(length)?.map((p) => p.data.length).join('/') || '-'}`).join(' ')}`);
}

export const cases: readonly Case[] = [
  { name: 'rx-answer-length', role: 'receiver', rules: ['SEC-07'], play: rxAnswerLength },
];
