import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { SelfCheck } from '../src/oracle.ts';
import { rowsFor } from '../src/results.ts';
import { requirements, vectors } from '../src/spec.ts';
import { paddingPairs, paddingTrialVerdict, paddingVerdict, suite, unobservable } from '../src/suite.ts';

const examples: Record<string, SelfCheck> = JSON.parse(
  readFileSync(new URL('answers.json', import.meta.url), 'utf8'),
);

test('coverage and fixture identity', () => {
  const names = suite.map((test) => test.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(new Set(Object.keys(examples)), new Set(names));
  assert.equal(requirements.size, 68);
  assert.deepEqual(
    new Set([...suite.flatMap((test) => test.rules), ...Object.keys(unobservable)]),
    new Set(requirements.keys()),
  );
  for (const arms of Object.values(paddingPairs)) {
    assert.equal(arms.length, 2);
    assert.ok(arms.every((arm) => names.includes(arm)));
  }
});

for (const fixture of suite) {
  test(fixture.name, async () => {
    const { answers, mutation, failure, baseline, changed, mutationControls, controlAnswers } =
      examples[fixture.name];
    let control;
    if (fixture.control) {
      assert.ok(controlAnswers);
      const negative = new FixtureReplay(controlAnswers);
      control = await assess({ ...fixture, control: undefined, play: fixture.control }, negative, vectors);
      assert.equal(control.status, 'passed', control.detail);
      assert.equal(negative.answers.size, 0);
    }
    const good = new FixtureReplay(answers);
    const goodResult = await assess(fixture, good, vectors, { control });
    assert.equal(
      goodResult.status,
      fixture.observe ? 'observation' : (baseline ?? 'passed'),
      goodResult.detail,
    );
    assert.equal(good.answers.size, 0, 'Unused reply windows');

    const [window, index, reply] = mutation;
    const packets = [...answers[window]];
    assert.ok(index !== null || reply !== null);
    if (index === null && reply !== null) packets.push(reply);
    else if (index !== null && reply === null) packets.splice(index, 1);
    else if (index !== null && reply !== null) {
      assert.notDeepEqual(reply, packets[index]);
      packets[index] = reply;
    }
    const bad = new FixtureReplay({ ...answers, ...mutationControls, [window]: packets });
    const badResult = await assess(fixture, bad, vectors, { control });
    if (fixture.observe) {
      assert.equal(badResult.status, 'observation');
      assert.ok(badResult.detail);
      assert.notEqual(badResult.detail, goodResult.detail);
    } else {
      assert.equal(badResult.status, changed ?? 'failed', badResult.detail);
      assert.ok(badResult.detail.includes(failure), badResult.detail);
    }
  });
}

test('a witness on the bare arm is necessary to classify padded controls', () => {
  assert.equal(paddingVerdict('passed', 'passed'), 'passed');
  assert.equal(paddingVerdict('passed', 'failed'), 'failed');
  assert.equal(paddingVerdict('failed', 'passed'), 'failed');
  assert.equal(paddingVerdict('passed', 'not applicable'), 'inconclusive');
});

test('silent registration trial does not attribute its KEEPALIVE failure to REG-11', async () => {
  const name = 'tx-no-reg2-keepalive';
  const fixture = suite.find((item) => item.name === name)!;
  const answers = Object.fromEntries(
    Object.entries(examples[name].answers).map(([step, reply]) => [
      step,
      step.startsWith('idle-') ? [] : reply,
    ]),
  );
  answers['idle-health-a'] = [['a', '9000']];
  const trials = await Promise.all(
    Array.from({ length: 3 }, () => assess(fixture, new FixtureReplay(answers), vectors)),
  );
  assert.ok(trials.every((trial) => trial.status === 'failed' && trial.failedRule === 'KA-01'));
  const rows = rowsFor(
    { name: 'BELABOX_srtla', role: 'sender', commit: '37862da3d0c13b46956efd3f88877053293d97d6' },
    [{ case: name, rules: fixture.rules, rounds: trials }],
    '2026-12-04',
  );
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.rule, row.verdict])), {
    'REG-11': 'inconclusive',
    'KA-01': 'fail',
  });
});

test('alternating padding arms have inconclusive aggregate evidence', () => {
  assert.equal(
    paddingTrialVerdict(['passed', 'failed', 'passed'], ['failed', 'passed', 'failed']),
    'inconclusive',
  );
  assert.equal(
    paddingTrialVerdict(['passed', 'passed', 'passed'], ['failed', 'failed', 'failed']),
    'failed',
  );
});
