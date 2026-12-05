import { checkSenderCadence } from './sender-cadence.ts';
import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors, Peer } from '../wire.ts';
import { KEEPALIVE, REG2, SRT_DATA, keepaliveResponse, select, wireType } from '../wire.ts';
import {
  add,
  any,
  entries,
  equal,
  has,
  iterable,
  length,
  max,
  range,
  round,
  subtract,
  truth,
  values,
  writeInteger,
  zip,
} from '../operations.ts';
import { confirm, echo, hasData, packetShape, registration, txConfirmedLinks } from './fixtures.ts';
import { lengthForms, stampedForms, withLengths } from './keepalive-lengths.ts';

const OBSERVE = true;
const POLL = 0.55;
const DATA = Buffer.from('0000006300000000000000e60000000174657374', 'hex');
const FORM = 'keepalive-bare';
const STEP = 0.6;
const FORM_2 = 'keepalive-timestamp';
const FORM_3 = 'keepalive-bare-padded';
const FORM_4 = 'keepalive-timestamp-padded';
const FORM_5 = 'keepalive-extended';
const RULE = 'KA-06';

async function idle({ observe }: { observe: boolean }, s: Script, vectors: Vectors) {
  let gaps: number[];
  let packets: Packet[];
  let points: number[];
  const [_, joins] = await registration(s, vectors, { both: true });
  confirm(s, joins, vectors['reg3']);
  const start = s.transport.elapsed();
  const seen: Record<string, number[]> = Object.fromEntries(iterable(joins).map((item) => [item.link, []]));
  for (const i of range(9)) {
    packets = await s.read(`idle-${i}`, POLL);
    for (const item of iterable(packets)) {
      if (
        item.receivedAt >= start && has(seen, item.link) &&
        (keepaliveResponse(item.data) || (equal(wireType(item.data), SRT_DATA) && length(item.data) >= 16))
      ) {
        seen[item.link].push(item.receivedAt - start);
        item.rules.add(truth(observe) ? 'KA-05' : 'KA-01');
      }
    }
    echo(s, packets);
  }
  const end = subtract(s.transport.elapsed(), start);
  for (const [link, arrivals] of entries(seen)) {
    points = [0, ...arrivals, end];
    gaps = zip(points, points.slice(1)).map(([x, y]) => round(subtract(y, x), 6));
    if (truth(observe)) {
      s.note(`link ${link} activity times ${arrivals} and gaps ${gaps}`);
    } else {
      require(max(gaps) < 4, `no four-second silence on link ${link}`, { gaps_seconds: gaps });
    }
  }
}

async function keepaliveForm({ data, form }: { data: Buffer; form: string }, s: Script, vectors: Vectors) {
  let count;
  let packets: Packet[];
  const [_, joins] = await registration(s, vectors);
  confirm(s, joins, vectors['reg3']);
  const path = joins[0];
  count = 0;
  const retries = [];
  for (const n of range(11)) {
    packets = await s.read(`hold-${n}`, POLL);
    for (const item of select(packets, KEEPALIVE, path.link, { rules: ['KA-04'] })) {
      if (keepaliveResponse(item.data)) {
        s.send(item.link, vectors[form], { peer: item.peer });
        count += 1;
      }
    }
    if (n >= 3) {
      retries.push(...select(packets, REG2, path.link, { rules: ['KA-04'] }));
    }
  }
  require(count >= 2, 'at least two replies exercised the requested form', count, { setup: true });
  s.send('endpoint', data);
  const after = await s.read('after-replies', STEP);
  const output = select(after, SRT_DATA, path.link, { rules: ['KA-04'] });
  retries.push(...select(after, REG2, path.link, { rules: ['KA-04'] }));
  s.note(
    `${form} replies sent: ${count}. REG2 retries: ${length(retries)}. Marker delivered after the replies: ${hasData(output, data, path.link)}`,
  );
}

function belongsToPath(p: Packet, peers: Record<string, Peer | null>) {
  if (!has(peers, p.link) || p.peer === null) {
    return false;
  }
  if (equal(p.peer, peers[p.link])) {
    return true;
  }
  const distinctHosts = new Set(
    values(peers)
      .filter((peer) => peer !== null)
      .map((peer) => peer[0]),
  );
  return equal(length(distinctHosts), length(peers)) && equal(p.peer[0], peers[p.link]![0]);
}

