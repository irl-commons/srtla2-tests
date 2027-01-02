import { runs } from './live.ts';
import type { Profile } from './profile.ts';
import type { ResultRow } from './results.ts';
import { caseApplies, givesRow, paddingPairs, suite } from './suite.ts';
import type { Role } from './wire.ts';

export interface ProfileKey {
  program: string;
  role: Role;
}

export interface ProfileCoverage extends ProfileKey {
  cases: Record<string, number>;
}

export function checkRuleRows(
  { program, role }: ProfileKey,
  start: Pick<Profile, 'srt_endpoint' | 'srt_input' | 'address_families'>,
  rows: readonly ResultRow[],
): void {
  const applicable = suite.filter(
    (test) => test.role === role && givesRow(test) && caseApplies(test, start),
  );
  const rules = new Set(applicable.flatMap((test) => test.rules));
  const pairArms = new Set<string>(Object.values(paddingPairs).flat());
  if (applicable.some((test) => pairArms.has(test.name))) rules.add('FMT-03');
  const actual = rows.filter((row) => row.program === program && row.role === role);
  if (
    actual.length !== rules.size ||
    new Set(actual.map((row) => row.rule)).size !== rules.size ||
    actual.some((row) => !rules.has(row.rule))
  ) {
    throw new Error(`Incomplete rule rows for ${program}.${role}`);
  }
}

export function checkCoverage(expected: readonly ProfileKey[], coverage: readonly ProfileCoverage[]): void {
  if (!Array.isArray(coverage) || coverage.length !== expected.length) {
    throw new Error('Result coverage differs from the planned program roles');
  }
  for (const { program, role } of expected) {
    const matches = coverage.filter((row) => row.program === program && row.role === role);
    if (matches.length !== 1)
      throw new Error(`Missing or duplicate profile coverage for ${program}.${role}`);
    const cases = matches[0].cases;
    const direct = suite.filter((test) => test.role === role).map((test) => test.name);
    const names = role === 'sender' ? [...direct, ...Object.keys(paddingPairs)] : direct;
    if (
      !cases ||
      Object.keys(cases).length !== names.length ||
      names.some((name) => !Object.hasOwn(cases, name) || cases[name] !== runs)
    ) {
      throw new Error(`Incomplete case coverage for ${program}.${role}`);
    }
  }
}
