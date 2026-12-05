import { Failure, require } from '../oracle.ts';
import type { Case, Script } from '../oracle.ts';
import { REG1, REG2, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { packetShape } from './fixtures.ts';
import { reg1BeforeNgp } from './probing.ts';

const startupWindow = 0.1;
const startupReads = 30;
// The probes go unanswered this long first, so a sender that falls back to REG1 shows it.
const unanswered = 3;
const watch = 6;
// How long the program must still run after its first REG1 for a pass, so that a move shortly after shows.
const watchedAfterReg1 = 2;

const isProbe = (p: Packet) => p.data.length === 258 && wireType(p.data) === REG2;
const isReg1 = (p: Packet) => p.data.length >= 2 && wireType(p.data) === REG1;

function noEarlyReg1(s: Script) {
  const early = reg1BeforeNgp(s.trace);
  if (!early) return;
  throw new Failure(`REG1 on link ${early.link} at ${early.receivedAt.toFixed(3)} s with no REG_NGP there before it`,
    'REG-19', 'REG1 only on a link where REG_NGP answered a probe');
}

// REG-19: the probes first go unanswered for a while, then REG_NGP answers the latest probe on link a only.
// Link b gets no answer to anything, and no REG1 is answered. A REG1 on any socket without an earlier REG_NGP
// there fails. This covers a sender that opens with REG1, one that falls back to REG1 when its probes get no
// answer, and one that moves or repeats its REG1 on link b.
export async function txReg1AfterNgp(s: Script, vectors: Vectors) {
  const seen: Packet[] = [];
  let probeA: Packet | undefined;
  for (let i = 0; i < startupReads && !probeA; i++) {
    const traffic = await s.read(`startup-${i}`, startupWindow);
    seen.push(...traffic);
    noEarlyReg1(s);
    probeA = traffic.find((p) => p.link === 'a' && isProbe(p));
  }
  require(probeA, 'a startup probe on link a', packetShape(seen), { setup: true });
  const quiet = await s.read('unanswered-probes', unanswered);
  seen.push(...quiet);
  noEarlyReg1(s);
  probeA = quiet.filter((p) => p.link === 'a' && isProbe(p)).at(-1) ?? probeA;
  s.send('a', vectors['reg-ngp'], { peer: probeA.peer });
  const traffic = await s.read('after-ngp', watch);
  seen.push(...traffic);
  noEarlyReg1(s);
  const first = traffic.find(isReg1);
  require(first, 'a REG1 after the REG_NGP', packetShape(traffic), { setup: true, reason: 'not_exercised' });
  // Watch two seconds after the first REG1, so that a move or repeat to link b shortly after it shows.
  const rest = first.receivedAt + watchedAfterReg1 - s.transport.elapsed();
  if (rest > 0) {
    seen.push(...await s.read('after-reg1', rest));
    noEarlyReg1(s);
  }
  require(seen.some((p) => p.link === 'b' && isProbe(p)), 'a probe on link b', packetShape(seen), { setup: true });
  s.settle(first.receivedAt + watchedAfterReg1);
}

export const cases: readonly Case[] = [
  { name: 'tx-reg1-after-ngp', role: 'sender', rules: ['REG-19'], play: txReg1AfterNgp },
];
