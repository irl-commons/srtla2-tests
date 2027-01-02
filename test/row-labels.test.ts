import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CaseRuns } from '../src/live.ts';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Answer, Outcome, SelfCheck, Status } from '../src/oracle.ts';
import { formatLabels, labelsFor, rowsFor, testsIdentity } from '../src/results.ts';
import type { RowLabel } from '../src/results.ts';
import { vectors } from '../src/spec.ts';
import { reactionTolerance, reactionVerdict, suite } from '../src/suite.ts';
import { summary } from '../src/live.ts';

const examples: Record<string, SelfCheck> = JSON.parse(
  readFileSync(new URL('answers.json', import.meta.url), 'utf8'),
);
const example = (name: string) => structuredClone(examples[name].answers) as Record<string, Answer[]>;
const fixture = (name: string) => suite.find((item) => item.name === name)!;

const sender = { name: 'BELABOX_srtla', role: 'sender', commit: '37862da3d0c13b46956efd3f88877053293d97d6' } as const;
const receiver = { ...sender, role: 'receiver' } as const;
const date = '2026-12-05';
const identity = testsIdentity('https://github.com/example/tests', 'a'.repeat(40));

function runsOf(name: string, rules: string[], rounds: Partial<Outcome>[]): CaseRuns {
  return { case: name, rules, rounds: rounds.map((round) => ({ status: 'passed' as Status, detail: '', ...round })) };
}
const three = (round: Partial<Outcome>) => [round, round, round];
const labelled = (profile: typeof sender | typeof receiver, cases: CaseRuns[]) => {
  const rows = rowsFor(profile, cases, date);
  return { rows, labels: labelsFor(profile, cases, rows) };
};

test('a row whose only open cases are not testable is not observable', () => {
  const { rows, labels } = labelled(sender, [
    runsOf('measured', ['TMO-01'], three({})),
    runsOf('unobservable', ['TMO-01'], three({ status: 'not testable' })),
  ]);
  assert.equal(rows[0].verdict, 'inconclusive');
  assert.deepEqual(labels.map(({ rule, label }) => [rule, label]), [['TMO-01', 'not observable']]);
});

test('a row stays unlabelled when a measurable case is still open', () => {
  const { labels } = labelled(sender, [
    runsOf('unobservable', ['TMO-01'], three({ status: 'not testable' })),
    runsOf('open', ['TMO-01'], three({ status: 'inconclusive', reason: 'missing_witness' })),
  ]);
  assert.deepEqual(labels, []);
});

test('exits and absent conditions read not exercised, with the earliest exit', () => {
  const exited = (at: number): Partial<Outcome> => ({
    status: 'inconclusive', reason: 'program_exited', exit: { at_seconds: at, step: 'all-links-silent' },
  });
  const { rows, labels } = labelled(sender, [
    runsOf('pass', ['REG-18', 'REG-03'], three({})),
    runsOf('recovery', ['REG-18'], [exited(14.2), exited(13.9), exited(14.1)]),
    runsOf('repeat', ['ERR-03'], three({ status: 'not applicable' })),
    runsOf('repeat-2', ['ERR-03'], three({ status: 'not applicable' })),
  ]);
  assert.deepEqual(rows.map(({ rule, verdict }) => [rule, verdict]), [
    ['REG-18', 'inconclusive'], ['REG-03', 'pass'], ['ERR-03', 'inconclusive'],
  ]);
  assert.deepEqual(labels.map(({ rule, label, exits_after_seconds }) => [rule, label, exits_after_seconds]), [
    ['REG-18', 'not exercised', 13.9], ['ERR-03', 'not exercised', undefined],
  ]);
});

test('a not applicable case leaves the row to the cases that applied', () => {
  const { rows, labels } = labelled(sender, [
    runsOf('tx-reg1-timer-retry-spacing', ['ERR-03'], three({ status: 'not applicable' })),
    runsOf('tx-reg2-timer-retry-spacing', ['ERR-03'], three({})),
  ]);
  assert.deepEqual(rows.map(({ verdict }) => verdict), ['pass']);
  assert.deepEqual(labels, []);
});

test('a control that did not take the stimulus reads not exercised', () => {
  const { labels } = labelled(sender, [
    runsOf('tx-bare-ngp', ['REG-06'], three({
      status: 'inconclusive', reason: 'control_unavailable',
      control: { status: 'inconclusive', detail: '', reason: 'not_exercised' },
    })),
  ]);
  assert.deepEqual(labels.map(({ label }) => label), ['not exercised']);
});

