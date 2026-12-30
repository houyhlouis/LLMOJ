/* eslint-disable no-await-in-loop -- Bound snapshot reads and use one locked settings reader. */
import { randomUUID } from "crypto";

import {
  aiContractDigest,
  protocolPin,
  protocolStub,
  validProtocolRequest,
  type ProtocolStage,
  type ProtocolRequest
} from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { template, protocolExamples } from "./defaults";
import type { Declaration, Omitted, ProtocolChoice } from "./schema";
import { protocolOptions, protocolPrompt, protocolTools } from "./tools";

import {
  checkPublicDeclarations,
  checkSettings,
  ProtocolProblem,
  type ProtocolSnapshot
} from "../ai-protocol-execution";
import { parseTaskContract } from "../ai-task-contract";
import { resolveAiProfiles } from "../ai-judging-contract";
import { type AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiConfigurationService } from "../ai-configuration.service";
import { aiJobFeatures } from "../ai-job-options";
import { publicationBase } from "../ai-testdata-plan";
import type { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import type { AiArtifactStore } from "../artifact/artifact-store";
import { estimateView, type EstimateModel } from "../agent/admission-schema";
import { authorizeEndpoint, type AdmissionPolicy } from "../agent/estimate";
import { dataPlan, verificationSteps, workflowSettingsDigest } from "../graph/admission";
import { aiSite } from "../configuration/site";
import { siteLimits } from "../configuration/budget";
import { stricterRetention } from "../model/retention";
import { hashBytes, stableSnapshot } from "../graph/state";
import { verificationPolicy } from "../verification/policy";
import { activePin, reviewEstimate, type Selected } from "../verification/goals-plan";
import { initialTurn } from "../ai-model-session";
import { fitContext, taskSpecification } from "../model/context";
import { effectiveLimits, quote, siteBudgets, siteMaximum } from "../model/limits";
import { authorizeTurn } from "../model/settings";
import { EMPTY_HEAD } from "../operation/job-lock";
import { task, type Ref, type JobScope } from "../v2/contracts";
import type { FileService } from "../../file/file.service";
import { ProblemFileEntity, ProblemFileType } from "../../problem/problem-file.entity";
import type { ProblemEntity } from "../../problem/problem.entity";

export type Writer = "solution" | "oracle" | "alternative";
export interface ProtocolSettings {
  version: 1;
  models: (Selected & { name: Writer; files: string[] })[];
  context: number;
  snapshot: ProtocolSnapshot;
  examples: { ref: Ref; stages: ProtocolStage[] }[];
  declared: Declaration;
  fields: string[];
  unchecked: Omitted[];
  source?: Ref;
  validator?: Ref;
  requires: import("../../judge/ai-requirements").AiRequiredFeature[];
  subtasks: number;
}
export function prompt(
  name: Writer,
  goal: ProtocolChoice["goal"],
  view: Pick<ProtocolSettings, "models" | "subtasks" | "examples">,
  contract: ProtocolSnapshot["contract"],
  headers: Record<string, string>,
  only?: string
) {
  if (name === "alternative")
    return "Protocol controls. Classify each unlabelled input from the public statement only. Send submit_artifacts with explanation, complexity and labels. Never infer from order.";
  return protocolPrompt(
    goal,
    contract,
    only ? [only] : view.models.find(m => m.name === name).files,
    view.examples.length,
    name === "oracle",
    headers,
    view.subtasks,
    only
  );
}
function refuse(reason: string): never {
  throw new ProtocolProblem(reason);
}
export async function prepareProtocolGoal(
  manager: EntityManager,
  choice: ProtocolChoice,
  snapshot: AiProblemSnapshot,
  problem: ProblemEntity,
  configuration: AiConfigurationService,
  policy: AdmissionPolicy,
  storage: FileService,
  reads?: Map<string, Buffer>
) {
  const { goal, problemId, expectedOwnerId: owner, protocol = {} } = choice;
  const declared = protocol.contract ?? {};
  const { judgeInfo: info, type } = snapshot;
  if (type !== "Interaction" && type !== "Communication") refuse("Select an interactive or communication problem.");
  if (declared.mode === "persistent_duplex" || declared.lifetime === "two_live_isolated_roles")
    refuse("Both roles must remain live. This judge starts a fresh receiver only after the sender exits.");
  if (declared.scoring && (declared.scoring.scope !== "case" || declared.scoring.reduction !== "binary"))
    refuse(
      "Only independent pass or fail decisions per case are supported. Scores combined across cases require a different judge."
    );
  if (
    !info ||
    info.fileIo ||
    !snapshot.statements?.length ||
    info.subtasks?.some(t => t.timeLimit || t.memoryLimit || t.testcases?.some(c => c.timeLimit || c.memoryLimit))
  )
    refuse("Save the public statement and use standard streams with uniform time and memory limits.");
  if (type === "Communication" && info.communicationMode === "grader" && !info.grader)
    refuse("Install the communication grader and its public headers before checking this interface.");
  const helper = type === "Interaction" ? ("interactor" as const) : ("manager" as const);
  const { extract, value } = template(type, Object.keys(info.extraSourceFiles?.cpp ?? {}), declared);
  let contract: ProtocolSnapshot["contract"];
  try {
    contract = parseTaskContract(value);
  } catch {
    refuse("Check the public C++ declarations, header identities, role lifetimes and callback owners.");
  }
  const dummy = { id: randomUUID(), revision: 1, digest: "0".repeat(64) };
  const setup: ProtocolSnapshot = {
    type,
    contract,
    timeLimitMs: info.timeLimit || 1000,
    memoryLimitMiB: info.memoryLimit || 256,
    judgeInfo: info,
    headers: Object.fromEntries(contract.interface.headers.map(h => [h.name, dummy])),
    ...(info.grader && { grader: dummy }),
    ...(info[helper] && { helper: dummy })
  };
  checkSettings(setup, extract && !declared.interface);
  const files = await manager.findBy(ProblemFileEntity, { problemId });
  const lookup = (name: string) => files.find(f => f.type === ProblemFileType.TestData && f.filename === name)?.uuid;
  const official = goal === "data";
  const validatorFile =
    official && (info.selfEval?.validatorFile || (lookup("validator.cpp") ? "validator.cpp" : undefined));
  if (!reads) {
    const ids = new Set(
      [
        ...contract.interface.headers.map(h => info.extraSourceFiles?.cpp?.[h.name]),
        info.grader?.filename,
        info[helper]?.filename,
        validatorFile
      ]
        .filter(Boolean)
        .map(lookup)
        .filter(Boolean)
    );
    return {
      read: async () => {
        const sources = new Map<string, Buffer>();
        let size = 0;
        for (const id of ids) {
          const bytes = await storage.readObject(id, 262144);
          size += bytes.length;
          if (size > 2 * 1024 * 1024) refuse("Use bounded UTF-8 C++ sources without NUL bytes.");
          sources.set(id, bytes);
        }
        return sources;
      }
    };
  }
  let total = 0;
  const read = (name: string) => {
    const id = lookup(name);
    if (!id) refuse("The declared public header, grader or helper file is missing. Check its filename.");
    const bytes = reads.get(id);
    if (!bytes) throw new AiError("AI_SCOPE_CHANGED");
    total += bytes.length;
    if (total > 2 * 1024 * 1024 || !bytes.length || bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))
      refuse("Use bounded UTF-8 C++ sources without NUL bytes.");
    return bytes.toString();
  };
  const headers: Record<string, string> = {};
  for (const h of contract.interface.headers) {
    const name = info.extraSourceFiles?.cpp?.[h.name];
    if (!name) refuse("Configure every declared header as a public C++ extra source.");
    const privateFiles = [
      info[helper]?.filename,
      info.grader?.filename,
      info.selfEval?.generatorFile,
      info.selfEval?.standardFile,
      info.selfEval?.validatorFile,
      ...(info.hiddenSamples || []).flatMap(c => [c.inputFile, c.outputFile]),
      ...(info.subtasks || []).flatMap(s => (s.testcases || []).flatMap(c => [c.inputFile, c.outputFile]))
    ];
    if (privateFiles.includes(name)) refuse("A private file cannot be shared as a public header.");
    const source = read(name);
    if (!declared.interface) h.identity = hashBytes(source);
    if (h.identity !== source && h.identity.replace(/^sha256:/, "") !== hashBytes(source))
      refuse("The public header does not match its text or SHA-256.");
    if (declared.interface) checkPublicDeclarations(source, new Set(contract.interface.functions.map(f => f.name)));
    headers[h.name] = source;
  }
  const grader = info.grader && read(info.grader.filename);
  const authored = info[helper] && read(info[helper].filename);
  const validator = validatorFile && read(validatorFile);
  const { examples, unchecked } = protocolExamples(snapshot, protocol, contract.roles.length);
  if (info.grader && !declared.interface && !Object.keys(headers).length)
    refuse("Configure the public C++ headers for the grader.");
  let profiles: ProtocolRequest["profiles"];
  try {
    profiles = resolveAiProfiles({ ...setup, problemType: type, checker: false });
  } catch {
    refuse("This helper's compiler settings or time and memory limits are unsupported.");
  }
  for (const example of examples) {
    const test: ProtocolRequest = {
      operation: "protocol",
      jobId: randomUUID(),
      problemType: type,
      taskContract: contract,
      profiles,
      buildReceipts: { version: 1 },
      cases: [],
      extraSourceFiles: headers,
      stdCode: protocolStub(contract),
      ...(grader && contract.interface.functions.length && { graderCode: grader }),
      [`${helper}Code`]: authored || "int main(){}",
      protocol: {
        version: 1,
        operationId: randomUUID(),
        kind: "simulate",
        pin: "",
        helper: "development",
        wallMs: 180000,
        inspection: randomUUID(),
        ...(authored && { original: { visibility: "author" as const, digest: aiContractDigest(authored) } }),
        example: {
          input: example.input,
          stages: example.stages,
          origin: example.sample ? "public_example" : "development"
        }
      }
    };
    test.protocol.pin = protocolPin(test);
    if (!validProtocolRequest(test))
      refuse(
        "Check the role count, public interface, allowed messages, payload sizes and query bounds. Shared-memory helpers are unsupported."
      );
  }
  const features = aiJobFeatures();
  if (!features.dispatch || !features.buildReceipts || (official && !features.datasetSeeds))
    throw new AiError("AI_TASK_NEEDS_CONFIGURATION");
  if (official && !aiSite().manifest) throw new AiError("AI_MANIFEST_DISABLED");
  const baseline = publicationBase(snapshot, files, problem);
  const input: AiJobEntity["input"] = {
    engine: "graph",
    features,
    count: official ? (choice.count ?? 20) : examples.length,
    workflow: "default",
    candidatePreview: official,
    corpusPolicy: "private",
    allocationMode: "coverage",
    problemType: type,
    protocol: { version: 1, baseline, helper: !!authored, ...(extract && { extract: true as const }) },
    ...(type === "Communication" && { communicationMode: grader ? "grader" : "run-twice" })
  };
  if (goal === "data" || goal === "helper")
    input.verification = {
      goal,
      baseline,
      active: await activePin(manager, problemId),
      helper: {
        ...(authored && { [helper]: lookup(info[helper].filename) }),
        ...(validatorFile && { validator: lookup(validatorFile) })
      },
      controlDigest: aiContractDigest(protocol)
    };
  const { config: raw, settings } = await configuration.modelSettings(owner, manager);
  const config = {
    ...raw,
    workflowLimits: settings.preferences.budgets,
    providerRetention: stricterRetention(settings.preferences.retention ?? "background")
  };
  input.confirmedSettings = workflowSettingsDigest(config);
  const base = dataPlan(
    input,
    snapshot,
    config,
    policy.site,
    "testdata",
    goal === "solve" || goal === "verify" ? goal : undefined
  );
  const gate = verificationPolicy(goal, type, { review: official });
  const { budget } = base.task;
  const requires = [
    "buildReceipts",
    "protocolExecution",
    ...(examples.some(e =>
      e.stages.some(s => s.multiple || s.deferIncoming || (s.queries && (!s.integer || s.queries.max === undefined)))
    )
      ? ["protocolDefaults"]
      : []),
    ...(official ? ["datasetSeeds", "semanticControls", ...(features.wholeProgram ? ["wholeProgram"] : [])] : [])
  ];
  const policySnapshot = {
    ...base.task.policy,
    engine: "hybrid" as const,
    verifier: gate.digest,
    profiles: aiContractDigest(profiles),
    capabilities: aiContractDigest([contract, requires])
  };
  const protocolPlan = {
    ...base.task,
    goal,
    contract,
    policy: policySnapshot,
    expectedRevision: choice.expectedRevision,
    obligations: verificationSteps(base.task.obligations, gate.steps)
  };
  const subtasks = info.subtasks?.length || 0;
  const models: ProtocolSettings["models"] = [];
  const descriptions: EstimateModel[] = [];
  const rates = [];
  const className = official ? "complete" : goal === "helper" ? "data" : goal;
  const caps = official
    ? {
        ...effectiveLimits("data", settings.preferences.budgets?.data || {}),
        sessions: Math.min(siteBudgets().data?.sessions ?? 3, settings.preferences.budgets?.data?.sessions ?? 3)
      }
    : {};
  const primary = [
    ...(goal !== "verify" ? ["std"] : []),
    ...(authored ? [] : [helper]),
    ...(official ? ["make", ...(validator ? [] : ["validator"])] : [])
  ];
  const names: Writer[] = [
    ...(primary.length ? ["solution" as const] : []),
    "oracle",
    ...(official ? ["alternative" as const] : [])
  ];
  const spec = taskSpecification(snapshot, { contract });
  const context = Math.min(49152, siteMaximum("LLMOJ_AI_AGENT_MAX_CONTEXT"));
  let firstTokens = 0;
  let firstCost = 0;
  if (extract) {
    const model = { ...config.llm, ...config.modelPolicies?.reasoning };
    authorizeEndpoint(model, policy);
    const outputTokens = model.maxTokens ?? 16384;
    const bytes = Buffer.byteLength(JSON.stringify([snapshot.statements, headers, declared])) + 4096;
    descriptions.push({
      role: "contract",
      model: model.model,
      mode: "graph",
      reasoning: model.reasoning || null,
      retention: null,
      outputTokens
    });
    firstTokens += bytes + outputTokens;
    firstCost += quote(model.type, model.model, bytes, outputTokens)?.cost ?? 0;
    rates.push(model);
  }
  const startedAt = Date.now();
  for (const name of names) {
    const role = name === "solution" ? "solver" : "verifier";
    const {
      model,
      policy: bound,
      outputLimit
    } = await configuration.selectModel(owner, className, role, { limits: caps }, manager);
    authorizeEndpoint(model, policy);
    if (!model.apiKey || !model.model) throw new AiError("LLM_NOT_CONFIGURED");
    bound.startedAt = startedAt;
    if (bound.proof) bound.proof = { ...bound.proof, endpoint: "" };
    models.push({
      name,
      files: name === "solution" ? primary : name === "oracle" ? [helper] : [],
      policy: bound,
      mode: "action",
      outputLimit
    });
    const tools = protocolTools(contract.roles.length)
      .filter(t => examples.length > 0 || !["run_samples", "validate_cases"].includes(t.name))
      .filter(t => name !== "alternative" || ["submit_artifacts", "request_review"].includes(t.name));
    const initial = initialTurn(model, goal === "helper" ? "data" : goal, role, spec, EMPTY_HEAD, tools, {
      generationId: "",
      policy: bound,
      outputLimit,
      contextLimit: context,
      signal: new AbortController().signal,
      proposal: protocolOptions(name, goal, models[models.length - 1].files),
      instructions: prompt(
        name,
        goal,
        { models, examples: examples.map(e => ({ ref: dummy, stages: e.stages })), subtasks },
        contract,
        headers
      )
    });
    const { turn, stream, retention } = authorizeTurn(model, initial, bound, bound, false);
    const fitted = fitContext(
      { ...model, reasoning: turn.reasoningBudget, maxTokens: outputLimit },
      turn,
      { limits: { resultBytes: 6144 } },
      undefined,
      budget.totalTokens,
      { stream, storeFalse: model.type === "chat" && retention !== "background" }
    ).context;
    models[models.length - 1].mode = turn.mode;
    firstTokens += fitted.requestBytes + 128 + fitted.reservedOutput;
    firstCost += quote(model.type, model.model, fitted.requestBytes + 128, fitted.reservedOutput)?.cost ?? 0;
    descriptions.push({
      role: name,
      model: model.model,
      outputTokens: fitted.reservedOutput,
      mode: turn.mode,
      reasoning: turn.reasoningBudget || null,
      retention: turn.mode === "native" ? retention : "none"
    });
    rates.push(model);
  }
  const limits = siteLimits(className, policy.site, caps, ...models.map(m => m.policy.limits));
  budget.totalTokens = Math.min(budget.totalTokens, limits.tokens);
  budget.wallMs = Math.min(budget.wallMs, limits.wallSeconds * 1000);
  budget.sessions = limits.sessions;
  budget.tools = Math.min(budget.tools, limits.toolCalls);
  budget.modelTurns = Math.min(budget.modelTurns, limits.turns);
  budget.outputTokens = limits.outputTokens * budget.modelTurns;
  budget.costMicros = limits.cost === null ? null : Math.floor(1e6 * limits.cost);
  if (
    !context ||
    !budget.wallMs ||
    firstTokens > budget.totalTokens ||
    budget.sessions < names.length ||
    budget.tools < names.length * 2 + 4 ||
    budget.modelTurns < descriptions.length ||
    (budget.costMicros !== null && firstCost > limits.cost)
  )
    throw new AiError("AI_BUDGET_EXCEEDED");
  const minimum = descriptions.length;
  const review = reviewEstimate(
    protocolPlan.obligations.includes("source"),
    config,
    policy,
    limits,
    descriptions,
    rates
  );
  const prices = rates.map(m => [
    quote(m.type, m.model, budget.totalTokens, 0),
    quote(m.type, m.model, 0, budget.outputTokens)
  ]);
  const price =
    review.searches !== null && prices.every(([a, b]) => a && b)
      ? {
          currency: prices[0][0].currency,
          date: prices[0][0].date,
          maximumMicros: Math.ceil(
            1e6 *
              (Math.max(...prices.map(([p]) => p.cost)) + Math.max(...prices.map(([, p]) => p.cost)) + review.searches)
          )
        }
      : null;
  if (!price && budget.costMicros != null) throw new AiError("AI_PRICE_UNKNOWN");
  const scopeDigest = aiContractDigest([
    choice,
    baseline,
    input,
    protocolPlan,
    base.settings,
    headers,
    grader,
    authored,
    validator,
    requires,
    descriptions,
    price,
    models.map(m => ({ ...m.policy, startedAt: 0 }))
  ]);
  const view = estimateView.parse({
    version: 1,
    goal,
    expectedOwnerId: owner,
    expectedRevision: choice.expectedRevision,
    scopeDigest,
    problemId,
    engine: "hybrid",
    review: official ? "candidate" : "private",
    permissions: ["site", "ai", "modify", "readEvidence", ...(input.verification ? ["generate", "editData"] : [])],
    obligations: protocolPlan.obligations,
    unchecked,
    samples: examples.length,
    cases: input.count,
    assurance: "protocol",
    models: descriptions,
    context,
    retentionDays: policySnapshot.retentionDays,
    execution: policySnapshot.execution,
    requires,
    existingHelper: !!authored,
    generations: { minimum, ordinary: minimum, maximum: budget.modelTurns },
    budget,
    price
  });
  return {
    workflowBudget: { task: className, limits } as const,
    view,
    firstTokens,
    protocolPlan,
    unchecked,
    declared,
    input,
    models,
    helper,
    choice,
    setup,
    examples,
    subtasks,
    headers,
    authored,
    validator,
    grader,
    settings: base.settings
  };
}

