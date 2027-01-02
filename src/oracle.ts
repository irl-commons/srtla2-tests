import { Packet } from './wire.ts';
import type { PacketRecord, Peer, Role, Vectors } from './wire.ts';

export type Status = 'passed' | 'failed' | 'inconclusive' | 'not testable' | 'not applicable' | 'observation';
export const inconclusiveReasons = [
  'missing_witness', 'start_failed', 'not_ready', 'program_exited', 'links_unavailable',
  'control_unavailable', 'capture_limit', 'transport_error', 'timing_margin', 'fixture_timing', 'event_loop_delay',
  'not_exercised',
] as const;
export type InconclusiveReason = (typeof inconclusiveReasons)[number];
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
  // An observation whose rule still gets a row: inconclusive, labelled "measured", with the counts the
  // case recorded, for a rule that names no number to judge them against.
  readonly measured?: boolean;
  // Rules whose failure leaves this case without the packet it judges.
  readonly needs?: readonly string[];
  // The trial labels that name that packet as missing. Only these make a row blocked.
  readonly neededPackets?: readonly string[];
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
  // Closes the harness listening socket for a while, so the sender's datagrams draw ICMP port
  // unreachable, then reopens it on the same port.
  interrupt?(seconds: number): Promise<void>;
  // Resolves once every datagram sent so far has left the harness.
  flush?(): Promise<void>;
  // One read window during which `tick` runs at its start and then every `every` seconds.
  readPulsed?(step: string, seconds: number, every: number, tick: () => void): Promise<Packet[]>;
  // One read window that ends `linger` seconds after `done` first holds for what has arrived, or after `seconds`.
  readUntil?(step: string, seconds: number, done: (packets: readonly Packet[]) => boolean, linger: number): Promise<Packet[]>;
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
  readonly label?: string;

  constructor(detail: string, rule?: string, label?: string) {
    super(detail);
    this.rule = rule;
    this.label = label;
  }
}
export class Inconclusive extends Error {
  readonly reason: InconclusiveReason;
  readonly label?: string;

  constructor(detail: string, reason: InconclusiveReason = 'missing_witness', label?: string) {
    super(detail);
    this.reason = reason;
    this.label = label;
  }
}
export class NotTestable extends Error {}
// The condition the case judges never arose, so the rule does not apply to this trial.
export class NotApplicable extends Error {
  readonly label?: string;
  constructor(message: string, label?: string) {
    super(message);
    this.label = label;
  }
}

// Absolute paths never leave the runner in a detail or label.
export function scrubPaths(text: string): string {
  return text.replace(/(^|[^\w.~-])(?:~|\.{1,2})?\/(?:[\w.@%+~-]+\/?)+/g, '$1<path>');
}

export function require(
  condition: unknown,
  expected: string,
  seen: unknown,
  { setup = false, rule, reason }: { setup?: boolean; rule?: string; reason?: InconclusiveReason } = {},
): asserts condition {
  if (!condition) {
    const detail = `Expected ${expected}. Saw ${JSON.stringify(seen)}`;
    if (setup) throw new Inconclusive(detail, reason, expected);
    throw new Failure(detail, rule, expected);
  }
}

export class Script {
  readonly trace: (SendEvent | ReadEvent)[] = [];
  readonly observations: string[] = [];

  readonly transport: Transport;
  readonly control?: Outcome;
  // A verdict that rests only on traffic before this time survives a later program exit.
  settledAt?: number;
  reaction?: Reaction;
  measurement?: Measurement;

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

  // Reads one window while it sends a datagram on a link at the start and then every `every` seconds.
  // A replay without timing sends one datagram and reads the window.
  async readPulsed(step: string, seconds: number, link: string, next: () => Buffer, every = 0.5): Promise<Packet[]> {
    const at_seconds = this.transport.elapsed();
    const tick = () => this.send(link, next());
    let packets: Packet[];
    if (this.transport.readPulsed) packets = await this.transport.readPulsed(step, seconds, every, tick);
    else {
      tick();
      packets = await this.transport.read(step, seconds);
    }
    this.trace.push({ action: 'read', step, at_seconds, window_seconds: seconds, packets });
    return packets;
  }

  // Reads one window that ends `linger` seconds after `done` first holds, or after `seconds`.
  // A replay without timing reads the whole window.
  async readUntil(
    step: string, seconds: number, done: (packets: readonly Packet[]) => boolean, linger: number,
  ): Promise<Packet[]> {
    const at_seconds = this.transport.elapsed();
    const packets = this.transport.readUntil
      ? await this.transport.readUntil(step, seconds, done, linger)
      : await this.transport.read(step, seconds);
    const window_seconds = Number((this.transport.elapsed() - at_seconds).toFixed(3));
    this.trace.push({ action: 'read', step, at_seconds, window_seconds, packets });
    return packets;
  }

  wallMillis(offset = 0): number {
    return this.transport.wallMillis(offset);
  }

  note(observation: string): void {
    this.observations.push(observation);
  }

  settle(at: number): void {
    this.settledAt = at;
  }

  react(reaction: Reaction): void {
    this.reaction = reaction;
  }

  // Waits until the datagrams sent so far are on the wire, where the transport queues them.
  async flush(): Promise<void> {
    await this.transport.flush?.();
  }

  // Interrupts the harness side of the wire, where the transport supports it.
  async interrupt(step: string, seconds: number): Promise<void> {
    const at_seconds = this.transport.elapsed();
    await (this.transport.interrupt ? this.transport.interrupt(seconds) : this.transport.read(step, seconds));
    this.trace.push({ action: 'read', step, at_seconds, window_seconds: seconds, packets: [] });
  }

