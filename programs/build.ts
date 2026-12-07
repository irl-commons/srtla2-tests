#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkCurrentWorkflow } from './check-workflow.ts';
import type { Program } from './build-in-container.ts';

const ROOT = import.meta.dirname;
const IMAGE_INPUTS = ['Dockerfile', 'ubuntu.sources', 'apt-install.sh'];
const BUILD_INPUTS = [
  ...IMAGE_INPUTS, '.node-version', 'common.sh', 'build.ts', 'build-in-container.ts', 'launch.ts', 'check-workflow.ts',
];
const PLATFORM = 'linux/amd64';

type IndexEntry = {
  commit: string;
  artifact_dir: string;
  image_id: string;
  recipe_digest: string;
};

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => {
      const file = join(dir, entry.name);
      return entry.isDirectory() ? filesUnder(file) : [file];
    });
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function digest(files: string[]): string {
  const hash = createHash('sha256');
  for (const file of files.sort()) hash.update(`${relative(ROOT, file)}\0${sha256(file)}\n`);
  return hash.digest('hex');
}

function imageTag(target: string): string {
  const key = digest(IMAGE_INPUTS.map(file => join(ROOT, file)));
  return `srtla-programs:${target}-${key.slice(0, 24)}`;
}

function prepareImage(target: string, cold: boolean): string {
  const tag = imageTag(target);
  const inspect = ['image', 'inspect', '--format', '{{.Id}}', tag];
  if (!cold) {
    try {
      return execFileSync('docker', inspect, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    }
  }

  const context = mkdtempSync(join(tmpdir(), 'program-image-'));
  try {
    for (const file of IMAGE_INPUTS) copyFileSync(join(ROOT, file), join(context, file));
    const args = ['build', '--platform', PLATFORM, '--provenance=false', '--progress=plain',
      '--target', target, '--tag', tag];
    if (cold) args.push('--no-cache');
    execFileSync('docker', [...args, context], { stdio: 'inherit' });
    return execFileSync('docker', inspect, { encoding: 'utf8' }).trim();
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

function container(
  image: string, artifacts: string, jobs: number, timeout: number, argv: string[], writable: boolean,
): string {
  const mounts = ['--mount', `type=bind,source=${ROOT},target=/recipes,readonly`];
  if (writable) {
    const work = resolve(artifacts, '..', 'work');
    mkdirSync(work);
    mounts.push('--mount', `type=bind,source=${work},target=/work`);
  }
  const access = writable ? '' : ',readonly';
  mounts.push('--mount', `type=bind,source=${artifacts},target=/out${access}`);
  const result = execFileSync('docker', [
    'run', '--rm', '--init', '--pull=never', '--platform', PLATFORM,
    '--network', writable ? 'bridge' : 'none',
    '--user', `${process.getuid!()}:${process.getgid!()}`, '--cpus', String(jobs), '--memory', '4g',
    ...mounts, '--env', writable ? 'HOME=/work/home' : 'HOME=/tmp',
    '--env', `JOBS=${jobs}`, '--workdir', '/work',
    image, 'timeout', '--kill-after=5s', String(timeout), ...argv,
  ], { encoding: 'utf8', stdio: writable ? 'inherit' : ['ignore', 'pipe', 'inherit'] });
  return result ?? '';
}

function updateIndex(root: string, program: string, entry: IndexEntry): void {
  // Lock only the index read and replacement so builds can share an output root.
  execFileSync('flock', [
    '--exclusive', join(root, '.index.lock'), process.execPath, import.meta.filename,
    '--update-index', root, program, JSON.stringify(entry),
  ], { stdio: 'inherit' });
}

function writeIndex(root: string, program: string, entry: IndexEntry): void {
  const index = join(root, 'index.json');
  const current: Record<string, IndexEntry> = existsSync(index) ? JSON.parse(readFileSync(index, 'utf8')) : {};
  current[program] = entry;
  const stage = mkdtempSync(join(root, '.index-'));
  try {
    const pending = join(stage, 'index.json');
    writeFileSync(pending, JSON.stringify(current, null, 2) + '\n');
    renameSync(pending, index);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function build(root: string, program: Program, recipeDigest: string, jobs: number, timeout: number, image: string) {
  const { name, commit } = program;
  const key = `${commit}-${recipeDigest}`;
  const parent = join(root, name);
  const final = join(parent, key);
  mkdirSync(parent, { recursive: true });
  if (existsSync(final)) throw new Error(`Build output already exists. Use a fresh --out directory: ${final}`);
  const stage = mkdtempSync(join(parent, '.build-'));
  try {
    const artifacts = join(stage, 'artifacts');
    mkdirSync(artifacts);
    console.log(`Building ${name} at ${commit}`);
    const started = performance.now();
    container(image, artifacts, jobs, timeout, ['node', '/recipes/build-in-container.ts', name], true);
    const buildSeconds = Math.round(performance.now() - started) / 1000;

    const profiles = Object.fromEntries(Object.entries(program.profiles).map(([role, entry]) => {
      const path = join(artifacts, entry.artifact);
      const bind = JSON.parse(container(image, artifacts, jobs, 30, [
        'node', '/recipes/launch.ts', `/recipes/${name}/${entry.profile}`, '/out', '--check-bind',
      ], false));
      return [role, { path: entry.artifact, bytes: statSync(path).size, sha256: sha256(path), ...bind }];
    }));
    const files = filesUnder(artifacts).sort();
    const receipt = {
      program: name,
      commit,
      cache_key: key,
      recipe_digest: recipeDigest,
      platform: PLATFORM,
      image_target: program.image_target,
      image_id: image,
      build_seconds: buildSeconds,
      profiles,
      artifact_bytes: files.reduce((total, file) => total + statSync(file).size, 0),
      artifact_sha256: Object.fromEntries(files.map(file => [relative(artifacts, file), sha256(file)])),
    };
    writeFileSync(join(artifacts, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    renameSync(artifacts, final);
    updateIndex(root, name, {
      commit, artifact_dir: relative(root, final), image_id: image, recipe_digest: recipeDigest,
    });
    console.log(JSON.stringify(receipt));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string', default: 'program-builds' },
      jobs: { type: 'string', default: '2' },
      timeout: { type: 'string', default: '900' },
      key: { type: 'boolean' },
      'cold-images': { type: 'boolean' },
      'save-gstreamer-image': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: node build.ts <all|program...> [--out DIR] [--jobs N] [--timeout SECONDS] [--key] [--cold-images]');
    console.log('       node build.ts --save-gstreamer-image TAR [--cold-images]');
    return;
  }
  const archive = values['save-gstreamer-image'];
  if (archive !== undefined) {
    if (!archive || positionals.length || values.key) throw new Error('Provide an image archive path without program names or --key.');
    prepareImage('gst', values['cold-images'] ?? false);
    execFileSync('docker', ['image', 'save', '--output', resolve(archive), imageTag('gst')], { stdio: 'inherit' });
    return;
  }
  const recipes = readdirSync(ROOT)
    .filter(name => existsSync(join(ROOT, name, 'program.json')))
    .sort();
  // A recipe that names a Windows or macOS runner builds on that runner, with native.ts.
  const native = recipes.filter(name => 'runner' in JSON.parse(readFileSync(join(ROOT, name, 'program.json'), 'utf8')));
  const names = positionals.length === 1 && positionals[0] === 'all'
    ? recipes.filter(name => !native.includes(name)) : positionals;
  if (!names.length) throw new Error('Provide at least one program ID or all.');
  for (const name of names) {
    if (!recipes.includes(name)) throw new Error(`Unknown program: ${name}`);
    if (native.includes(name)) throw new Error(`${name} builds on its own runner. Use programs/native.ts`);
  }
  const jobs = Number(values.jobs);
  const timeout = Number(values.timeout);
  if (![jobs, timeout].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('--jobs and --timeout must be positive integers.');
  }

  if (!values.key) checkCurrentWorkflow();
  const root = resolve(values.out);
  const images = new Map<string, string>();
  const failed: string[] = [];
  for (const name of new Set(names)) {
    const recipe = join(ROOT, name);
    const program: Program = JSON.parse(readFileSync(join(recipe, 'program.json'), 'utf8'));
    const recipeDigest = digest([...BUILD_INPUTS.map(file => join(ROOT, file)), ...filesUnder(recipe)]);
    if (values.key) {
      console.log(`${name} ${program.commit}-${recipeDigest}`);
      continue;
    }
    try {
      let image = images.get(program.image_target);
      if (!image) {
        image = prepareImage(program.image_target, values['cold-images'] ?? false);
        images.set(program.image_target, image);
      }
      build(root, program, recipeDigest, jobs, timeout, image);
    } catch (error) {
      console.error(`${name}: ${(error as Error).message}`);
      failed.push(name);
    }
  }
  if (failed.length) throw new Error(`Failed builds or bind checks: ${failed.join(', ')}`);
}

try {
  if (process.argv[2] === '--update-index') {
    const [, , , root, program, entry] = process.argv;
    writeIndex(root, program, JSON.parse(entry));
  } else {
    main();
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
