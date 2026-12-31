import { AsyncLocalStorage } from "async_hooks";

import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { authoringParents } from "./authoring";

import { graphContext, currentNode } from "./context";
import { use, type Links } from "./dependencies";
import { graphLinks, outputOf, hashBytes, sourceRole } from "./state";
import { type Output, NodeRunner, type Use } from "./runner";

import { inspectProviderData } from "../ai-source-safety";

import { checkProposalShape, preparePlanProposal } from "../ai-plan-schema";
import { currentExecution } from "../ai-operation";
import type { AiReferenceCandidate } from "../ai-reference";
import type { GenerationRole } from "../ai-task-steps";
import type { AiExecutionService } from "../ai-execution.service";
import { AiError } from "../ai.types";
import { jobProgram } from "../ai-replay";
import { EMPTY_HEAD } from "../operation/job-lock";
import type { Artifact, Receipt } from "../v2/contracts";
import { check } from "../v2/schema";

const authoredRole = new AsyncLocalStorage<string>();
export const authorAs = <T>(role: string, work: () => Promise<T>) => authoredRole.run(role, work);

const qualityRoles = (role: string) => role === "make" || role.startsWith("quality-");
const keyFor = (role: GenerationRole) =>
  ({
    "testdata.plan-repair": "plan",
    "testdata.small-make": "quality-small-make",
    "testdata.oracle": "quality-oracle",
    "testdata.alternative": "quality-alt-0"
  })[role] || role.slice("testdata.".length);

export class GraphRun {
  original: Record<string, unknown>;
  readonly links: Links;
  source: Output;
  readonly settings: Output;

  // A publication may have committed before its transaction returned to the caller.
  publicationPending = false;
  readonly execution: AiExecutionService;
  constructor(
    readonly runner: NodeRunner,
    execution?: AiExecutionService
  ) {
    if (execution)
      this.execution = Object.create(execution, { mode: { value: () => runner.job.input.policy.execution } });
    this.links = graphLinks(runner.job);
    this.source = { ref: runner.job.input.task.source };
    this.settings = { ref: runner.job.input.task.settings };
  }

  async run<T>(work: () => Promise<T>) {
    const { job } = this.runner;
    const original = JSON.parse(
      (await this.runner.artifacts.read(this.runner.run, this.source.ref, "verifier")).bytes.toString()
    );
    if (aiContractDigest(original) !== job.input.task.snapshot) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
    this.original = original;
    job.state.graphBase ||= job.state.workspace?.digest || EMPTY_HEAD;
    return await graphContext.run(this, work);
  }

  async value(
    name: string,
    role: Artifact["role"],
    bytes: Buffer,
    parents: Use[],
    origin: Artifact["origin"] = "system"
  ) {
    const result = await this.runner.execute(
      { name, kind: "tool", role, parents, basis: hashBytes(bytes.toString()), origin },
      async () => ({ bytes })
    );
    if (!result.bytes.equals(bytes)) throw new AiError("ARTIFACT_DIGEST_MISMATCH");
    return (this.links[name] = outputOf(result));
  }

  async tutorialFacts(read: () => Promise<AiReferenceCandidate[]>) {
    const result = await this.runner.execute(
      {
        name: "tutorial.facts",
        kind: "tool",
        role: "tutorial",
        origin: "snapshot",
        basis: ["authorized-tutorials", 1],
        parents: [use(this.source, "source")]
      },
      async () => ({ bytes: Buffer.from(JSON.stringify({ version: 1, candidates: await read() })) })
    );
    this.links.tutorial = outputOf(result);
    const saved = JSON.parse(result.bytes.toString());
    check(saved.version === 1 && Array.isArray(saved.candidates) && saved.candidates.length <= 4);
    return saved.candidates as AiReferenceCandidate[];
  }

  async qualityProposal(value: unknown) {
    // Target IDs are random. Persist the assignment before those IDs enter downstream paid prompts.
    const turn = this.links["turn.quality-plan"];
    const result = await this.runner.execute(
      {
        name: "quality-proposal",
        kind: "tool",
        role: "plan",
        basis: turn.ref.digest,
        parents: [use(turn, "prerequisite"), use(this.links.plan, "plan")]
      },
      async () => ({ bytes: Buffer.from(JSON.stringify(preparePlanProposal(value))) })
    );
    const proposal = JSON.parse(result.bytes.toString());
    checkProposalShape(proposal);
    this.links["quality-proposal"] = outputOf(result);
    return proposal;
  }

