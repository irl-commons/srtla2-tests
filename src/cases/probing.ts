import type { Script } from '../oracle.ts';
import { REG1, REG_NGP, header, wireType } from '../wire.ts';
import type { Packet, Peer } from '../wire.ts';

// A link is a socket: the source address and port of the sender's datagrams. A new port on the same
// address needs its own probe answer. Without a peer, as in some fixtures, the link name stands in.
const socketKey = (link: string, peer: Peer | null) => (peer ? peer.join(':') : `link:${link}`);
const NGP = header(REG_NGP).toString('hex');

type Step =
  | { at: number; order: number; packet: Packet }
  | { at: number; order: number; link: string; peer: Peer | null };

// The first REG1 that arrived on a socket where no REG_NGP of ours had gone out before it (REG-19).
// Only REG_NGP in the trace counts, and the harness sends it only in answer to a REG2. A REG_NGP
// without a peer goes where the transport sends it: to the latest source seen on its link.
export function reg1BeforeNgp(trace: Script['trace']): Packet | undefined {
  const steps: Step[] = [];
  for (const event of trace) {
    if (event.action === 'read') {
      for (const packet of event.packets) steps.push({ at: packet.receivedAt, order: steps.length, packet });
    } else if (event.link !== 'endpoint' && event.bytes.startsWith(NGP)) {
      steps.push({ at: event.at_seconds, order: steps.length, link: event.link, peer: event.peer });
    }
  }
  // A REG1 that arrived at the same moment as a REG_NGP went out cannot have followed it.
  steps.sort((x, y) => x.at - y.at || Number('link' in x) - Number('link' in y) || x.order - y.order);
  const lastPeer = new Map<string, Peer>();
  const released = new Set<string>();
  for (const step of steps) {
    if ('link' in step) {
      released.add(socketKey(step.link, step.peer ?? lastPeer.get(step.link) ?? null));
      continue;
    }
    const { packet } = step;
    if (packet.peer) lastPeer.set(packet.link, packet.peer);
    if (packet.data.length >= 2 && wireType(packet.data) === REG1 && !released.has(socketKey(packet.link, packet.peer))) {
      return packet;
    }
  }
  return undefined;
}