  receipt(): Trace {
    return this.trace.map((event) =>
      event.action === 'read'
        ? { ...event, packets: event.packets.map((packet) => packet.json(event.at_seconds)) }
        : event,
    );
  }
}

export interface ProgramExit {
  // Seconds on the trial clock, the same clock as the trace.
  at_seconds: number;
  // The read window that was open or last opened when the program exited.
  step: string | null;
}

// What a comparison arm saw after its stimulus: the first REG1 and its delay, or none. The REG_ERR arms keep
// no delay, but whether a KEEPALIVE came and whether the sender accepted a REG2 after the refusal.
export interface Reaction {
  kind: 'REG1' | 'none';
  delay_seconds?: number;
  keepalive?: boolean;
  accepts_reg2?: boolean;
}

// What a measured observation counted in one trial (see Case.measured).
export interface Measurement {
  sent: number;
  answered: number;
  // Seconds from the first send to the first second whose answers fell short of its sends.
  drops_from_second: number | null;
  answered_after_pause: boolean;
  // Seconds of the burst in which the harness sent too slowly for the counts to compare.
  slow_seconds: number[];
}

export interface Outcome {
  status: Status;
  detail: string;
  reaction?: Reaction;
  measurement?: Measurement;
  // The expectation that decided the trial, as written in the case.
  label?: string;
  // The last read window of the trial.
  step?: string;
  exit?: ProgramExit;
  reason?: InconclusiveReason;
  maxEventLoopDelayNs?: number;
  trace?: Trace;
  control?: Outcome;
  failedRule?: string;
}

interface Assessment {
  control?: Outcome;
  running?: () => boolean;
  exitedAt?: () => number | undefined;
}

export function stepAt(trace: Script['trace'], seconds?: number): string | null {
  const reads = trace.filter((event) => event.action === 'read');
  const open = seconds === undefined ? reads : reads.filter((event) => event.at_seconds <= seconds);
  return open.at(-1)?.step ?? null;
}

export function missingControl(control?: Outcome): Outcome {
  const status = control?.status;
  return {
    status: status === 'not applicable' || status === 'not testable' ? status : 'inconclusive',
    detail: control?.detail || 'A fresh no-stimulus control is required',
    ...(status !== 'not applicable' && status !== 'not testable' ? { reason: 'control_unavailable' } : {}),
    ...(control ? { control } : {}),
  };
}

export async function assess(
  test: Case,
  transport: Transport,
  vectors: Vectors,
  { control, running, exitedAt }: Assessment = {},
): Promise<Outcome> {
  if (test.control && control?.status !== 'passed') return missingControl(control);
  const script = new Script(transport, control);
  let status: Status = 'passed';
  let detail = '';
  let label: string | undefined;
  let reason: InconclusiveReason | undefined;
  let failedRule: string | undefined;
  let exit: ProgramExit | undefined;
  try {
    await test.play(script, vectors);
  } catch (error) {
    if (error instanceof Failure || error instanceof Inconclusive || error instanceof NotApplicable) {
      label = error.label ?? error.message;
    } else if (error instanceof NotTestable) label = error.message;
    if (error instanceof Failure) {
      status = 'failed';
      failedRule = error.rule;
      if (failedRule && !test.rules.includes(failedRule))
        throw new Error('Failure named a rule outside the case');
    } else if (error instanceof Inconclusive) {
      status = 'inconclusive';
      reason = error.reason;
    } else if (error instanceof NotTestable) status = 'not testable';
    else if (error instanceof NotApplicable) status = 'not applicable';
    else throw error;
    detail = error.message;
  }
  const exitAt = running && !running() ? exitedAt?.() : undefined;
  const settledBeforeExit =
    status === 'passed' && script.settledAt !== undefined && exitAt !== undefined && exitAt >= script.settledAt;
  if (
    (status === 'passed' || status === 'not testable' || status === 'not applicable' || reason === 'missing_witness') &&
    running && !running() && !settledBeforeExit
  ) {
    status = 'inconclusive';
    detail = ['Program exited during the observation window', detail].filter(Boolean).join('. ');
    reason = 'program_exited';
    if (exitAt !== undefined) exit = { at_seconds: Number(exitAt.toFixed(3)), step: stepAt(script.trace, exitAt) };
  }
  // An observation spoiled by the harness stays inconclusive with that reason, so that it is run again. So does
  // a measured observation whose program exited, since its counts would look like those of a strict limit.
  const kept = status === 'inconclusive' &&
    (reason === 'fixture_timing' || reason === 'transport_error' || (test.measured === true && reason === 'program_exited'));
  if (test.observe && !kept) {
    if (detail) script.note(detail);
    status = 'observation';
    detail = script.observations.join('\n');
    reason = undefined;
    // An observation has no verdict to explain; an exit stays in its notes.
    exit = undefined;
  }
  const step = stepAt(script.trace);
  return {
    status,
    detail,
    ...(label !== undefined && status !== 'passed' && status !== 'observation' ? { label } : {}),
    ...(step !== null ? { step } : {}),
    ...(exit ? { exit } : {}),
    ...(reason ? { reason } : {}),
    ...(status === 'passed' && script.reaction ? { reaction: script.reaction } : {}),
    ...(test.measured && status === 'observation' && script.measurement ? { measurement: script.measurement } : {}),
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
    const started = this.now;
    this.now += seconds;
    return packets
      .filter(([, , offset = 0]) => offset <= seconds)
      .map(([link, hex, offset = 0, peer]) => new Packet(link, Buffer.from(hex, 'hex'), started + offset, peer));
  }
}
