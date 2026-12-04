import { Packet } from './wire.ts';
import type { PacketRecord, Peer, Role, Vectors } from './wire.ts';

export type Status = 'passed' | 'failed' | 'inconclusive' | 'not testable' | 'not applicable' | 'observation';
export type Answer = readonly [string, string, number?, Peer?];
export type Answers = Readonly<Record<string, readonly Answer[]>>;
export type Mutation = readonly [string, number | null, Answer | null];

export interface Case {
  readonly name: string;
  readonly role: Role;
  readonly rules: readonly string[];
  readonly links?: number;
  readonly observe?: boolean;
  readonly external?: boolean;
  readonly control?: Case['play'];
  play(s: Script, vectors: Vectors): Promise<void>;
}

export interface SelfCheck {
  readonly answers: Answers;
  readonly mutation: Mutation;
  readonly failure: string;
  readonly mutationControls?: Answers;
  readonly controlAnswers?: Answers;
  readonly baseline?: Status;
  readonly changed?: Status;
}

export interface Transport {
  elapsed(): number;
  wallMillis(offset?: number): number;
  send(link: string, data: Buffer, peer: Peer | null): void;
  read(step: string, seconds: number): Promise<Packet[]>;
}

interface SendEvent {
  action: 'send';
  link: string;
  bytes: string;
  at_seconds: number;
  peer: Peer | null;
}
interface ReadEvent {
  action: 'read';
  step: string;
  at_seconds: number;
  window_seconds: number;
  packets: Packet[];
}
export type Trace = readonly (SendEvent | (Omit<ReadEvent, 'packets'> & { packets: PacketRecord[] }))[];

export class Failure extends Error {
  readonly rule?: string;

  constructor(detail: string, rule?: string) {
    super(detail);
    this.rule = rule;
  }
}
export class Inconclusive extends Error {}
export class NotTestable extends Error {}

export function require(
  condition: unknown,
  expected: string,
  seen: unknown,
  { setup = false, rule }: { setup?: boolean; rule?: string } = {},
): asserts condition {
  if (!condition) {
    const detail = `Expected ${expected}. Saw ${JSON.stringify(seen)}`;
    if (setup) throw new Inconclusive(detail);
    throw new Failure(detail, rule);
  }
}

export class Script {
  readonly trace: (SendEvent | ReadEvent)[] = [];
  readonly observations: string[] = [];

  readonly transport: Transport;
  readonly control?: Outcome;

  constructor(transport: Transport, control?: Outcome) {
    this.transport = transport;
    this.control = control;
  }

  send(link: string, data: Buffer, { peer = null }: { peer?: Peer | null } = {}): void {
    this.trace.push({
      action: 'send',
      link,
      bytes: data.toString('hex'),
      at_seconds: this.transport.elapsed(),
      peer,
    });
    this.transport.send(link, data, peer);
  }

  async read(step: string, seconds: number): Promise<Packet[]> {
    const at_seconds = this.transport.elapsed();
    const packets = await this.transport.read(step, seconds);
    this.trace.push({ action: 'read', step, at_seconds, window_seconds: seconds, packets });
    return packets;
  }

  wallMillis(offset = 0): number {
    return this.transport.wallMillis(offset);
  }

  note(observation: string): void {
    this.observations.push(observation);
  }

  receipt(): Trace {
    return this.trace.map((event) =>
      event.action === 'read' ? { ...event, packets: event.packets.map((packet) => packet.json()) } : event,
    );
  }
}

export interface Outcome {
  status: Status;
  detail: string;
  trace?: Trace;
  control?: Outcome;
  failedRule?: string;
}

interface Assessment {
  control?: Outcome;
  running?: () => boolean;
}

export function missingControl(control?: Outcome): Outcome {
  const status = control?.status;
  return {
    status: status === 'not applicable' || status === 'not testable' ? status : 'inconclusive',
    detail: control?.detail || 'A fresh no-stimulus control is required',
    ...(control ? { control } : {}),
  };
}

export async function assess(
  test: Case,
  transport: Transport,
  vectors: Vectors,
  { control, running }: Assessment = {},
): Promise<Outcome> {
  if (test.control && control?.status !== 'passed') return missingControl(control);
  const script = new Script(transport, control);
  let status: Status = 'passed';
  let detail = '';
  let failedRule: string | undefined;
  try {
    await test.play(script, vectors);
  } catch (error) {
    if (error instanceof Failure) {
      status = 'failed';
      failedRule = error.rule;
      if (failedRule && !test.rules.includes(failedRule))
        throw new Error('Failure named a rule outside the case');
    } else if (error instanceof Inconclusive) status = 'inconclusive';
    else if (error instanceof NotTestable) status = 'not testable';
    else throw error;
    detail = error.message;
  }
  if ((status === 'passed' || status === 'not testable') && running && !running()) {
    status = 'inconclusive';
    detail = 'Program exited during the observation window';
  }
  if (test.observe) {
    if (detail) script.note(detail);
    status = 'observation';
    detail = script.observations.join('\n');
  }
  return {
    status,
    detail,
    trace: script.receipt(),
    ...(control ? { control } : {}),
    ...(failedRule ? { failedRule } : {}),
  };
}

export class FixtureReplay implements Transport {
  private now = 0;
  readonly answers: Map<string, readonly Answer[]>;

  constructor(answers: Answers) {
    this.answers = new Map(Object.entries(answers));
  }

  elapsed(): number {
    return this.now;
  }
  wallMillis(offset = 0): number {
    return 1_850_000_000_000 + offset;
  }
  send(): void {}

  async read(step: string, seconds: number): Promise<Packet[]> {
    const packets = this.answers.get(step);
    if (!packets) throw new Error(`Missing fixture window ${step}`);
    this.answers.delete(step);
    this.now += seconds;
    return packets
      .map(([link, hex, offset, peer]) => new Packet(link, Buffer.from(hex, 'hex'), offset, peer))
      .filter((packet) => packet.offset <= seconds);
  }
}
