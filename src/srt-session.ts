import { Buffer } from 'node:buffer';
import { REG2, REG3, SRT_DATA, wireType } from './wire.ts';

// An SRT caller for receivers that terminate SRT themselves and accept data only for a
// connection bound to the group (srt_session in the start profile). After a link's REG3
// the session opens one SRT connection per group over that link and addresses the case's
// SRT data to the socket the receiver accepted. SRT control the receiver sends to this
// caller is kept out of the case's packets, as it was never part of a case before.

const HANDSHAKE = 0x8000;
const INDUCTION = 1;
const CONCLUSION = 0xffffffff;
const HSREQ = 1;
const SID = 5;
const EXT_HSREQ = 1;
const EXT_CONFIG = 4;
// TSBPD send and receive, too-late drop, periodic NAK, retransmit flag.
const SRT_FLAGS = 0x01 | 0x02 | 0x08 | 0x10 | 0x20;
const SRT_VERSION = 0x00010507;
const CALLER_BASE = 0x5eed0000;
const REPLY_SECONDS = 0.5;

export interface SessionOptions {
  streamid: string;
  latency_ms?: number;
}

type Send = (link: string, data: Buffer) => Promise<void>;

interface Waiter {
  socket: number;
  resolve: (reply: Buffer | undefined) => void;
}

function controlType(data: Buffer): number | undefined {
  if (data.length < 16 || !(data[0] & 0x80)) return undefined;
  const kind = data.readUInt16BE();
  return (kind >= 0x8000 && kind <= 0x8008) || kind === 0xffff ? kind : undefined;
}

function handshake(socket: number, kind: number, version: number, fields: number, cookie: number, extensions: Buffer[] = []): Buffer {
  const data = Buffer.alloc(64);
  data.writeUInt32BE(0x80000000, 0);
  data.writeUInt32BE(version, 16);
  data.writeUInt32BE(fields, 20);
  data.writeUInt32BE(0, 24); // initial sequence number, below the sequence numbers the cases use
  data.writeUInt32BE(1500, 28);
  data.writeUInt32BE(8192, 32);
  data.writeUInt32BE(kind, 36);
  data.writeUInt32BE(socket, 40);
  data.writeUInt32BE(cookie, 44);
  data.writeUInt32LE(0x0100007f, 48); // 127.0.0.1 in the field's host order
  return Buffer.concat([data, ...extensions]);
}

function extension(type: number, body: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(body.length / 4, 2);
  return Buffer.concat([head, body]);
}

// libsrt keeps the stream ID as little-endian 32-bit words.
export function streamIdWords(streamid: string): Buffer {
  const text = Buffer.from(streamid, 'utf8');
  const body = Buffer.alloc(Math.ceil(text.length / 4) * 4);
  text.copy(body);
  for (let i = 0; i < body.length; i += 4) body.writeUInt32LE(body.readUInt32BE(i), i);
  return body;
}

export function conclusionRequest(socket: number, cookie: number, options: SessionOptions): Buffer {
  const latency = options.latency_ms ?? 120;
  const hsreq = Buffer.alloc(12);
  hsreq.writeUInt32BE(SRT_VERSION, 0);
  hsreq.writeUInt32BE(SRT_FLAGS, 4);
  hsreq.writeUInt16BE(latency, 8);
  hsreq.writeUInt16BE(latency, 10);
  return handshake(socket, CONCLUSION, 5, EXT_HSREQ | EXT_CONFIG, cookie, [
    extension(HSREQ, hsreq),
    extension(SID, streamIdWords(options.streamid)),
  ]);
}

export function inductionRequest(socket: number): Buffer {
  return handshake(socket, INDUCTION, 4, 2, 0);
}

export class SrtSession {
  private readonly options: SessionOptions;
  private readonly pendingGroup = new Map<string, string>();
  private readonly linkGroup = new Map<string, string>();
  private readonly accepted = new Map<string, Promise<number | undefined>>();
  private readonly callers = new Set<number>();
  private waiter: Waiter | undefined;
  hidden = 0;
  opened = 0;
  refused = 0;

  constructor(options: SessionOptions) {
    this.options = options;
  }

  // Returns true when the datagram belongs to the session and stays out of the case.
  incoming(link: string, data: Buffer): boolean {
    if (wireType(data) === REG3 && this.pendingGroup.has(link)) {
      this.linkGroup.set(link, this.pendingGroup.get(link)!);
      return false;
    }
    const kind = controlType(data);
    if (kind === undefined) return false;
    const socket = data.readUInt32BE(12);
    if (!this.callers.has(socket)) return false;
    if (kind === HANDSHAKE && this.waiter?.socket === socket) {
      const { resolve } = this.waiter;
      this.waiter = undefined;
      resolve(data);
    }
    this.hidden++;
    return true;
  }

  // Called for every datagram a case sends to the receiver; returns what to send.
  async outgoing(link: string, data: Buffer, send: Send): Promise<Buffer> {
    if (link === 'endpoint') return data;
    const type = wireType(data);
    if (type === REG2 && data.length === 258) {
      this.pendingGroup.set(link, data.subarray(2).toString('hex'));
      return data;
    }
    if (type !== SRT_DATA || data.length < 16) return data;
    const group = this.linkGroup.get(link);
    if (!group) return data;
    let socket = this.accepted.get(group);
    if (!socket) {
      socket = this.open(link, send);
      this.accepted.set(group, socket);
    }
    const peer = await socket;
    if (peer === undefined) return data;
    const addressed = Buffer.from(data);
    addressed.writeUInt32BE(peer, 12);
    return addressed;
  }

  private reply(socket: number, request: Buffer, link: string, send: Send): Promise<Buffer | undefined> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter?.socket === socket) this.waiter = undefined;
        resolve(undefined);
      }, REPLY_SECONDS * 1000);
      this.waiter = {
        socket,
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
      };
      send(link, request).catch(() => undefined);
    });
  }

  private async open(link: string, send: Send): Promise<number | undefined> {
    const socket = CALLER_BASE + this.callers.size + 1;
    this.callers.add(socket);
    const induction = await this.reply(socket, inductionRequest(socket), link, send);
    if (!induction || induction.length < 64 || induction.readUInt32BE(36) !== INDUCTION) {
      this.refused++;
      return undefined;
    }
    const conclusion = await this.reply(
      socket,
      conclusionRequest(socket, induction.readUInt32BE(44), this.options),
      link,
      send,
    );
    if (!conclusion || conclusion.length < 64 || conclusion.readUInt32BE(36) !== CONCLUSION) {
      this.refused++;
      return undefined;
    }
    this.opened++;
    return conclusion.readUInt32BE(40);
  }
}
