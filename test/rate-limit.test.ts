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
const record = async (answers: Answers, replay?: FixtureReplay) =>
  JSON.parse((await play(answers, replay)).detail.match(/burst from one address: (\{.*\})/)![1]);

test('the burst gives no verdict, even when every REG2 is answered', async () => {
  for (const answered of [Infinity, 100, 0]) {
    const outcome = await play(fixture(answered, true));
    assert.equal(outcome.status, 'observation', outcome.detail);
  }
});

test('the burst records a receiver that answers everything', async () => {
  const found = await record(fixture(Infinity, true));
  assert.equal(found.answered, burst.perSecond * burst.seconds);
  assert.equal(found.dropsFrom, null);
  assert.equal(found.answeredAfterPause, true);
  assert.deepEqual(found.slowSeconds, []);
});

test('the burst records when drops began and whether answers came back after the pause', async () => {
  const found = await record(fixture(600, false));
  assert.equal(found.answered, 600);
  assert.equal(found.dropsFrom, 2);
  assert.deepEqual(found.perSecond.slice(0, 3).map((second: { answered: number }) => second.answered), [250, 250, 100]);
  assert.equal(found.answeredAfterPause, false);
});

test('the burst notes the seconds that the harness sent too slowly', async () => {
  const answers = fixture(Infinity, true);
  const found = await record(answers, new LateReplay(answers));
  assert.ok(found.slowSeconds.length > 0);
});

test('the burst sends 2000 REG2 from 64 ports of one address', async () => {
  const outcome = await play(fixture(100, true));
  const sends = outcome.trace!.filter((event) => event.action === 'send' && event.bytes.startsWith('9201'));
  assert.equal(sends.length, burst.perSecond * burst.seconds + 1);
  assert.equal(new Set(sends.map((event) => event.action === 'send' && event.link)).size, burst.ports);
  assert.ok(sends.every((event) => event.action === 'send' && event.bytes.length === 258 * 2));
});

test('SEC-06 counts only an answer on the port that sent the REG2 after the pause', async () => {
  const answers = { ...fixture(2000, false), 'after-pause': [['burst-1', '9211', 0.01]] as Answer[] };
  const outcome = await assess(burstCase, new FixtureReplay(answers), vectors);
  assert.equal(outcome.measurement?.answered_after_pause, false);
});

test('SEC-06 keeps no counts from a trial in which the receiver exited', async () => {
  const outcome = await assess(burstCase, new FixtureReplay(fixture(100, false)), vectors, { running: () => false, exitedAt: () => 3 });
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.reason, 'program_exited');
  assert.equal(outcome.measurement, undefined);
});

test('an answer that arrived before the REG2 after the pause went out does not count', async () => {
  const answers = fixture(Infinity, false) as Record<string, Answer[]>;
  answers['after-pause'] = [['burst-0', '9211', -0.1]];
  assert.equal((await record(answers)).answeredAfterPause, false);
});
