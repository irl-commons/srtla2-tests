import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Answers } from '../src/oracle.ts';
import { cases, keepaliveLengths, keepaliveOfLength } from '../src/cases/answer-length-receiver.ts';
import { vectors } from '../src/spec.ts';

const [item] = cases;
const offer = '9201' + vectors.reg1.subarray(2).toString('hex');

// The receiver's answer to each KEEPALIVE, by request length; null for none.
function fixture(answer: (request: Buffer) => Buffer | null): Record<string, Answer[]> {
  const answers: Record<string, Answer[]> = { create: [['a', offer, 0.01]], 'join-a': [['a', '9202', 0.01]] };
  for (const [i, length] of keepaliveLengths.entries()) {
    const reply = answer(keepaliveOfLength(length, i + 1));
    answers[`keepalive-${length}`] = reply ? [['a', reply.toString('hex'), 0.01]] : [];
  }
  answers.reg2 = [['a', '9202', 0.01]];
  answers.reg1 = [['a', '9210', 0.01]];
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
