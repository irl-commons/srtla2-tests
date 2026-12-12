import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Answers, SelfCheck, Transport } from '../src/oracle.ts';
import { rowsFor } from '../src/results.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';
import { KEEPALIVE, REG2, srtPacket } from '../src/wire.ts';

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

async function replayWithControl(name: string, answers: Answers, controlAnswers = examples[name].controlAnswers!) {
  const fixture = suite.find((item) => item.name === name)!;
  const control = await assess({ ...fixture, control: undefined, play: fixture.control! }, new FixtureReplay(controlAnswers), vectors);
  return assess(fixture, new FixtureReplay(answers), vectors, { control });
}

for (const [form, length] of [
  ['keepalive-bare', 2], ['keepalive-timestamp', 10], ['keepalive-bare-padded', 32],
  ['keepalive-timestamp-padded', 32], ['keepalive-extended', 38],
] as const) {
  test(`KA-02 sends ${form} at ${length} bytes and accepts a short reply on a quiet link`, async () => {
    const name = `rx-ka-${form}`;
    const answers = example(name);
    answers.probe = [['a', '9000', 1.1]];
    const result = await replayWithControl(name, answers);
    assert.equal(result.status, 'passed');
    const sends = result.trace?.filter((event) => event.action === 'send').filter((event) => event.bytes.startsWith('9000'));
    assert.equal(sends?.length, 1);
    assert.equal(sends?.[0].bytes.length, length * 2);
  });
}

test('KA-02 cannot credit a bare response amid idle traffic', async () => {
  const name = 'rx-ka-keepalive-bare';
  const control: Answers = { ...examples[name].controlAnswers, 'keepalive-idle': [['a', '9000']] };
  const result = await replayWithControl(name, example(name), control);
  assert.equal(result.status, 'not testable');
});

test('KA-02 attributes a matching timestamp even amid idle traffic', async () => {
  const name = 'rx-ka-keepalive-timestamp';
  const control: Answers = { ...examples[name].controlAnswers, 'keepalive-idle': [['a', '9000']] };
  const result = await replayWithControl(name, example(name), control);
  assert.equal(result.status, 'passed');
});

test('KA-02 takes a 38-byte reply with the probe time stamp as the answer, whatever its payload', async () => {
  const name = 'rx-ka-keepalive-timestamp';
  const answers: Record<string, Answer[]> = example(name);
  answers.probe = [['a', answers.probe[0][1].slice(0, 20) + '00'.repeat(28)], ['a', '9202']];
  const control: Answers = { ...examples[name].controlAnswers, 'keepalive-idle': [['a', '9000']] };
  assert.equal((await replayWithControl(name, answers, control)).status, 'passed');
});

test('KA-02 silence fails only while the same-link control is answered in time', async () => {
  const name = 'rx-ka-keepalive-bare';
  const answers: Record<string, Answer[]> = { ...example(name), probe: [['b', '9000']] };
  assert.equal((await replayWithControl(name, answers)).status, 'inconclusive');
  answers.probe = [];
  assert.equal((await replayWithControl(name, answers)).status, 'inconclusive');
  answers.probe = [['b', '9000'], ['b', '9202']];
  assert.equal((await replayWithControl(name, answers)).status, 'inconclusive');
  answers.probe = [['a', '9202', 2.5]];
  assert.equal((await replayWithControl(name, answers)).status, 'inconclusive');
  answers.probe = [['b', '9000'], ['a', '9202', 0.2]];
  const failed = await replayWithControl(name, answers);
  assert.equal(failed.status, 'failed', failed.detail);
  assert.equal(failed.failedRule, 'KA-02');
});

test('REG-09 silence fails only while the same-link KEEPALIVE control is answered in time', async () => {
  const name = 'rx-reg1-in-group';
  const answers: Record<string, Answer[]> = example(name);
  const echo = '9000000001aebc974ed0';
  answers['in-group'] = [];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
  answers['in-group'] = [['a', echo, 2.5]];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
  answers['in-group'] = [['b', echo, 0.1]];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
  answers['in-group'] = [['a', echo, 0.1]];
  const failed = await replay(name, answers);
  assert.equal(failed.status, 'failed', failed.detail);
  assert.equal(failed.failedRule, 'REG-09');
  answers['in-group'] = [['a', echo, 0.1], ['a', '9210', 3]];
  assert.equal((await replay(name, answers)).status, 'passed');
});