async function txKeepaliveLiveness(
  { form, rule }: { form: string; rule: string },
  s: Script,
  vectors: Vectors,
) {
  let heartbeat;
  let packets: Packet[];
  let payload: Buffer;
  let quietRetryAfterHeartbeat;
  let retry;
  const [group, peers] = await txConfirmedLinks(s, vectors);
  const results: Record<string, Packet[]> = { a: [], b: [] };
  quietRetryAfterHeartbeat = false;
  for (const i of range(13)) {
    payload = vectors[form];
    if (stampedForms.has(form)) {
      payload = add(add(payload.slice(0, 2), writeInteger(s.wallMillis(), 8, 'big')), payload.slice(10));
    }
    s.send('a', payload, { peer: peers['a'] });
    packets = await s.read(`keepalive-only-${i}`, 1.05);
    for (const p of iterable(packets)) {
      if (!truth(belongsToPath(p, peers))) {
        continue;
      }
      heartbeat = equal(p.peer, peers[p.link]) && keepaliveResponse(p.data);
      retry = equal(p.data, group);
      if (equal(p.link, 'b')) {
        if (truth(heartbeat)) {
          quietRetryAfterHeartbeat = false;
        } else if (truth(retry)) {
          quietRetryAfterHeartbeat = true;
        }
      }
      if (truth(heartbeat) || truth(retry)) {
        p.rules.add(rule);
        if (i >= 9) {
          results[p.link].push(p);
        }
      }
    }
  }
  const quiet = results['b'];
  const fed = results['a'];
  const quietHeartbeats = any(iterable(quiet).map((p) => equal(wireType(p.data), KEEPALIVE)));
  require(truth(quietRetryAfterHeartbeat) &&
    !truth(quietHeartbeats), 'a transition to REG2 on the silent control link', packetShape(quiet), {
    setup: true,
  });
  const heartbeats = any(iterable(fed).map((p) => equal(wireType(p.data), KEEPALIVE)));
  const retries = any(iterable(fed).map((p) => equal(p.data, group)));
  require(truth(heartbeats) ||
    truth(retries), 'a classifiable outcome on the KEEPALIVE-fed link', packetShape(fed), { setup: true });
  require(truth(heartbeats), 'the KEEPALIVE-fed link stays in registered operation', packetShape(fed));
}

export const cases: readonly Case[] = [
  {
    name: 'tx-idle-cadence',
    role: 'sender',
    rules: ['KA-05'],
    observe: true,
    play: (s, vectors) => idle({ observe: OBSERVE }, s, vectors),
  },
  {
    name: 'tx-keepalive-bare',
    role: 'sender',
    rules: ['KA-04'],
    links: 1,
    observe: true,
    external: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form: FORM }, s, vectors),
  },
  {
    name: 'tx-keepalive-timestamp',
    role: 'sender',
    rules: ['KA-04'],
    links: 1,
    observe: true,
    external: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form: FORM_2 }, s, vectors),
  },
  {
    name: 'tx-keepalive-bare-padded',
    role: 'sender',
    rules: ['KA-04'],
    links: 1,
    observe: true,
    external: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form: FORM_3 }, s, vectors),
  },
  {
    name: 'tx-keepalive-timestamp-padded',
    role: 'sender',
    rules: ['KA-04'],
    links: 1,
    observe: true,
    external: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form: FORM_4 }, s, vectors),
  },
  {
    name: 'tx-keepalive-extended',
    role: 'sender',
    rules: ['KA-04'],
    links: 1,
    observe: true,
    external: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form: FORM_5 }, s, vectors),
  },
  ...lengthForms.map((form): Case => ({
    name: `tx-${form}`,
    role: 'sender',
    rules: ['KA-04'],
    observe: true,
    play: (s, vectors) => keepaliveForm({ data: DATA, form }, s, withLengths(vectors)),
  })),
  {
    name: 'tx-idle-keepalive',
    role: 'sender',
    rules: ['KA-01'],
    external: true,
    play: (s, vectors) => checkSenderCadence(s, vectors, false),
  },
  {
    name: 'tx-live-keepalive-bare',
    role: 'sender',
    rules: ['KA-06'],
    play: (s, vectors) => txKeepaliveLiveness({ form: FORM, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-live-keepalive-timestamp',
    role: 'sender',
    rules: ['KA-06'],
    play: (s, vectors) => txKeepaliveLiveness({ form: FORM_2, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-live-keepalive-bare-padded',
    role: 'sender',
    rules: ['KA-06'],
    play: (s, vectors) => txKeepaliveLiveness({ form: FORM_3, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-live-keepalive-timestamp-padded',
    role: 'sender',
    rules: ['KA-06'],
    play: (s, vectors) => txKeepaliveLiveness({ form: FORM_4, rule: RULE }, s, vectors),
  },
  {
    name: 'tx-live-keepalive-extended',
    role: 'sender',
    rules: ['KA-06'],
    play: (s, vectors) => txKeepaliveLiveness({ form: FORM_5, rule: RULE }, s, vectors),
  },
  ...lengthForms.filter((form) => form !== 'keepalive-len11').map((form): Case => ({
    name: `tx-live-${form}`,
    role: 'sender',
    rules: [RULE],
    play: (s, vectors) => txKeepaliveLiveness({ form, rule: RULE }, s, withLengths(vectors)),
  })),
];
