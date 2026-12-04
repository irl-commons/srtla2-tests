import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { KEEPALIVE, REG2, keepaliveResponse, select } from '../wire.ts';
import {
  add,
  all,
  any,
  describe,
  equal,
  has,
  iterable,
  length,
  truth,
  writeInteger,
} from '../operations.ts';
import { packetShape, registered, probeForm, registerForTest } from './fixtures.ts';

const REPLY = 0.3;
const KEEPALIVE_FORMS = [
  'keepalive-bare',
  'keepalive-timestamp',
  'keepalive-bare-padded',
  'keepalive-timestamp-padded',
  'keepalive-extended',
];
const FORM = 'keepalive-bare';
const RULE = 'KA-02';
const STAMPED = false;
const FORM_2 = 'keepalive-timestamp';
const STAMPED_2 = true;
const FORM_3 = 'keepalive-bare-padded';
const FORM_4 = 'keepalive-timestamp-padded';
const FORM_5 = 'keepalive-extended';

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

async function challenge(
  s: Script,
  vectors: Vectors,
  step: string,
  encoding: string,
  wait: number,
  offset: number,
): Promise<[Buffer, Packet[]]> {
  let millis;
  let pkt;
  pkt = probeForm(s, vectors, encoding);
  if (length(pkt) >= 10 && !equal(encoding, 'keepalive-bare-padded')) {
    millis = s.wallMillis(offset);
    pkt = add(add(pkt.slice(0, 2), writeInteger(millis, 8, 'big')), pkt.slice(10));
  }
  s.send('a', pkt);
  const traffic = select(await s.read(step, wait), KEEPALIVE, 'a').filter((p) => keepaliveResponse(p.data));
  return [pkt, traffic];
}

async function rxKaAttribution(
  { form, rule, stamped }: { form: string; rule: string; stamped: boolean },
  s: Script,
  vectors: Vectors,
) {
  await registerForTest(s, vectors, REG2, { sameAddress: true });
  const [before, first] = await challenge(s, vectors, 'control-before', 'keepalive-extended', 0.4, -50000);
  const [probe, replies] = await challenge(s, vectors, 'probe', form, 3.2, -30000);
  const [after, last] = await challenge(s, vectors, 'control-after', 'keepalive-extended', 0.4, -10000);
  require(any(iterable(first).map((p) => equal(p.data.slice(0, 10), before.slice(0, 10)))) &&
    any(
      iterable(last).map((p) => equal(p.data.slice(0, 10), after.slice(0, 10))),
    ), 'two attributable extended controls', [packetShape(first), packetShape(last)], { setup: true });
  const candidates = iterable(replies).filter(
    (p) => !has(new Set([before.slice(0, 10), after.slice(0, 10)]), p.data.slice(0, 10)),
  );
  require(truth(candidates), 'a same-link candidate reply inside the tested window', packetShape(replies));
  const matched =
    truth(stamped) && any(iterable(candidates).map((p) => equal(p.data.slice(0, 10), probe.slice(0, 10))));
  for (const p of iterable(candidates)) {
    if (truth(stamped) && equal(p.data.slice(0, 10), probe.slice(0, 10))) {
      p.rules.add(rule);
    }
  }
  require(truth(matched), 'an attributed reply distinct from unsolicited traffic', packetShape(
    candidates,
  ), { setup: true });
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
  {
    name: 'rx-ka-keepalive-bare',
    role: 'receiver',
    rules: ['KA-02'],
    play: (s, vectors) => rxKaAttribution({ form: FORM, rule: RULE, stamped: STAMPED }, s, vectors),
  },
  {
    name: 'rx-ka-keepalive-timestamp',
    role: 'receiver',
    rules: ['KA-02'],
    play: (s, vectors) => rxKaAttribution({ form: FORM_2, rule: RULE, stamped: STAMPED_2 }, s, vectors),
  },
  {
    name: 'rx-ka-keepalive-bare-padded',
    role: 'receiver',
    rules: ['KA-02'],
    play: (s, vectors) => rxKaAttribution({ form: FORM_3, rule: RULE, stamped: STAMPED }, s, vectors),
  },
  {
    name: 'rx-ka-keepalive-timestamp-padded',
    role: 'receiver',
    rules: ['KA-02'],
    play: (s, vectors) => rxKaAttribution({ form: FORM_4, rule: RULE, stamped: STAMPED_2 }, s, vectors),
  },
  {
    name: 'rx-ka-keepalive-extended',
    role: 'receiver',
    rules: ['KA-02'],
    play: (s, vectors) => rxKaAttribution({ form: FORM_5, rule: RULE, stamped: STAMPED_2 }, s, vectors),
  },
];