test('a case without the packet a failed rule should have sent is blocked by that rule', () => {
  const missing = (label: string) => three({ status: 'inconclusive', reason: 'missing_witness', label });
  const { rows, labels } = labelled(receiver, [
    runsOf('rx-ack-tenth-packet-trigger', ['ACK-02'], three({ status: 'failed' })),
    runsOf('rx-ack-repeats', ['ACK-01'], missing('a typed ACK to inspect')),
    runsOf('rx-ack-reserved', ['FMT-05'], missing('an ACK to inspect')),
    runsOf('rx-keepalive-clock', ['FMT-07'], missing('current-clock control answer')),
  ]);
  assert.deepEqual(rows.map(({ rule, verdict }) => [rule, verdict]), [
    ['ACK-02', 'fail'], ['ACK-01', 'inconclusive'], ['FMT-05', 'inconclusive'], ['FMT-07', 'inconclusive'],
  ]);
  assert.deepEqual(labels.map(({ rule, label, blocked_by }) => [rule, label, blocked_by]), [
    ['ACK-01', 'blocked', ['ACK-02']], ['FMT-05', 'blocked', ['ACK-02']],
  ]);
  const passing = labelled(receiver, [
    runsOf('rx-ack-tenth-packet-trigger', ['ACK-02'], three({})),
    runsOf('rx-ack-repeats', ['ACK-01'], missing('a typed ACK to inspect')),
  ]);
  assert.deepEqual(passing.labels, []);
  const keepalive = labelled(receiver, [
    runsOf('rx-ka-keepalive-timestamp', ['KA-02'], three({ status: 'failed' })),
    runsOf('rx-keepalive-echo', ['KA-03'], missing('an answer to compare with the KEEPALIVE')),
    runsOf('rx-keepalive-clock', ['FMT-07'], missing('current-clock control answer')),
    runsOf('rx-control-response-time', ['TMO-07'], missing('a KEEPALIVE answer to time')),
  ]);
  assert.deepEqual(keepalive.labels.map(({ rule, label, blocked_by }) => [rule, label, blocked_by]), [
    ['KA-03', 'blocked', ['KA-02']], ['FMT-07', 'blocked', ['KA-02']], ['TMO-07', 'blocked', ['KA-02']],
  ]);
  // A packet that the failed rule does not govern is missing for another reason.
  const offer = labelled(receiver, [
    runsOf('rx-ka-keepalive-timestamp', ['KA-02'], three({ status: 'failed' })),
    runsOf('rx-control-response-time', ['TMO-07'], missing('a matching offer to time or use for registration')),
  ]);
  assert.deepEqual(offer.labels, []);
});

test('a rule whose cases do not apply to the profile has no row', () => {
  const external = suite.find((item) => item.external && item.role === 'sender')!;
  const cases = [runsOf(external.name, [...external.rules], three({ status: 'not applicable' }))];
  assert.deepEqual(rowsFor({ ...sender, srt_endpoint: 'internal', srt_input: 'internal' }, cases, date), []);
  assert.equal(rowsFor(sender, cases, date).length, external.rules.length);
});

test('labels name inconclusive rows of the results beside them, and nothing else', () => {
  const { rows, labels } = labelled(receiver, [
    runsOf('rx-ack-tenth-packet-trigger', ['ACK-02'], three({ status: 'failed' })),
    runsOf('rx-ack-repeats', ['ACK-01'],
      three({ status: 'inconclusive', reason: 'missing_witness', label: 'a typed ACK to inspect' })),
  ]);
  const digest = 'b'.repeat(64);
  const parsed = JSON.parse(formatLabels(identity, digest, rows, labels));
  assert.equal(parsed.results_sha256, digest);
  assert.deepEqual(parsed.labels, [
    { program: 'BELABOX_srtla', role: 'receiver', rule: 'ACK-01', label: 'blocked', blocked_by: ['ACK-02'] },
  ]);
  const [label] = labels;
  const bads: RowLabel[] = [
    { ...label, rule: 'ACK-02' },
    { ...label, label: 'not observable' },
    { ...label, blocked_by: ['ACK-05'] },
    { ...label, blocked_by: [] },
    { ...label, label: 'not exercised', blocked_by: undefined, exits_after_seconds: -1 },
    { ...label, program: 'other' },
  ];
  for (const bad of bads) assert.throws(() => formatLabels(identity, digest, rows, [bad]), /Invalid or duplicate row label/);
  assert.throws(() => formatLabels(identity, digest, rows, [label, label]), /Invalid or duplicate row label/);
  assert.throws(() => formatLabels(identity, 'x', rows, labels), /digest/);
});

