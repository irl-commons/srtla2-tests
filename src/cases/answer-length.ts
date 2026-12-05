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

// SEC-07: an answer to a REG1, REG2 or KEEPALIVE that is longer than the packet it answers. An answer is
// paired with every request of its kind on its link that went out before it, within the window, and
// judged against the longest of them, so a doubtful pairing never makes an answer look too long.
// Packets that pair with no request (ACKs, SRT datagrams, a KEEPALIVE the receiver sends on its own)
// are not answers here.
export function longerAnswer(trace: Script['trace'], window = answerWindow): LongerAnswer | undefined {
  const requests = trace.flatMap((event) => {
    if (event.action !== 'send' || event.link === 'endpoint') return [];
    const data = Buffer.from(event.bytes, 'hex');
    const kind = kindOf(data);
    return kind === KEEPALIVE || registration.has(kind) ? [{ link: event.link, at: event.at_seconds, kind, length: data.length }] : [];
  });
  for (const event of trace) {
    if (event.action !== 'read') continue;
    for (const answer of event.packets) {
      const kind = kindOf(answer.data);
      const pairs = kind === KEEPALIVE ? (k: number) => k === KEEPALIVE : registrationAnswers.has(kind) ? (k: number) => registration.has(k) : null;
      if (!pairs) continue;
      const eligible = requests.filter((request) => request.link === answer.link && pairs(request.kind)
        && request.at <= answer.receivedAt && answer.receivedAt - request.at <= window);
      if (!eligible.length) continue;
      const longestRequest = Math.max(...eligible.map((request) => request.length));
      if (answer.data.length > longestRequest) return { answer, longestRequest };
    }
  }
  return undefined;
}
