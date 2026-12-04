import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Vectors } from './wire.ts';

const MANIFEST_DIGEST = 'd8ea87d3c8dede8654a67cc6c45179a62c3f5e65d577bafe3770812b536536e3';
export const sha256 = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');
const spec = new URL('../spec/', import.meta.url);

const manifest = readFileSync(new URL('SHA256SUMS', spec));
if (sha256(manifest) !== MANIFEST_DIGEST) throw new Error('Specification manifest digest mismatch');
const entries = new Map(
  manifest
    .toString()
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [hash, name] = line.split('  ./');
      return [name, hash];
    }),
);

function load(name: string) {
  const data = readFileSync(new URL(name, spec));
  const digest = sha256(data);
  if (digest !== entries.get(name)) throw new Error(`Specification digest mismatch for ${name}`);
  return { json: JSON.parse(data.toString('utf8')), digest };
}

interface Requirement {
  id: string;
  level: string;
}

const requirementsFile = load('registry/requirements.json');
export const REQUIREMENTS_DIGEST = requirementsFile.digest;
export const requirements = new Map<string, Requirement>(
  requirementsFile.json.map((rule: Requirement) => [rule.id, rule]),
);
export const packetRegistry = load('registry/packets.json').json;
export const vectors: Vectors = Object.fromEntries(
  load('vectors/vectors.json').json.map(
    ({ name, hex, length }: { name: string; hex: string; length: number }) => {
      const bytes = Buffer.from(hex, 'hex');
      if (bytes.length !== length) throw new Error(`Specification vector length mismatch for ${name}`);
      return [name, bytes];
    },
  ),
);