  async plan(quality = false) {
    const { state } = this.runner.job;
    const key = quality ? "quality-plan" : "plan";
    const generation = quality ? this.links["quality-proposal"] : this.links[`turn.${key}`];
    const parents = [quality ? use(this.links.plan, "plan") : use(this.source, "source")];
    if (generation) parents.push(use(generation, "prerequisite"));
    if (quality && this.links["turn.target-replacement"])
      parents.push(use(this.links["turn.target-replacement"], "prerequisite"));
    if (quality && this.links["turn.field-repair"]) parents.push(use(this.links["turn.field-repair"], "prerequisite"));
    return await this.value(
      key,
      "plan",
      Buffer.from(JSON.stringify(quality ? state.qualityPlan : state.plan)),
      parents
    );
  }

  async text(role: GenerationRole, rendered: string, work: () => Promise<string>) {
    // These jobs author and repair through the scoped session ledger only.
    const extracting = role === "testdata.contract" && this.runner.job.input.protocol?.extract;
    if (!extracting && (this.runner.job.input.verification || this.runner.job.input.protocol))
      throw new AiError("AI_REVIEW_REQUIRED");
    const writing = !role.startsWith("testdata.") || role === "testdata.contract";
    const id = writing ? role : authoredRole.getStore() || keyFor(role);
    const { job } = this.runner;
    const repair = role === "testdata.repair" || role === "testdata.compiler-fix";
    const parents = [use(this.source, "source"), use(this.settings, "settings")];
    if (writing) parents.push(...authoringParents(id));
    else if (id !== "plan") parents.push(use(this.links.plan, "plan"));
    else if (this.links.provenance && job.state.provenanceRequired)
      parents.push(use(this.links.provenance, "evidence"));
    if (qualityRoles(id) && id !== "quality-plan") parents.push(use(this.links["quality-plan"], "plan"));
    if (id === "target-replacement") parents.push(use(this.links["quality-plan"], "prerequisite"));
    if (id === "field-repair") parents.push(use(this.links["quality-proposal"], "prerequisite"));
    if (repair) parents.push(use(this.links[`src.${id}`], "source"));
    const name = `turn.${id}`;
    const result = await this.runner.execute(
      {
        name,
        kind: "model",
        role: "proposal",
        origin: "model",
        parents,
        basis: [
          role,
          rendered,
          job.input.policy.modelBinding,
          id === "std" ? job.state.referenceRetryRevision : null,
          job.state.graphRevision || 0,
          ...(job.state.graphTurnRevisions?.[id] ? [job.state.graphTurnRevisions[id]] : [])
        ]
      },
      async (lease, operation) => {
        const draft = operation.attempt > 1 && (await this.runner.proposal(lease));
        if (draft) return draft;
        const text = await work();
        inspectProviderData(text);
        return { bytes: Buffer.from(text) };
      }
    );
    this.links[name] = outputOf(result);
    inspectProviderData(result.bytes.toString());
    return result.bytes.toString();
  }

  rejectProposal(id: string) {
    const turn = this.links[`turn.${id}`];
    if (turn) (this.runner.job.state.graphRejectedTurns ||= {})[id] = turn.ref.id;
  }

  async program(role: string, code: string) {
    const name = `src.${role}`;
    const prev = this.links[name];
    if (prev?.ref.digest === hashBytes(code)) return prev;
    const turn = this.links[`turn.${role}`];
    const parents = [use(this.links.plan, "plan")];
    if (turn) parents.push(use(turn, "prerequisite"));
    if (role === "std" && !turn && this.links["tutorial.validate"])
      parents.push(use(this.links["tutorial.validate"], "sample"));
    if (qualityRoles(role)) parents.push(use(this.links["quality-plan"], "plan"));
    if (prev) parents.push(use(prev, "source"));
    return await this.value(name, sourceRole(role), Buffer.from(code), parents, turn ? "model" : "snapshot");
  }

  private repair = Promise.resolve();

  // Qualifications run concurrently. Only one writer may change the common programs and
  // repair budget. A waiting failure from a replaced revision needs a new qualification.
  serializeRepair(work: () => Promise<void>) {
    this.repair = this.repair.then(work);
    return this.repair;
  }

  repairQualification(indexes: number[], versions: string[], work: () => Promise<void>) {
    return this.serializeRepair(async () => {
      if (indexes.every((index, ordinal) => this.fingerprint(index) === versions[ordinal])) await work();
    });
  }