for (const [seconds, rule] of [[4, 'TMO-01'], [10, 'TMO-05']] as const) {
  test(`${rule} sets the REG1-only case aside when the receiver did not register the REG1 address`, async () => {
    const name = `rx-new-reg1-${seconds}s`;
    const control: Record<string, readonly Answer[]> = {
      ...examples[name].controlAnswers, 'immediate-data': [], 'pending-keepalive': [],
      'confirmed-control-join': [['a', '9202']],
      'confirmed-control-data': [['endpoint', srtPacket(800).toString('hex')]],
    };
    const outcome = await replayWithControl(name, {}, control);
    assert.equal(outcome.status, 'not applicable', outcome.detail);
    const profile = { name: 'BELABOX_srtla', role: 'receiver', commit: '37862da3d0c13b46956efd3f88877053293d97d6' } as const;
    const rows = rowsFor(profile, [
      { case: name, rules: [rule], rounds: Array(3).fill(outcome) },
      { case: `rx-new-reg2-${seconds}s`, rules: [rule], rounds: Array(3).fill({ status: 'passed', detail: '' }) },
    ], '2026-12-04');
    assert.equal(rows[0].verdict, 'pass');
    control['confirmed-control-data'] = [];
    assert.equal((await replayWithControl(name, {}, control)).status, 'inconclusive');
  });

  test(`${rule} keeps the REG1-only case untestable when the REG1 address may be a link`, async () => {
    const name = `rx-new-reg1-${seconds}s`;
    const base: Record<string, readonly Answer[]> = {
      ...examples[name].controlAnswers, 'immediate-data': [], 'pending-keepalive': [],
      'confirmed-control-join': [['a', '9202']],
      'confirmed-control-data': [['endpoint', srtPacket(800).toString('hex')]],
    };
    const probe = Buffer.from(vectors['keepalive-timestamp']);
    probe.writeBigUInt64BE(BigInt(1_850_000_000_000 - 20000), 2);
    const answered = { ...base, 'pending-keepalive': [['a', probe.toString('hex')]] as Answer[] };
    assert.equal((await replayWithControl(name, {}, answered)).status, 'not testable');
    const late = { ...base, 'confirmed-control-join': [['a', '9202'], ['endpoint', srtPacket(703).toString('hex')]] as Answer[] };
    assert.equal((await replayWithControl(name, {}, late)).status, 'not testable');
  });

  test(`${rule} allows a later membership witness without shifting the probe across its floor`, async () => {
    const name = `rx-new-reg2-${seconds}s`;
    const answers = example(name);
    answers['floor-data'] = [['endpoint', srtPacket(500).toString('hex'), 1.1]];
    const outcome = await replay(name, answers);
    assert.equal(outcome.status, 'passed');
    const sent = outcome.trace?.filter((event) => event.action === 'send') ?? [];
    const joined = sent.find((event) => event.bytes.startsWith('9201'))!;
    const probe = sent.find((event) => event.bytes === srtPacket(500).toString('hex'))!;
    assert.ok(probe.at_seconds - joined.at_seconds < seconds);
  });
}

