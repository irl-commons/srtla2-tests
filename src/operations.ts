import { inspect, isDeepStrictEqual } from 'node:util';

type Dictionary<T> = Record<string, T>;
type Collection<T> = Iterable<T> | Dictionary<unknown>;
type Count = Map<number, number>;

type Item<C> = C extends Iterable<infer T> ? T : Extract<keyof C, string>;

export function iterable<C extends object>(value: C): Item<C>[] {
  const elements = Symbol.iterator in value ? Array.from(value as Iterable<unknown>) : Object.keys(value);
  return elements as Item<C>[];
}

export function length(value: { length: number } | Map<unknown, unknown> | Set<unknown> | object): number {
  if (value instanceof Map || value instanceof Set) return value.size;
  if ('length' in value) return value.length as number;
  return Object.keys(value).length;
}

export function truth(value: unknown): boolean {
  if (value == null || typeof value !== 'object') return Boolean(value);
  return length(value) > 0;
}

export function has<T>(container: Collection<T> | string, value: T): boolean {
  if (typeof container === 'string') return container.includes(String(value));
  if (Array.isArray(container) || container instanceof Set)
    return iterable(container).some((item) => equal(item, value));
  return Object.hasOwn(container, String(value));
}

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
  return isDeepStrictEqual(a, b);
}

export function subset<T>(a: Collection<T>, b: Collection<T>): boolean {
  return (iterable(a) as T[]).every((item) => has(b, item));
}

export const intersection = <T>(a: Set<T>, b: Collection<T>): Set<T> =>
  new Set(Array.from(a).filter((item) => has(b, item)));

export const union = <T>(a: Set<T>, b: Set<T>): Set<T> => new Set([...a, ...b]);

export function add(a: Buffer, b: Buffer): Buffer;
export function add<T>(a: T[], b: T[]): T[];
export function add(a: number, b: number): number;
export function add(a: string, b: string): string;
export function add(a: Buffer | unknown[] | number | string, b: typeof a): typeof a {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return Buffer.concat([a, b]);
  if (Array.isArray(a) && Array.isArray(b)) return a.concat(b);
  if (typeof a === 'number' && typeof b === 'number') return a + b;
  if (typeof a === 'string' && typeof b === 'string') return a + b;
  throw new TypeError('Expected buffers, arrays, numbers or strings of the same kind');
}

export function multiply<T>(a: T[], b: number): T[];
export function multiply(a: Buffer, b: number): Buffer;
export function multiply(a: number, b: number): number;
export function multiply(a: number | Buffer | unknown[], b: number): typeof a {
  if (typeof a === 'number') return a * b;
  if (Buffer.isBuffer(a)) return Buffer.concat(Array.from({ length: b }, () => a));
  return Array.from({ length: b }, () => a).flat();
}

export function subtract(a: number, b: number): number;
export function subtract(a: Count, b: Count): Count;
export function subtract(a: Set<unknown>, b: Set<unknown>): Set<unknown>;
export function subtract(a: number | Count | Set<unknown>, b: typeof a) {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (a instanceof Set && b instanceof Set) return a.difference(b);
  if (a instanceof Map && b instanceof Map) {
    return new Map(
      [...a]
        .map(([key, count]): [number, number] => [key, count - (b.get(key) ?? 0)])
        .filter(([, count]) => count > 0),
    );
  }
  throw new TypeError('Expected numbers, sets or counters of the same kind');
}

export function range(from: number, to?: number, step = 1): number[] {
  if (to == null) {
    to = from;
    from = 0;
  }
  const span = Math.max(0, Math.ceil((to - from) / step));
  return Array.from({ length: span }, (_, index) => from + index * step);
}

export function counter(values: Iterable<number>): Count {
  const result: Count = new Map();
  for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
  return result;
}

export const any = (values: Iterable<unknown>): boolean => Array.from(values).some(truth);
export const all = (values: Iterable<unknown>): boolean => Array.from(values).every(truth);
export const array = <T>(values: Collection<T>): T[] => iterable(values) as T[];
export const toSet = <T>(values: Collection<T> = []): Set<T> => new Set(iterable(values) as T[]);
export const enumerate = <T>(values: Collection<T>, start = 0) =>
  (iterable(values) as T[]).map((value, i) => [start + i, value] as const);
export const reversed = <T>(values: Collection<T>): T[] => (iterable(values) as T[]).reverse();
export const sum = (values: Iterable<number | boolean>): number =>
  Array.from(values).reduce<number>((total, value) => total + Number(value), 0);
