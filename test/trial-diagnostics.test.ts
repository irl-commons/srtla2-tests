import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runs, withTimingGuard } from '../src/live.ts';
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
