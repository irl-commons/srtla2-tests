import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assess, FixtureReplay } from '../src/oracle.ts';
import type { SelfCheck } from '../src/oracle.ts';
import { keepaliveOfLength } from '../src/cases/keepalive-lengths.ts';
import { vectors } from '../src/spec.ts';
import { suite } from '../src/suite.ts';
import { keepaliveResponse } from '../src/wire.ts';

const examples: Record<string, SelfCheck> = JSON.parse(readFileSync(new URL('answers.json', import.meta.url), 'utf8'));

test('a KEEPALIVE of any length counts as one', () => {
  for (const length of [2, 3, 11, 100, 1400]) assert.ok(keepaliveResponse(keepaliveOfLength(length, 7)), String(length));
  const tail = Buffer.concat([vectors['keepalive-timestamp'], Buffer.alloc(22, 0xff)]);
  assert.ok(keepaliveResponse(tail), 'a 32-byte KEEPALIVE whose payload is not zero padding');
  assert.ok(!keepaliveResponse(Buffer.from('90', 'hex')));
  assert.ok(!keepaliveResponse(Buffer.from('9202', 'hex')));
});

test('the length cases send KEEPALIVEs of their length', async () => {
  for (const length of [3, 11, 100, 1400]) {
    const name = `rx-ka-keepalive-len${length}`;
    const item = suite.find((entry) => entry.name === name)!;
    const control = await assess({ ...item, control: undefined, play: item.control! },
      new FixtureReplay(examples[name].controlAnswers!), vectors);
    const outcome = await assess(item, new FixtureReplay(examples[name].answers), vectors, { control });
    assert.equal(outcome.status, 'passed', outcome.detail);
    const sends = outcome.trace!.filter((event) => event.action === 'send' && event.bytes.startsWith('9000'));
    assert.deepEqual(sends.map((event) => event.action === 'send' && event.bytes.length / 2), [length], name);
  }
});