  async awaitRepair() {
    await this.repair;
  }

  readonly qualified = new Map<number, string>();

  fingerprint(index: number) {
    const { state } = this.runner.job;
    return aiContractDigest({
      builds: Object.keys(this.links)
        .filter(
          name =>
            name.startsWith("build.") &&
            (!name.startsWith("build.quality-challenge-") || name === `build.quality-challenge-${index}`)
        )
        .sort()
        .map(name => this.links[name].ref),
      dataset: state.dataset,
      allocation: state.caseAllocation,
      scenarios: state.sharedQualificationOffset,
      domains: state.discoveredDomains,
      exclusions: state.holdoutExclusion,
      checker: state.judging?.checker
    });
  }

  outdated(): number[] {
    if (this.runner.job.input.protocol) return [];
    return this.runner.job.state.qualityPlan.targets.flatMap((_, i: number) =>
      this.qualified.get(i) === this.fingerprint(i) ? [] : [i]
    );
  }

  async diff(round: number, role: string, text: string) {
    await this.value(`diff.${round}`, "patch", Buffer.from(text), [use(this.links[`src.${role}`], "source")]);
  }

  async seal<T>(base: string, work: () => Promise<T>) {
    const { job } = this.runner;
    const { final } = this.links;
    const result = await this.runner.execute(
      {
        name: "seal",
        kind: "seal",
        role: "manifest",
        origin: "publication",
        basis: [base, job.state.graphSealRevision || 0],
        parents: [
          use(final, "evidence"),
          use(this.links.plan, "plan"),
          ...(job.input.protocol ? [] : [use(this.links["quality-plan"], "plan")]),
          ...(job.input.verification ? [use(this.links.verified, "evidence")] : [])
        ]
      },
      async lease => {
        const { bytes } = await this.runner.artifacts.read(lease, final.ref, "verifier");
        const { result: message } = JSON.parse(bytes.toString());
        const execution = currentExecution(message);
        if (!execution) throw new AiError("INVALID_SANDBOX_RESPONSE");
        const id = await work();
        const digest = job.state.graphSealed?.digest;
        const cases = message.validation.inputsPassed;
        return {
          bytes: Buffer.from(JSON.stringify({ version: 1, id, base, digest, final: final.ref })),
          proofs: (subject, operation): Receipt[] => [
            {
              version: 1,
              operationId: operation.id,
              attemptId: execution.attemptId,
              kind: "final",
              subject,
              basis: aiContractDigest([final.ref, digest, base]),
              profile: message.validation.profiles,
              runtime: execution.runtime,
              policy: operation.policy,
              fresh: false,
              outcome: "pass",
              counters: { cases, passed: cases },
              createdAt: new Date().toISOString()
            }
          ]
        };
      },
      async (lease, output) => {
        const entries = [
          { name: "problem/statement", ref: this.source.ref },
          { name: "reports/candidate", ref: output },
          { name: "reports/final", ref: final.ref }
        ];
        for (const [name, link] of Object.entries(this.links)) {
          if (name.startsWith("src.") && jobProgram(job.state, name.slice(4)))
            entries.push({ name: `src/${name.slice(4)}.cpp`, ref: link.ref });
        }
        return await this.runner.workspace.prepare(lease, currentNode().operation.workspaceHead, entries);
      }
    );
    this.links.seal = outputOf(result);
    const saved = JSON.parse(result.bytes.toString());
    check(
      saved.version === 1 &&
        saved.base === base &&
        saved.digest === job.state.graphSealed?.digest &&
        saved.final.digest === final.ref.digest
    );
    return saved.id as T;
  }

  async publish(work: () => Promise<void>) {
    const { job } = this.runner;
    const result = await this.runner.execute(
      {
        name: "publish",
        kind: "publish",
        role: "manifest",
        head: job.state.workspace.digest,
        basis: [job.state.testdataManifestId, job.input.policy.candidateReview, job.input.policy.comparisons],
        parents: [use(this.links.seal, "publication")]
      },
      async () => {
        await work();
        return { bytes: Buffer.alloc(0) };
      }
    );
    if (result.reused) await work();
  }

  async install<T>(manager: EntityManager, work: () => Promise<T>) {
    const node = currentNode();
    if (!node || node.operation.kind !== "publish") throw new AiError("OPERATION_LEASE_LOST");
    return await this.runner.operations.publish(manager, node.lease, work);
  }
}