export function saveProtocolGoal(
  store: AiArtifactStore,
  scope: JobScope,
  snapshot: AiProblemSnapshot,
  plan: Exclude<Awaited<ReturnType<typeof prepareProtocolGoal>>, { read: unknown }>
) {
  const { input, choice, models, view, subtasks } = plan;
  const put = (role: Parameters<AiArtifactStore["stageRoot"]>[1], value: unknown, name?: string) =>
    store.stageRoot(scope, role, value, name);
  const pinned: ProtocolSnapshot = { ...plan.setup, headers: {} };
  for (const [name, source] of Object.entries(plan.headers)) pinned.headers[name] = put("header", source, name);
  if (plan.authored) pinned.helper = put(plan.helper, plan.authored);
  if (plan.grader) pinned.grader = put("grader", plan.grader);
  const protocol: ProtocolSettings = {
    version: 1,
    models,
    subtasks,
    requires: view.requires,
    context: view.context,
    snapshot: pinned,
    unchecked: plan.unchecked,
    declared: plan.declared,
    fields: [
      ...new Set([
        ...(choice.protocol?.contract ? ["contract"] : []),
        ...(choice.protocol?.examples?.length ? ["examples"] : []),
        ...[
          ...(choice.protocol?.stages ?? []),
          ...(choice.protocol?.examples ?? []).flatMap(e => e.stages ?? [])
        ].flatMap(e => Object.keys(e))
      ])
    ],
    examples: []
  };
  for (const e of plan.examples)
    protocol.examples.push({
      ref: put(e.sample ? "sample" : "input", e.input, `example.${protocol.examples.length}`),
      stages: e.stages
    });
  if (choice.source) protocol.source = put("solution", choice.source);
  if (plan.validator) protocol.validator = put("validator", plan.validator);
  const source = put("statement", snapshot);
  const settings = put("settings", { ...plan.settings, protocol });
  input.task = task.parse({ ...plan.protocolPlan, id: scope.jobId, ownerId: scope.ownerId, source, settings });
  input.policy = input.task.policy;
  return { input, state: { completed: [], graphBase: EMPTY_HEAD, testdataSnapshotHash: stableSnapshot(snapshot) } };
}
