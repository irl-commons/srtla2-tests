import { require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { keepaliveResponse, wireType } from '../wire.ts';
import { packetShape, registered, witnessWindow } from './fixtures.ts';

const knownTypes = new Set([0x9000, 0x9100, 0x9200, 0x9201, 0x9202, 0x9210, 0x9211, 0x9212]);

export function checkPeerExtensions(s: Script): void {
  const unexpected = s.trace.flatMap((event) =>
    event.action === 'read'
      ? event.packets.filter((packet) => {
          const type = wireType(packet.data);
          return packet.link !== 'endpoint' && type >= 0x9000 && type <= 0x9fff && !knownTypes.has(type);
        })
      : [],
  );
  for (const packet of unexpected) packet.rules.add('EXT-04');
  require(!unexpected.length, 'no unadvertised peer extension', packetShape(unexpected));
}

export const cases: readonly Case[] = [
  {
    name: 'rx-peer-extension',
    role: 'receiver',
    rules: ['EXT-04'],
    async play(s, vectors) {
      try {
        await registered(s, vectors);
        s.send('a', vectors['keepalive-bare']);
        await s.read('peer-output', witnessWindow);
      } finally {
        checkPeerExtensions(s);
      }
      s.send('a', vectors['keepalive-bare']);
      const control = await s.read('extension-control', witnessWindow);
      checkPeerExtensions(s);
      require(control.some(
        (packet) => packet.link === 'a' && keepaliveResponse(packet.data),
      ), 'working KEEPALIVE control after the extension window', packetShape(control), { setup: true });
    },
  },
];