test('FMT-03 compares what the sender did after bare and padded REG_NGP', () => {
  const arm = (reaction?: Outcome['reaction'], status: Status = 'passed'): Outcome =>
    ({ status, detail: '', ...(reaction ? { reaction } : {}) });
  const quick = arm({ kind: 'REG1', delay_seconds: 0.02 });
  assert.equal(reactionVerdict(quick, arm({ kind: 'REG1', delay_seconds: 0.02 + reactionTolerance })).status, 'passed');
  assert.equal(reactionVerdict(quick, arm({ kind: 'REG1', delay_seconds: 0.03 + reactionTolerance })).status, 'failed');
  assert.equal(reactionVerdict(quick, arm({ kind: 'none' })).status, 'failed');
  assert.equal(reactionVerdict(arm({ kind: 'none' }), arm({ kind: 'none' })).status, 'passed');
  const open = reactionVerdict(quick, arm(undefined, 'inconclusive'));
  assert.equal(open.status, 'inconclusive');
  assert.equal(open.reason, 'missing_witness');
  assert.equal(reactionVerdict(arm(undefined, 'not applicable'), arm(undefined, 'not applicable')).status, 'not applicable');
  assert.match(reactionVerdict(quick, arm({ kind: 'none' })).detail, /Bare: REG1 after 0.02 s. Padded: no REG1/);
});

test('a reaction arm records the first REG1 after its REG_NGP', async () => {
  const name = 'tx-ngp-padded-reaction';
  const outcome = await assess(fixture(name), new FixtureReplay(example(name)), vectors);
  assert.deepEqual(outcome.reaction, { kind: 'REG1', delay_seconds: 0.02 });
  const silent = example(name);
  silent['ngp-reaction'] = [];
  assert.deepEqual((await assess(fixture(name), new FixtureReplay(silent), vectors)).reaction, { kind: 'none' });
});

test('FMT-03 compares the registration and the liveness of the link after bare and padded REG_ERR', () => {
  const arm = (kind: 'REG1' | 'none', keepalive: boolean, accepts_reg2: boolean): Outcome => ({
    status: 'passed', detail: '', reaction: { kind, keepalive, accepts_reg2 },
  });
  const bare = arm('none', true, true);
  assert.equal(reactionVerdict(bare, arm('none', true, true)).status, 'passed');
  assert.equal(reactionVerdict(arm('REG1', false, false), arm('REG1', false, false)).status, 'passed');
  // Each signal alone decides.
  for (const padded of [arm('REG1', true, true), arm('none', false, true), arm('none', true, false)]) {
    const outcome = reactionVerdict(bare, padded);
    assert.equal(outcome.status, 'failed', outcome.detail);
    assert.equal(outcome.failedRule, 'FMT-03');
    assert.equal(reactionVerdict(padded, bare).status, 'failed');
  }
  assert.equal(
    reactionVerdict(bare, arm('REG1', false, false)).detail,
    'Bare: no REG1, KEEPALIVE, REG2 accepted. Padded: REG1, no KEEPALIVE, REG2 not accepted',
  );
});

test('a refusal arm records REG1, KEEPALIVE and the accepted REG2 after its REG_ERR', async () => {
  for (const [name, refusal] of [['tx-regerr-bare-reaction', '9210'], ['tx-regerr-padded-reaction', '9210' + '00'.repeat(30)]]) {
    const outcome = await assess(fixture(name), new FixtureReplay(example(name)), vectors);
    assert.deepEqual(outcome.reaction, { kind: 'none', keepalive: true, accepts_reg2: true });
    const sent = outcome.trace?.flatMap((event) => (event.action === 'send' ? [event.bytes] : []));
    assert.equal(sent?.length, 2);
    assert.equal(sent?.[0], refusal);
    const silent = { ...example(name), 'regerr-reaction': [], 'reg2-after-regerr': [] };
    assert.deepEqual((await assess(fixture(name), new FixtureReplay(silent), vectors)).reaction,
      { kind: 'none', keepalive: false, accepts_reg2: false });
    const again = new FixtureReplay({ ...silent, 'regerr-reaction': [['a', vectors.reg1.toString('hex'), 0.8]] });
    assert.deepEqual((await assess(fixture(name), again, vectors)).reaction,
      { kind: 'REG1', keepalive: false, accepts_reg2: false });
  }
});