export const min = (...args: [number[]] | number[]): number => Math.min(...args.flat());
export const max = (...args: [number[]] | number[]): number => Math.max(...args.flat());
export const round = (n: number, precision = 0): number => Number(n.toFixed(precision));
export const entries = <T>(input: Dictionary<T>): [string, T][] => Object.entries(input);
export const values = <T>(input: Dictionary<T>): T[] => Object.values(input);
export const keys = <T>(input: Dictionary<T>): Set<string> => new Set(Object.keys(input));
export const get = <T, U>(input: Dictionary<T>, key: string, fallback?: U): T | U | undefined =>
  input[key] ?? fallback;
export const setDefault = <T>(input: Dictionary<T>, key: string, fallback: T): T =>
  (input[key] ??= fallback);

export function update<T>(
  target: Dictionary<T> | Set<T>,
  input: Iterable<T> | Iterable<[string, T]>,
): void {
  if (target instanceof Set) for (const item of input as Iterable<T>) target.add(item);
  else Object.assign(target, Object.fromEntries(input as Iterable<[string, T]>));
}

export function defaultLists<T>(): Dictionary<T[]> {
  const lists: Dictionary<T[]> = Object.create(null);
  return new Proxy(lists, {
    get: (target, key) => (typeof key === 'string' ? (target[key] ??= []) : undefined),
  });
}

export function firstMatch<T>(values: readonly T[]): T;
export function firstMatch<T>(values: readonly T[], fallback: T | null): T | null;
export function firstMatch<T>(values: readonly T[], fallback?: T | null): T | null {
  if (values.length) return values[0];
  if (fallback !== undefined) return fallback;
  throw new Error('Expected a matching fixture element');
}

export function sorted<T>(values: Collection<T>): T[] {
  return (iterable(values) as T[]).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1));
}

export function zip<A, B>(a: readonly A[], b: readonly B[]): [A, B][] {
  return a.slice(0, b.length).map((value, i) => [value, b[i]]);
}

export function bytes(value: number | Iterable<number>): Buffer {
  return typeof value === 'number' ? Buffer.alloc(value) : Buffer.from(Array.from(value));
}

export function writeInteger(value: number, size: number, order: 'big'): Buffer {
  if (order !== 'big') throw new Error('Expected big-endian integer');
  const data = Buffer.alloc(size);
  if (size === 8) data.writeBigUInt64BE(BigInt(value));
  else data.writeUIntBE(value, 0, size);
  return data;
}

export function readInteger(data: Buffer, order: 'big'): number {
  if (order !== 'big') throw new Error('Expected big-endian integer');
  return data.length === 8 ? Number(data.readBigUInt64BE()) : data.readUIntBE(0, data.length);
}

export function pack(layout: string, ...words: number[]): Buffer {
  const match = /^!(\d*)I$/.exec(layout);
  if (!match || Number(match[1] || 1) !== words.length)
    throw new Error('Expected an array of 32-bit words');
  const output = Buffer.alloc(words.length * 4);
  words.forEach((value, i) => output.writeUInt32BE(value, i * 4));
  return output;
}

export function unpack32(layout: string, data: Buffer): [number][] {
  if (layout !== '!I' || data.length % 4) throw new Error('Expected complete 32-bit words');
  return Array.from({ length: data.length / 4 }, (_, i) => [data.readUInt32BE(i * 4)]);
}

export function pad(data: Buffer, size: number, filler: Buffer): Buffer {
  if (data.length >= size) return data;
  return Buffer.concat([data, Buffer.alloc(size - data.length, filler)]);
}

export function startsWith(data: string | Buffer, prefix: string | Buffer): boolean {
  if (typeof data === 'string' && typeof prefix === 'string') return data.startsWith(prefix);
  if (Buffer.isBuffer(data) && Buffer.isBuffer(prefix))
    return data.subarray(0, prefix.length).equals(prefix);
  throw new TypeError('Expected strings or buffers of the same kind');
}

export function describe(value: unknown): string {
  return inspect(value, { depth: 4, breakLength: Infinity });
}

export function format(value: number, pattern: string): string {
  const match = /^(0?)(\d*)(?:\.(\d+))?([xXdf])$/.exec(pattern);
  if (!match) throw new Error(`Unsupported format ${pattern}`);
  const [, fill, width, decimals, kind] = match;
  const text =
    kind === 'f'
      ? value.toFixed(Number(decimals ?? 6))
      : kind === 'd'
        ? String(value)
        : kind === 'x'
          ? value.toString(16)
          : value.toString(16).toUpperCase();
  return text.padStart(Number(width), fill || ' ');
}
