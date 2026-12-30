import {
  aiContractDigest,
  protocolLimits,
  protocolPin,
  protocolStub,
  validProtocolRequest,
  type AiTaskContract,
  type ProtocolPlan,
  type ProtocolRequest,
  type ProtocolStage
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { resolveAiProfiles } from "./ai-judging-contract";
import { parseTaskContract } from "./ai-task-contract";
import { AiVerificationReceiptEntity } from "./ai-verification-receipt.entity";
import type { AiJobEntity } from "./ai.entity";
import { AiError } from "./ai.types";
import type { AiArtifactStore, ArtifactView } from "./artifact/artifact-store";
import type { Artifact, Ref } from "./v2/contracts";

// Trusted snapshot and server-side interpretation of the public framing rules.
// No caller-supplied path, simulator source, hidden state or visibility label.
export interface ProtocolSnapshot {
  contract: AiTaskContract;
  type: ProtocolRequest["problemType"];
  timeLimitMs: number;
  memoryLimitMiB: number;
  judgeInfo: Partial<
    Record<
      "manager" | "interactor" | "grader" | "checker",
      {
        filename?: string;
        language?: string;
        interface?: string;
        type?: string;
        compileAndRunOptions?: unknown;
        timeLimit?: number;
        memoryLimit?: number;
      }
    >
  > & { extraSourceFiles?: Record<string, Record<string, string>> };
  headers: Record<string, Ref>;
  grader?: Ref;
  helper?: Ref;
}
export interface ProtocolCall extends Pick<ProtocolPlan, "operationId" | "kind" | "mutation" | "inspection"> {
  pin?: string;
  solution?: Ref;
  simulator?: Ref;
  input?: Ref;
  stages?: ProtocolStage[];
  wallMs?: number;
}

// Only these fixed preflight messages may leave the admission endpoint.
export class ProtocolProblem extends AiError {
  constructor(readonly reason: string) {
    super("INVALID_AI_PROTOCOL", reason);
  }
}
function blocked(detail: string): never {
  throw new ProtocolProblem(detail);
}

// Identify uncovered ordinary prototypes, including declarations whose names
// the linker would never see. The actual header and signatures still go through
// the compiler. Skip comments, directives and nested bodies in a single pass.
export function checkPublicDeclarations(header: string, declared: Set<string>) {
  const tokens = /\/\*[^]*?(?:\*\/|$)|\/\/[^\n]*|#[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[a-zA-Z_]\w*|[{}();]/g;
  let braces = 0;
  let parens = 0;
  let previous = "";
  let name = "";
  for (const [token] of header.matchAll(tokens)) {
    if (["/", "#", '"', "'"].includes(token[0])) continue;
    if (token === "{") braces++;
    else if (token === "}") {
      braces--;
      name = "";
    } else if (!braces) {
      if (token === "(") {
        if (!parens) name = previous;
        parens++;
      } else if (token === ")") parens--;
      else if (token === ";" && !parens) {
        if (name && /^[a-zA-Z_]/.test(name) && !declared.has(name) && name !== "static_assert")
          blocked("A public function has no declared role or callback owner.");
        name = "";
      }
    }
    previous = token;
  }
}

export function checkSettings(snapshot: ProtocolSnapshot, extract = false) {
  const { judgeInfo: info, type, contract } = snapshot;
  if (contract?.mode === "persistent_duplex")
    blocked(
      "Both roles must remain live. This judge supports only a sender that finishes before a fresh receiver starts."
    );
  if (contract?.scoring?.scope !== "case" || contract.scoring.reduction !== "binary")
    blocked(
      "Scores must be pass or fail for each case. Combining scores or message lengths across cases is unsupported."
    );
  const interactive = type === "Interaction";
  if (contract.mode !== (interactive ? "interactive_stdio" : "sequential_communication"))
    blocked("The public protocol and the selected judging mode disagree.");
  let c: AiTaskContract;
  try {
    c = parseTaskContract(contract);
  } catch {
    blocked("Check the role names, callback owners, C++ declarations, headers and protocol lifetime.");
  }
  if (c.roles.length !== (interactive ? 1 : 2)) blocked("Declare one contestant or two ordered communication roles.");
  const helper = interactive ? info.interactor : info.manager;
  if (
    (interactive ? info.manager : info.interactor) ||
    info.checker?.type === "custom" ||
    (helper &&
      (!helper.filename || helper.language !== "cpp" || helper.interface !== (interactive ? "stdio" : "run-twice"))) ||
    (info.grader && (!info.grader.filename || interactive || (info.grader.language && info.grader.language !== "cpp")))
  )
    blocked(
      "Keep the author's files unchanged. Only C++ standard-I/O interactors and run-twice managers with a C++ grader are supported."
    );
  if (!!snapshot.helper !== !!helper || (info.grader && !snapshot.grader))
    blocked("The configured author helper or grader is missing from the snapshot.");
  const { functions, headers } = c.interface;
  if (new Set(functions.map(f => f.name)).size !== functions.length)
    blocked("A function has more than one signature or owner. Specify each entry point and callback exactly once.");
  if (
    (!extract && !!functions.length !== !!snapshot.grader) ||
    (snapshot.grader && !headers.length) ||
    (functions.length && (!snapshot.grader || interactive || !headers.length))
  )
    blocked("A function interface needs a public header, declared functions and its communication grader.");
  if (functions.length && c.roles.some(role => !functions.some(f => f.owner === "contestant" && f.role === role.name)))
    blocked("Identify each role's contestant entry point separately from the grader's callbacks.");
  const aliases = Object.keys(info.extraSourceFiles?.cpp || {});
  if (
    headers.length !== Object.keys(snapshot.headers).length ||
    headers.some(h => !Object.prototype.hasOwnProperty.call(snapshot.headers, h.name)) ||
    aliases.some(name => !Object.prototype.hasOwnProperty.call(snapshot.headers, name))
  )
    blocked("A declared public header is missing or an extra source is not identified as public.");
  if (functions.some(f => /[{}#;]/.test(f.signature.trim().replace(/;$/, "")) || f.name === "main"))
    blocked("Declare plain C++ functions and their owners. Only the grader may define main.");
  return c;
}

// This seal stays in backend memory. Spreading a request into an operation-scoped
// transport keeps it, serializing a tool argument or a worker payload does not.
const grant = Symbol("authorized protocol execution");
const binding = (job: AiJobEntity, request: ProtocolRequest) =>
  aiContractDigest({ owner: job.ownerId, job: job.id, run: job.runToken, request });

/** Run inspect before any model work. Later calls take the inspection's private receipt id and public pin. */
export async function prepareProtocol(
  job: AiJobEntity,
  artifacts: Pick<AiArtifactStore, "read">,
  snapshot: ProtocolSnapshot,
  call: ProtocolCall,
  verification?: { author?: boolean; suppliedSolution?: Ref; independent?: boolean }
): Promise<ProtocolRequest> {
  const contract = checkSettings(snapshot);
  const inspecting = call.kind === "inspect";
  const scope = { jobId: job.id, ownerId: job.ownerId };
  const effective = job.input?.protocol?.extract ? job.state.workflow?.contract?.value : job.input?.task?.contract;
  if (job.input?.task && aiContractDigest(effective) !== aiContractDigest(contract))
    blocked("The task contract changed. Inspect the new revision first.");
  const { type } = snapshot;
  const helper = type === "Interaction" ? "interactor" : "manager";
  let profiles: ProtocolRequest["profiles"];
  try {
    profiles = resolveAiProfiles({ ...snapshot, problemType: type, checker: false });
  } catch {
    blocked("The author helper's compiler settings or resource limits are unsupported. Keep its source unchanged.");
  }
  if (inspecting && (call.pin || call.solution || call.simulator))
    blocked("Inspect the original interface before supplying a solution or development program.");
  let total = 0;
  const read = async (ref: Ref, view: ArtifactView, roles: Artifact["role"][]) => {
    const { info, bytes } = await artifacts.read(scope, ref, view);
    total += bytes.length;
    if (
      info.jobId !== scope.jobId ||
      info.ownerId !== scope.ownerId ||
      !roles.includes(info.role) ||
      info.ref.digest !== ref.digest ||
      ![
        "public",
        "development",
        ...(view === "author" ? ["author"] : []),
        ...(view === "independent" && info.role === helper && info.origin === "model" && verification?.independent
          ? ["independent"]
          : []),
        ...(view === "verifier" &&
        info.role === "solution" &&
        info.origin === "snapshot" &&
        job.action === "verify" &&
        verification?.suppliedSolution?.id === ref.id &&
        verification.suppliedSolution.digest === ref.digest
          ? ["holdout"]
          : [])
      ].includes(info.visibility) ||
      (view === "public" && info.visibility !== "public") ||
      bytes.length > 262144 ||
      total > 2 * 1024 * 1024 ||
      !Buffer.from(bytes.toString()).equals(bytes)
    )
      throw new AiError("ARTIFACT_UNAVAILABLE");
    return { text: bytes.toString(), info };
  };
  const extraSourceFiles: Record<string, string> = {};
  for (const h of contract.interface.headers) {
    // eslint-disable-next-line no-await-in-loop -- Charge each bounded object before reading the next.
    const file = await read(snapshot.headers[h.name], "public", ["header"]);
    if (
      (/^(sha256:)?[a-f0-9]{64}$/.test(h.identity) && h.identity.replace(/^sha256:/, "") !== file.info.ref.digest) ||
      (h.identity.includes("(") && h.identity !== file.text)
    )
      blocked("The published header differs from the declared revision.");
    extraSourceFiles[h.name] = file.text;
  }
  if (snapshot.grader) {
    const declared = new Set(contract.interface.functions.map(f => f.name));
    for (const code of Object.values(extraSourceFiles)) checkPublicDeclarations(code, declared);
  }
  const original = snapshot.helper && (await read(snapshot.helper, "author", [helper]));
  if (original?.info.visibility === "development")
    blocked("A development draft cannot stand in for an author's helper.");
  const simulator = call.simulator
    ? await read(call.simulator, verification?.independent ? "independent" : "development", [helper])
    : original;
  // Only the fixed backend verifier can exercise the original private helper. No agent tool supplies this flag.
  const probe = verification?.author && !!original && !call.simulator && !!call.input;
  const visibility = original?.info.visibility as "public" | "author";
  const plan: ProtocolPlan = {
    version: 1,
    operationId: call.operationId,
    kind: call.kind,
    pin: call.pin,
    helper: call.simulator || probe ? "development" : (visibility ?? "none"),
    ...(original && { original: { visibility, digest: aiContractDigest(original.text) } }),
    wallMs: call.wallMs ?? protocolLimits.wallMs,
    ...(call.inspection && { inspection: call.inspection }),
    ...(call.mutation && { mutation: call.mutation })
  };
  if (call.input) {
    if (!simulator || plan.helper === "author")
      blocked("Choose a public simulator or one from this job's development workspace.");
    const { text, info } = await read(call.input, "development", ["sample", "input"]);
    if (info.role === "sample" && info.visibility !== "public") throw new AiError("ARTIFACT_UNAVAILABLE");
    plan.example = {
      origin: info.visibility === "public" ? "public_example" : "development",
      input: text,
      stages: call.stages
    };
  }
  const request: ProtocolRequest = {
    operation: "protocol",
    jobId: job.id,
    problemType: type,
    taskContract: contract,
    profiles,
    buildReceipts: { version: 1 },
    extraSourceFiles,
    cases: [],
    protocol: plan,
    ...(snapshot.grader && { graderCode: (await read(snapshot.grader, "author", ["grader"])).text }),
    ...(simulator && { [`${helper}Code`]: simulator.text }),
    ...(inspecting
      ? { stdCode: protocolStub(contract) }
      : call.solution && {
          stdCode: (
            await read(call.solution, verification?.suppliedSolution ? "verifier" : "development", ["solution"])
          ).text
        })
  };
  if (inspecting) plan.pin = protocolPin(request);
  if (!validProtocolRequest(request))
    blocked("The interface, simulator permissions, framing or inspection pin is missing, unsupported or stale.");
  return Object.assign(structuredClone(request), { [grant]: binding(job, request) });
}

export async function authorizeProtocol(manager: EntityManager, job: AiJobEntity, request: ProtocolRequest) {
  if (!validProtocolRequest(request) || request.jobId !== job.id || request[grant] !== binding(job, request))
    throw new AiError("ARTIFACT_UNAVAILABLE");
  const p = request.protocol;
  if (p.kind === "inspect") return;
  const receipt = await manager.findOneBy(AiVerificationReceiptEntity, {
    id: p.inspection,
    jobId: job.id,
    kind: "operation",
    outcome: "pass"
  });
  if (
    receipt?.summary?.kind !== "operation" ||
    receipt.summary.protocol?.kind !== "inspect" ||
    receipt.summary.protocol.pin !== p.pin ||
    (receipt.expiresAt && +receipt.expiresAt <= Date.now())
  )
    blocked("Inspect this exact interface successfully before linking or running programs.");
}
