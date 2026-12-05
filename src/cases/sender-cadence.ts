import { require } from '../oracle.ts';
import type { Script } from '../oracle.ts';
import { KEEPALIVE, SRT_DATA, keepaliveResponse, wireType } from '../wire.ts';
import type { Packet, Vectors } from '../wire.ts';
import { confirm, echo, packetShape, registration, samePath, witnessWindow } from './fixtures.ts';

function hasSrtActivity(packet: Packet): boolean {
  const kind = wireType(packet.data);
  return (
    (kind === SRT_DATA && packet.data.length >= 16) ||
    (kind === KEEPALIVE && keepaliveResponse(packet.data))
  );
}

export async function checkSenderCadence(s: Script, vectors: Vectors, checkRegistration: boolean) {
  const [group, joins] = await registration(s, vectors, { both: !checkRegistration });
  confirm(s, joins, vectors['reg3']);
  const start = s.transport.elapsed();
  const paths = new Map(joins.map((join) => [join.link, { join, arrivals: [0] }]));
  const retries: { packet: Packet; time: number }[] = [];
  for (let i = 0; i < 16; i++) {
    const packets = await s.read(`idle-${i}`, 0.55);
    for (const packet of packets) {
      const path = paths.get(packet.link);
      if (!path || packet.receivedAt < start || !samePath(packet, path.join)) continue;
      const time = packet.receivedAt - start;
      if (hasSrtActivity(packet)) {
        path.arrivals.push(time);
        packet.rules.add('KA-01');
      }
      if (checkRegistration && i >= 2 && packet.data.equals(group)) {
        retries.push({ packet, time });
      }
    }
    echo(s, packets);
  }
  for (const [link, { join, arrivals }] of paths) {
    arrivals.push(s.transport.elapsed() - start);
    const gaps = arrivals.slice(1).map((current, i) => current - arrivals[i]);
    if (Math.max(...gaps) < 4) continue;
    const controlSent = s.transport.elapsed();
    s.send(link, vectors['reg3'], { peer: join.peer });
    const control = await s.read(`idle-health-${link}`, witnessWindow);
    const gapRetries = retries
      .filter(
        ({ packet, time }) =>
          packet.link === link &&
          gaps.some((gap, i) => gap >= 4 && time >= arrivals[i] && time < arrivals[i + 1]),
      )
      .map(({ packet }) => packet);
    const controlOnPath = control.filter((packet) => packet.receivedAt >= controlSent && samePath(packet, join));
    const controlRetries = controlOnPath.filter((packet) => packet.data.equals(group));
    if (gapRetries.length && controlRetries.length) {
      require(false, 'no REG2 in place of KEEPALIVE', packetShape([...gapRetries, ...controlRetries]), {
        rule: 'REG-11',
      });
    }
    require(controlOnPath.some(hasSrtActivity), 'a working registered link after the silence', packetShape(
      control,
    ), {
      setup: true,
    });
    require(false, `no four-second silence on link ${link}`, gaps.map((gap) => Number(gap.toFixed(4))), {
      rule: 'KA-01',
    });
  }
}