for (const expiry of [10, 15]) {
  test(`TMO-03 observes expiry at ${expiry}s when the receiver ignores 10-byte refreshes`, async () => {
    const name = 'rx-endpoint-keepalive-timestamp';
    const fixture = suite.find((item) => item.name === name)!;
    const wire = new FixtureReplay(example(name));
    let initial: number | undefined;
    let lookup = 0;
    const refreshes: number[] = [];
    const transport: Transport = {
      elapsed: () => wire.elapsed(),
      wallMillis: (offset) => wire.wallMillis(offset),
      send(link, payload) {
        const type = payload.readUInt16BE();
        if (link === 'a' && payload[0] < 128) initial = wire.elapsed();
        if (link === 'a' && type === KEEPALIVE) {
          assert.equal(payload.length, 10);
          refreshes.push(wire.elapsed());
        }
        if (link === 'b' && type === REG2) lookup = wire.elapsed();
      },
      read(step, window) {
        const expired = initial !== undefined && wire.elapsed() - initial >= expiry;
        if (expired && step.startsWith('endpoint-')) wire.answers.set(step, []);
        if (expired && step === 'lookup') wire.answers.set(step, [['b', '9211']]);
        return wire.read(step, window);
      },
    };
    const result = await assess(fixture, transport, vectors);
    assert.equal(result.status, 'failed', result.detail);
    assert.ok(lookup - initial! > 15);
    assert.equal(refreshes.length, 6);
    assert.ok([...refreshes, lookup].every((at, i) => at - (i ? refreshes[i - 1] : initial!) < 4));
  });
}

test('TMO-03 still requires explicit group loss and a working endpoint control', async () => {
  const name = 'rx-endpoint-keepalive-timestamp';
  const answers = example(name);
  answers['endpoint-6'] = [];
  answers.lookup = [];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
  answers.lookup = [['b', '9211']];
  answers['fresh-data'] = [['extra-0', '91000000000002bc']];
  assert.equal((await replay(name, answers)).status, 'inconclusive');
});

test('a malformed link ACK does not establish a TMO registration witness', async () => {
  const name = 'rx-new-reg1-4s';
  const control: Record<string, readonly Answer[]> = {
    ...examples[name].controlAnswers, 'immediate-data': [], 'confirmed-control-join': [['a', '9202']],
    'confirmed-control-data': [['a', '9100000100000320aa']], 'pending-keepalive': [],
  };
  assert.equal((await replayWithControl(name, {}, control)).status, 'inconclusive');
  control['confirmed-control-data'] = [['a', '9100000000000320']];
  assert.equal((await replayWithControl(name, {}, control)).status, 'not applicable');
});

test('TMO-03 includes the initial endpoint read in the first KEEPALIVE gap', async () => {
  const name = 'rx-endpoint-keepalive-timestamp';
  const fixture = suite.find((item) => item.name === name)!;
  const answers: Answers = { ...example(name), lookup: [['b', '9211']], 'initial-delay': [] };
  class DelayedEndpointReplay extends FixtureReplay {
    override async read(step: string, window: number) {
      const observed = await super.read(step, window);
      if (step === 'establish-endpoint') await super.read('initial-delay', 1.25);
      return observed;
    }
  }
  const outcome = await assess(fixture, new DelayedEndpointReplay(answers), vectors);
  assert.equal(outcome.status, 'inconclusive');
  assert.match(outcome.detail, /refresh inside its floor/);
});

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

for (const name of ['tx-bare-ngp']) {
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

test('TMO-03 accepts a return datagram padded with zero bytes as the initial return path', async () => {
  const name = 'rx-endpoint-keepalive-bare';
  const answers = example(name);
  const [[link, hex]] = answers['endpoint-0'];
  answers['endpoint-0'] = [[link, hex + '00'.repeat(12)]];
  assert.equal((await replay(name, answers)).status, 'passed');
  answers['endpoint-0'] = [[link, hex + '01' + '00'.repeat(11)]];
  assert.equal((await replay(name, structuredClone(answers))).status, 'inconclusive');
});

test('TMO-01 sibling cases answer from the SRT endpoint once its group socket is known', async () => {
  const name = 'rx-sibling-keepalive-bare';
  const answers = example(name);
  const peer = ['127.0.0.1', 40000] as const;
  answers['sibling-1'] = [...answers['sibling-1'], ['endpoint', srtPacket(100).toString('hex'), 0, peer]];
  const outcome = await replay(name, answers);
  assert.equal(outcome.status, 'passed', outcome.detail);
  const answered = outcome.trace?.filter((event) => event.action === 'send' && event.link === 'endpoint');
  assert.equal(answered?.length, 4);
  assert.deepEqual(answered?.[0].action === 'send' && answered[0].peer, peer);
  const quiet = await replay(name, example(name));
  assert.equal(quiet.trace?.filter((event) => event.action === 'send' && event.link === 'endpoint').length, 0);
});
