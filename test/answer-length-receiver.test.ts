import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Answers } from '../src/oracle.ts';
import { cases, keepaliveLengths, keepaliveOfLength, requestStamp, stampAge } from '../src/cases/answer-length-receiver.ts';
import { vectors } from '../src/spec.ts';

const [item] = cases;
const offer = '9201' + vectors.reg1.subarray(2).toString('hex');
const base = new FixtureReplay({}).wallMillis(-stampAge);

// The receiver's answer to each KEEPALIVE, by request length; null for none.
// `own`: a KEEPALIVE that the receiver sends on its own in every window, as a heartbeat.
function fixture(answer: (request: Buffer) => Buffer | null, own?: Buffer): Record<string, Answer[]> {
  const heartbeat: Answer[] = own ? [['a', own.toString('hex'), 0.2]] : [];
  const answers: Record<string, Answer[]> = { create: [['a', offer, 0.01]], 'join-a': [['a', '9202', 0.01]], idle: heartbeat };
  for (const [i, length] of keepaliveLengths.entries()) {
    const reply = answer(keepaliveOfLength(length, requestStamp(base, i)));
    answers[`keepalive-${length}`] = [...(reply ? [['a', reply.toString('hex'), 0.01] as Answer] : []), ...heartbeat];
  }
  answers.reg2 = [['a', '9202', 0.01]];
  answers.reg1 = [['a', '9210', 0.01]];
  answers['idle-after'] = heartbeat;
  return answers;
}
const play = (answers: Answers) => assess(item, new FixtureReplay(answers), vectors);
const padTo32 = (data: Buffer) => (data.length < 32 ? Buffer.concat([data, Buffer.alloc(32 - data.length)]) : data);

test('SEC-07 passes a receiver that answers each KEEPALIVE with a copy', async () => {
  const outcome = await play(fixture((request) => request));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('SEC-07 passes a receiver that answers with a new 2-byte KEEPALIVE', async () => {
  const outcome = await play(fixture(() => Buffer.from('9000', 'hex')));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('SEC-07 fails a receiver that pads short KEEPALIVE answers to 32 bytes', async () => {
  const outcome = await play(fixture(padTo32));
  assert.equal(outcome.status, 'failed', outcome.detail);
  assert.equal(outcome.failedRule, 'SEC-07');
  assert.match(outcome.detail, /32-byte answer to a 2-byte request/);
});

test('SEC-07 fails a padded answer to the 10-byte KEEPALIVE alone', async () => {
  const outcome = await play(fixture((request) => (request.length === 10 ? padTo32(request) : request)));
  assert.match(outcome.detail, /32-byte answer to a 10-byte request/);
});

test('SEC-07 accepts a padded REG_ERR to a REG1', async () => {
  const answers = fixture((request) => request);
  answers.reg1 = [['a', '9210'.padEnd(64, '0'), 0.01]];
  assert.equal((await play(answers)).status, 'passed', 'a 32-byte REG_ERR answers a 258-byte REG1');
});

test('SEC-07 needs answers to the 2- and 10-byte KEEPALIVE for a pass', async () => {
  const outcome = await play(fixture((request) => (request.length === 2 ? null : request)));
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.label, 'an answer to the 2-byte KEEPALIVE');
});

test('SEC-07 does not take a KEEPALIVE the receiver sends on its own for an answer', async () => {
  const own = keepaliveOfLength(10, 1_700_000_000_000);
  const copies = await play(fixture((request) => request, own));
  assert.equal(copies.status, 'passed', copies.detail);
  const padded = await play(fixture(padTo32, own));
  assert.equal(padded.status, 'failed', padded.detail);
  assert.match(padded.detail, /32-byte answer to a 10-byte request/);
});

test('SEC-07 does not take an own KEEPALIVE whose stamp is a small counter for an answer', async () => {
  const own = keepaliveOfLength(38, 3);
  const outcome = await play(fixture((request) => request, own));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('SEC-07 sees an own KEEPALIVE that first comes after the first quiet window', async () => {
  const own: Answer = ['a', keepaliveOfLength(10, 1_700_000_000_000).toString('hex'), 0.2];
  const answers = fixture((request) => request);
  answers['keepalive-2'].push(own);
  answers['idle-after'] = [own];
  const outcome = await play(answers);
  assert.equal(outcome.status, 'passed', outcome.detail);
});

const { cases: kaCases } = await import('../src/cases/keepalive-receiver.ts');
const { withLengths } = await import('../src/cases/keepalive-lengths.ts');
const payloadCase = kaCases.find((entry) => entry.name === 'rx-keepalive-payload')!;
const lengthForms = ['keepalive-len11', 'keepalive-len100', 'keepalive-len1400'];
// The receiver's copies of the stamped length forms, as rx-keepalive-payload sends them.
const copyOf = (form: string, i: number) => {
  const copy = Buffer.from(withLengths(vectors)[form]);
  copy.writeBigUInt64BE(BigInt(requestStamp(base, i)), 2);
  return copy.toString('hex');
};
function payloadFixture(windows: (form: string, i: number) => Answer[], idle: Answer[]): Record<string, Answer[]> {
  const answers: Record<string, Answer[]> = { create: [['a', offer, 0.01]], 'join-a': [['a', '9202', 0.01]], 'keepalive-idle': idle, 'keepalive-idle-after': idle };
  lengthForms.forEach((form, i) => { answers[form] = windows(form, i); });
  return answers;
}
const playPayload = (answers: Answers) => assess(payloadCase, new FixtureReplay(answers), vectors);

test('KA-03 judges only stamped answers from a receiver that sends KEEPALIVE on its own', async () => {
  const own: Answer = ['a', keepaliveOfLength(10, 1_700_000_000_000).toString('hex'), 0.1];
  const outcome = await playPayload(payloadFixture((form, i) => [['a', copyOf(form, i), 0.01], own], [own]));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('KA-03 does not take an own padded KEEPALIVE with a zero stamp for an answer', async () => {
  const own: Answer = ['a', '90'.padEnd(64, '0'), 0.1];
  const outcome = await playPayload(payloadFixture((form, i) => [['a', copyOf(form, i), 0.01], own], [own]));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('KA-03 pairs a late second copy with its own request', async () => {
  // A second copy of the 11-byte form arrives in the window of the 100-byte one.
  const windows = (form: string, i: number): Answer[] => [
    ['a', copyOf(form, i), 0.01],
    ...(form === 'keepalive-len100' ? [['a', copyOf('keepalive-len11', 0), 0.02] as Answer] : []),
  ];
  const own: Answer = ['a', '9000', 0.1];
  const busy = await playPayload(payloadFixture((form, i) => [...windows(form, i), own], [own]));
  assert.equal(busy.status, 'passed', busy.detail);
  const quiet = await playPayload(payloadFixture(windows, []));
  assert.equal(quiet.status, 'passed', quiet.detail);
});
