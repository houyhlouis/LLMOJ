import { aiAbiProbe } from "./ai-abi";
import { aiContractDigest, parseAiExecutionProfiles, type AiExecutionProfiles } from "./ai-profile";
import type { AiTaskContract } from "./ai-task-contract";

export const protocolFaults = [
  "truncated",
  "oversized",
  "empty",
  "non_numeric",
  "out_of_range",
  "silence",
  "broken_pipe"
] as const;
export type ProtocolFault = (typeof protocolFaults)[number];
export type ProtocolStep = 1 | 2;
export type ProtocolHelper = "interactor" | "manager";

// Each permission covers one whole helper frame. Forwarding can use only the validated
// sender payload. These rules are resolved by the application, never by either executable.
export interface ProtocolStage {
  /** No owner grant list. The helper adjudicates its own ordinary messages. */
  deferIncoming?: true;
  multiple?: true;
  incoming: ({ oneOf: string[] } | { forward: true; prefix: string; suffix: string })[];
  framing: "line" | "length";
  payloadBytes: number;
  integer?: { min: number; max: number };
  queries?: { max?: number; command: string; answer: string; opening?: number };
}
export interface ProtocolCase {
  origin: "public_example" | "development";
  input: string;
  stages: ProtocolStage[];
}
export interface ProtocolPlan {
  version: 1;
  operationId: string;
  kind: "inspect" | "link" | "simulate" | "malformed";
  pin: string;
  inspection?: string;
  helper: "public" | "author" | "development" | "none";
  original?: { visibility: "public" | "author"; digest: string };
  example?: ProtocolCase;
  mutation?: { stage: ProtocolStep; fault: ProtocolFault };
  wallMs: number;
}

export interface ProtocolRequest {
  operation: "protocol";
  jobId: string;
  problemType: "Interaction" | "Communication";
  taskContract: AiTaskContract;
  protocol: ProtocolPlan;
  profiles: AiExecutionProfiles;
  buildReceipts: { version: 1 };
  extraSourceFiles: Record<string, string>;
  graderCode?: string;
  stdCode?: string;
  interactorCode?: string;
  managerCode?: string;
  cases: never[];
}

export const protocolLimits = Object.freeze({
  wallMs: 180000,
  wireBytes: 256 * 1024,
  payloadBytes: 16384,
  caseBytes: 65536,
  messages: 512,
  transcriptMessages: 64,
  transcriptBytes: 8192,
  stateBytes: 65536
});
const compileCauses = [
  "compile_error",
  "missing_symbol",
  "extra_symbol",
  "wrong_signature",
  "own_main",
  "missing_callback",
  "wrong_owner"
] as const;
const runCauses = [
  "bad_framing",
  "wrong_length",
  "no_flush",
  "deadlock",
  "livelock",
  "excess_queries",
  "illegal_query",
  "information_flow",
  "early_exit",
  "helper_failure",
  "accepted_malformed",
  "rejected",
  "resource_limit"
] as const;
export interface ProtocolDiagnosis {
  cause: (typeof compileCauses)[number] | (typeof runCauses)[number];
  role: "std" | "grader" | "interface" | ProtocolHelper | "both";
  // Index in the public contract. Never a compiler diagnostic or an untrusted symbol.
  declaration?: number;
}
export interface ProtocolEvent {
  stage: ProtocolStep;
  direction: "to_solution" | "to_helper";
  atMs: number;
  bytes: number;
  frame: "message" | "query" | "answer" | "invalid";
}
export interface ProtocolMeasure {
  status: "ok" | "exit" | "signal" | "timeout" | "memory" | "output";
  timeMs: number;
  memoryBytes: number;
}
export interface ProtocolRun {
  stage: ProtocolStep;
  flush?: "std" | ProtocolHelper;
  helper: ProtocolMeasure;
  std?: ProtocolMeasure;
  verdict: "accepted" | "rejected" | "failed";
  messages: number;
  bytes: number;
}
export interface ProtocolReport {
  version: 1;
  phase: "development";
  pin: string;
  plan: string;
  status: "passed" | "failed";
  diagnosis?: ProtocolDiagnosis;
  runs: ProtocolRun[];
  transcript: ProtocolEvent[];
  truncated: boolean;
  wallMs: number;
}

