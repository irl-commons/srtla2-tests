import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, SelfCheck } from '../src/oracle.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';

const examples: Record<string, SelfCheck> = JSON.parse(
  readFileSync(new URL('answers.json', import.meta.url), 'utf8'),
);

function example(name: string) {
  return structuredClone(examples[name].answers) as Record<string, Answer[]>;
}
async function replay(name: string, answers: Record<string, Answer[]>) {
  const fixture = suite.find((item) => item.name === name)!;
  return assess(fixture, new FixtureReplay(answers), vectors);
}

for (const [name, step] of [
  ['rx-unknown-group', 'unknown'],
  ['rx-accept-link', 'accepted'],
  ['rx-repeat-reg2', 'repeated'],
  ['rx-reg2-other-group', 'other-group'],
  ['rx-forward-unchanged', 'data'],
  ['rx-srt-ack-fanout', 'fanout'],
]) {
  test(`${name} accepts a valid reply at half a second`, async () => {
    const answers = example(name);
    answers[step] = answers[step].map(([link, hex, _, peer]) => [link, hex, 0.5, peer]);
    assert.equal((await replay(name, answers)).status, 'passed');
  });
}

test('DATA-01 needs a local data witness before classifying a silent sender', async () => {
  const name = 'tx-data-registered-only';
  const answers = example(name);
  answers.registered = [];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
});

test('ERR-03 counts the first same-path repeat', async () => {
  const name = 'tx-reg2-timer-retry-spacing';
  const answers = example(name);
  answers['unanswered-registration'][1] = ['a', vectors.reg2.toString('hex'), 0.52];
  answers['unanswered-registration'][2] = ['a', vectors.reg2.toString('hex'), 1.63];
  assert.equal((await replay(name, answers)).status, 'failed');
});

test('ERR-02 requires normal forwarding after the short datagram', async () => {
  const name = 'rx-short-srt-data-2';
  const answers = example(name);
  answers['after-short-control'] = [];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
});

for (const [name, step] of [
  ['rx-peer-extension', 'create'],
  ['tx-peer-extension', 'start'],
]) {
  test(`${name} recognizes an extension sent during registration`, async () => {
    const answers = example(name);
    answers[step].push(['a', '9301']);
    assert.equal((await replay(name, answers)).status, 'failed');
  });
  test(`${name} cannot pass without peer output after the observation`, async () => {
    const answers = example(name);
    answers['extension-control'] = [];
    assert.equal((await replay(name, answers)).status, 'inconclusive');
  });
}

for (const name of ['tx-bare-ngp', 'tx-padded-ngp']) {
  test(`${name} cannot use spontaneous REG1 as a response witness`, async () => {
    const fixture = suite.find((item) => item.name === name)!;
    const answers = example(name);
    const autonomous = { ...examples[name].controlAnswers, 'reply-to-ngp': answers['reply-to-ngp'] };
    const control = await assess(
      { ...fixture, control: undefined, play: fixture.control! },
      new FixtureReplay(autonomous),
      vectors,
    );
    assert.ok(control.detail.includes('no autonomous REG1'));
    assert.equal(
      (await assess(fixture, new FixtureReplay(answers), vectors, { control })).status,
      'inconclusive',
    );
  });
}

test('REG-01 checks a short REG1 before a well-formed one', async () => {
  const name = 'tx-reg1-length';
  const answers = example(name);
  answers.start.unshift(['a', '9200']);
  assert.equal((await replay(name, answers)).status, 'failed');
});

test('an exited program cannot pass a trial', async () => {
  const name = 'tx-reg1-length';
  const fixture = suite.find((item) => item.name === name)!;
  assert.equal(
    (await assess(fixture, new FixtureReplay(example(name)), vectors, { running: () => false })).status,
    'inconclusive',
  );
});

