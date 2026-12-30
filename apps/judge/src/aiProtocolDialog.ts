import {
  protocolLimits,
  type ProtocolDiagnosis,
  type ProtocolEvent,
  type ProtocolFault,
  type ProtocolHelper,
  type ProtocolRun,
  type ProtocolStage,
  type ProtocolStep
} from "@libreoj/judge-protocol";

type Cause = ProtocolDiagnosis["cause"];

export function malformedMessage(stage: ProtocolStage, fault: ProtocolFault): Buffer {
  const prefix = stage.queries ? `${stage.queries.command} ` : "";
  const wrap = (body: string) =>
    Buffer.from(stage.framing === "line" ? `${prefix}${body}\n` : `${Buffer.byteLength(body)}\n${body}`);
  switch (fault) {
    case "truncated":
      return Buffer.from(stage.framing === "line" ? stage.queries?.command || "+" : "2\nx");
    case "oversized":
      return wrap("9".repeat(stage.payloadBytes + 1));
    case "empty":
      return Buffer.from(stage.framing === "line" ? "\n" : "0\n");
    case "non_numeric":
      return wrap("NaN");
    case "out_of_range":
      return wrap(
        String(
          stage.integer.max === Number.MAX_SAFE_INTEGER
            ? BigInt(stage.integer.min) - 1n
            : BigInt(stage.integer.max) + 1n
        )
      );
    case "silence":
    case "broken_pipe":
      return Buffer.alloc(0);
    default:
      throw new Error("Invalid peer mutation");
  }
}

export class Transcript {
  readonly events: ProtocolEvent[] = [];
  truncated = false;

  constructor(private readonly elapsed: () => number) {}

  note(event: Omit<ProtocolEvent, "atMs">) {
    if (this.truncated) return;
    const entry = { ...event, atMs: this.elapsed() };
    if (
      this.events.length >= protocolLimits.transcriptMessages ||
      Buffer.byteLength(JSON.stringify([...this.events, entry])) > protocolLimits.transcriptBytes
    ) {
      this.truncated = true;
      return;
    }
    this.events.push(entry);
  }
}

// Relay only complete authorized frames. Payloads live for the duration of this
// private dialogue. No stdout, diagnostic string or hidden byte reaches a report.
export class ProtocolDialog {
  diagnosis?: ProtocolDiagnosis;
  lastAnswer?: Buffer;
  messages = 0;
  bytes = 0;
  private queries = 0;
  private received = 0;
  private answered = false;
  private readonly traffic = {
    to_helper: Buffer.allocUnsafe(protocolLimits.wireBytes),
    to_solution: Buffer.allocUnsafe(protocolLimits.wireBytes)
  };
  private readonly receivedBytes = { to_helper: 0, to_solution: 0 };
  private readonly consumed = { to_helper: 0, to_solution: 0 };
  private choices: Buffer[] = [];
  constructor(
    private readonly stage: ProtocolStep,
    private readonly helper: ProtocolHelper,
    private readonly policy: ProtocolStage,
    private readonly previous?: Buffer,
    private readonly transcript?: Transcript
  ) {}

  private fail(cause: Cause, role: ProtocolDiagnosis["role"]) {
    if (!this.diagnosis || role === this.helper) this.diagnosis = { cause, role };
  }

  private note(direction: ProtocolEvent["direction"], bytes: number, frame: ProtocolEvent["frame"]) {
    this.messages++;
    this.transcript?.note({ stage: this.stage, direction, bytes, frame });
    if (this.messages > protocolLimits.messages) this.fail("livelock", direction === "to_helper" ? "std" : this.helper);
  }

  inject(fault: ProtocolFault) {
    const bytes = malformedMessage(this.policy, fault);
    this.bytes += bytes.length;
    this.note("to_helper", bytes.length, "invalid");
    return bytes;
  }

  private solution(message: Buffer): ProtocolEvent["frame"] {
    const { integer, queries, payloadBytes, framing } = this.policy;
    const fail = (cause: Cause): "invalid" => {
      this.fail(cause, "std");
      return "invalid";
    };
    if (!message.length || message.length > payloadBytes) return fail("wrong_length");
    let text = message.toString();
    if (
      framing === "line" &&
      (!Buffer.from(text).equals(message) ||
        // eslint-disable-next-line no-control-regex
        /[\x00-\x08\x0a-\x1f\x7f]/.test(text))
    )
      return fail("bad_framing");
    if (this.answered && !this.policy.multiple) return fail("bad_framing");
    let query = false;
    if (queries) {
      const fields = text.trim().split(/\s+/);
      if ((integer && fields.length !== 2) || ![queries.command, queries.answer].includes(fields[0]))
        return fail("bad_framing");
      query = fields[0] === queries.command;
      if (query && ++this.queries > (queries.max ?? protocolLimits.messages)) return fail("excess_queries");
      if (integer) [, text] = fields;
    }
    if (integer) {
      const token = framing === "line" ? text.trim() : text;
      if (!/^[+-]?\d+$/.test(token)) return fail("bad_framing");
      const value = Number(token);
      if (!Number.isSafeInteger(value) || value < integer.min || value > integer.max)
        return fail(query ? "illegal_query" : "bad_framing");
    }
    if (!query) {
      // A numeric return value does not authorize a side channel in its spelling.
      this.lastAnswer = integer ? Buffer.from(String(Number(text))) : message;
      this.answered = true;
    }
    if (this.policy.multiple) return "message";
    return query ? "query" : "answer";
  }

