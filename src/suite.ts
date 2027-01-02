import type { Case, Outcome, Status } from './oracle.ts';
import type { Profile } from './profile.ts';
import { cases as acknowledgmentsReceiver } from './cases/acknowledgments-receiver.ts';
import { cases as answerLengthReceiver } from './cases/answer-length-receiver.ts';
import { cases as acknowledgmentsSender } from './cases/acknowledgments-sender.ts';
import { cases as errorsReceiver } from './cases/errors-receiver.ts';
import { cases as errorsSender } from './cases/errors-sender.ts';
import { cases as extensionsReceiver } from './cases/extensions-receiver.ts';
import { cases as extensionsSender } from './cases/extensions-sender.ts';
import { cases as formatReceiver } from './cases/format-receiver.ts';
import { cases as formatSender } from './cases/format-sender.ts';
import { cases as forwardingReceiver } from './cases/forwarding-receiver.ts';
import { cases as forwardingSender } from './cases/forwarding-sender.ts';
import { cases as keepaliveReceiver } from './cases/keepalive-receiver.ts';
import { cases as keepaliveSender } from './cases/keepalive-sender.ts';
import { cases as limitsReceiver } from './cases/limits-receiver.ts';
import { cases as limitsSender } from './cases/limits-sender.ts';
import { cases as payload } from './cases/payload.ts';
import { cases as probingSender } from './cases/probing-sender.ts';
import { cases as rateLimitReceiver } from './cases/rate-limit-receiver.ts';
import { cases as registrationReceiver } from './cases/registration-receiver.ts';
import { cases as registrationSender } from './cases/registration-sender.ts';
import { cases as timeoutsReceiver } from './cases/timeouts-receiver.ts';

export const suite: readonly Case[] = [
  ...acknowledgmentsReceiver,
  ...acknowledgmentsSender,
  ...answerLengthReceiver,
  ...errorsReceiver,
  ...errorsSender,
  ...extensionsReceiver,
  ...extensionsSender,
  ...formatReceiver,
  ...formatSender,
  ...forwardingReceiver,
  ...forwardingSender,
  ...keepaliveReceiver,
  ...keepaliveSender,
  ...limitsReceiver,
  ...limitsSender,
  ...payload,
  ...probingSender,
  ...rateLimitReceiver,
  ...registrationReceiver,
  ...registrationSender,
  ...timeoutsReceiver,
];

export const unobservable = {
  'ACK-04':
    'Loss accounting is internal. A REG2 retry may reveal a rejoin, but the wire does not establish that the missing partial ACK caused it.',
  'REG-04':
    'Sender IDs can reveal repeats, but their values alone cannot establish that a cryptographic source produced them.',
  'REG-13':
    'Receiver IDs can reveal repeats, but their values alone cannot establish that a cryptographic source produced them.',
  'EXT-01': 'Wire replies cannot establish which checks precede an internal read of statistics.',
  'EXT-03': 'There is no required wire signal that a sender computed RTT from a particular reply.',
  'SEC-01':
    'Captured stdout or stderr can expose a readable group ID. Silence cannot cover other logging sinks, settings, or code paths.',
  'SEC-02': 'Loopback response timings cannot establish constant-time comparison.',
  'URI-01': 'No outside test. No approved sender startup command takes a URI.',
  'URI-02': 'No outside test. No approved sender startup command takes a URI.',
  'URI-03': 'No outside test. No approved sender startup command takes a URI.',
  'URI-04': 'No outside test. No approved sender startup command takes a URI.',
  'URI-05': 'No outside test. No approved sender startup command takes a URI.',
};

export const paddingPairs = {
  'tx-reg3-padding': ['tx-bare-reg3', 'tx-padded-reg3'],
  'tx-ngp-padding': ['tx-ngp-bare-reaction', 'tx-ngp-padded-reaction'],
  'tx-regerr-padding': ['tx-regerr-bare-reaction', 'tx-regerr-padded-reaction'],
  'tx-keepalive-bare-liveness-padding': ['tx-live-keepalive-bare', 'tx-live-keepalive-bare-padded'],
  'tx-keepalive-timestamp-liveness-padding': [
    'tx-live-keepalive-timestamp',
    'tx-live-keepalive-timestamp-padded',
  ],
} as const;

// Pairs judged by comparing what each arm's sender did next, trial by trial, instead of by the
// arms' own verdicts. Delays of the first REG1, where an arm keeps them, may differ by this much.
export const reactionPairs: ReadonlySet<string> = new Set(['tx-ngp-padding', 'tx-regerr-padding']);
export const reactionTolerance = 0.5;

function describe({ reaction, status }: Outcome): string {
  if (!reaction) return status;
  const { kind, delay_seconds, keepalive, accepts_reg2 } = reaction;
  const reg1 = kind === 'none' ? 'no REG1' : delay_seconds === undefined ? 'REG1' : `REG1 after ${delay_seconds} s`;
  if (keepalive === undefined) return reg1;
  return `${reg1}, ${keepalive ? '' : 'no '}KEEPALIVE, REG2 ${accepts_reg2 ? '' : 'not '}accepted`;
}

export function reactionVerdict(bare: Outcome, padded: Outcome): Outcome {
  const detail = `Bare: ${describe(bare)}. Padded: ${describe(padded)}`;
  // Only a counted, passed arm has a reaction to compare; a timing veto leaves the pair open.
  if (!bare.reaction || !padded.reaction || bare.status !== 'passed' || padded.status !== 'passed') {
    const status = paddingVerdict(bare.status, padded.status);
    return status === 'inconclusive' ? { status, detail, reason: 'missing_witness' } : { status, detail };
  }
  const same = bare.reaction.kind === padded.reaction.kind &&
    Math.abs((bare.reaction.delay_seconds ?? 0) - (padded.reaction.delay_seconds ?? 0)) <= reactionTolerance &&
    bare.reaction.keepalive === padded.reaction.keepalive &&
    bare.reaction.accepts_reg2 === padded.reaction.accepts_reg2;
  return same ? { status: 'passed', detail } : { status: 'failed', detail, failedRule: 'FMT-03' };
}

// A case gives a results row if it judges, or if it is an observation whose counts the row carries (SEC-06).
export const givesRow = (test: Pick<Case, 'observe' | 'measured'>): boolean => !test.observe || test.measured === true;

export function caseApplies(test: Case, start: Pick<Profile, 'srt_endpoint' | 'srt_input'>): boolean {
  return !test.external || (start.srt_endpoint !== 'internal' && start.srt_input !== 'internal');
}

export function paddingVerdict(bare: Status, padded: Status): Status {
  if (bare === padded && (bare === 'passed' || bare === 'not applicable')) return bare;
  if ((bare === 'passed' && padded === 'failed') || (bare === 'failed' && padded === 'passed'))
    return 'failed';
  return 'inconclusive';
}

export function paddingTrialVerdict(bare: readonly Status[], padded: readonly Status[]): Status {
  const arms = [bare, padded];
  if (arms.some((arm) => !arm.length || arm.some((status) => status !== arm[0]))) return 'inconclusive';
  return paddingVerdict(bare[0], padded[0]);
}
