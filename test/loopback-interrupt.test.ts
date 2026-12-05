import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST, Loopback } from '../src/loopback.ts';

test('a sender trial interruption refuses datagrams, then listens again on the same port', async () => {
  const wire = await Loopback.open('sender', 2);
  const client = createSocket('udp4');
  try {
    client.bind(0, '127.0.0.2');
    await once(client, 'listening');
    client.connect(wire.listenPort, HOST);
    await once(client, 'connect');
    const port = wire.listenPort;

    client.send(Buffer.from('before'));
    assert.deepEqual((await wire.read('before', 0.1)).map((p) => p.data.toString()), ['before']);

    const refused = once(client, 'error', { signal: AbortSignal.timeout(2000) });
    const interrupted = wire.interrupt(0.4);
    await delay(100);
    client.send(Buffer.from('during'));
    const [error] = await refused;
    assert.equal((error as NodeJS.ErrnoException).code, 'ECONNREFUSED');
    await interrupted;

    client.send(Buffer.from('after'));
    const after = await wire.read('after', 0.1);
    assert.deepEqual(after.map((p) => [p.link, p.data.toString()]), [['a', 'after']]);
    assert.equal(wire.listenPort, port);
  } finally {
    client.close();
    await wire.close();
  }
});
