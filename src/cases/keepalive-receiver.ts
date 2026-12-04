import type { Case, Script, Trace } from '../oracle.ts';
import { NotTestable, require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { KEEPALIVE, REG2, REG3, keepaliveResponse, select } from '../wire.ts';
import {
  all,
  describe,
  equal,
  iterable,
  truth,
} from '../operations.ts';
import { expectShort, packetShape, registered, registerForTest } from './fixtures.ts';

const REPLY = 0.3;
const ATTRIBUTION_WINDOW = 3;
const KEEPALIVE_FORMS = [
  'keepalive-bare',
  'keepalive-timestamp',
  'keepalive-bare-padded',
  'keepalive-timestamp-padded',
  'keepalive-extended',
];

async function rxKeepaliveEcho(s: Script, vectors: Vectors) {
  let payload: Buffer;
  let replies: Packet[];
  await registered(s, vectors);
  for (const form of iterable(KEEPALIVE_FORMS.slice(1))) {
    payload = vectors[form];
    s.send('a', payload);
    replies = select(await s.read(form, REPLY), KEEPALIVE, 'a', { rules: ['KA-03'] });
    require(truth(replies), 'an answer to evaluate its first ten bytes', [], { setup: true });
    require(all(
      iterable(replies).map((p) => equal(p.data.slice(0, 10), payload.slice(0, 10))),
    ), `the first ten bytes of ${form}`, packetShape(replies));
  }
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
  await registerForTest(s, vectors, REG2, { sameAddress: true });
  await s.read('keepalive-idle', ATTRIBUTION_WINDOW);
}

function validWitness(data: Buffer, vectors: Vectors): boolean {
  return keepaliveResponse(data) && (data.length !== 38 ||
    data.subarray(10, 14).equals(vectors['keepalive-extended'].subarray(10, 14)));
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
  const replies = select(await s.read('probe', ATTRIBUTION_WINDOW), KEEPALIVE, 'a')
    .filter((p) => validWitness(p.data, vectors));
  const tagged = stamped && replies.find((p) => p.data.subarray(0, 10).equals(probe.subarray(0, 10)));
  const witness = tagged || (quiet ? replies[0] : undefined);
  if (witness) {
    witness.rules.add('KA-02');
    return;
  }

  s.send('a', group);
  expectShort(await s.read('post-probe-join', 1.2), 'a', REG3, [], { setup: true });
  if (replies.length) throw new NotTestable('A same-link KEEPALIVE is indistinguishable from the no-stimulus traffic');
  require(false, 'an attributable same-link KEEPALIVE in the observation window', [], { setup: true });
}

export const cases: readonly Case[] = [
  { name: 'rx-keepalive-echo', role: 'receiver', rules: ['KA-03'], play: rxKeepaliveEcho },
  {
    name: 'rx-keepalive-suffix',
    role: 'receiver',
    rules: ['KA-03'],
    observe: true,
    play: rxKeepaliveSuffix,
  },
  ...KEEPALIVE_FORMS.map((form): Case => ({
    name: `rx-ka-${form}`,
    role: 'receiver',
    rules: ['KA-02'],
    control: rxKaIdle,
    play: (s, vectors) => rxKaAttribution(form, !['keepalive-bare', 'keepalive-bare-padded'].includes(form), s, vectors),
  })),
];
