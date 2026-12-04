import { require } from '../oracle.ts';
import type { Case } from '../oracle.ts';
import { select, srtPacket } from '../wire.ts';
import { echo, hasData, packetShape, readySender } from './fixtures.ts';

const packet = srtPacket(99);
const rule = 'SEC-03';

export const cases: readonly Case[] = [
  {
    name: 'tx-receiver-address',
    role: 'sender',
    rules: [rule],
    links: 1,
    external: true,
    async play(s, vectors) {
      const target = await readySender(s, vectors);
      s.send('endpoint', packet);
      const output = await s.read('prime', 0.6);
      echo(s, output);
      require(hasData(output, packet, target.link), 'a working local SRT endpoint', packetShape(output), {
        setup: true,
      });

      s.send('alternate', packet, { peer: target.peer });
      const alternates = select(await s.read('alternate', 0.6), null, 'endpoint', { rules: [rule] });
      require(!hasData(
        alternates,
        packet,
        'endpoint',
      ), 'no forwarding from an alternate UDP source', packetShape(alternates));

      s.send(target.link, packet, { peer: target.peer });
      const control = select(await s.read('downstream-0', 0.6), null, 'endpoint', { rules: [rule] });
      require(hasData(
        control,
        packet,
        'endpoint',
      ), `unchanged ${packet.length}-byte datagram at local SRT`, packetShape(control), { setup: true });
    },
  },
];
