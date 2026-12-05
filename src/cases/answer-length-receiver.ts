import { Failure, require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { KEEPALIVE, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { longerAnswer, stampOf } from './answer-length.ts';

import { packetShape, registered } from './fixtures.ts';
import { keepaliveOfLength } from './keepalive-lengths.ts';

const isKeepalive = (p: Packet) => p.data.length >= 2 && wireType(p.data) === KEEPALIVE;

export { keepaliveOfLength };

const reply = 0.5;

// Shortest first: an answer that arrives before the next request can only pair with the requests sent so
// far, so judging it against the longest of them is exact, and a late answer can only make it more lenient.
export const keepaliveLengths = [2, 3, 10, 11, 32, 38, 100, 1400] as const;

// How long the suite listens, before its first request and after its last, for KEEPALIVEs that the receiver
// sends on its own: as long as the requests take, so that a receiver that sends one at least every 5 seconds
// shows it in one of the two windows.
const idle = 5;

// Each KEEPALIVE of 10 bytes or more carries a time stamp of its own: 30 seconds in the past, so that no
// KEEPALIVE the receiver stamps with its clock has it, plus the request's place in the list.
export const stampAge = 30_000;
export const requestStamp = (base: number, index: number) => base + index + 1;

// SEC-07: on a registered link, a quiet window, then each KEEPALIVE from the shortest to the longest, then a
// REG2 for the group, a REG1 from the registered address, and a second quiet window. Fails on an answer
// longer than its request. An answer that keeps the time stamp of a request answers that request. If the
// receiver sent KEEPALIVE in neither quiet window, a KEEPALIVE without the stamp of any request also counts
// as an answer to the request whose window it came in. Otherwise only stamped answers count, and the 2- and
// 3-byte KEEPALIVE are not judged. A pass needs an answer to the 10-byte KEEPALIVE and, from a quiet
// receiver, to the 2-byte one: the lengths that some receivers pad.
export async function rxAnswerLength(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  const before = await s.read('idle', idle);
  const base = s.wallMillis(-stampAge);
  const sent: { length: number; stamp?: string; window: Packet[] }[] = [];
  for (const [i, length] of keepaliveLengths.entries()) {
    const request = keepaliveOfLength(length, requestStamp(base, i));
    s.send('a', request);
    const window = (await s.read(`keepalive-${length}`, reply)).filter((p) => p.link === 'a' && isKeepalive(p));
    sent.push({ length, stamp: stampOf(request), window });
  }
  s.send('a', group);
  await s.read('reg2', reply);
  s.send('a', vectors['reg1']);
  await s.read('reg1', reply);
  const after = await s.read('idle-after', idle);
  const quiet = ![...before, ...after].some((p) => p.link === 'a' && isKeepalive(p));
  const stamps = new Set(sent.flatMap(({ stamp }) => (stamp ? [stamp] : [])));
  const answered = new Map(sent.map(({ length, stamp, window }) => [length, window.filter((p) => {
    const kept = stampOf(p.data);
    return (stamp !== undefined && kept === stamp) || (quiet && (kept === undefined || !stamps.has(kept)));
  })]));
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