test('KA-01 cannot fail a silent link without a working later control', async () => {
  const name = 'tx-idle-keepalive';
  const answers = example(name);
  for (const step of Object.keys(answers).filter((item) => item.startsWith('idle-'))) answers[step] = [];
  answers['idle-health-a'] = [];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
});

test('a late registration reply observed during the control is positive evidence', async () => {
  const name = 'rx-unknown-group';
  const answers = example(name);
  const late = answers.unknown.pop()!;
  Object.assign(answers, examples[name].mutationControls);
  answers['registration-control-offer'] = [...answers['registration-control-offer'], late];
  assert.equal((await replay(name, answers)).status, 'passed');
});

test('a late original SRT marker observed during the control is positive evidence', async () => {
  const name = 'rx-forward-unchanged';
  const answers = example(name);
  const late = answers.data.shift()!;
  Object.assign(answers, examples[name].mutationControls);
  answers['forwarding-control'] = [...answers['forwarding-control'], late];
  assert.equal((await replay(name, answers)).status, 'passed');
});

test('REG-11 can fail when a stored-group retry replaces cadence and continues after the control', async () => {
  const name = 'tx-no-reg2-keepalive';
  const answers = example(name);
  for (const step of Object.keys(answers).filter((item) => item.startsWith('idle-'))) answers[step] = [];
  const repeated: Answer = ['a', vectors.reg2.toString('hex')];
  answers['idle-13'] = [repeated];
  answers['idle-health-a'] = [repeated];
  const result = await replay(name, answers);
  assert.equal(result.status, 'failed');
  assert.equal(result.failedRule, 'REG-11');
});

test('a REG2 from another link or a new source port cannot fail REG-11', async () => {
  const name = 'tx-no-reg2-keepalive';
  const answers = example(name);
  const [link, hex, offset] = answers.join[0];
  answers.join[0] = [link, hex, offset, ['127.0.0.1', 40000]];
  for (const step of Object.keys(answers).filter((item) => item.startsWith('idle-'))) answers[step] = [];
  const otherLink: Answer = ['b', vectors.reg2.toString('hex'), 0, ['127.0.0.1', 40000]];
  const newPort: Answer = ['a', vectors.reg2.toString('hex'), 0, ['127.0.0.1', 41000]];
  answers['idle-13'] = [otherLink, newPort];
  answers['idle-health-a'] = [newPort, ['a', '9000', 0, ['127.0.0.1', 40000]]];
  const result = await replay(name, answers);
  assert.equal(result.status, 'failed');
  assert.equal(result.failedRule, 'KA-01');
});

test('DATA-01 checks unconfirmed links while waiting for the registered path', async () => {
  const name = 'tx-data-registered-only';
  const answers = example(name);
  answers.ready.push(['b', '0000003600000000000000e60000000174657374']);
  assert.equal((await replay(name, answers)).status, 'failed');
});

test('DATA-01 treats an unconfirmed source port as a distinct link', async () => {
  const name = 'tx-data-registered-only';
  const answers = example(name);
  const [link, hex, offset] = answers.join[0];
  answers.join[0] = [link, hex, offset, ['127.0.0.1', 40000]];
  answers.ready.push(['a', '0000003600000000000000e60000000174657374', 0, ['127.0.0.1', 41000]]);
  assert.equal((await replay(name, answers)).status, 'failed');
});

test('REG-07 can fail true silence with a working later join', async () => {
  const name = 'rx-accept-link';
  const answers = example(name);
  answers.accepted = [];
  Object.assign(answers, examples['rx-repeat-reg2'].mutationControls);
  assert.equal((await replay(name, answers)).status, 'failed');
});

test('DATA-03 can fail two silent paths with working endpoint and link controls', async () => {
  const name = 'rx-srt-ack-fanout';
  const answers = example(name);
  answers.fanout = [];
  Object.assign(answers, examples[name].mutationControls);
  answers['fanout-link-control-a'] = [['a', '9202']];
  assert.equal((await replay(name, answers)).status, 'failed');
});
