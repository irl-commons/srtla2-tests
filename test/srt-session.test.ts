import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SrtSession, conclusionRequest, inductionRequest, streamIdWords } from '../src/srt-session.ts';
import { srtPacket } from '../src/wire.ts';

function reg2(fill: number): Buffer {
  const data = Buffer.alloc(258, fill);
  data.writeUInt16BE(0x9201);
  return data;
}

function answer(request: Buffer, kind: number, socket: number, cookie = 0): Buffer {
  const reply = Buffer.alloc(64);
  reply.writeUInt32BE(0x80000000, 0);
  reply.writeUInt32BE(request.readUInt32BE(40), 12);
  reply.writeUInt32BE(5, 16);
  reply.writeUInt32BE(kind, 36);
  reply.writeUInt32BE(socket, 40);
  reply.writeUInt32BE(cookie, 44);
  return reply;
}

test('the stream ID is sent as little-endian words, padded to a whole word', () => {
  assert.deepEqual(streamIdWords('live_abc'), Buffer.from('evil' + 'cba_', 'ascii'));
  assert.deepEqual(streamIdWords('abcde'), Buffer.from([0x64, 0x63, 0x62, 0x61, 0, 0, 0, 0x65]));
});

test('the caller handshake asks for HSv5 with HSREQ and the stream ID', () => {
  const induction = inductionRequest(7);
  assert.equal(induction.length, 64);
  assert.equal(induction.readUInt32BE(16), 4);
  assert.equal(induction.readUInt32BE(36), 1);
  const conclusion = conclusionRequest(7, 0xc00c1e, { streamid: 'live_x', latency_ms: 200 });
  assert.equal(conclusion.readUInt32BE(16), 5);
  assert.equal(conclusion.readUInt32BE(20), 5);
  assert.equal(conclusion.readUInt32BE(36), 0xffffffff);
  assert.equal(conclusion.readUInt32BE(44), 0xc00c1e);
  assert.equal(conclusion.readUInt16BE(64), 1);
  assert.equal(conclusion.readUInt16BE(66), 3);
  assert.equal(conclusion.readUInt16BE(76), 200);
  assert.equal(conclusion.readUInt16BE(80), 5);
  assert.equal(conclusion.readUInt16BE(82), 2);
  assert.equal(conclusion.length, 64 + 16 + 12);
});

test('data after REG3 goes to the accepted socket and the session control stays out of the case', async () => {
  const session = new SrtSession({ streamid: 'live_x' });
  const sent: [string, Buffer][] = [];
  const send = async (link: string, data: Buffer) => {
    sent.push([link, data]);
    const kind = data.readUInt32BE(36);
    queueMicrotask(() =>
      session.incoming(link, kind === 1 ? answer(data, 1, 0, 0xabc) : answer(data, 0xffffffff, 0x1234)),
    );
  };
  assert.deepEqual(await session.outgoing('a', srtPacket(5), send), srtPacket(5));
  await session.outgoing('a', reg2(1), send);
  assert.equal(session.incoming('a', Buffer.from([0x92, 0x02])), false);
  const data = await session.outgoing('a', srtPacket(6), send);
  assert.equal(data.readUInt32BE(12), 0x1234);
  assert.equal(data.readUInt32BE(0), 6);
  assert.equal(sent.length, 2);
  assert.equal(sent[1][1].readUInt32BE(44), 0xabc);
  assert.equal((await session.outgoing('a', srtPacket(7), send)).readUInt32BE(12), 0x1234);
  assert.equal(sent.length, 2);

  const ack = Buffer.alloc(44);
  ack.writeUInt32BE(0x80020000, 0);
  ack.writeUInt32BE(sent[0][1].readUInt32BE(40), 12);
  assert.equal(session.incoming('b', ack), true);
  const foreign = Buffer.from(ack);
  foreign.writeUInt32BE(99, 12);
  assert.equal(session.incoming('b', foreign), false);
  assert.equal(session.incoming('a', Buffer.from([0x90, 0x00])), false);
  assert.equal(session.opened, 1);
});

test('a refused handshake leaves the data as the case wrote it', async () => {
  const session = new SrtSession({ streamid: 'live_x' });
  const send = async (link: string, data: Buffer) => {
    queueMicrotask(() => session.incoming(link, answer(data, 1003, 0)));
  };
  await session.outgoing('a', reg2(2), send);
  session.incoming('a', Buffer.from([0x92, 0x02]));
  assert.deepEqual(await session.outgoing('a', srtPacket(8), send), srtPacket(8));
  assert.equal(session.refused, 1);
});
