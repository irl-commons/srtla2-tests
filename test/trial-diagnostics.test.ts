import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { extraAttemptsPerCase, retriesPerProfile, runs, withTimingGuard } from '../src/live.ts';
import type { CaseRuns } from '../src/live.ts';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { Outcome } from '../src/oracle.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';
import { diagnosticsFor, verifyProfileTrials } from '../src/trials.ts';

const profile = { program: 'example_program', role: 'sender' } as const;
const cases = suite.filter(({ role }) => role === profile.role);
const passing: Outcome = { status: 'passed', detail: 'raw program output' };

function fixture() {
  const rounds: CaseRuns[] = cases.map(({ name, rules, control }) => ({
    case: name,
    rules,
    rounds: Array.from({ length: runs }, () => ({
      ...withTimingGuard(passing, 49_000_000),
      ...(control ? { control: { status: 'passed', detail: 'raw control output' } } : {}),
    })),
  }));
  return diagnosticsFor(profile, rounds);
}

test('trial diagnostics keep the measured delay and distinguish a veto from a missing witness', () => {
  const vetoed = withTimingGuard(passing, 51_000_000);
  const missing: Outcome = { status: 'inconclusive', reason: 'missing_witness', detail: 'raw packet evidence' };
  assert.equal(vetoed.status, 'inconclusive');
  assert.equal(vetoed.reason, 'event_loop_delay');
  assert.equal(vetoed.maxEventLoopDelayNs, 51_000_000);
  assert.equal(withTimingGuard(passing, 50_000_000).status, 'passed');
  assert.equal(withTimingGuard(passing).maxEventLoopDelayNs, undefined);
  assert.deepEqual(withTimingGuard(missing, 51_000_000), { ...missing, maxEventLoopDelayNs: 51_000_000 });
});

test('a missing witness from an exited program reports the observed exit', async () => {
  const test = cases.find(({ name }) => name === 'tx-reg1-length')!;
  const outcome = await assess(test, new FixtureReplay({ start: [] }), vectors, { running: () => false });
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.reason, 'program_exited');
});

test('an observation from an exited program notes the exit and stays a valid diagnostic', async () => {
  const test = cases.find(({ name }) => name === 'tx-without-ack')!;
  const { answers } = JSON.parse(readFileSync(new URL('answers.json', import.meta.url), 'utf8'))[test.name];
  const outcome = await assess(test, new FixtureReplay(answers), vectors, { running: () => false, exitedAt: () => 3 });
  assert.equal(outcome.status, 'observation');
  assert.equal(outcome.exit, undefined);
  assert.match(outcome.detail, /Program exited/);
  const source = fixture();
  const diagnostics = diagnosticsFor(profile, cases.map(({ name, rules }) => ({
    case: name, rules, rounds: source.cases[name].map((trial) => (name === test.name ? outcome : {
      status: trial.status, detail: '', ...(trial.control ? { control: { status: 'passed', detail: '' } } : {}),
    })),
  })) as CaseRuns[]);
  assert.equal(verifyProfileTrials(profile, diagnostics).cases[test.name][0].exit_seconds, null);
});

test('trial diagnostics project only safe fields and retain fresh control timing', () => {
  const source = fixture();
  const name = cases.find(({ control }) => control)!.name;
  const trial = source.cases[name][0];
  const contaminated = {
    ...source,
    cases: { ...source.cases, [name]: [{
      ...trial, trace: 'raw packet evidence', control: { ...trial.control, detail: '/private/path' },
    }, ...source.cases[name].slice(1)] },
  };
  const safe = verifyProfileTrials(profile, contaminated);
  assert.deepEqual(safe, source);
  assert.deepEqual(safe.cases[name][0].control, {
    status: 'passed', reason: null, max_event_loop_delay_ns: null,
    label: null, detail: null, step: null, exit_seconds: null, exit_step: null,
  });
  assert.doesNotMatch(JSON.stringify(safe), /raw |private/);
});

test('trial diagnostics reject missing trials, invalid codes and incompatible delays', () => {
  const source = fixture();
  const name = cases.find(({ control }) => !control)!.name;
  const casesWithoutTrial = { ...source.cases, [name]: source.cases[name].slice(1) };
  assert.throws(() => verifyProfileTrials(profile, { ...source, cases: casesWithoutTrial }), /Incomplete case/);
  for (const replacement of [
    { status: 'inconclusive', reason: 'raw program output', max_event_loop_delay_ns: null },
    { status: 'inconclusive', reason: 'event_loop_delay', max_event_loop_delay_ns: 50_000_000 },
    { status: 'passed', reason: null, max_event_loop_delay_ns: 50_000_001 },
    { status: 'passed', reason: null, max_event_loop_delay_ns: -1 },
  ]) {
    const malformed = { ...source.cases, [name]: [replacement, ...source.cases[name].slice(1)] };
    assert.throws(() => verifyProfileTrials(profile, { ...source, cases: malformed }), /Invalid trial/);
  }
});

