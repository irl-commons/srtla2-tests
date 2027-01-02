import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyRuntimeReport } from '../scripts/ci-runtime.ts';
import type { RuntimeProfile } from '../scripts/ci-runtime.ts';
import { hostVetoed, pairRecords, runs, summary, withTimingGuard } from '../src/live.ts';
import type { CaseRuns } from '../src/live.ts';
import { assess, FixtureReplay, Inconclusive } from '../src/oracle.ts';
import type { Answer, Outcome, SelfCheck } from '../src/oracle.ts';
import { profileReport } from '../src/report.ts';
import { testsIdentity } from '../src/results.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';
import { srtPacket } from '../src/wire.ts';

const examples: Record<string, SelfCheck> = JSON.parse(
  readFileSync(new URL('answers.json', import.meta.url), 'utf8'),
);
const example = (name: string) => structuredClone(examples[name].answers) as Record<string, Answer[]>;
const fixture = (name: string) => suite.find((item) => item.name === name)!;
const play = (name: string, answers: Record<string, Answer[]>, options = {}) =>
  assess(fixture(name), new FixtureReplay(answers), vectors, options);

test('FMT-03 pairs compare the reactions that the live summary keeps', () => {
  const arm = (reaction: Outcome['reaction']): Pick<CaseRuns, 'rounds'> => ({
    rounds: Array.from({ length: runs }, () => summary({ status: 'passed', detail: 'raw', reaction })),
  });
  const byName = new Map([
    ['tx-ngp-bare-reaction', arm({ kind: 'REG1', delay_seconds: 0.02 })],
    ['tx-ngp-padded-reaction', arm({ kind: 'none' })],
  ]);
  const [pair] = pairRecords(byName).filter((record) => record.case === 'tx-ngp-padding');
  assert.deepEqual(pair.rounds.map((round) => round.status), ['failed', 'failed', 'failed']);
});

test('the REG_ERR pair gives FMT-03 its verdict from the signals that the live summary keeps', () => {
  const arm = (reaction: Outcome['reaction']): Pick<CaseRuns, 'rounds'> => ({
    rounds: Array.from({ length: runs }, () => summary({ status: 'passed', detail: 'raw', reaction })),
  });
  const refused = { kind: 'none', keepalive: true, accepts_reg2: true } as const;
  const pair = (padded: Outcome['reaction']) => pairRecords(new Map([
    ['tx-regerr-bare-reaction', arm(refused)], ['tx-regerr-padded-reaction', arm(padded)],
  ]));
  const [same] = pair(refused);
  assert.deepEqual([same.case, same.rules, same.rounds.map((round) => round.status)],
    ['tx-regerr-padding', ['FMT-03'], ['passed', 'passed', 'passed']]);
  const [other] = pair({ ...refused, keepalive: false });
  assert.deepEqual(other.rounds.map((round) => round.status), ['failed', 'failed', 'failed']);
});

test('a measured absence is vetoed by host timing like a pass', () => {
  const absent: Outcome = { status: 'not applicable', detail: 'no repeat' };
  assert.equal(withTimingGuard(absent, 51_000_000).reason, 'event_loop_delay');
  assert.equal(withTimingGuard(absent, 49_000_000).status, 'not applicable');
});

test('REG-14 needs one observed second after the unanswered REG1', async () => {
  const name = 'tx-reg1-move-wait';
  const probe = vectors.reg2.toString('hex');
  const answers: Record<string, Answer[]> = {
    'candidate-0': [['a', probe, 0.01], ['b', probe, 0.02]],
    'after-eligible-probes': [],
    'wait-unanswered-reg1': [['a', vectors.reg1.toString('hex'), 7.9]],
  };
  const outcome = await play(name, answers);
  assert.equal(outcome.status, 'inconclusive', outcome.detail);
  assert.equal(outcome.label, 'one second after the unanswered REG1 inside the window');
});

test('REG-14 phase cases read not exercised when REG1 comes before the REG_NGP release', async () => {
  const name = 'tx-reg1-phase-055ms';
  const answers = example(name);
  answers['before-release'] = [['a', vectors.reg1.toString('hex'), 0.01]];
  const outcome = await play(name, answers);
  assert.equal(outcome.reason, 'not_exercised');
});

