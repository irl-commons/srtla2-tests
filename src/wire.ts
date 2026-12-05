import { Buffer } from 'node:buffer';

export const KEEPALIVE = 0x9000;
export const LINK_ACK = 0x9100;
export const REG1 = 0x9200;
export const REG2 = 0x9201;
export const REG3 = 0x9202;
export const REG_ERR = 0x9210;
export const REG_NGP = 0x9211;
export const REG_NAK = 0x9212;
export const SRT_ACK = 0x8002;
export const SRT_DATA = -1;
export const INVALID = -3;

export type Peer = readonly [address: string, port: number];
export type Role = 'sender' | 'receiver';
export type Vectors = Readonly<Record<string, Buffer>>;

export function wireType(data: Buffer): number {
  if (!data.length) return INVALID;
  if (!(data[0] & 0x80)) return SRT_DATA;
  return data.length >= 2 ? data.readUInt16BE() : INVALID;
}

export function header(kind: number): Buffer {
  const data = Buffer.alloc(2);
  data.writeUInt16BE(kind);
  return data;
}

export function shortResponse(data: Buffer, kind: number): boolean {
  const short = header(kind);
  return (
    data.equals(short) ||
    (data.length === 32 && data.subarray(0, 2).equals(short) && !data.subarray(2).some(Boolean))
  );
}

export function keepaliveResponse(data: Buffer): boolean {
  return (
    wireType(data) === KEEPALIVE &&
    ([2, 10, 38].includes(data.length) ||
      (data.length === 32 && (!data.subarray(2).some(Boolean) || !data.subarray(10).some(Boolean))))
  );
}

export function srtPacket(sequence: number, marker = 0): Buffer {
  const data = Buffer.alloc(20);
  data.writeUInt32BE(sequence, 0);
  data.writeUInt32BE(marker, 4);
  data.writeUInt32BE(230, 8);
  data.writeUInt32BE(1, 12);
  data.write('test', 16, 'ascii');
  return data;
}

export const SRT_ACK_PACKET = Buffer.from(
  '8002000000000001000000e600000001000000140000002d0000000300002000000000000000000000000000',
  'hex',
);

export interface PacketRecord {
  link: string;
  bytes: string;
  offset_seconds: number;
  peer: Peer | null;
  rules?: readonly string[];
}

export class Packet {
  readonly rules = new Set<string>();

  readonly link: string;
  readonly data: Buffer;
  readonly receivedAt: number;
  readonly peer: Peer | null;

  constructor(link: string, data: Buffer, receivedAt: number, peer: Peer | null = null) {
    this.link = link;
    this.data = data;
    this.receivedAt = receivedAt;
    this.peer = peer;
  }

  json(readStarted = 0): PacketRecord {
    return {
      link: this.link,
      bytes: this.data.toString('hex'),
      offset_seconds: this.receivedAt - readStarted,
      peer: this.peer,
      rules: Array.from(this.rules).sort(),
    };
  }
}

export function select(
  packets: readonly Packet[],
  kind?: number | null,
  link?: string | null,
  { rules = [] }: { rules?: readonly string[] } = {},
): Packet[] {
  const matches = packets.filter(
    (packet) => (kind == null || wireType(packet.data) === kind) && (link == null || packet.link === link),
  );
  for (const packet of matches) for (const rule of rules) packet.rules.add(rule);
  return matches;
}
