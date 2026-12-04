import type { Case, Script } from '../oracle.ts';
import type { Vectors } from '../wire.ts';
import { REG1, header } from '../wire.ts';
import { add, bytes, range, writeInteger } from '../operations.ts';
import { packetShape, registered } from './fixtures.ts';

const LIMIT_PROBES = 16;

async function rxUnusedGroupLimit(s: Script, vectors: Vectors) {
  let link;
  let request;
  const replies = [];
  for (const n of range(add(LIMIT_PROBES, 1))) {
    link = `extra-${n}`;
    request = add(add(header(REG1), writeInteger(n, 2, 'big')), bytes(254));
    s.send(link, request);
    replies.push([link, packetShape(await s.read(`group-${n}`, 0.08))]);
  }
  s.note(`unused group requests from ${add(LIMIT_PROBES, 1)} addresses: ${replies}`);
}

async function rxGroupLinkLimit(s: Script, vectors: Vectors) {
  let link;
  const group = await registered(s, vectors);
  const replies = [];
  for (const n of range(1, add(LIMIT_PROBES, 1))) {
    link = `extra-${n}`;
    s.send(link, group);
    replies.push([link, packetShape(await s.read(link, 0.08))]);
  }
  s.note(`link joins with ${add(LIMIT_PROBES, 1)} total addresses: ${replies}`);
}

export const cases: readonly Case[] = [
  {
    name: 'rx-unused-group-limit',
    role: 'receiver',
    rules: ['SEC-04'],
    links: 1,
    observe: true,
    play: rxUnusedGroupLimit,
  },
  {
    name: 'rx-group-link-limit',
    role: 'receiver',
    rules: ['SEC-05'],
    links: 1,
    observe: true,
    play: rxGroupLinkLimit,
  },
];
