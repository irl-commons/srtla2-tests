import { require } from '../oracle.ts';
import type { Script } from '../oracle.ts';
import { KEEPALIVE, REG1, REG2, select } from '../wire.ts';
import type { Vectors } from '../wire.ts';
import { firstAttempt, offer, packetShape, regPackets } from './fixtures.ts';

const startupWindow = 1.5;
const replyWindow = 5.2;
// Halfway between the timers of the senders in use: a tick of 1 second, and timeouts of 4 seconds.
const refusalWindow = 2.5;

// A sender that opens with REG1 never has a REG2 probe for REG_NGP to answer, so the case's
// condition does not arise.
async function unopenedProbe(s: Script) {
  const initial = await s.read('start', startupWindow);
  const probe = regPackets(initial, REG2).at(-1);
  require(!select(initial, REG1).length, 'REG2 probe with no open REG1', packetShape(initial), {
    setup: true, reason: 'not_exercised',
  });
  require(probe, 'REG2 probe with no open REG1', packetShape(initial), { setup: true });
  return probe;
}

export async function unansweredProbeControl(s: Script): Promise<void> {
  const initial = await unopenedProbe(s);
  const traffic = await s.read('reply-to-ngp', replyWindow);
  // REG1 without REG_NGP leaves nothing that REG_NGP could be shown to cause.
  require(!select(traffic, REG1).length, 'no autonomous REG1 in the no-stimulus control', packetShape(
    traffic,
  ), { setup: true, reason: 'not_exercised' });
  require(regPackets(traffic, REG2).some(
    (packet) => packet.link === initial.link,
  ), 'continued probing in the no-stimulus control', packetShape(traffic), { setup: true });
}

// One arm of the FMT-03 comparison: REG_NGP, bare or padded, answers the latest registration
// packet of a fresh sender's first moments (a REG2 probe if there is one, else REG1), and the arm
// records the first REG1 after it. The pair compares the two arms.
export async function ngpReaction(s: Script, vectors: Vectors, padded: boolean): Promise<void> {
  const initial = await s.read('start', startupWindow);
  const probe = regPackets(initial, REG2).at(-1) ?? regPackets(initial, REG1).at(-1);
  require(probe, 'a REG2 probe or REG1 to answer', packetShape(initial), { setup: true });
  const response = padded ? Buffer.concat([vectors['reg-ngp'], Buffer.alloc(30)]) : vectors['reg-ngp'];
  const sent = s.transport.elapsed();
  s.send(probe.link, response, { peer: probe.peer });
  const traffic = (await s.read('ngp-reaction', replyWindow)).filter((packet) => packet.receivedAt >= sent);
  const first = select(traffic, REG1, null, { rules: ['FMT-03'] })[0];
  s.react(first
    ? { kind: 'REG1', delay_seconds: Number((first.receivedAt - sent).toFixed(3)) }
    : { kind: 'none' });
  s.note(first ? `First REG1 ${(first.receivedAt - sent).toFixed(3)} s after REG_NGP` : 'No REG1 after REG_NGP');
}

// One arm of the FMT-03 comparison for REG_ERR: it refuses the first REG1 of a fresh sender with REG_ERR,
// bare or padded, and records whether the sender sends REG1 again and whether it sends KEEPALIVE, which shows
// that it counts the link as alive. Then it answers the latest REG1 with a valid REG2 and records whether the
// sender accepts it, which shows whether the registration is still open. The arm keeps no delays: the timers
// of a sender can run on a tick of one second, so the same sender can act a whole second later.
export async function regErrReaction(s: Script, vectors: Vectors, padded: boolean): Promise<void> {
  const [, request] = await firstAttempt(s, vectors);
  const refusal = padded ? Buffer.concat([vectors['reg-err'], Buffer.alloc(30)]) : vectors['reg-err'];
  const sent = s.transport.elapsed();
  s.send(request.link, refusal, { peer: request.peer });
  const traffic = (await s.read('regerr-reaction', refusalWindow)).filter((packet) => packet.receivedAt >= sent);
  const repeats = select(traffic, REG1, null, { rules: ['FMT-03'] });
  const keepalive = select(traffic, KEEPALIVE, null, { rules: ['FMT-03'] }).length > 0;
  const latest = regPackets(repeats, REG1).at(-1) ?? request;
  const answer = offer(latest, vectors);
  s.send(latest.link, answer, { peer: latest.peer });
  const joins = regPackets(await s.read('reg2-after-regerr', refusalWindow), REG2);
  const accepts_reg2 = joins.some((packet) => packet.data.equals(answer));
  s.react({ kind: repeats.length ? 'REG1' : 'none', keepalive, accepts_reg2 });
  s.note(`After REG_ERR: ${repeats.length ? '' : 'no '}REG1, ${keepalive ? '' : 'no '}KEEPALIVE, REG2 ${accepts_reg2 ? '' : 'not '}accepted`);
}

export async function replyToProbe(s: Script, vectors: Vectors, padded: boolean): Promise<void> {
  const probe = await unopenedProbe(s);
  const response = padded ? Buffer.concat([vectors['reg-ngp'], Buffer.alloc(30)]) : vectors['reg-ngp'];
  const rule = padded ? 'FMT-03' : 'REG-06';
  const sent = s.transport.elapsed();
  s.send(probe.link, response, { peer: probe.peer });
  const traffic = (await s.read('reply-to-ngp', replyWindow)).filter((packet) => packet.receivedAt >= sent);
  const replies = select(traffic, REG1, null, { rules: [rule] });
  if (!replies.length) {
    const latest = regPackets(traffic, REG2)
      .filter((packet) => packet.link === probe.link)
      .at(-1);
    require(latest, 'a new probe for the working bare REG_NGP control', packetShape(traffic), {
      setup: true,
    });
    const controlSent = s.transport.elapsed();
    s.send(latest.link, vectors['reg-ngp'], { peer: latest.peer });
    const control = (await s.read('ngp-working-control', replyWindow))
      .filter((packet) => packet.receivedAt >= controlSent);
    require(select(control, REG1, latest.link)
      .length, 'REG1 in the working bare REG_NGP control', packetShape(control), { setup: true });
  }
  require(replies.some(
    (packet) => packet.link === probe.link,
  ), 'REG1 on the probed path after REG_NGP', packetShape(replies));
}
