import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Answers } from '../src/oracle.ts';
import { burst, cases } from '../src/cases/rate-limit-receiver.ts';
import { vectors } from '../src/spec.ts';

const [burstCase] = cases;
const steps = (burst.perSecond * burst.seconds) / burst.batch;
const ngp = (n: number): Answer => [`burst-${n % burst.ports}`, '9211', 0.01];

// Answers to the first `answered` REG2 of the burst, then whatever comes after the pause.
function fixture(answered: number, afterPause: boolean): Answers {
  const answers: Record<string, Answer[]> = {};
  for (let i = 0; i < steps; i++) {
    answers[`burst-${i}`] = Array.from({ length: burst.batch }, (_, k) => i * burst.batch + k)
      .filter((n) => n < answered).map(ngp);
  }
  answers.pause = [];
  answers['after-pause'] = afterPause ? [['burst-0', '9211', 0.01]] : [];
  return answers;
}

// A harness that falls behind: every read window takes longer than asked.
class LateReplay extends FixtureReplay {
  async read(step: string, seconds: number) {
    const packets = await super.read(step, seconds);
    (this as unknown as { now: number }).now += seconds * 0.5;
    return packets;
  }
}

const play = (answers: Answers, replay = new FixtureReplay(answers)) => assess(burstCase, replay, vectors);

test('SEC-06 fails a receiver that answers every REG2 of the burst', async () => {
  const outcome = await play(fixture(Infinity, true));
  assert.equal(outcome.status, 'failed', outcome.detail);
  assert.equal(outcome.failedRule, 'SEC-06');
});

test('SEC-06 passes a receiver that drops part of the burst and answers again after the pause', async () => {
  const outcome = await play(fixture(100, true));
  assert.equal(outcome.status, 'passed', outcome.detail);
});

test('SEC-06 leaves a receiver that stays silent after the pause open', async () => {
  const outcome = await play(fixture(100, false));
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.label, 'an answer after the pause');
});

test('SEC-06 leaves a receiver that answers nothing open', async () => {
  const outcome = await play(fixture(0, true));
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.label, 'an answer to the burst');
});

test('SEC-06 sets a burst aside that the harness sent too slowly, even if all of it was answered', async () => {
  const answers = fixture(Infinity, true);
  const outcome = await play(answers, new LateReplay(answers));
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.reason, 'fixture_timing');
});

test('the burst sends 2000 REG2 from 64 ports of one address', async () => {
  const outcome = await play(fixture(100, true));
  const sends = outcome.trace!.filter((event) => event.action === 'send' && event.bytes.startsWith('9201'));
  assert.equal(sends.length, burst.perSecond * burst.seconds + 1);
  assert.equal(new Set(sends.map((event) => event.action === 'send' && event.link)).size, burst.ports);
  assert.ok(sends.every((event) => event.action === 'send' && event.bytes.length === 258 * 2));
});
