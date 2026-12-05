import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { test } from 'node:test';
import { HOST, Loopback } from '../src/loopback.ts';
import { readFileSync } from 'node:fs';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { SelfCheck } from '../src/oracle.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';

const examples: Record<string, SelfCheck> = JSON.parse(readFileSync(new URL('answers.json', import.meta.url), 'utf8'));

test('the limit observations send from one source address per link', async () => {
  const wire = await Loopback.open('receiver', 1);
  const receiver = createSocket('udp4');
  try {
    receiver.bind(wire.listenPort, HOST);
    await once(receiver, 'listening');
    const sources = new Set<string>();
    receiver.on('message', (_data, peer) => sources.add(peer.address));
    for (const n of [0, 1, 16]) wire.send(`host-${n}`, Buffer.from('spread'), null);
    await wire.read('spread', 0.1);
    assert.deepEqual([...sources].sort(), ['127.0.0.20', '127.0.0.21', '127.0.0.36']);
  } finally {
    receiver.close();
    await wire.close();
  }
});

test('each REG1 or REG2 of the limit observations leaves from its own link', async () => {
  for (const name of ['rx-unused-group-limit', 'rx-group-link-limit']) {
    const item = suite.find((entry) => entry.name === name)!;
    const outcome = await assess(item, new FixtureReplay(examples[name].answers), vectors);
    const links = outcome.trace!.flatMap((event) =>
      event.action === 'send' && /^920[01]/.test(event.bytes) && event.link.startsWith('host-') ? [event.link] : []);
    assert.ok(links.length >= 16, name);
    assert.equal(new Set(links).size, links.length, name);
  }
});

test('the burst links share one source address on their own ports', async () => {
  const wire = await Loopback.open('receiver', 1);
  const receiver = createSocket('udp4');
  try {
    receiver.bind(wire.listenPort, HOST);
    await once(receiver, 'listening');
    const sources: string[] = [];
    receiver.on('message', (_data, peer) => sources.push(`${peer.address}:${peer.port}`));
    for (const n of [0, 1, 63]) wire.send(`burst-${n}`, Buffer.from('burst'), null);
    await wire.read('burst', 0.1);
    assert.equal(sources.length, 3);
    assert.equal(new Set(sources).size, 3);
    assert.ok(sources.every((source) => source.startsWith('127.0.0.40:')), sources.join());
  } finally {
    receiver.close();
    await wire.close();
  }
});
