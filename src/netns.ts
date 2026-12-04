import { readlinkSync, readFileSync } from 'node:fs';

export function verifyNetworkIsolation(): void {
  const parent = process.env.CONFORMANCE_PARENT_NET;
  if (!parent || parent === readlinkSync('/proc/self/ns/net')) {
    throw new Error('Use scripts/netns.sh to create a fresh network namespace');
  }
  const interfaces = readFileSync('/proc/net/dev', 'utf8')
    .trimEnd()
    .split('\n')
    .slice(2)
    .map((line) => line.split(':')[0].trim());
  if (interfaces.length !== 1 || interfaces[0] !== 'lo') {
    throw new Error('Network namespace must have only loopback');
  }
}