test('REG-02 new-id-late is not ruled out when the startup read already changed the Sender ID', async () => {
  const name = 'tx-attempt-new-id-late';
  const answers = example(name);
  const [initial] = answers['startup-0'];
  const other = '9200' + 'ab'.repeat(256);
  answers['startup-0'] = [[initial[0], other, 0.005, ...initial.slice(3)] as unknown as Answer, initial];
  answers['attempt-transition'] = [['b', initial[1], 1.1]];
  const outcome = await play(name, { 'startup-0': answers['startup-0'], 'attempt-transition': answers['attempt-transition'] });
  assert.notEqual(outcome.status, 'not applicable', outcome.detail);
});

test('REG-12 counts the datagram sent into the interruption', async () => {
  const name = 'tx-replacement-socket-reg2-first';
  const answers = example(name);
  const replacement = ['127.0.0.2', 14003] as const;
  answers['resume-0'] = [['a', srtPacket(780).toString('hex'), 0.1, replacement] as unknown as Answer];
  const outcome = await play(name, answers);
  assert.equal(outcome.status, 'failed', outcome.detail);
});

test('KA-02 ignores a REG3 that arrived before the control went out', async () => {
  const name = 'rx-ka-keepalive-bare';
  const control = await assess(
    { ...fixture(name), control: undefined, play: fixture(name).control! },
    new FixtureReplay(examples[name].controlAnswers!), vectors,
  );
  const answers = example(name);
  answers.probe = [['a', '9202', -0.05]];
  assert.equal((await play(name, answers, { control })).status, 'inconclusive');
  answers.probe = [['a', '9202' + '00'.repeat(30), 0.2]];
  const padded = await play(name, answers, { control });
  assert.equal(padded.status, 'failed', padded.detail);
  const reg2Sends = (outcome: Outcome) =>
    outcome.trace?.filter((event) => event.action === 'send' && event.link === 'a' && event.bytes.startsWith('9201')).length;
  assert.equal(reg2Sends(control), reg2Sends(padded), 'the no-stimulus control repeats the same-link REG2 like the trial');
});

test('a runtime report must carry its row labels from the runner through to the shard', () => {
  const profile = { name: 'BELABOX_srtla', role: 'receiver', commit: '37862da3d0c13b46956efd3f88877053293d97d6' } as const;
  const identity = testsIdentity('https://github.com/example/tests', 'a'.repeat(40));
  const missing: Outcome = { status: 'inconclusive', reason: 'missing_witness', detail: 'no ACK', label: 'a typed ACK to inspect' };
  const cases: CaseRuns[] = suite.filter((item) => item.role === 'receiver').map(({ name, rules, control }) => ({
    case: name,
    rules,
    rounds: Array.from({ length: runs }, (): Outcome => ({
      ...(name === 'rx-ack-tenth-packet-trigger' ? { status: 'failed', detail: 'wrong type', failedRule: rules[0] }
        : name === 'rx-ack-repeats' ? missing
          : { status: 'passed', detail: '' }),
      ...(control ? { control: { status: 'passed', detail: '' } } : {}),
    })),
  }));
  const report = profileReport(profile, cases, identity, '2026-12-05');
  assert.deepEqual(report.labels.map(({ rule, label }) => [rule, label]), [['ACK-01', 'blocked']]);
  const runtime = { id: profile.name, role: profile.role, commit: profile.commit } as RuntimeProfile;
  assert.deepEqual(verifyRuntimeReport(runtime, identity, JSON.stringify(report)).labels, report.labels);
  const { labels: _, ...unlabelled } = report;
  assert.throws(() => verifyRuntimeReport(runtime, identity, JSON.stringify(unlabelled)), /row labels/);
});

test('FMT-03 leaves the pair open when host timing vetoed an arm', () => {
  const arm = (reaction: Outcome['reaction']): Pick<CaseRuns, 'rounds'> => ({
    rounds: Array.from({ length: runs }, () =>
      summary(withTimingGuard({ status: 'passed', detail: 'raw', reaction }, 900_000_000))),
  });
  const byName = new Map([
    ['tx-ngp-bare-reaction', arm({ kind: 'REG1', delay_seconds: 0.02 })],
    ['tx-ngp-padded-reaction', arm({ kind: 'none' })],
  ]);
  const [pair] = pairRecords(byName).filter((record) => record.case === 'tx-ngp-padding');
  assert.ok(pair.rounds.every((round) => round.status === 'inconclusive'), JSON.stringify(pair.rounds));
});

