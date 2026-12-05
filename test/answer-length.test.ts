import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Script } from '../src/oracle.ts';
import { longerAnswer } from '../src/cases/answer-length.ts';
import { vectors } from '../src/spec.ts';
import { Packet } from '../src/wire.ts';

const read = (...packets: Packet[]) => ({ action: 'read' as const, step: 's', at_seconds: 0, window_seconds: 3, packets });
const send = (at: number, data: Buffer, link = 'a') => ({ action: 'send' as const, link, bytes: data.toString('hex'), at_seconds: at, peer: null });
const reply = (hex: string, at: number, link = 'a') => new Packet(link, Buffer.from(hex, 'hex'), at);
const check = (trace: unknown[]) => longerAnswer(trace as Script['trace']);
const padded = (hex: string) => hex.padEnd(64, '0');

test('SEC-07 flags a 2-byte KEEPALIVE answered with 32 bytes', () => {
  const found = check([send(1, vectors['keepalive-bare']), read(reply(padded('9000'), 1.05))]);
  assert.equal(found?.longestRequest, 2);
  assert.equal(found?.answer.data.length, 32);
});

test('SEC-07 passes copies and shorter answers', () => {
  const stamped = vectors['keepalive-timestamp'];
  assert.equal(check([send(1, stamped), read(reply(stamped.toString('hex'), 1.05))]), undefined);
  assert.equal(check([send(1, vectors['keepalive-extended']), read(reply(vectors['keepalive-extended'].toString('hex'), 1.05))]), undefined);
  assert.equal(check([send(1, stamped), read(reply('9000', 1.05))]), undefined);
  assert.equal(check([send(1, vectors.reg2), read(reply(padded('9202'), 1.05))]), undefined);
  assert.equal(check([send(1, vectors.reg1), read(reply(vectors.reg2.toString('hex'), 1.05))]), undefined);
});

test('SEC-07 judges an answer to a short REG2 by that REG2', () => {
  assert.equal(check([send(1, Buffer.from('9201', 'hex')), read(reply(padded('9211'), 1.05))])?.longestRequest, 2);
});

test('SEC-07 leaves packets that answer nothing alone', () => {
  assert.equal(check([read(reply(padded('9000'), 0.5))]), undefined, 'before any request');
  assert.equal(check([send(1, vectors['keepalive-bare']), read(reply(padded('9000'), 3.5))]), undefined, 'outside the window');
  assert.equal(check([send(1, vectors['keepalive-bare'], 'b'), read(reply(padded('9000'), 1.05))]), undefined, 'another link');
  assert.equal(check([send(1, vectors['keepalive-bare']), read(reply(padded('9100'), 1.05))]), undefined, 'an ACK');
  assert.equal(check([send(1, vectors['keepalive-bare'], 'endpoint'), read(reply(padded('9000'), 1.05, 'endpoint'))]), undefined, 'the endpoint');
});

test('SEC-07 judges against the longest request it could answer', () => {
  const trace = [send(1, vectors['keepalive-bare']), send(1.1, vectors['keepalive-timestamp-padded']), read(reply(padded('9000'), 1.2))];
  assert.equal(check(trace), undefined);
});

test('SEC-07 matches a stamped answer to its own request, and skips unstamped ones from a receiver that sends KEEPALIVE on its own', () => {
  const ten = Buffer.from('9000' + '0000000000000003', 'hex');
  const own = padded('9000' + '0000018c00000000');
  const trace = [send(1, vectors['keepalive-bare']), send(1.5, ten), read(reply(own, 1.6))];
  assert.equal(check(trace)?.longestRequest, 10);
  assert.equal(longerAnswer(trace as Script['trace'], { quiet: false }), undefined);
  const paddedTrace = [send(1, vectors['keepalive-bare']), send(1.5, ten), read(reply(padded(ten.toString('hex')), 1.6))];
  assert.equal(longerAnswer(paddedTrace as Script['trace'], { quiet: false })?.longestRequest, 10);
});
