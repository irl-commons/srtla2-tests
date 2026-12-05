import { Failure, require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { KEEPALIVE, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { answerWindow, longerAnswer, stampOf } from './answer-length.ts';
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

// The forms without a time stamp. They go out twice, so that a KEEPALIVE the receiver sends on its own in one
// window is not taken for a padded answer.
const unstamped = [2, 3] as const;

interface Request {
  length: number;
  stamp?: string;
  window: Packet[];
}

// SEC-07: on a registered link, a quiet window, then each KEEPALIVE from the shortest to the longest, then a
// REG2 for the group and a REG1 from the registered address, a pause as long as the answer window, the 2- and
// 3-byte KEEPALIVE once more, and a second quiet window. Fails on an answer longer than its request.
// - A KEEPALIVE that keeps the time stamp of a request answers that request, wherever it arrives.
// - Answers to REG1 and REG2 are judged as in longerAnswer.
// - If the receiver sent KEEPALIVE in neither quiet window, a KEEPALIVE without the stamp of any request,
//   in the window of a 2- or 3-byte KEEPALIVE, answers that request. It fails only if both times that
//   request was sent, such an answer came that is longer than it. If the receiver sent KEEPALIVE on its
//   own, the 2- and 3-byte KEEPALIVE are not judged.
// A pass needs an answer to the 10-byte KEEPALIVE and, from a quiet receiver, to the 2-byte one: the lengths
// that some receivers pad.
export async function rxAnswerLength(s: Script, vectors: Vectors) {
  const group = await registered(s, vectors);
  const before = await s.read('idle', idle);
  const base = s.wallMillis(-stampAge);
  const seen: Packet[] = [];
  const read = async (step: string, seconds: number) => {
    const packets = (await s.read(step, seconds)).filter((p) => p.link === 'a' && isKeepalive(p));
    seen.push(...packets);
    return packets;
  };
  const ask = async (step: string, request: Buffer): Promise<Request> => {
    s.send('a', request);
    return { length: request.length, stamp: stampOf(request), window: await read(step, reply) };
  };
  const first: Request[] = [];
  for (const [i, length] of keepaliveLengths.entries()) {
    first.push(await ask(`keepalive-${length}`, keepaliveOfLength(length, requestStamp(base, i))));
  }
  s.send('a', group);
  await read('reg2', reply);
  s.send('a', vectors['reg1']);
  await read('reg1', reply);
  await read('gap', answerWindow);
  const again: Request[] = [];
  for (const length of unstamped) again.push(await ask(`keepalive-${length}-again`, keepaliveOfLength(length, 0)));
  const after = await s.read('idle-after', idle);
  const quiet = ![...before, ...after].some((p) => p.link === 'a' && isKeepalive(p));
  const stamps = new Set(first.flatMap(({ stamp }) => (stamp ? [stamp] : [])));
  const tagged = (stamp?: string) => (stamp === undefined ? [] : seen.filter((p) => stampOf(p.data) === stamp));
  const untagged = (window: Packet[]) => (quiet ? window.filter((p) => {
    const kept = stampOf(p.data);
    return kept === undefined || !stamps.has(kept);
  }) : []);
  const answersTo = (request: Request) => {
    const kept = tagged(request.stamp);
    return kept.length ? kept : untagged(request.window);
  };

  for (const length of quiet ? unstamped : []) {
    const longer = [first.find((r) => r.length === length)!, again.find((r) => r.length === length)!]
      .map((request) => untagged(request.window).filter((p) => p.data.length > length));
    if (longer.every((packets) => packets.length)) {
      throw new Failure(`A ${longer[0][0].data.length}-byte answer to a ${length}-byte request on link a, both times it was sent`,
        'SEC-07', 'no answer longer than its request');
    }
  }
  const longer = longerAnswer(s.trace, { quiet: false });
  if (longer) {
    const { answer, longestRequest } = longer;
    throw new Failure(`A ${answer.data.length}-byte answer to a ${longestRequest}-byte request on link ${answer.link}`,
      'SEC-07', 'no answer longer than its request');
  }
  const ten = answersTo(first.find((r) => r.length === 10)!);
  require(ten.length, 'an answer to the 10-byte KEEPALIVE', packetShape(ten), { setup: true });
  if (quiet) {
    const two = [...first, ...again].filter((r) => r.length === 2).flatMap((r) => untagged(r.window));
    require(two.length, 'an answer to the 2-byte KEEPALIVE', packetShape(two), { setup: true });
  }
  if (!quiet) s.note('The receiver sends KEEPALIVE on its own; only answers that keep the time stamp were judged');
  s.note(`answer lengths: ${first.map((r) => `${r.length}→${answersTo(r).map((p) => p.data.length).join('/') || '-'}`).join(' ')}`);
}

export const cases: readonly Case[] = [
  { name: 'rx-answer-length', role: 'receiver', rules: ['SEC-07'], play: rxAnswerLength },
];