function withAttempts(name: string, attempts: { status: Outcome['status']; delay?: number; counted: boolean }[]) {
  const source = fixture();
  const entries = attempts.map(({ status, delay, counted }) => {
    const outcome = withTimingGuard({ status, detail: '' }, delay);
    return {
      status: outcome.status,
      reason: outcome.reason ?? null,
      max_event_loop_delay_ns: outcome.maxEventLoopDelayNs ?? null,
      counted,
    };
  });
  return { ...source, cases: { ...source.cases, [name]: entries } };
}

test('trial diagnostics keep every attempt and mark the three that count', () => {
  const name = cases.find(({ control }) => !control)!.name;
  const source = fixture();
  assert.ok(Object.values(source.cases).every((trials) => trials.every((trial) => trial.counted === true)));
  const retried = withAttempts(name, [
    { status: 'passed', delay: 12_000_000, counted: true },
    { status: 'passed', delay: 51_000_000, counted: false },
    { status: 'passed', delay: 13_000_000, counted: true },
    { status: 'passed', delay: 11_000_000, counted: true },
  ]);
  const safe = verifyProfileTrials(profile, retried);
  assert.equal(safe.cases[name].length, 4);
  assert.deepEqual(safe.cases[name].map((trial) => trial.counted), [true, false, true, true]);
  assert.equal(safe.cases[name][1].reason, 'event_loop_delay');
});

test('trial diagnostics reject re-runs that break the counting rule', () => {
  const name = cases.find(({ control }) => !control)!.name;
  const clean = (counted = true) => ({ status: 'passed' as const, delay: 12_000_000, counted });
  const vetoed = (counted = false) => ({ status: 'passed' as const, delay: 51_000_000, counted });
  for (const attempts of [
    [clean(), vetoed(true), clean(), clean(false)],
    [clean(), clean(), clean(), clean(false)],
    [clean(), clean(), vetoed(), clean(), clean(false)],
    [clean(), vetoed(), clean(), clean(false)],
    [vetoed(true), vetoed(true), vetoed(true), vetoed(), vetoed(), vetoed(), vetoed()],
    [{ status: 'failed' as const, delay: 12_000_000, counted: true }, clean(), clean(), clean()],
  ]) {
    assert.throws(() => verifyProfileTrials(profile, withAttempts(name, attempts)), /Invalid case attempts|Incomplete case/);
  }
});

test('trial diagnostics reject more re-runs than the profile allows', () => {
  const source = fixture();
  const retried = cases.filter(({ control }) => !control).slice(0, retriesPerProfile + 1);
  const casesWithRetries = { ...source.cases };
  for (const { name } of retried) {
    casesWithRetries[name] = [
      { status: 'inconclusive', reason: 'event_loop_delay', max_event_loop_delay_ns: 51_000_000, counted: false },
      ...source.cases[name],
    ];
  }
  assert.throws(() => verifyProfileTrials(profile, { ...source, cases: casesWithRetries }), /Invalid case attempts/);
});

const vetoedEntry = { status: 'inconclusive', reason: 'event_loop_delay', max_event_loop_delay_ns: 51_000_000 } as const;
const cleanEntry = { status: 'passed', reason: null, max_event_loop_delay_ns: 12_000_000 } as const;

test('trial diagnostics reject a case that stopped re-running while the profile still had re-runs', () => {
  const source = fixture();
  const plain = cases.filter(({ control }) => !control);
  const early = [
    { ...cleanEntry, counted: true }, { ...vetoedEntry, counted: true }, { ...cleanEntry, counted: true },
  ];
  assert.throws(
    () => verifyProfileTrials(profile, { ...source, cases: { ...source.cases, [plain[0].name]: early } }),
    /Invalid case attempts/,
  );
  // The same early stop is valid once earlier cases have used every re-run.
  const spent = { ...source.cases };
  const per = extraAttemptsPerCase;
  const users = plain.slice(0, Math.ceil(retriesPerProfile / per));
  let left = retriesPerProfile;
  for (const { name } of users) {
    const extra = Math.min(per, left);
    left -= extra;
    spent[name] = [
      ...Array.from({ length: extra }, () => ({ ...vetoedEntry, counted: false })),
      ...source.cases[name],
    ];
  }
  const last = plain[users.length].name;
  spent[last] = early;
  assert.doesNotThrow(() => verifyProfileTrials(profile, { ...source, cases: spent }));
});