// A transport whose queued sends take time to leave, as on the loopback wire.
class QueuedReplay extends FixtureReplay {
  async flush(): Promise<void> {
    (this as unknown as { now: number }).now += 0.01;
  }
}

test('KA-02 times the REG2 control from when it leaves, after the probe', async () => {
  const name = 'rx-ka-keepalive-bare';
  const control = await assess(
    { ...fixture(name), control: undefined, play: fixture(name).control! },
    new FixtureReplay(examples[name].controlAnswers!), vectors,
  );
  const answers = example(name);
  answers.probe = [['a', '9202', -0.005]];
  const outcome = await assess(fixture(name), new QueuedReplay(answers), vectors, { control });
  assert.equal(outcome.status, 'inconclusive', outcome.detail);
});

test('REG-02 new-id-late counts a startup REG2 with another Sender ID', async () => {
  const name = 'tx-attempt-new-id-late';
  const answers = example(name);
  const [initial] = answers['startup-0'];
  const probe = '9201' + 'ab'.repeat(256);
  answers['startup-0'] = [initial, [initial[0], probe, 0.01, ...initial.slice(3)] as unknown as Answer];
  answers['attempt-transition'] = [['b', initial[1], 1.1]];
  const outcome = await play(name, { 'startup-0': answers['startup-0'], 'attempt-transition': answers['attempt-transition'] });
  assert.notEqual(outcome.status, 'not applicable', outcome.detail);
  // A probe before the first REG1 belongs to the same attempt, whatever its Sender ID.
  const before = [[initial[0], probe, 0.001, ...initial.slice(3)] as unknown as Answer, initial];
  const same = await play(name, { 'startup-0': before, 'attempt-transition': [['b', initial[1], 1.1]] });
  assert.equal(same.status, 'not applicable', same.detail);
});

test('TMO-01 sibling cases answer the socket that forwarded the probe, not a later stranger', async () => {
  const name = 'rx-sibling-keepalive-bare';
  const answers = example(name);
  const forwarder = ['127.0.0.1', 40000] as const;
  const stranger = ['127.0.0.1', 41000] as const;
  answers['sibling-1'] = [...answers['sibling-1'], ['endpoint', srtPacket(100).toString('hex'), 0, forwarder]];
  answers['sibling-2'] = [...answers['sibling-2'], ['endpoint', srtPacket(5).toString('hex'), 0.01, stranger]];
  const outcome = await play(name, answers);
  const peers = outcome.trace?.flatMap((event) =>
    event.action === 'send' && event.link === 'endpoint' ? [event.peer] : []);
  assert.deepEqual(peers, Array.from({ length: 4 }, () => forwarder));
});

test('TMO-07 names a missing KEEPALIVE answer apart from other missing answers', async () => {
  const name = 'rx-control-response-time';
  const answers = example(name);
  answers.keepalive = [];
  const outcome = await play(name, answers);
  assert.equal(outcome.label, 'a KEEPALIVE answer to time', outcome.detail);
});

test('every case that needs another rule names the packets that rule governs', () => {
  for (const item of suite.filter((entry) => entry.needs?.length)) {
    assert.ok(item.neededPackets?.length, item.name);
  }
});

test('TMO-05 fails the group only on a REG_NGP that arrived before the 10-second floor', async () => {
  const name = 'rx-group-reg2-10s';
  const at = async (offset: number) => {
    const answers = example(name);
    answers['group-check'] = [['a', '9211', offset]];
    return play(name, answers);
  };
  const early = await at(0.1);
  assert.equal(early.status, 'failed', early.detail);
  const late = await at(0.6);
  assert.equal(late.status, 'inconclusive', late.detail);
  assert.equal(late.label, 'a REG_NGP before the 10-second floor');
});

test('an observation that the harness spoiled stays inconclusive, so that it is run again', async () => {
  const observation = fixture('rx-unused-group-limit');
  const spoiled = await assess({ ...observation, play: async () => { throw new Inconclusive('Loopback socket error', 'transport_error'); } },
    new FixtureReplay({}), vectors);
  assert.equal(spoiled.status, 'inconclusive');
  assert.equal(spoiled.reason, 'transport_error');
  assert.ok(hostVetoed(spoiled));
  const clean = await assess({ ...observation, play: async (s) => { s.note('seen'); } }, new FixtureReplay({}), vectors);
  assert.equal(clean.status, 'observation');
});
