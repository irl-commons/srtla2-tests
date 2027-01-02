import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { test } from 'node:test';
import { HOST, HOST_V6, isLoopbackAddress, Loopback } from '../src/loopback.ts';
import { caseApplies, suite } from '../src/suite.ts';
import { srtPacket } from '../src/wire.ts';

test('isLoopbackAddress allows IPv4/IPv6 loopback and rejects non-loopback hosts', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.0.0.40'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::2'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('198.51.100.10'), false);
  assert.equal(isLoopbackAddress('2001:db8::1'), false);
});

test('caseApplies keeps IPv4-only profiles unaffected and enables IPv6/mixed arms on opt-in', () => {
  const ipv4Case = suite.find((c) => c.name === 'receiver-ipv4-payload')!;
  const ipv6Case = suite.find((c) => c.name === 'receiver-ipv6-payload')!;
  const mixedCase = suite.find((c) => c.name === 'receiver-mixed-family-join')!;

  assert.equal(caseApplies(ipv4Case, {}), true);
  assert.equal(caseApplies(ipv6Case, {}), false);
  assert.equal(caseApplies(mixedCase, {}), false);

  assert.equal(caseApplies(ipv6Case, { address_families: ['ipv4', 'ipv6'] }), true);
  assert.equal(caseApplies(mixedCase, { address_families: ['ipv4', 'ipv6'] }), false);
  assert.equal(caseApplies(mixedCase, { address_families: ['ipv4', 'ipv6', 'mixed'] }), true);
  assert.equal(caseApplies(ipv6Case, { srt_endpoint: 'internal', address_families: ['ipv4', 'ipv6'] }), false);
});

test('Loopback ipv6 carries 1452-byte SRT datagrams over ::1', async () => {
  const wire = await Loopback.open('receiver', 2, undefined, 'ipv6');
  const receiver = createSocket({ type: 'udp6', ipv6Only: true });
  try {
    receiver.bind(wire.listenPort, HOST_V6);
    await once(receiver, 'listening');
    const received = once(receiver, 'message');
    const payload = Buffer.alloc(1452, 0x78);
    srtPacket(1452).copy(payload, 0, 0, 16);

    wire.send('a', payload, null);
    const [data, info] = (await received) as [Buffer, { address: string; port: number }];
    assert.equal(data.length, 1452);
    assert.ok(data.equals(payload));
    assert.equal(info.address, HOST_V6);

    receiver.send(payload, info.port, HOST_V6);
    const back = await wire.read('echo', 0.15);
    assert.equal(back.length, 1);
    assert.equal(back[0].link, 'a');
    assert.ok(back[0].data.equals(payload));
  } finally {
    await new Promise<void>((resolve) => receiver.close(resolve));
    await wire.close();
  }
});

test('Loopback mixed carries IPv4 link a and IPv6 link b simultaneously', async () => {
  const wire = await Loopback.open('receiver', 2, undefined, 'mixed');
  const rx4 = createSocket('udp4');
  const rx6 = createSocket({ type: 'udp6', ipv6Only: true });
  try {
    rx4.bind(wire.listenPort, HOST);
    rx6.bind(wire.listenPort, HOST_V6);
    await Promise.all([once(rx4, 'listening'), once(rx6, 'listening')]);

    const got4 = once(rx4, 'message');
    const got6 = once(rx6, 'message');
    const p4 = srtPacket(10);
    const p6 = Buffer.alloc(1452, 0x61);
    srtPacket(1452).copy(p6, 0, 0, 16);

    wire.send('a', p4, null);
    wire.send('b', p6, null);

    const [[d4, info4], [d6, info6]] = (await Promise.all([got4, got6])) as [
      [Buffer, { address: string; port: number }],
      [Buffer, { address: string; port: number }],
    ];
    assert.ok(d4.equals(p4));
    assert.equal(info4.address, HOST);
    assert.ok(d6.equals(p6));
    assert.equal(info6.address, HOST_V6);

    rx6.send(p6, info6.port, HOST_V6);
    const back = await wire.read('mixed-return', 0.15);
    assert.equal(back.length, 1);
    assert.equal(back[0].link, 'b');
    assert.ok(back[0].data.equals(p6));
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => rx4.close(resolve)),
      new Promise<void>((resolve) => rx6.close(resolve)),
    ]);
    await wire.close();
  }
});