export const protocolHelper = (r: Pick<ProtocolRequest, "problemType">): ProtocolHelper =>
  r.problemType === "Interaction" ? "interactor" : "manager";

// Check that the headers themselves declare every function before adding the
// declarations that check the signatures. In particular, a missing declaration
// must not be supplied by the probe itself.
export function protocolProbe(contract: AiTaskContract) {
  const abi = contract.interface;
  const lines = aiAbiProbe(abi).split("\n");
  lines.splice(abi.headers.length, 0, ...abi.functions.map((f, i) => `using __ai_decl_${i} = decltype(&${f.name});`));
  return lines.join("\n");
}

export function protocolStub(contract: AiTaskContract) {
  const abi = contract.interface;
  return [
    ...abi.headers.map(h => `#include "${h.name}"`),
    ...(abi.functions.length
      ? abi.functions
          .filter(f => f.owner === "contestant")
          .map(f => `${f.signature.replace(/;\s*$/, "")} { __builtin_trap(); }`)
      : ["int main() { return 0; }"])
  ].join("\n");
}

export function protocolPin(r: ProtocolRequest) {
  return aiContractDigest({
    version: 1,
    jobId: r.jobId,
    type: r.problemType,
    contract: r.taskContract,
    profiles: r.profiles,
    headers: r.extraSourceFiles,
    grader: r.graderCode,
    probe: protocolProbe(r.taskContract),
    original: r.protocol.original
  });
}

export function protocolPrograms(r: ProtocolRequest): [string, string][] {
  const list: [string, string][] = [];
  if (r.stdCode) list.push(["std", r.stdCode]);
  if (r.interactorCode) list.push(["interactor", r.interactorCode]);
  if (r.managerCode) list.push(["manager", r.managerCode]);
  return list;
}

const keys = (value: unknown, fields: string) =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every(k => fields.split(" ").includes(k));
const int = (n: number, max: number, min = 0) => Number.isSafeInteger(n) && n >= min && n <= max;
const text = (s: string, max: number) =>
  typeof s === "string" && Buffer.byteLength(s) <= max && Buffer.from(s).toString() === s;
const source = (s: string) => text(s, 262144) && !!s.trim() && !s.includes("\0");
const uuid = (s?: string) => typeof s === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);

function validStage(stage: ProtocolStage, index: number) {
  if (
    !keys(stage, "incoming framing payloadBytes integer queries deferIncoming multiple") ||
    (stage.deferIncoming !== undefined && (stage.deferIncoming !== true || stage.incoming?.length !== 0)) ||
    (stage.multiple !== undefined && (stage.multiple !== true || !!stage.queries)) ||
    !["line", "length"].includes(stage.framing) ||
    !int(stage.payloadBytes, protocolLimits.payloadBytes, 1) ||
    !Array.isArray(stage.incoming) ||
    stage.incoming.length > protocolLimits.messages ||
    !stage.incoming.every(rule => {
      if (keys(rule, "oneOf") && "oneOf" in rule)
        return (
          Array.isArray(rule.oneOf) &&
          int(rule.oneOf.length, 16, 1) &&
          rule.oneOf.every(s => text(s, protocolLimits.payloadBytes) && !!s) &&
          !rule.oneOf.some((s, i) => rule.oneOf.some((other, j) => i !== j && other.startsWith(s)))
        );
      return (
        index === 1 &&
        keys(rule, "forward prefix suffix") &&
        "forward" in rule &&
        rule.forward === true &&
        text(rule.prefix, 256) &&
        text(rule.suffix, 256)
      );
    })
  )
    return false;
  const { integer, queries } = stage;
  if (
    integer !== undefined &&
    (!keys(integer, "min max") ||
      !Number.isSafeInteger(integer.min) ||
      !Number.isSafeInteger(integer.max) ||
      integer.min > integer.max)
  )
    return false;
  if (queries === undefined) return true;
  return (
    stage.framing === "line" &&
    keys(queries, "max command answer opening") &&
    (queries.opening === undefined ||
      int(queries.opening, stage.deferIncoming ? protocolLimits.messages : stage.incoming.length)) &&
    (queries.max === undefined || int(queries.max, 240)) &&
    queries.command !== queries.answer &&
    [queries.command, queries.answer].every(v => text(v, 16) && /^[!-~]+$/.test(v))
  );
}

