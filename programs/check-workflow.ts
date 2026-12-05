#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const upload = /\b(?:actions\/(?:upload-artifact|upload-release-asset|cache(?:\/save)?)|softprops\/action-gh-release|docker\/build-push-action)@|\b(?:docker|podman)\s+(?:image\s+)?push\b|\bgh\s+release\s+upload\b|(?:^|\s)--(?:push|cache-to|upload-file)(?:[\s=]|$)|\bpush\s*[:=]\s*true\b/i;

// The one upload a build job may contain: packet receipts that the host runner writes from the
// test runner's report. Programs and build outputs never get write access to that folder.
export const receiptsStep = [
  '- name: Keep the packet receipts for two weeks',
  '  if: ${{ !cancelled() }}',
  '  uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f # v6',
  '  with:',
  '    name: conformance-receipts-${{ matrix.shard }}-${{ github.run_attempt }}',
  '    path: ${{ runner.temp }}/conformance-receipts/',
  '    if-no-files-found: ignore',
  '    retention-days: 14',
];

// Removes one exact copy of the receipts step, provided nothing else belongs to that step.
export function withoutReceiptsStep(scope: string): string {
  const lines = scope.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const indent = lines[i].search(/\S/);
    if (indent < 0 || lines[i].slice(indent) !== receiptsStep[0]) continue;
    const pad = ' '.repeat(indent);
    const end = i + receiptsStep.length;
    const next = lines[end];
    if (
      receiptsStep.every((line, offset) => lines[i + offset] === pad + line) &&
      (next === undefined || /^\s*$/.test(next) || next.search(/\S/) <= indent)
    ) return [...lines.slice(0, i), ...lines.slice(end)].join('\n');
  }
  return scope;
}

function buildJob(source: string, job: string): string {
  if (source.trimStart().startsWith('{')) {
    const entry = JSON.parse(source).jobs?.[job];
    if (!entry?.steps) throw new Error(`Build workflow has no explicit steps for job ${job}.`);
    return JSON.stringify(entry, null, 2);
  }

  const lines = source.split(/\r?\n/).filter(line => !/^\s*(?:#.*)?$/.test(line));
  const jobs = lines.findIndex(line => /^(?:jobs|"jobs"|'jobs')\s*:\s*(?:#.*)?$/.test(line));
  const jobKey = /^([ ]+)(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*:\s*(?:#.*)?$/;
  const first = jobKey.exec(lines[jobs + 1] ?? '');
  if (jobs < 0 || !first) throw new Error('Expected an explicit jobs mapping in the build workflow.');
  const indent = first[1].length;
  for (let i = jobs + 1; i < lines.length && lines[i].startsWith(' '); i++) {
    const entry = jobKey.exec(lines[i]);
    if (entry?.[1].length !== indent || (entry[2] ?? entry[3] ?? entry[4]) !== job) continue;
    let end = i + 1;
    while (end < lines.length && lines[end].search(/\S/) > indent) end++;
    return lines.slice(i, end).join('\n');
  }
  throw new Error(`Build workflow has no explicit mapping for job ${job}.`);
}

export function checkWorkflow(path: string, job?: string): void {
  const source = readFileSync(path, 'utf8');
  const scope = withoutReceiptsStep(job ? buildJob(source, job) : source);
  const operation = upload.exec(scope.replaceAll('\\/', '/'))?.[0].trim();
  if (operation) throw new Error(`Build workflow includes an upload operation (${operation})`);
  console.log(`Build workflow upload check passed${job ? ` for ${job}` : ''}.`);
}

export function checkCurrentWorkflow(): void {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const ref = process.env.GITHUB_WORKFLOW_REF?.match(/^[^/]+\/[^/]+\/(\.github\/workflows\/[^@]+)@/);
  const job = process.env.GITHUB_JOB;
  if (!ref || !job) throw new Error('The active GitHub workflow and job are required for the upload check.');
  checkWorkflow(resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), ref[1]), job);
}

if (import.meta.main) {
  try {
    const [path, job] = process.argv.slice(2);
    if (!path) throw new Error('Usage: node check-workflow.ts <workflow.yml> [job-id]');
    checkWorkflow(path, job);
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
