import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Answers } from '../src/oracle.ts';
import { cases } from '../src/cases/probing-sender.ts';
import { vectors } from '../src/spec.ts';

const [item] = cases;
const a = ['127.0.0.2', 5000] as const;
const b = ['127.0.0.3', 6000] as const;
const probe = (link: string, peer: readonly [string, number], at: number) => [link, vectors.reg2.toString('hex'), at, peer] as unknown as Answer;
const reg1 = (link: string, peer: readonly [string, number], at: number) => [link, vectors.reg1.toString('hex'), at, peer] as unknown as Answer;
const fixture = (startup: Answer[], after: Answer[], quiet: Answer[] = []): Answers =>
  ({ 'startup-0': startup, 'unanswered-probes': quiet, 'after-ngp': after });
const play = (answers: Answers, running?: () => boolean, exitedAt?: () => number) =>
  assess(item, new FixtureReplay(answers), vectors, running ? { running, exitedAt } : {});

test('REG-19 passes a sender that sends REG1 only where REG_NGP answered its probe', async () => {
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', a, 0.05), reg1('a', a, 1.05)]));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('REG-19 fails a sender that opens with REG1', async () => {
  const outcome = await play({ 'startup-0': [reg1('a', a, 0.01)] });
  assert.equal(outcome.status, 'failed', outcome.detail);
  assert.equal(outcome.failedRule, 'REG-19');
});

test('REG-19 fails a sender that moves its REG1 to the link that never answered', async () => {
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', a, 0.05), reg1('b', b, 0.65)]));
  assert.equal(outcome.status, 'failed', outcome.detail);
});

test('REG-19 fails a REG1 from a new port on the answered address', async () => {
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', ['127.0.0.2', 5001] as const, 0.05)]));
  assert.equal(outcome.status, 'failed', outcome.detail);
});

test('REG-19 fails a sender that falls back to REG1 while its probes go unanswered', async () => {
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [], [probe('a', a, 1), reg1('a', a, 2)]));
  assert.equal(outcome.status, 'failed', outcome.detail);
  assert.equal(outcome.step, 'unanswered-probes');
});

test('REG-19 answers the latest probe on link a, from the socket that sent it', async () => {
  const later = ['127.0.0.2', 5002] as const;
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', later, 0.05)], [probe('a', later, 1)]));
  assert.equal(outcome.status, 'passed', outcome.detail);
  const ngp = outcome.trace!.find((event) => event.action === 'send' && event.bytes === '9211');
  assert.deepEqual(ngp?.action === 'send' && ngp.peer, later);
});

test('REG-19 reads a sender that never sends REG1 as not exercised', async () => {
  const outcome = await play(fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [probe('a', a, 1.01)]));
  assert.equal(outcome.reason, 'not_exercised');
});

test('REG-19 needs two seconds watched after the REG1 before a program exit', async () => {
  const answers = () => fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', a, 0.05)]);
  assert.equal((await play(answers(), () => false, () => 4.5)).status, 'inconclusive');
  assert.equal((await play(answers(), () => false, () => 5.5)).status, 'passed');
});

test('REG-19 watches two seconds after a late first REG1', async () => {
  const late = fixture([probe('a', a, 0.01), probe('b', b, 0.01)], [reg1('a', a, 5.5)]);
  const moved = await play({ ...late, 'after-reg1': [reg1('b', b, 1)] });
  assert.equal(moved.status, 'failed', moved.detail);
  const stayed = await play({ ...late, 'after-reg1': [reg1('a', a, 1)] });
  assert.equal(stayed.status, 'passed', stayed.detail);
});

test('REG-19 needs a probe on link b, not any traffic there', async () => {
  const heartbeat = ['b', '9000', 0.01, b] as unknown as Answer;
  const outcome = await play(fixture([probe('a', a, 0.01), heartbeat], [reg1('a', a, 0.05)]));
  assert.equal(outcome.status, 'inconclusive', outcome.detail);
  assert.equal(outcome.label, 'a probe on link b');
});
