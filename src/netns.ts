import { readlinkSync, readFileSync } from 'node:fs';

// Windows and macOS have no network namespaces. There the runner uses the loopback of a
// machine that runs nothing else, and the caller says so with CONFORMANCE_NETWORK=host.
export function hostNetwork(): boolean {
  return process.env.CONFORMANCE_NETWORK === 'host';
}

export function verifyNetworkIsolation(): void {
  if (hostNetwork()) return;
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