test('ERR-03 is not applicable without a repeat on a link', async () => {
  const name = 'tx-reg1-timer-retry-spacing';
  const answers = example(name);
  answers['unanswered-registration'] = [];
  const outcome = await assess(fixture(name), new FixtureReplay(answers), vectors);
  assert.equal(outcome.status, 'not applicable');
  assert.equal(outcome.label, 'no repeat of the same unanswered registration on one link');
  const exited = await assess(fixture(name), new FixtureReplay(answers), vectors, {
    running: () => false, exitedAt: () => 6,
  });
  assert.equal(exited.reason, 'program_exited');
});

test('REG-02 new-id-late is not applicable while later REG1s keep the first Sender ID', async () => {
  const name = 'tx-attempt-new-id-late';
  const answers = example(name);
  const [first] = answers['startup-0'];
  answers['attempt-transition'] = [['b', first[1], 1.1]];
  const outcome = await assess(fixture(name), new FixtureReplay({ 'startup-0': answers['startup-0'], 'attempt-transition': answers['attempt-transition'] }), vectors);
  assert.equal(outcome.status, 'not applicable', outcome.detail);
  answers['attempt-transition'] = [];
  const silent = await assess(fixture(name), new FixtureReplay(answers), vectors);
  assert.equal(silent.status, 'inconclusive');
  assert.equal(silent.reason, 'missing_witness');
});

test('REG-14 passes an unanswered REG1 that stays put while the other link works', async () => {
  const name = 'tx-reg1-move-wait';
  const answers = example(name);
  const probe: Answer = ['b', vectors.reg2.toString('hex'), 0.4];
  answers['wait-unanswered-reg1'] = [answers['wait-unanswered-reg1'][0], probe];
  const play = (options = {}) => assess(fixture(name), new FixtureReplay(structuredClone(answers)), vectors, options);
  assert.equal((await play()).status, 'passed');
  assert.equal((await play({ running: () => false, exitedAt: () => 5 })).status, 'passed');
  const early = await play({ running: () => false, exitedAt: () => 0.5 });
  assert.equal(early.reason, 'program_exited');
  answers['wait-unanswered-reg1'] = [answers['wait-unanswered-reg1'][0]];
  const unproven = await play();
  assert.equal(unproven.status, 'inconclusive');
  assert.equal(unproven.label, 'traffic on the second link, or a move of the unanswered REG1 to it');
});

test('REG-14 phase cases pass when the REG1 does not move', async () => {
  const name = 'tx-reg1-phase-055ms';
  const answers = example(name);
  answers['unanswered-reg1'] = [answers['unanswered-reg1'][0]];
  assert.equal((await assess(fixture(name), new FixtureReplay(answers), vectors)).status, 'passed');
});

test('a sender that opens with REG1 leaves the REG_NGP probe cases not exercised', async () => {
  const name = 'tx-bare-ngp';
  const opening: Answer = ['a', vectors.reg1.toString('hex'), 0.1];
  const control = await assess(
    { ...fixture(name), control: undefined, play: fixture(name).control! },
    new FixtureReplay({ start: [opening] }), vectors,
  );
  assert.equal(control.reason, 'not_exercised');
  const trial = await assess(fixture(name), new FixtureReplay({}), vectors, { control });
  assert.equal(trial.reason, 'control_unavailable');
  assert.equal(trial.control?.reason, 'not_exercised');
  const phase = 'tx-reg1-phase-055ms';
  const answers = example(phase);
  answers['start-0'] = [['a', vectors.reg1.toString('hex'), 0.01]];
  const outcome = await assess(fixture(phase), new FixtureReplay(answers), vectors);
  assert.equal(outcome.reason, 'not_exercised');
  const arm = 'tx-ngp-padded-reaction';
  const reaction = await assess(fixture(arm), new FixtureReplay({
    start: [opening], 'ngp-reaction': [['a', vectors.reg1.toString('hex'), 0.9]],
  }), vectors);
  assert.deepEqual(reaction.reaction, { kind: 'REG1', delay_seconds: 0.9 });
});

