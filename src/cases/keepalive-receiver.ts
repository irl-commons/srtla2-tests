import type { Case, Script, Trace } from '../oracle.ts';
import { NotTestable, require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { KEEPALIVE, REG2, REG3, keepaliveResponse, select, shortResponse, srtPacket } from '../wire.ts';
import {
  all,
  describe,
  equal,
  iterable,
  truth,
} from '../operations.ts';
import { expectShort, packetShape, registered, registerForTest } from './fixtures.ts';
import { lengthForms, stampedForms, withLengths } from './keepalive-lengths.ts';
import { stampOf } from './answer-length.ts';
import { requestStamp, stampAge } from './answer-length-receiver.ts';

const REPLY = 0.3;
const ATTRIBUTION_WINDOW = 3;
// The draft lets a test take an answer as missing once one second and the path time have passed
// (TMO-07). The suite allows two seconds, and only while the receiver answers another packet on the
// same link in that time.
export const SILENCE = 2;
// SRT data on the link every half second in both KA-02 windows. Some receivers send KEEPALIVE of their
// own on a link that has been silent for about a second; traffic on it keeps them from doing so, so that
// an answer without a time stamp can be attributed.
const BUSY_EVERY = 0.5;
const BUSY_FIRST = 3000;

function busy(): () => Buffer {
  let sequence = BUSY_FIRST;
  return () => srtPacket(sequence++);
}
const KEEPALIVE_FORMS = [
  'keepalive-bare',
  'keepalive-timestamp',
  'keepalive-bare-padded',
  'keepalive-timestamp-padded',
  'keepalive-extended',
];

interface EchoRequest {
  form: string;
  payload: Buffer;
  stamp?: string;
  replies: Packet[];
}

// KA-03: the answer starts with all bytes of the KEEPALIVE. Bytes after them are a matter of SEC-07. A quiet
// window comes before the requests and another after them, and each form without a time stamp goes out twice.
// - A KEEPALIVE that keeps the time stamp of a request answers it, wherever it arrives.
// - If the receiver sent KEEPALIVE in neither quiet window, a KEEPALIVE without the stamp of any request, in
//   the window of a request, also answers that request: for a stamped form only if no answer kept its stamp.
//   A wrong answer of this kind fails only if it is confirmed: both times for a form without a time stamp,
//   or a second stamped form with only such answers, all wrong. Otherwise it is taken as no answer.
// - If the receiver sent KEEPALIVE on its own, a form without a time stamp is not judged.
async function rxKeepaliveEcho(forms: readonly string[], s: Script, vectors: Vectors) {
  await registered(s, vectors);
  const before = await s.read('keepalive-idle', ATTRIBUTION_WINDOW);
  const base = s.wallMillis(-stampAge);
  const ask = async (step: string, form: string, payload: Buffer): Promise<EchoRequest> => {
    s.send('a', payload);
    const stamp = stampedForms.has(form) ? stampOf(payload) : undefined;
    return { form, payload, stamp, replies: select(await s.read(step, REPLY), KEEPALIVE, 'a') };
  };
  const sent: EchoRequest[] = [];
  for (const [i, form] of forms.entries()) {
    const payload = Buffer.from(vectors[form]);
    if (stampedForms.has(form)) payload.writeBigUInt64BE(BigInt(requestStamp(base, i)), 2);
    sent.push(await ask(form, form, payload));
  }
  const again: EchoRequest[] = [];
  for (const { form, payload } of sent.filter(({ stamp }) => stamp === undefined)) {
    again.push(await ask(`${form}-again`, form, payload));
  }
  const after = select(await s.read('keepalive-idle-after', ATTRIBUTION_WINDOW), KEEPALIVE, 'a');
  const quiet = !select(before, KEEPALIVE, 'a').length && !after.length;
  const stamps = new Set(sent.flatMap(({ stamp }) => (stamp ? [stamp] : [])));
  const seen = [...sent, ...again].flatMap(({ replies }) => replies).concat(after);
  const untagged = (replies: Packet[]) => (quiet ? replies.filter((p) => {
    const kept = stampOf(p.data);
    return kept === undefined || !stamps.has(kept);
  }) : []);
  const copies = (answers: Packet[], payload: Buffer) => answers.every((p) => p.data.subarray(0, payload.length).equals(payload));
  // Stamped forms whose only answers lack every stamp and are wrong: each confirms the others.
  const unconfirmed = (request: EchoRequest) => {
    const answers = untagged(request.replies);
    return answers.length > 0 && !copies(answers, request.payload);
  };
  const wrongUntagged = sent.filter((request) => request.stamp !== undefined &&
    !seen.some((p) => stampOf(p.data) === request.stamp) && unconfirmed(request));
  let judged = 0;
  for (const request of sent) {
    const { form, payload, stamp } = request;
    if (!quiet && stamp === undefined) continue;
    let answers: Packet[];
    let right: boolean;
    let confirmed = true;
    if (stamp !== undefined) {
      const kept = seen.filter((p) => stampOf(p.data) === stamp);
      answers = kept.length ? kept : untagged(request.replies);
      right = copies(answers, payload);
      if (!kept.length) confirmed = wrongUntagged.length > 1;
    } else {
      const twice = [request, again.find((other) => other.form === form)!].map(({ replies }) => untagged(replies));
      answers = twice.flat();
      right = twice.some((instance) => instance.length && copies(instance, payload));
      confirmed = twice.every((instance) => instance.length && !copies(instance, payload));
    }
    answers.forEach((p) => p.rules.add('KA-03'));
    require(answers.length && (right || confirmed), 'an answer to compare with the KEEPALIVE', packetShape(answers), { setup: true });
    require(right, `all bytes of ${form} at the start of the answer`, packetShape(answers));
    judged++;
  }
  if (!quiet) s.note(`The receiver sends KEEPALIVE on its own; ${judged} stamped forms judged`);
}

async function rxKeepaliveSuffix(s: Script, vectors: Vectors) {
  await registered(s, vectors);
  const payload = vectors['keepalive-extended'];
  s.send('a', payload);
  const replies = select(await s.read('suffix', REPLY), KEEPALIVE, 'a');
  s.note(
    `reply suffixes after byte ten: ${describe(iterable(replies).map((p) => p.data.slice(10).toString('hex')))}`,
  );
}

async function rxKaIdle(s: Script, vectors: Vectors) {
  const [, group] = await registerForTest(s, vectors, REG2, { sameAddress: true });
  // The same REG2 as the trial's same-link control, so that traffic it causes is not credited to the probe.
  s.send('a', group);
  await s.readPulsed('keepalive-idle', ATTRIBUTION_WINDOW, 'a', busy(), BUSY_EVERY);
}

// A KEEPALIVE of any length, with any payload, can answer a KEEPALIVE (KA-02).
function validWitness(data: Buffer, _vectors: Vectors): boolean {
  return keepaliveResponse(data);
}

function sawKeepalive(trace: Trace, vectors: Vectors): boolean {
  return trace.some((event) => event.action === 'read' &&
    event.packets.some((p) => p.link === 'a' && validWitness(Buffer.from(p.bytes, 'hex'), vectors)));
}

async function rxKaAttribution(form: string, stamped: boolean, s: Script, vectors: Vectors) {
  const [, group] = await registerForTest(s, vectors, REG2, { sameAddress: true });
  const control = s.control?.trace;
  require(control && control.some((event) => event.action === 'read' && event.step === 'keepalive-idle'),
    'a matched no-stimulus window', [], { setup: true });
  const quiet = !sawKeepalive(control, vectors) && !sawKeepalive(s.receipt(), vectors);
  const probe = Buffer.from(vectors[form]);
  if (stamped) probe.writeBigUInt64BE(BigInt(s.wallMillis(-30000)), 2);
  s.send('a', probe);
  // Same-link control: the REG2 of the registered group, answered with REG3. Its time starts
  // once the probe is out, so that nothing that arrived before the REG2 counts as its answer.
  await s.flush();
  const sent = s.transport.elapsed();
  s.send('a', group);
  const window = await s.readPulsed('probe', ATTRIBUTION_WINDOW, 'a', busy(), BUSY_EVERY);
  const replies = select(window, KEEPALIVE, 'a').filter((p) => validWitness(p.data, vectors));
  const tagged = stamped && replies.find((p) => p.data.subarray(0, 10).equals(probe.subarray(0, 10)));
  const witness = tagged || (quiet ? replies[0] : undefined);
  if (witness) {
    witness.rules.add('KA-02');
    return;
  }

  // Only a REG3 that arrived after the REG2 went out answers it.
  const answered = select(window, null, 'a')
    .some((p) => shortResponse(p.data, REG3) && p.receivedAt >= sent && p.receivedAt - sent <= SILENCE);
  require(answered, `REG3 for the same-link control within ${SILENCE} s`, packetShape(window), { setup: true });
  if (replies.length) throw new NotTestable('A same-link KEEPALIVE is indistinguishable from the no-stimulus traffic');
  const others = select(window, KEEPALIVE, 'a');
  require(!others.length, 'no KEEPALIVE on the same link that could be a malformed answer', packetShape(others),
    { setup: true });
  select(window, null, 'a').filter((p) => shortResponse(p.data, REG3)).forEach((p) => p.rules.add('KA-02'));
  require(false, `a KEEPALIVE answer on the same link within ${SILENCE} s`,
    'no KEEPALIVE answer while the same-link control was answered', { rule: 'KA-02' });
}

export const cases: readonly Case[] = [
  {
    name: 'rx-keepalive-echo',
    role: 'receiver',
    rules: ['KA-03'],
    needs: ['KA-02'],
    neededPackets: ['an answer to compare with the KEEPALIVE'],
    play: (s, vectors) => rxKeepaliveEcho(KEEPALIVE_FORMS.slice(1), s, vectors),
  },
  {
    name: 'rx-keepalive-payload',
    role: 'receiver',
    rules: ['KA-03'],
    needs: ['KA-02'],
    neededPackets: ['an answer to compare with the KEEPALIVE'],
    play: (s, vectors) => rxKeepaliveEcho(lengthForms.filter((form) => form !== 'keepalive-len3'), s, withLengths(vectors)),
  },
  {
    name: 'rx-keepalive-suffix',
    role: 'receiver',
    rules: ['KA-03'],
    observe: true,
    play: rxKeepaliveSuffix,
  },
  ...[...KEEPALIVE_FORMS, ...lengthForms].map((form): Case => ({
    name: `rx-ka-${form}`,
    role: 'receiver',
    rules: ['KA-02'],
    control: rxKaIdle,
    play: (s, vectors) => rxKaAttribution(form, stampedForms.has(form), s, withLengths(vectors)),
  })),
];
