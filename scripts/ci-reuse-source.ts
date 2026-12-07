import { execFileSync } from 'node:child_process';
import { appendFile, mkdir } from 'node:fs/promises';
import { shaPattern } from '../src/profile.ts';

// The step of the weekly workflow's final job that uploads the results.
export const uploadStep = 'Upload the verified results';

interface Artifact { name: string; expired: boolean }
interface Job { name: string; steps?: { name: string; conclusion: string | null }[] }

// The results artifact of the run's last attempt, provided the final job of that attempt
// uploaded it. That job replaces an artifact of the same name, and every job that runs a
// program has ended before it starts. An artifact of an earlier attempt does not count: a
// program on a Windows or macOS runner in a later attempt could have replaced it.
export function resultsArtifact(runAttempt: number, artifacts: readonly Artifact[], jobs: readonly Job[]): string {
  const name = runAttempt === 1 ? 'conformance-results' : `conformance-results-${runAttempt}`;
  if (artifacts.filter((artifact) => artifact.name === name && !artifact.expired).length !== 1) {
    throw new Error('Expected one unexpired results artifact for the last attempt of the selected run');
  }
  const final = jobs.filter((job) => job.name === 'results');
  const uploads = final[0]?.steps?.filter((step) => step.name === uploadStep) ?? [];
  if (final.length !== 1 || uploads.length !== 1 || uploads[0].conclusion !== 'success') {
    throw new Error('The final job of the selected run did not upload its results');
  }
  return name;
}

if (import.meta.main) {
  const [runId, directory] = process.argv.slice(2);
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  if (
    !/^[1-9][0-9]{0,18}$/.test(runId ?? '') || runId === process.env.GITHUB_RUN_ID || !directory ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !process.env.GITHUB_OUTPUT
  ) throw new Error('Expected an earlier weekly run ID and an artifact directory');

  const route = `repos/${repository}/actions/runs/${runId}`;
  const run = JSON.parse(execFileSync('gh', ['api', route], { encoding: 'utf8' }));
  if (
    run.status !== 'completed' || run.path !== '.github/workflows/weekly.yml' || run.head_branch !== 'main' ||
    run.repository?.full_name !== repository || run.head_repository?.full_name !== repository ||
    !['schedule', 'workflow_dispatch'].includes(run.event) || !shaPattern.test(run.head_sha) ||
    !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1
  ) throw new Error('Reuse requires a completed weekly run on main in this repository');

  const list = <T>(path: string, key: string): T[] => {
    const pages: Record<string, T[]>[] = JSON.parse(
      execFileSync('gh', ['api', `${path}?per_page=100`, '--paginate', '--slurp'], { encoding: 'utf8' }),
    );
    return pages.flatMap((page) => page[key]);
  };
  const name = resultsArtifact(
    run.run_attempt,
    list<Artifact>(`${route}/artifacts`, 'artifacts'),
    list<Job>(`${route}/attempts/${run.run_attempt}/jobs`, 'jobs'),
  );
  await mkdir(directory, { mode: 0o700 });
  execFileSync('gh', ['run', 'download', runId, '--repo', repository, '--name', name, '--dir', directory], { stdio: 'inherit' });
  await appendFile(process.env.GITHUB_OUTPUT, `source_commit=${run.head_sha}\n`);
}
