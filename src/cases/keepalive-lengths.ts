import { KEEPALIVE, header } from '../wire.ts';
import type { Vectors } from '../wire.ts';

// The specification's vectors cover the KEEPALIVE forms in use. A KEEPALIVE can have a payload of any
// length, so the suite builds others: 3 bytes (one byte of payload), 11 (a time stamp and one byte),
// 100, and 1400, which still fits a common path MTU.
export const keepaliveLengths = [3, 11, 100, 1400] as const;
export const lengthForms = keepaliveLengths.map((length) => `keepalive-len${length}`);

// A KEEPALIVE of the given length: the type, a time stamp where the length leaves room for one, then a
// fixed pattern.
export function keepaliveOfLength(length: number, stamp: number): Buffer {
  const data = Buffer.alloc(length, 0xa5);
  header(KEEPALIVE).copy(data);
  if (length >= 10) data.writeBigUInt64BE(BigInt(stamp), 2);
  return data;
}

const lengthVectors: Vectors = Object.fromEntries(
  keepaliveLengths.map((length) => [`keepalive-len${length}`, keepaliveOfLength(length, 0)]),
);

export const withLengths = (vectors: Vectors): Vectors => ({ ...vectors, ...lengthVectors });

// Forms whose bytes 2 to 10 carry a time stamp that a case can set.
export const stampedForms: ReadonlySet<string> = new Set([
  'keepalive-timestamp',
  'keepalive-timestamp-padded',
  'keepalive-extended',
  ...keepaliveLengths.filter((length) => length >= 10).map((length) => `keepalive-len${length}`),
]);
