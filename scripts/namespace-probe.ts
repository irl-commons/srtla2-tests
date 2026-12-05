import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { Loopback } from '../src/loopback.ts';
import { verifyNetworkIsolation } from '../src/netns.ts';

verifyNetworkIsolation();
const sink = createSocket('udp4');
const sender = createSocket('udp4');
const signal = AbortSignal.timeout(2_000);
try {
  sink.bind(0, '127.0.0.1');
  await once(sink, 'listening', { signal });
  sender.bind(0, '127.0.0.2');
  await once(sender, 'listening', { signal });
  const reply = once(sink, 'message', { signal });
  sender.send('loopback', sink.address().port, '127.0.0.1');
  const [data, peer] = await reply;
  assert.equal(data.toString(), 'loopback');
  assert.equal(peer.address, '127.0.0.2');
} finally {
  sink.close();
  sender.close();
}

const wire = await Loopback.open('receiver', 2);
const receiver = createSocket('udp4');
try {
  receiver.bind(wire.listenPort, '127.0.0.1');
  await once(receiver, 'listening', { signal });
  const inbound = once(receiver, 'message', { signal });
  const expected = Buffer.from('eighth path');
  wire.send('ip-path-8', expected, null);
  const traffic = wire.read('path-probe', 0.1);
  const [data, peer] = await inbound;
  assert.deepEqual(data, expected);
  assert.equal(peer.address, '127.0.0.11');
  receiver.send(expected, peer.port, peer.address);
  assert.ok((await traffic).some((packet) => packet.link === 'ip-path-8' && packet.data.equals(expected)));
  const spread = once(receiver, 'message', { signal });
  wire.send('host-16', expected, null);
  const [, last] = await spread;
  assert.equal(last.address, '127.0.0.36');
} finally {
  receiver.close();
  await wire.close();
}

const routes = await Loopback.open('sender', 2);
const probes = ['127.0.0.1', '127.0.0.2', '127.0.0.2'].map(() => createSocket('udp4'));
const senders = probes.entries();
const labels: string[] = [];
try {
  for (const [i, probe] of senders) {
    probe.bind(0, i === 0 ? '127.0.0.1' : '127.0.0.2');
    await once(probe, 'listening', { signal });
    probe.send('route', routes.listenPort, '127.0.0.1');
    const packets = await routes.read('route', 0.1);
    assert.equal(packets.length, 1);
    labels.push(packets[0].link);
  }
  assert.notEqual(labels[0], labels[1]);
  assert.equal(labels[1], labels[2]);
  console.log('Isolated IPv4 UDP loopback, eighth path and distinct sender routes passed');
} finally {
  for (const probe of probes) probe.close();
  await routes.close();
}
