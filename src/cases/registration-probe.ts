import { require } from '../oracle.ts';
import type { Script } from '../oracle.ts';
import { REG1, REG2, select } from '../wire.ts';
import type { Vectors } from '../wire.ts';
import { packetShape, regPackets } from './fixtures.ts';

const startupWindow = 1.5;
const replyWindow = 5.2;

async function unopenedProbe(s: Script) {
  const initial = await s.read('start', startupWindow);
  const probe = regPackets(initial, REG2).at(-1);
  require(probe && !select(initial, REG1).length, 'REG2 probe with no open REG1', packetShape(initial), {
    setup: true,
  });
  return probe;
}

export async function unansweredProbeControl(s: Script): Promise<void> {
  const initial = await unopenedProbe(s);
  const traffic = await s.read('reply-to-ngp', replyWindow);
  require(!select(traffic, REG1).length, 'no autonomous REG1 in the no-stimulus control', packetShape(
    traffic,
  ), { setup: true });
  require(regPackets(traffic, REG2).some(
    (packet) => packet.link === initial.link,
  ), 'continued probing in the no-stimulus control', packetShape(traffic), { setup: true });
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
