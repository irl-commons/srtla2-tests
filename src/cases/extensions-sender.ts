import type { Case, Script } from '../oracle.ts';
import { checkPeerExtensions } from './extensions-receiver.ts';
import { require } from '../oracle.ts';
import type { Vectors } from '../wire.ts';
import { KEEPALIVE, keepaliveResponse, select } from '../wire.ts';
import { add, equal, length, readInteger, truth, writeInteger } from '../operations.ts';
import { confirm, echo, packetShape, readySender, registration, witnessWindow } from './fixtures.ts';

async function txPeerExtension(s: Script, vectors: Vectors) {
  let link: string;
  try {
    const [, joins] = await registration(s, vectors);
    link = joins[0].link;
    confirm(s, joins, vectors['reg3']);
    echo(s, await s.read('peer-output', witnessWindow));
  } finally {
    checkPeerExtensions(s);
  }
  const control = await s.read('extension-control', witnessWindow);
  checkPeerExtensions(s);
  require(control.some(
    (packet) => packet.link === link && keepaliveResponse(packet.data),
  ), 'working KEEPALIVE control after the extension window', packetShape(control), { setup: true });
}

async function txRttObservation({ future }: { future: boolean }, s: Script, vectors: Vectors) {
  const target = await readySender(s, vectors);
  const sent = add(
    vectors['keepalive-timestamp'].slice(0, 2),
    writeInteger(truth(future) ? s.wallMillis(86400000) : 0, 8, 'big'),
  );
  s.send(target.link, sent, { peer: target.peer });
  const traffic = await s.read('telemetry', 1.8);
  const readings = select(traffic, KEEPALIVE, target.link)
    .filter((p) => equal(length(p.data), 38) && equal(p.data.slice(10, 14), Buffer.from('c01f0001', 'hex')))
    .map((p) => readInteger(p.data.slice(26, 30), 'big'));
  s.note(`Optional reported RTT values: ${readings}`);
}

export const cases: readonly Case[] = [
  {
    name: 'tx-peer-extension',
    role: 'sender',
    rules: ['EXT-04'],
    links: 1,
    play: txPeerExtension,
  },
  {
    name: 'tx-rtt-zero',
    role: 'sender',
    rules: ['EXT-03'],
    observe: true,
    play: (s, vectors) => txRttObservation({ future: false }, s, vectors),
  },
  {
    name: 'tx-rtt-future',
    role: 'sender',
    rules: ['EXT-03'],
    observe: true,
    play: (s, vectors) => txRttObservation({ future: true }, s, vectors),
  },
];
