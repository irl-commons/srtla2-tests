import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Script } from '../src/oracle.ts';
import { reg1BeforeNgp } from '../src/cases/probing.ts';
import { vectors } from '../src/spec.ts';
import { Packet } from '../src/wire.ts';
import type { Peer } from '../src/wire.ts';

const a: Peer = ['127.0.0.2', 5000];
const aNewPort: Peer = ['127.0.0.2', 5001];
const b: Peer = ['127.0.0.3', 6000];
const NGP = '9211';
const read = (at: number, ...packets: Packet[]) => ({ action: 'read' as const, step: 's', at_seconds: at, window_seconds: 1, packets });
const send = (at: number, link: string, bytes: string, peer: Peer | null = null) => ({ action: 'send' as const, link, bytes, at_seconds: at, peer });
const probe = (link: string, peer: Peer, at: number) => new Packet(link, vectors.reg2, at, peer);
const reg1 = (link: string, peer: Peer, at: number) => new Packet(link, vectors.reg1, at, peer);
const check = (trace: unknown[]) => reg1BeforeNgp(trace as Script['trace']);

test('REG-19 flags a sender that opens with REG1', () => {
  assert.equal(check([read(0, reg1('a', a, 0.1))])?.receivedAt, 0.1);
});

test('REG-19 lets a REG1 through on the link whose probe REG_NGP answered', () => {
  assert.equal(check([read(0, probe('a', a, 0.1), probe('b', b, 0.1)), send(1, 'a', NGP), read(1, reg1('a', a, 1.2), reg1('a', a, 2.2))]), undefined);
});

test('REG-19 flags a REG1 moved to a link that never answered its probe', () => {
  const moved = check([read(0, probe('a', a, 0.1), probe('b', b, 0.1)), send(1, 'a', NGP), read(1, reg1('a', a, 1.2), reg1('b', b, 1.8))]);
  assert.deepEqual(moved?.peer, b);
});

test('REG-19 counts a new port on the same address as a new link', () => {
  const fresh = check([read(0, probe('a', a, 0.1)), send(1, 'a', NGP), read(1, reg1('a', aNewPort, 1.2))]);
  assert.deepEqual(fresh?.peer, aNewPort);
});

test('REG-19 sends a REG_NGP without a peer to the source that was latest when it left', () => {
  // The new-port probe arrived before the REG_NGP went out, though it was read only afterwards.
  const trace = [read(0, probe('a', a, 0.1)), send(1, 'a', NGP), read(1, probe('a', aNewPort, 0.9), reg1('a', aNewPort, 1.2))];
  assert.equal(check(trace), undefined);
  assert.deepEqual(check([read(0, probe('a', a, 0.1)), send(1, 'a', NGP), read(1, probe('a', aNewPort, 1.1), reg1('a', aNewPort, 1.2))])?.peer, aNewPort);
});

test('REG-19 does not take a REG1 from the moment REG_NGP left as an answer to it', () => {
  assert.ok(check([read(0, probe('a', a, 0.1)), send(1, 'a', NGP), read(1, reg1('a', a, 1))]));
});
