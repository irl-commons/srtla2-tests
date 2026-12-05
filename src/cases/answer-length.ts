import type { Script } from '../oracle.ts';
import { KEEPALIVE, REG1, REG2, REG3, REG_ERR, REG_NAK, REG_NGP, wireType } from '../wire.ts';
import type { Packet } from '../wire.ts';

// The 2-second window of the silence reading (v5.3.1-10).
export const answerWindow = 2;

const registration = new Set([REG1, REG2]);
const registrationAnswers = new Set([REG2, REG3, REG_ERR, REG_NGP, REG_NAK]);
const kindOf = (data: Buffer) => (data.length >= 2 ? wireType(data) : -1);

export interface LongerAnswer {
  answer: Packet;
  longestRequest: number;
}

// Bytes 2 to 10 of a KEEPALIVE of 10 bytes or more: the time stamp the suite sets in its requests.
export const stampOf = (data: Buffer): string | undefined =>
  data.length >= 10 && kindOf(data) === KEEPALIVE ? data.subarray(2, 10).toString('hex') : undefined;

// SEC-07: an answer to a REG1, REG2 or KEEPALIVE that is longer than the packet it answers. A KEEPALIVE that
// carries the time stamp of a KEEPALIVE the suite sent on its link answers that one. Otherwise an answer is
// paired with every request of its kind on its link that went out before it, within the window, and judged
// against the longest of them, so a doubtful pairing never makes an answer look too long. When the receiver
// sends KEEPALIVE on its own (`quiet` false), a KEEPALIVE without such a stamp is not taken for an answer.
// Packets that pair with no request (ACKs, SRT datagrams) are not answers here.
export function longerAnswer(
  trace: Script['trace'],
  { window = answerWindow, quiet = true }: { window?: number; quiet?: boolean } = {},
): LongerAnswer | undefined {
  const requests = trace.flatMap((event) => {
    if (event.action !== 'send' || event.link === 'endpoint') return [];
    const data = Buffer.from(event.bytes, 'hex');
    const kind = kindOf(data);
    return kind === KEEPALIVE || registration.has(kind)
      ? [{ link: event.link, at: event.at_seconds, kind, length: data.length, stamp: stampOf(data) }]
      : [];
  });
  for (const event of trace) {
    if (event.action !== 'read') continue;
    for (const answer of event.packets) {
      const kind = kindOf(answer.data);
      const pairs = kind === KEEPALIVE ? (k: number) => k === KEEPALIVE : registrationAnswers.has(kind) ? (k: number) => registration.has(k) : null;
      if (!pairs) continue;
      const earlier = requests.filter((request) => request.link === answer.link && pairs(request.kind) && request.at <= answer.receivedAt);
      const stamp = kind === KEEPALIVE ? stampOf(answer.data) : undefined;
      const tagged = stamp === undefined ? [] : earlier.filter((request) => request.stamp === stamp);
      const eligible = tagged.length ? tagged
        : kind === KEEPALIVE && !quiet ? []
          : earlier.filter((request) => answer.receivedAt - request.at <= window);
      if (!eligible.length) continue;
      const longestRequest = Math.max(...eligible.map((request) => request.length));
      if (answer.data.length > longestRequest) return { answer, longestRequest };
    }
  }
  return undefined;
}
