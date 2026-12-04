import { execFileSync } from 'node:child_process';
import { appendFile, mkdir } from 'node:fs/promises';
import { shaPattern } from '../src/profile.ts';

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

const pages: { artifacts: { name: string; expired: boolean }[] }[] = JSON.parse(
  execFileSync('gh', ['api', `${route}/artifacts?per_page=100`, '--paginate', '--slurp'], { encoding: 'utf8' }),
);
const artifacts = pages.flatMap((page) => page.artifacts);
const candidates = artifacts.flatMap((artifact) => {
  const suffix = /^conformance-results-([1-9][0-9]*)$/.exec(artifact.name);
  const attempt = artifact.name === 'conformance-results' ? 1 : Number(suffix?.[1]);
  return !artifact.expired && attempt <= run.run_attempt ? [{ name: artifact.name, attempt }] : [];
}).sort((a, b) => b.attempt - a.attempt);
const candidate = candidates[0];
if (!candidate || candidates[1]?.attempt === candidate.attempt) {
  throw new Error('Expected one unexpired results artifact for the selected run attempt');
}
await mkdir(directory, { mode: 0o700 });
execFileSync('gh', ['run', 'download', runId, '--repo', repository, '--name', candidate.name, '--dir', directory], { stdio: 'inherit' });
await appendFile(process.env.GITHUB_OUTPUT, `source_commit=${run.head_sha}\n`);