test('trial diagnostics reject a counted trial whose fresh control did not pass', () => {
  const source = fixture();
  const name = cases.find(({ control }) => control)!.name;
  const mispaired = source.cases[name].map((trial) => ({ ...trial, control: { ...vetoedEntry } }));
  assert.throws(
    () => verifyProfileTrials(profile, { ...source, cases: { ...source.cases, [name]: mispaired } }),
    /Invalid trial diagnostic/,
  );
});

test('a trial that did not pass keeps its deciding expectation and last read window', async () => {
  const test = cases.find(({ name }) => name === 'tx-reg1-length')!;
  const outcome = await assess(test, new FixtureReplay({ start: [], 'after-probe': [] }), vectors);
  assert.equal(outcome.status, 'inconclusive');
  assert.equal(outcome.label, 'a REG1 or REG2 probe during startup');
  assert.equal(outcome.step, 'start');
  const passed = await assess(test, new FixtureReplay({ start: [['a', vectors['reg1'].toString('hex')]] }), vectors);
  assert.equal(passed.status, 'passed');
  assert.equal(passed.label, undefined);
});

test('an exited program records the exit time and the read window open at that time', async () => {
  const test = cases.find(({ name }) => name === 'tx-reg1-length')!;
  const outcome = await assess(test, new FixtureReplay({ start: [] }), vectors, {
    running: () => false, exitedAt: () => 0.75,
  });
  assert.equal(outcome.reason, 'program_exited');
  assert.deepEqual(outcome.exit, { at_seconds: 0.75, step: 'start' });
  assert.equal(outcome.label, 'a REG1 or REG2 probe during startup');
  assert.match(outcome.detail, /^Program exited during the observation window\. Expected /);
});

test('trial diagnostics keep a scrubbed, bounded explanation only for trials that did not pass', () => {
  const name = cases.find(({ control }) => !control)!.name;
  const rules = cases.find((item) => item.name === name)!.rules;
  const failing: Outcome = {
    status: 'inconclusive', reason: 'program_exited', label: 'a move to /tmp/srtla-trial-x/links',
    detail: 'Expected a move. Saw "/opt/example/trial" ' + 'ab'.repeat(400), step: 'wait-unanswered-reg1',
    exit: { at_seconds: 9.25, step: 'wait-unanswered-reg1' },
  };
  const rounds: CaseRuns[] = cases.map((item) => ({
    case: item.name, rules: item.rules,
    rounds: Array.from({ length: runs }, () => item.name === name
      ? failing
      : { status: 'passed', detail: 'ignored', label: 'ignored', step: 'x', ...(item.control ? { control: passing } : {}) }),
  }));
  assert.ok(rules.length);
  const safe = verifyProfileTrials(profile, diagnosticsFor(profile, rounds));
  const trial = safe.cases[name][0];
  assert.equal(trial.label, 'a move to <path>');
  assert.match(trial.detail!, /^Expected a move\. Saw "<path>" abab/);
  assert.ok(trial.detail!.length <= 400 && trial.detail!.endsWith('…'));
  assert.equal(trial.exit_seconds, 9.25);
  assert.equal(trial.exit_step, 'wait-unanswered-reg1');
  const other = Object.entries(safe.cases).find(([key]) => key !== name)![1][0];
  assert.equal(other.label, null);
  assert.equal(other.detail, null);
  assert.doesNotMatch(JSON.stringify(safe), /\/tmp|\/opt|ignored/);
});

test('trial diagnostics reject unscrubbed paths, explanations of passed trials and stray exit fields', () => {
  const source = fixture();
  const name = cases.find(({ control }) => !control)!.name;
  const failed = { status: 'failed', reason: null, max_event_loop_delay_ns: 12_000_000, counted: true };
  for (const replacement of [
    { ...failed, detail: 'Saw /srv/x/y' },
    { ...failed, label: '' },
    { ...failed, detail: 'x'.repeat(401) },
    { ...failed, exit_seconds: 3 },
    { status: 'inconclusive', reason: 'program_exited', max_event_loop_delay_ns: null, counted: true, exit_step: 'x' },
  ]) {
    const malformed = { ...source.cases, [name]: [replacement, ...source.cases[name].slice(1)] };
    assert.throws(() => verifyProfileTrials(profile, { ...source, cases: malformed }), /Invalid trial/);
  }
  const exited = { status: 'inconclusive', reason: 'program_exited', max_event_loop_delay_ns: null, counted: true,
    label: 'x', detail: 'y', step: 'z', exit_seconds: 3.5, exit_step: 'z' };
  const valid = { ...source.cases, [name]: [exited, ...source.cases[name].slice(1)] };
  assert.doesNotThrow(() => verifyProfileTrials(profile, { ...source, cases: valid }));
});