export function validProtocolRequest(r: ProtocolRequest): boolean {
  if (
    !keys(
      r,
      "operation jobId operationKey requiredQualityPolicy requiredReceiptVersion problemType taskContract protocol profiles buildReceipts extraSourceFiles graderCode stdCode interactorCode managerCode cases"
    ) ||
    r.operation !== "protocol" ||
    !uuid(r.jobId) ||
    !Array.isArray(r.cases) ||
    r.cases.length ||
    !["Interaction", "Communication"].includes(r.problemType) ||
    !keys(r.buildReceipts, "version") ||
    r.buildReceipts.version !== 1 ||
    !parseAiExecutionProfiles(r.profiles) ||
    Buffer.byteLength(JSON.stringify(r)) > 3 * 1024 * 1024
  )
    return false;
  const {
    protocol: p,
    taskContract: c,
    profiles: { roles }
  } = r;
  const helper = protocolHelper(r);
  const communication = helper === "manager";
  const code = communication ? r.managerCode : r.interactorCode;
  if (
    !keys(p, "version operationId kind pin inspection helper original example mutation wallMs") ||
    p.version !== 1 ||
    !uuid(p.operationId) ||
    !["inspect", "link", "simulate", "malformed"].includes(p.kind) ||
    (p.kind === "inspect" ? p.inspection !== undefined : !uuid(p.inspection)) ||
    !int(p.wallMs, protocolLimits.wallMs, 1) ||
    !["public", "author", "development", "none"].includes(p.helper) ||
    (communication ? r.interactorCode : r.managerCode) !== undefined ||
    (p.helper === "none" ? code !== undefined : !source(code!)) ||
    !!p.original !== (roles[helper]?.origin === "problem") ||
    (p.original !== undefined &&
      (!keys(p.original, "visibility digest") ||
        !["public", "author"].includes(p.original.visibility) ||
        typeof p.original.digest !== "string" ||
        !/^[a-f0-9]{64}$/.test(p.original.digest))) ||
    (p.helper !== "development" &&
      (p.helper !== (p.original?.visibility ?? "none") ||
        (p.original && p.original.digest !== aiContractDigest(code)))) ||
    (p.kind === "inspect" && p.helper === "development") ||
    ![roles.std, roles[helper]].every(v => v?.extraSources && v.testlib && !v.fileIo) ||
    roles.std?.cpu !== "UserProgram" ||
    roles[helper]?.cpu !== "Interactor" ||
    c?.version !== 1 ||
    !keys(c, "version mode lifetime scoring framing roles interface") ||
    !text(c.framing, 64000) ||
    !c.framing.trim() ||
    !keys(c.scoring, "scope reduction metric") ||
    !text(c.scoring.metric, 16384) ||
    !c.scoring.metric.trim() ||
    c.mode !== (communication ? "sequential_communication" : "interactive_stdio") ||
    c.lifetime !== (communication ? "two_fresh_processes" : "single_session") ||
    c.scoring?.scope !== "case" ||
    c.scoring.reduction !== "binary" ||
    !Array.isArray(c.roles) ||
    c.roles.length !== (communication ? 2 : 1) ||
    !c.roles.every(
      v =>
        keys(v, "name permittedInformation") &&
        text(v.name, 320) &&
        v.name.trim() &&
        Array.isArray(v.permittedInformation) &&
        int(v.permittedInformation.length, 32, 1) &&
        v.permittedInformation.every(x => text(x, 16384) && x.trim())
    ) ||
    new Set(c.roles.map(v => v.name)).size !== c.roles.length ||
    !keys(c.interface, "functions headers") ||
    !Array.isArray(c.interface?.functions) ||
    c.interface.functions.length > 64 ||
    !Array.isArray(c.interface.headers) ||
    c.interface.headers.length > 16 ||
    !keys(r.extraSourceFiles, c.interface.headers.map(h => h?.name).join(" ")) ||
    c.interface.headers.some(
      h =>
        !keys(h, "name identity") ||
        !text(h.identity, 16384) ||
        !h.identity.trim() ||
        !text(h.name, 256) ||
        !/^[\w-][\w.-]{0,120}\.(h|hpp)$/.test(h.name) ||
        h.name.includes("..") ||
        h.name === "testlib.h" ||
        !source(r.extraSourceFiles[h.name])
    ) ||
    c.interface.headers.length !== Object.keys(r.extraSourceFiles).length ||
    c.interface.functions.some(
      f =>
        !keys(f, "name owner role signature") ||
        !text(f.name, 256) ||
        !/^[a-zA-Z_]\w*$/.test(f.name) ||
        f.name === "main" ||
        !["contestant", "grader"].includes(f.owner) ||
        !c.roles.some(role => role?.name === f.role) ||
        !text(f.signature, 4096) ||
        /[{}#;]/.test(f.signature.trim().replace(/;$/, "")) ||
        !new RegExp(`\\b${f.name}\\s*\\(`).test(f.signature)
    ) ||
    new Set(c.interface.functions.map(f => f.name)).size !== c.interface.functions.length ||
    (c.interface.functions.length
      ? !communication ||
        !c.interface.headers.length ||
        !source(r.graderCode!) ||
        c.roles.some(role => !c.interface.functions.some(f => f.owner === "contestant" && f.role === role.name))
      : r.graderCode !== undefined) ||
    (r.stdCode !== undefined && !source(r.stdCode)) ||
    !protocolPrograms(r).length ||
    p.pin !== protocolPin(r)
  )
    return false;
  if (p.kind === "inspect" && r.stdCode !== protocolStub(c)) return false;
  if (p.kind === "link" || p.kind === "inspect") return p.example === undefined && p.mutation === undefined;
  const e = p.example;
  if (
    !e ||
    !keys(e, "origin input stages") ||
    !["public_example", "development"].includes(e.origin) ||
    !text(e.input, protocolLimits.caseBytes) ||
    Buffer.byteLength(JSON.stringify(e)) > 256 * 1024 ||
    !Array.isArray(e.stages) ||
    e.stages.length !== c.roles.length ||
    !e.stages.every(validStage) ||
    !["public", "development"].includes(p.helper)
  )
    return false;
  if (p.kind === "simulate") return p.mutation === undefined && !!r.stdCode;
  const m = p.mutation;
  return (
    !!m &&
    keys(m, "stage fault") &&
    protocolFaults.includes(m.fault) &&
    int(m.stage, e.stages.length, 1) &&
    (m.stage === 1 ? r.stdCode === undefined : !!r.stdCode) &&
    (!["out_of_range", "non_numeric"].includes(m.fault) || !!e.stages[m.stage - 1].integer)
  );
}

export const protocolCompilationFailed = (d?: ProtocolDiagnosis) =>
  !!d && (compileCauses as readonly string[]).includes(d.cause);

const measured = (v: ProtocolMeasure) =>
  keys(v, "status timeMs memoryBytes") &&
  ["ok", "exit", "signal", "timeout", "memory", "output"].includes(v.status) &&
  Number.isFinite(v.timeMs) &&
  v.timeMs >= 0 &&
  v.timeMs <= 3600000 &&
  int(v.memoryBytes, 2 ** 40);

export function validProtocolReport(request: ProtocolRequest, report: ProtocolReport) {
  if (
    !validProtocolRequest(request) ||
    !keys(report, "version phase pin plan status diagnosis runs transcript truncated wallMs")
  )
    return false;
  const p = request.protocol;
  const { diagnosis: d, transcript, runs, status } = report;
  const helper = protocolHelper(request);
  if (
    report.version !== 1 ||
    report.pin !== p.pin ||
    report.phase !== "development" ||
    report.plan !== aiContractDigest(p) ||
    !int(report.wallMs, p.wallMs) ||
    status !== (d ? "failed" : "passed") ||
    typeof report.truncated !== "boolean" ||
    !Array.isArray(runs) ||
    runs.length > 4 ||
    !Array.isArray(transcript) ||
    transcript.length > protocolLimits.transcriptMessages ||
    (report.truncated &&
      transcript.length < protocolLimits.transcriptMessages &&
      Buffer.byteLength(JSON.stringify(transcript)) < protocolLimits.transcriptBytes - 128) ||
    Buffer.byteLength(JSON.stringify(transcript)) > protocolLimits.transcriptBytes ||
    (d !== undefined &&
      (!d ||
        !keys(d, "role cause declaration") ||
        !["std", "interface", "both", "grader", helper].includes(d.role) ||
        ![...compileCauses, ...runCauses].includes(d.cause) ||
        (d.declaration !== undefined && !int(d.declaration, request.taskContract.interface.functions.length - 1))))
  )
    return false;
  if (!p.example || protocolCompilationFailed(d))
    return (!d || protocolCompilationFailed(d)) && !runs.length && !transcript.length && !report.truncated;
  const stages = p.mutation?.stage ?? p.example.stages.length;
  let done = 0;
  const seen: string[] = [];
  for (const r of runs) {
    if (
      !keys(r, "stage flush std helper verdict messages bytes") ||
      !int(r.stage, stages, 1) ||
      !["accepted", "rejected", "failed"].includes(r.verdict) ||
      !measured(r.helper) ||
      (r.verdict === "accepted" && r.helper.status !== "ok") ||
      (r.verdict === "rejected" && !["ok", "exit"].includes(r.helper.status)) ||
      !int(r.messages, protocolLimits.messages + 1) ||
      !int(r.bytes, protocolLimits.wireBytes + 1) ||
      (r.stage === p.mutation?.stage ? r.std !== undefined : !r.std || !measured(r.std))
    )
      return false;
    if (r.flush !== undefined) {
      if (
        !d ||
        !done ||
        r.stage !== done ||
        seen.includes(r.flush) ||
        !["std", helper].includes(r.flush) ||
        p.kind === "malformed"
      )
        return false;
      seen.push(r.flush);
    } else {
      if (
        seen.length ||
        r.stage !== ++done ||
        ((!d || done < runs.filter(run => !run.flush).length) &&
          (r.stage === p.mutation?.stage
            ? r.verdict !== "rejected"
            : r.verdict !== "accepted" || r.std?.status !== "ok" || !r.messages || !r.bytes))
      )
        return false;
    }
  }
  if (
    !done ||
    (!d && done !== stages) ||
    (d?.cause === "no_flush" &&
      !runs.some(r => r.flush === d.role && r.verdict === "accepted" && r.std?.status === "ok"))
  )
    return false;
  let last = 0;
  let stage = 1;
  for (const event of transcript) {
    if (
      !keys(event, "stage direction atMs bytes frame") ||
      !int(event.stage, done, stage) ||
      !int(event.atMs, report.wallMs, last) ||
      !int(event.bytes, protocolLimits.wireBytes + 1) ||
      !["to_helper", "to_solution"].includes(event.direction) ||
      !["message", "query", "answer", "invalid"].includes(event.frame)
    )
      return false;
    last = event.atMs;
    stage = event.stage;
  }
  return runs
    .filter(run => !run.flush)
    .every(run => {
      const events = transcript.filter(event => event.stage === run.stage);
      const successful = !d || run.stage < done;
      if (successful && !report.truncated) {
        const outbound = events.filter(event => event.direction === "to_helper");
        if (p.mutation?.stage === run.stage) {
          if (p.mutation.fault !== "silence" && (outbound.length !== 1 || outbound[0].frame !== "invalid"))
            return false;
        } else if (
          (p.example!.stages[run.stage - 1].multiple
            ? !outbound.length
            : outbound.filter(event => event.frame === "answer").length !== 1) ||
          events.some(event => event.frame === "invalid")
        )
          return false;
      }
      return (
        (report.truncated ? events.length <= run.messages : events.length === run.messages) &&
        events.reduce((sum, event) => sum + event.bytes, 0) <= run.bytes
      );
    });
}

/** Application-only view for a previously authorized participant. Never expose
 * another role's clock, byte counts, diagnostics or even its number of turns. */
export function protocolTranscript(request: ProtocolRequest, report: ProtocolReport, role: string) {
  if (!validProtocolReport(request, report) || !request.protocol.example) return null;
  const stage = request.taskContract.roles.findIndex(entry => entry.name === role) + 1;
  if (!stage) return null;
  const events = report.transcript.filter(event => event.stage === stage);
  const first = events[0]?.atMs ?? 0;
  const count = report.runs.find(run => run.stage === stage && !run.flush)?.messages ?? 0;
  return {
    origin: request.protocol.example.origin,
    truncated: events.length < count,
    events: events.map(({ direction, atMs, bytes, frame }) => ({ direction, atMs: atMs - first, bytes, frame }))
  };
}