test('a measured observation gets an inconclusive row labelled measured, with each trial\'s counts', async () => {
  const name = 'rx-reg-burst';
  const outcome = await assess(fixture(name), new FixtureReplay(example(name)), vectors);
  assert.equal(outcome.status, 'observation');
  assert.equal(outcome.measurement?.sent, 2000);
  const kept = summary(outcome);
  const { rows, labels } = labelled(receiver, [{ case: name, rules: ['SEC-06'], observe: true, rounds: [kept, kept, kept] }]);
  assert.deepEqual(rows.map(({ rule, verdict }) => [rule, verdict]), [['SEC-06', 'inconclusive']]);
  assert.equal(labels.length, 1);
  assert.equal(labels[0].label, 'measured');
  assert.deepEqual(labels[0].measurements?.map((m) => [m.sent, m.answered, m.drops_from_second, m.answered_after_pause]),
    Array.from({ length: 3 }, () => [2000, 100, 0, true]));
  const written = JSON.parse(formatLabels(identity, 'f'.repeat(64), rows, labels));
  assert.deepEqual(written.labels[0].measurements, labels[0].measurements);
});

test('other observations still get no row', () => {
  const { rows } = labelled(receiver, [{ case: 'rx-unused-group-limit', rules: ['SEC-04'], observe: true,
    rounds: three({ status: 'observation' }) as Outcome[] }]);
  assert.deepEqual(rows, []);
});

test('measurements belong only to the measured label and must be whole counts', () => {
  const row = { program: receiver.name, role: receiver.role, commit: receiver.commit, rule: 'SEC-06', verdict: 'inconclusive' as const, runs: 3, date };
  const good = { sent: 2000, answered: 2000, drops_from_second: null, answered_after_pause: true, slow_seconds: [] };
  const base = { program: receiver.name, role: receiver.role, rule: 'SEC-06' } as const;
  assert.doesNotThrow(() => formatLabels(identity, 'f'.repeat(64), [row], [{ ...base, label: 'measured', measurements: [good] }]));
  assert.doesNotThrow(() => formatLabels(identity, 'f'.repeat(64), [row], [{ ...base, label: 'measured', measurements: [good], exits_after_seconds: 3 }]));
  for (const bad of [
    { ...base, label: 'measured' },
    { ...base, label: 'not exercised', measurements: [good] },
    { ...base, label: 'measured', measurements: [] },
    { ...base, label: 'measured', measurements: [{ ...good, answered: -1 }] },
    { ...base, label: 'measured', measurements: [{ ...good, extra: 1 }] },
  ]) {
    assert.throws(() => formatLabels(identity, 'f'.repeat(64), [row], [bad as RowLabel]), /row label/, JSON.stringify(bad));
  }
});

test('a measured row keeps the counts of the trials that finished and gives the earliest exit', () => {
  const measurement = { sent: 2000, answered: 2000, drops_from_second: null, answered_after_pause: true, slow_seconds: [] };
  const ok = { status: 'observation' as Status, measurement };
  const exited = (at: number) => ({ status: 'inconclusive' as Status, reason: 'program_exited' as const, exit: { at_seconds: at, step: 'burst-10' } });
  const withExit = { ...runsOf('rx-reg-burst', ['SEC-06'], [ok, exited(3), ok]), observe: true };
  const { labels } = labelled(receiver, [withExit]);
  assert.deepEqual(labels.map(({ rule, label, exits_after_seconds, measurements }) => [rule, label, exits_after_seconds, measurements?.length]),
    [['SEC-06', 'measured', 3, 2]]);
  const allExited = { ...runsOf('rx-reg-burst', ['SEC-06'], [exited(4), exited(3), exited(5)]), observe: true };
  assert.deepEqual(labelled(receiver, [allExited]).labels.map(({ rule, label, exits_after_seconds, measurements }) =>
    [rule, label, exits_after_seconds, measurements]), [['SEC-06', 'not exercised', 3, undefined]]);
  const none = labelsFor(receiver, [{ ...runsOf('rx-reg-burst', ['SEC-06'], []), observe: true }],
    [{ program: receiver.name, role: receiver.role, commit: receiver.commit, rule: 'SEC-06', verdict: 'inconclusive', runs: 3, date }]);
  assert.deepEqual(none, []);
});