  private permitted(data: Buffer, offset: number) {
    if (this.policy.deferIncoming) {
      if (this.policy.framing === "length") return this.lengthFrame(data, this.helper);
      const end = data.indexOf(10, offset);
      if ((end < 0 ? data.length : end) > protocolLimits.payloadBytes + 1) this.fail("wrong_length", this.helper);
      return end + 1;
    }
    if (!offset) {
      const { queries } = this.policy;
      if (queries && this.received >= (queries.opening ?? 1) + this.queries) {
        this.fail("information_flow", this.helper);
        return 0;
      }
      const rule = this.policy.incoming[this.received];
      this.choices = [];
      if (rule && "oneOf" in rule) this.choices = rule.oneOf.map(value => Buffer.from(value));
      else if (rule && "forward" in rule && this.previous)
        this.choices = [Buffer.concat([Buffer.from(rule.prefix), this.previous, Buffer.from(rule.suffix)])];
    }
    this.choices = this.choices.filter(choice => {
      const end = Math.min(data.length, choice.length);
      return choice.subarray(offset, end).equals(data.subarray(offset, end));
    });
    if (!this.choices.length) this.fail("information_flow", this.helper);
    const complete = this.choices.find(choice => choice.length <= data.length);
    if (!complete) return 0;
    this.received++;
    return complete.length;
  }

  private lengthFrame(data: Buffer, role: ProtocolDiagnosis["role"]) {
    // A fragmented payload only needs a bounded re-read of its prefix.
    const end = data.subarray(0, 9).indexOf(10);
    if (end < 0) {
      if (data.length > 8) this.fail("wrong_length", role);
      return 0;
    }
    const size = data.subarray(0, end).toString();
    if (!/^\d+$/.test(size)) this.fail("bad_framing", role);
    else if (!Number(size) || Number(size) > this.policy.payloadBytes) this.fail("wrong_length", role);
    const n = end + 1 + Number(size);
    return !this.diagnosis && n <= data.length ? n : 0;
  }

  private outgoing(data: Buffer, checked: number) {
    if (this.policy.framing === "length") return this.lengthFrame(data, "std");
    const end = data.indexOf(10, checked);
    if ((end < 0 ? data.length : end) > this.policy.payloadBytes + 1) this.fail("wrong_length", "std");
    return end + 1;
  }

  feed(direction: ProtocolEvent["direction"], bytes: Buffer, deliver: (frame: Buffer) => void) {
    if (this.diagnosis) return;
    this.bytes = Math.min(protocolLimits.wireBytes + 1, this.bytes + bytes.length);
    const outbound = direction === "to_helper";
    if (this.bytes > protocolLimits.wireBytes) {
      this.fail("livelock", outbound ? "std" : this.helper);
      return;
    }
    // A process can write one byte at a time. Scan each prefix once and retain
    // the backing bytes until all pending libuv writes of its slices settle.
    const buffer = this.traffic[direction];
    const offset = this.receivedBytes[direction];
    bytes.copy(buffer, offset);
    this.receivedBytes[direction] += bytes.length;
    while (this.consumed[direction] < this.receivedBytes[direction] && !this.diagnosis) {
      const start = this.consumed[direction];
      const data = buffer.subarray(start, this.receivedBytes[direction]);
      const checked = Math.max(0, offset - start);
      const n = outbound ? this.outgoing(data, checked) : this.permitted(data, checked);
      if (this.diagnosis) {
        this.note(direction, data.length, "invalid");
        return;
      }
      if (!n) break;
      const frame = data.subarray(0, n);
      const payload =
        this.policy.framing === "length"
          ? frame.subarray(frame.indexOf(10) + 1)
          : frame.subarray(0, frame[n - 2] === 13 ? n - 2 : n - 1);
      this.note(direction, n, outbound ? this.solution(payload) : "message");
      if (!this.diagnosis) deliver(frame);
      this.consumed[direction] += n;
    }
  }

  eof(direction: ProtocolEvent["direction"]) {
    const remaining = this.receivedBytes[direction] - this.consumed[direction];
    if (this.diagnosis || !remaining) return;
    this.note(direction, remaining, "invalid");
    const cause = this.policy.framing === "length" ? "wrong_length" : "bad_framing";
    if (direction === "to_solution") this.fail(this.policy.deferIncoming ? cause : "information_flow", this.helper);
    else this.fail(cause, "std");
  }
}

export interface ProtocolOutcome {
  helper: ProtocolHelper;
  verdict: ProtocolRun["verdict"];
  helperTimedOut: boolean;
  contestant: "normal" | "exited" | "timeout" | "memory";
  busy: boolean;
  answered: boolean;
  mutation: boolean;
  wire?: ProtocolDiagnosis;
}

export function classifyProtocol(o: ProtocolOutcome): ProtocolDiagnosis | undefined {
  const { helper, verdict, wire } = o;
  if (wire?.role === helper) return wire;
  if (o.mutation) {
    if (verdict === "rejected") return undefined;
    return { role: helper, cause: verdict === "failed" ? "helper_failure" : "accepted_malformed" };
  }
  // A helper crash, invalid verdict or internal error always wins over a peer symptom.
  if (o.helperTimedOut) {
    if (o.busy) return { role: helper, cause: "livelock" };
    if (o.contestant === "timeout") return { role: "both", cause: "deadlock" };
    return { role: helper, cause: "helper_failure" };
  }
  if (verdict === "failed") return { role: helper, cause: "helper_failure" };
  if (wire) return wire;
  if (o.contestant === "memory") return { role: "std", cause: "resource_limit" };
  if (o.contestant === "exited") return { role: "std", cause: "early_exit" };
  if (o.contestant === "timeout") {
    if (o.busy) return { role: "std", cause: "livelock" };
    return { role: "both", cause: "deadlock" };
  }
  if (!o.answered && verdict === "accepted") return { role: helper, cause: "accepted_malformed" };
  if (!o.answered) return { role: "std", cause: "early_exit" };
  if (verdict === "rejected") return { role: "std", cause: "rejected" };
  return undefined;
}
