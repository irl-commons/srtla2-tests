import type { Case, Script } from '../oracle.ts';
import { require } from '../oracle.ts';
import type { Packet, Vectors } from '../wire.ts';
import { REG1, header, select, srtPacket } from '../wire.ts';
import { any, iterable, startsWith, truth } from '../operations.ts';
import { create, hasData, packetShape, registered, witnessWindow } from './fixtures.ts';

const BARE = Buffer.from('9000', 'hex');
const DATA = Buffer.from('0000006300000000000000e60000000174657374', 'hex');
const REPLY = 0.3;
const PAYLOAD = Buffer.from('0000', 'hex');
const RULE = 'ERR-02';
const VALID = Buffer.from('000002c000000000000000e60000000174657374', 'hex');
const CONTROL = 0.3;
const PAYLOAD_2 = Buffer.from('0000006500000000000000e6000000', 'hex');
const PAYLOAD_3 = Buffer.from('8002000000000001000000e6000000', 'hex');
const VALID_2 = Buffer.from(
  '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000000',
  'hex',
);

async function unknownAddress({ bare, data }: { bare: Buffer; data: Buffer }, s: Script, vectors: Vectors) {
  let replies: Packet[];
  for (const [label, payload] of [
    ['keepalive', bare],
    ['srt', data],
    ['short-reg1', header(REG1)],
  ] as const) {
    s.send('b', payload);
    replies = select(await s.read(label, REPLY), null, 'b', { rules: ['ERR-01'] });
    require(!truth(replies), 'silence toward the unregistered address', packetShape(replies));
  }
  await create(s, vectors['reg1'], 'control', 'a');
}

async function rxShortSrt(
  { payload, rule, valid }: { payload: Buffer; rule: string; valid: Buffer },
  s: Script,
  vectors: Vectors,
) {
  await registered(s, vectors);
  s.send('a', valid);
  require(hasData(await s.read('control', CONTROL), valid, 'endpoint'), 'valid SRT forwarded', [], {
    setup: true,
  });
  s.send('a', payload);
  const traffic = select(await s.read('short-input', witnessWindow), null, 'endpoint', { rules: [rule] });
  require(!any(
    iterable(traffic).map((p) => startsWith(p.data, payload)),
  ), 'short SRT datagram dropped', packetShape(traffic));
  const probe = srtPacket(1801);
  s.send('a', probe);
  const control = await s.read('after-short-control', witnessWindow);
  require(hasData(control, probe, 'endpoint'), 'valid SRT forwarded after the short datagram', packetShape(
    control,
  ), { setup: true });
}

export const cases: readonly Case[] = [
  {
    name: 'rx-unknown-address',
    role: 'receiver',
    rules: ['ERR-01'],
    play: (s, vectors) => unknownAddress({ bare: BARE, data: DATA }, s, vectors),
  },
  {
    name: 'rx-short-srt-data-2',
    role: 'receiver',
    rules: ['ERR-02'],
    external: true,
    play: (s, vectors) => rxShortSrt({ payload: PAYLOAD, rule: RULE, valid: VALID }, s, vectors),
  },
  {
    name: 'rx-short-srt-data-15',
    role: 'receiver',
    rules: ['ERR-02'],
    external: true,
    play: (s, vectors) => rxShortSrt({ payload: PAYLOAD_2, rule: RULE, valid: VALID }, s, vectors),
  },
  {
    name: 'rx-short-srt-control-15',
    role: 'receiver',
    rules: ['ERR-02'],
    external: true,
    play: (s, vectors) => rxShortSrt({ payload: PAYLOAD_3, rule: RULE, valid: VALID_2 }, s, vectors),
  },
];
