import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readTimed } from '../src/cases/fixtures.ts';
import { Loopback } from '../src/loopback.ts';
import { assess, FixtureReplay, Script } from '../src/oracle.ts';
import type { Answer, SelfCheck } from '../src/oracle.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';

const examples: Record<string, SelfCheck> = JSON.parse(readFileSync(new URL('answers.json', import.meta.url), 'utf8'));

function answersFor(name: string): Record<string, Answer[]> {
  return structuredClone(examples[name].answers) as Record<string, Answer[]>;
}

test('a queued packet keeps its original arrival time across the read boundary', async () => {
  const clock = [2, 2, 3];
  const peer = ['127.0.0.2', 12345];
  const transport: Loopback = Object.assign(Object.create(Loopback.prototype), {
    elapsed: () => clock.shift() ?? 3,
    outgoing: Promise.resolve(),
    inbox: [1.92, 2.92].map((received) => ({ link: 'a', data: Buffer.from([0x92, 0]), peer, received })),
  });

  const script = new Script(transport);
  const packets = await readTimed(script, 'registration', 1);
  assert.equal(packets[1][0] - packets[0][0], 1);
  assert.deepEqual(packets.map(([received]) => received), [1.92, 2.92]);
  const [event] = script.receipt();
  assert.equal(event.action, 'read');
  assert.equal(Math.round(event.packets[0].offset_seconds * 1_000), -80);
});

test('an immediate post-NGP REG1 and a genuinely early repeat still fail ERR-03', async () => {
  const test = suite.find(({ name }) => name === 'tx-reg1-timer-retry-spacing')!;
  const probe = vectors.reg2.toString('hex');
  const request = vectors.reg1.toString('hex');
  for (const [gap, expected] of [[0.8, 'failed'], [0.975, 'inconclusive'], [1.1, 'passed']] as const) {
    const outcome = await assess(test, new FixtureReplay({
      'first-requests': [['a', probe, 0.1]],
      'after-start-probe': [['a', request, 0.1], ['a', request, 0.1 + gap]],
      'unanswered-registration': [],
    }), vectors);
    assert.equal(outcome.status, expected);
    if (expected === 'inconclusive') assert.equal(outcome.reason, 'timing_margin');
  }
});

test('a queued heartbeat from before the stimulus cannot pass TMO-07', async () => {
  const name = 'rx-control-response-time';
  const fixture = suite.find((item) => item.name === name)!;
  const answers = answersFor(name);
  const heartbeat = answers.keepalive[0];
  answers.keepalive = [[heartbeat[0], heartbeat[1], -0.08]];
  const outcome = await assess(fixture, new FixtureReplay(answers), vectors);
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.reason, 'missing_witness');
});

test('a queued REG1 cannot pass the REG-06 probe response case', async () => {
  const name = 'tx-bare-ngp';
  const fixture = suite.find((item) => item.name === name)!;
  const control = await assess(
    { ...fixture, control: undefined, play: fixture.control! },
    new FixtureReplay(examples[name].controlAnswers!), vectors,
  );
  assert.equal(control.status, 'passed');
  const answers = answersFor(name);
  answers['reply-to-ngp'] = [['a', vectors.reg1.toString('hex'), -0.08]];
  const outcome = await assess(fixture, new FixtureReplay(answers), vectors, { control });
  assert.equal(outcome.status, 'inconclusive');
});

test('a queued REG1 before REG_NGP cannot count as the first ERR-03 request', async () => {
  const name = 'tx-reg1-timer-retry-spacing';
  const fixture = suite.find((item) => item.name === name)!;
  const request = vectors.reg1.toString('hex');
  const outcome = await assess(fixture, new FixtureReplay({
    'first-requests': [['a', vectors.reg2.toString('hex'), 0.1]],
    'after-start-probe': [['a', request, -0.08], ['a', request, 0.001]],
    'unanswered-registration': [],
  }), vectors);
  // The queued REG1 pairs with nothing, so no repeat arose and nothing failed.
  assert.equal(outcome.status, 'not applicable');
});

test('a queued KEEPALIVE cannot establish post-control KA-01 health', async () => {
  const name = 'tx-idle-keepalive';
  const fixture = suite.find((item) => item.name === name)!;
  const answers = answersFor(name);
  for (const step of Object.keys(answers).filter((key) => key.startsWith('idle-'))) answers[step] = [];
  answers['idle-health-a'] = [['a', '9000', -0.08]];
  const outcome = await assess(fixture, new FixtureReplay(answers), vectors);
  assert.equal(outcome.status, 'inconclusive');
});

test('a queued REG3 cannot prove pending-group membership before the TMO-04 probe', async () => {
  const name = 'rx-pending-4s';
  const fixture = suite.find((item) => item.name === name)!;
  const answers = answersFor(name);
  answers['pending-join'] = [['a', '9202', -0.08]];
  const outcome = await assess(fixture, new FixtureReplay(answers), vectors);
  assert.equal(outcome.status, 'inconclusive');
});
