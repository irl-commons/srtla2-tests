import type { CaseRuns } from './live.ts';
import type { Profile } from './profile.ts';
import { formatResults, labelsFor, rowsFor } from './results.ts';
import type { TestsIdentity } from './results.ts';
import { diagnosticsFor } from './trials.ts';

// The report one program run prints for the weekly runner.
export function profileReport(
  profile: Pick<Profile, 'name' | 'role' | 'commit'> & Partial<Pick<Profile, 'srt_endpoint' | 'srt_input'>>,
  cases: readonly CaseRuns[],
  identity: TestsIdentity,
  date: string,
) {
  const rows = rowsFor(profile, cases, date);
  return {
    result: JSON.parse(formatResults(identity, rows)),
    labels: labelsFor(profile, cases, rows),
    coverage: {
      program: profile.name,
      role: profile.role,
      cases: Object.fromEntries(cases.map((item) => [item.case, item.rounds.length])),
    },
    trials: diagnosticsFor({ program: profile.name, role: profile.role }, cases),
  };
}
