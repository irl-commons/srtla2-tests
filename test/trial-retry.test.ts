import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectAttempts, extraAttemptsPerCase, retriesPerProfile, runs, withTimingGuard } from '../src/live.ts';
import type { Attempt, CaseRuns } from '../src/live.ts';
import type { Outcome, Status } from '../src/oracle.ts';
import { rowsFor } from '../src/results.ts';

const profile = { name: 'BELABOX_srtla', role: 'sender', commit: '37862da3d0c13b46956efd3f88877053293d97d6' } as const;
const passed: Outcome = { status: 'passed', detail: '' };
const failed: Outcome = { status: 'failed', detail: '' };
const vetoedPass = withTimingGuard(passed, 51_000_000);
const vetoedFail = withTimingGuard(failed, 57_934_000);
const vetoedControl: Outcome = {
  status: 'inconclusive',
  detail: '',
  reason: 'control_unavailable',
  control: withTimingGuard(passed, 52_000_000),
};
const missing: Outcome = { status: 'inconclusive', detail: '', reason: 'missing_witness' };
const margin: Outcome = { status: 'inconclusive', detail: '', reason: 'timing_margin' };

function planned(outcomes: readonly Outcome[]) {
  let next = 0;
  return {
    run: async () => {
      assert.ok(next < outcomes.length, 'ran an attempt the fixture did not plan');
      return outcomes[next++];
    },
    get calls() {
      return next;
    },
  };
}

function verdict(attempts: readonly Attempt[]): string {
  const rounds = attempts.filter((attempt) => attempt.counted);
  const record: CaseRuns = { case: 'example', rules: ['REG-01'], rounds, attempts };
  return rowsFor(profile, [record], '2026-12-05')[0].verdict;
}

const counted = (attempts: readonly Attempt[]) => attempts.map((attempt) => attempt.counted);
const statuses = (attempts: readonly Attempt[]): Status[] =>
  attempts.filter((attempt) => attempt.counted).map((attempt) => attempt.status);

test('the guard still vetoes a pass or a fail over the event-loop limit', () => {
  for (const outcome of [vetoedPass, vetoedFail]) {
    assert.equal(outcome.status, 'inconclusive');
    assert.equal(outcome.reason, 'event_loop_delay');
  }
  assert.equal(withTimingGuard(failed, 50_000_000).status, 'failed');
});

test('three clean trials need no re-run', async () => {
  const trials = planned([passed, passed, passed]);
  const attempts = await collectAttempts(trials.run, { retries: retriesPerProfile });
  assert.equal(trials.calls, runs);
  assert.deepEqual(counted(attempts), [true, true, true]);
  assert.equal(verdict(attempts), 'pass');
});

test('a trial vetoed for event-loop delay is re-run and only clean trials count', async () => {
  const budget = { retries: retriesPerProfile };
  const trials = planned([passed, vetoedPass, passed, passed]);
  const attempts = await collectAttempts(trials.run, budget);
  assert.equal(trials.calls, 4);
  assert.deepEqual(counted(attempts), [true, false, true, true]);
  assert.equal(attempts[1].reason, 'event_loop_delay');
  assert.deepEqual(statuses(attempts), ['passed', 'passed', 'passed']);
  assert.equal(budget.retries, retriesPerProfile - 1);
  assert.equal(verdict(attempts), 'pass');
});

test('a re-run keeps failures as failures', async () => {
  const attempts = await collectAttempts(planned([failed, vetoedFail, failed, failed]).run, { retries: 5 });
  assert.deepEqual(statuses(attempts), ['failed', 'failed', 'failed']);
  assert.equal(verdict(attempts), 'fail');
});

test('a re-run cannot hide disagreeing clean trials', async () => {
  const attempts = await collectAttempts(planned([passed, vetoedFail, failed, passed]).run, { retries: 5 });
  assert.deepEqual(statuses(attempts), ['passed', 'failed', 'passed']);
  assert.equal(verdict(attempts), 'inconclusive');
});

test('a trial whose fresh control was vetoed for event-loop delay is re-run', async () => {
  const attempts = await collectAttempts(planned([vetoedControl, passed, passed, passed]).run, { retries: 5 });
  assert.deepEqual(counted(attempts), [false, true, true, true]);
  assert.equal(verdict(attempts), 'pass');
});

test('other inconclusive reasons are not re-run', async () => {
  for (const outcome of [missing, margin]) {
    const trials = planned([passed, outcome, passed]);
    const attempts = await collectAttempts(trials.run, { retries: 5 });
    assert.equal(trials.calls, runs);
    assert.deepEqual(counted(attempts), [true, true, true]);
    assert.equal(verdict(attempts), 'inconclusive');
  }
});

test('the per-case limit leaves a case with too few clean trials inconclusive', async () => {
  const limit = runs + extraAttemptsPerCase;
  const outcomes = [passed, ...Array(limit).fill(vetoedPass)];
  const trials = planned(outcomes);
  const attempts = await collectAttempts(trials.run, { retries: retriesPerProfile });
  assert.equal(trials.calls, limit);
  assert.deepEqual(counted(attempts), [true, true, true, ...Array(limit - runs).fill(false)]);
  assert.equal(verdict(attempts), 'inconclusive');
});

test('the profile limit stops re-runs across cases', async () => {
  const budget = { retries: 1 };
  const first = await collectAttempts(planned([vetoedPass, vetoedPass, passed, passed]).run, budget);
  assert.equal(first.length, 4);
  assert.deepEqual(counted(first), [true, false, true, true]);
  assert.equal(verdict(first), 'inconclusive');
  assert.equal(budget.retries, 0);
  const second = planned([vetoedPass, passed, passed]);
  const attempts = await collectAttempts(second.run, budget);
  assert.equal(second.calls, runs);
  assert.equal(verdict(attempts), 'inconclusive');
});

test('a trial that the harness spoiled is re-run like an event-loop stall', async () => {
  const late: Outcome = { status: 'inconclusive', detail: 'late fixture', reason: 'fixture_timing' };
  const socket: Outcome = { status: 'inconclusive', detail: 'socket', reason: 'transport_error' };
  const lateControl: Outcome = { status: 'inconclusive', detail: '', reason: 'control_unavailable', control: late };
  const budget = { retries: retriesPerProfile };
  const trials = planned([late, passed, socket, lateControl, passed, passed]);
  const attempts = await collectAttempts(trials.run, budget);
  assert.equal(trials.calls, 6);
  assert.deepEqual(counted(attempts), [false, true, false, false, true, true]);
  assert.equal(verdict(attempts), 'pass');
  assert.equal(budget.retries, retriesPerProfile - 3);
  // A reason that the program causes is not re-run.
  const program = planned([margin, margin, margin, passed]);
  await collectAttempts(program.run, { retries: retriesPerProfile });
  assert.equal(program.calls, runs);
});
