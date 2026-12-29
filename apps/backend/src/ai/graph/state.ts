import { createHash } from "crypto";

import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource, EntityManager } from "typeorm";

import type { Output } from "./runner";

import { jobProgram } from "../ai-replay";
import { setJobProgram } from "../ai-repair";
import type { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { checkedSnapshot, importOrigin } from "../ai-url-material";
import { AiArtifactStore, artifactRows } from "../artifact/artifact-store";
import type { FileService } from "../../file/file.service";
import type { Artifact, Ref } from "../v2/contracts";
import { check } from "../v2/schema";

export function sourceRole(role: string): Artifact["role"] {
  if (/^quality-challenge-\d+$/.test(role)) return "challenge";
  if (role === "quality-alt-0") return "alternative";
  const known: Record<string, Artifact["role"]> = {
    interactor: "interactor",
    manager: "manager",
    make: "generator",
    std: "solution",
    checker: "checker",
    validator: "validator",
    "quality-small-make": "small-generator",
    "quality-oracle": "oracle"
  };
  if (!Object.prototype.hasOwnProperty.call(known, role)) throw new AiError("INVALID_ARTIFACT_ROLE");
  return known[role];
}
export const hashBytes = (text: string) => createHash("sha256").update(text).digest("hex");
export const outputOf = ({ ref, operationId }: Output): Output => ({ ref, ...(operationId ? { operationId } : {}) });

export function graphLinks(job: AiJobEntity): Record<string, Output> {
  return (job.state.graphLinks ||= {});
}
export function compactState(job: AiJobEntity, state = job.state): AiJobEntity["state"] {
  if (job.input?.engine !== "graph") return state;
  const next = { ...state, graphLinks: { ...state.graphLinks } } as AiJobEntity["state"];
  // A quarantined edit is already a proposal artifact. Only an admitted source enters this map.
  for (const name of Object.keys(next.graphLinks)) {
    if (!name.startsWith("src.")) continue;
    const source = jobProgram(state, name.slice(4));
    if (!source || hashBytes(source) !== next.graphLinks[name].ref.digest) delete next.graphLinks[name];
  }
  for (const field of [
    ...(job.input.protocol ? ["interactorCode", "managerCode", "graderCode", "protocolSamples"] : []),
    "stdCode",
    "makeCode",
    "validatorCode",
    "checkerCode",
    "protocolExtraSourceFiles",
    "repairProposal"
  ])
    delete next[field];
  const quality = state.qualityArtifacts;
  if (quality) {
    const metadata = (items: { code?: string }[]) =>
      items.map(item => {
        if (!item) return null;
        const meta = { ...item };
        delete meta.code;
        return meta;
      });
    next.qualityArtifacts = {
      version: 1,
      alternatives: metadata(quality.alternatives),
      challenges: metadata(quality.challenges)
    };
  }
  if (state.repair)
    next.repair = {
      ...state.repair,
      revisions: state.repair.revisions.map(revision => {
        const result = { ...revision };
        if (revision.diff)
          result.diff = {
            added: revision.diff.added,
            removed: revision.diff.removed,
            truncated: revision.diff.truncated
          };
        return result;
      })
    };
  if (next.graphLinks.extraction) delete next.importStatement;
  if (next.graphLinks.explanations) delete next.tutorialContents;
  if (next.graphLinks.provenance) delete next.sourceSearchTrace;
  if (state.workflow) next.workflow = { ...state.workflow, stages: [] };
  return next;
}

export async function hydrateGraph(job: AiJobEntity, db: DataSource, files: FileService, includeDiff = false) {
  if (job.input?.engine !== "graph") return;
  const store = new AiArtifactStore(db, files, job.input.task.budget.storedBytes);
  const scope = { jobId: job.id, ownerId: job.ownerId };
  const read = async (handle: Ref, role: Artifact["role"]) => {
    const { info, bytes } = await store.read(scope, handle, "verifier");
    check(info.role === role);
    return bytes.toString();
  };
  if (job.action === "import" && !job.state.completed?.includes("import")) {
    const material = JSON.parse(await read(job.input.task.source, "statement"));
    check(material?.version === 1);
    if (
      Object.keys(material).some(
        name => !["version", "markdown", "image", "nativeStatement", "urlMaterial"].includes(name)
      )
    )
      throw new AiError("INVALID_IMPORT_MATERIAL");
    if (job.state.importOrigin || material.urlMaterial !== undefined) {
      const stored = checkedSnapshot(material.urlMaterial);
      if (
        !job.state.importOrigin ||
        Object.keys(material).length !== 2 ||
        aiContractDigest(material) !== job.input.task.snapshot ||
        aiContractDigest(importOrigin(stored)) !== aiContractDigest(job.state.importOrigin)
      )
        throw new AiError("INVALID_IMPORT_MATERIAL");
      job.input.urlMaterial = stored;
    }
    Object.assign(job.input, {
      markdown: material.markdown,
      image: material.image,
      nativeStatement: material.nativeStatement
    });
  }
  const links = graphLinks(job);
  await Promise.all(
    Object.entries(links).map(async ([name, input]) => {
      if (name === "extraction" && !job.state.completed?.includes("import"))
        job.state.importStatement = JSON.parse(await read(input.ref, "statement"));
      else if (name === "explanations" && !job.state.completed?.includes("tutorial"))
        job.state.tutorialContents = JSON.parse(await read(input.ref, "tutorial"));
      else if (name === "provenance") job.state.sourceSearchTrace = JSON.parse(await read(input.ref, "evidence"));
      else if (name.startsWith("src.")) {
        const role = name.slice(4);
        const code = await read(input.ref, sourceRole(role));
        setJobProgram(job.state, role, code);
      } else if (includeDiff && /^diff\.\d+$/.test(name)) {
        const revision = job.state.repair?.revisions?.[Number(name.slice(5)) - 1];
        if (revision?.diff) revision.diff.text = await read(input.ref, "patch");
      }
    })
  );
  // A crash between two independent authors can leave a sparse set of targets.
  const quality = job.state.qualityArtifacts;
  if (quality) {
    quality.alternatives = quality.alternatives.filter(item => item?.code);
    quality.challenges = quality.challenges.map(item => (item?.code ? item : undefined));
  }
}

function graphIdentity(job: AiJobEntity) {
  return aiContractDigest([
    job.id,
    job.ownerId,
    job.problemId,
    job.revision,
    job.input.task,
    job.state.workspace,
    job.state.graphRetired,
    job.state.graphLinks
  ]);
}

/** Materialize outside the action transaction. Locked admission must still prove the very
 * same workspace, revision, source handles and unexpired artifact metadata. */
export async function prepareGraphSources(job: AiJobEntity, db: DataSource, files: FileService) {
  const basis = graphIdentity(job);
  const sources = Object.entries(graphLinks(job)).filter(([name]) => name.startsWith("src."));
  const prepared = { ...job, state: structuredClone(job.state) };
  if (sources.some(([name, link]) => hashBytes(jobProgram(job.state, name.slice(4)) || "") !== link.ref.digest))
    await hydrateGraph(prepared, db, files);
  return async (manager: EntityManager, current: AiJobEntity) => {
    if (basis !== graphIdentity(current)) throw new AiError("STALE_REVISION");
    const rows = await artifactRows(
      manager,
      { jobId: current.id, ownerId: current.ownerId },
      sources.map(([, link]) => link.ref)
    );
    for (const [index, [name, link]] of sources.entries()) {
      const role = name.slice(4);
      const source = jobProgram(prepared.state, role);
      if (!source || rows[index].role !== sourceRole(role) || hashBytes(source) !== link.ref.digest)
        throw new AiError("ARTIFACT_UNAVAILABLE");
      setJobProgram(current.state, role, source);
    }
  };
}

export function shortProgress(job: AiJobEntity, step: string, progress: number) {
  job.step = step;
  job.progress = Math.min(99, Math.max(job.progress, Math.floor(progress)));
  return { step, progress: job.progress };
}

export function stableSnapshot(snapshot: Record<string, unknown>) {
  const data = { ...snapshot };
  for (const key of ["tagIds", "difficulty", "originalProblem", "originalProblemTitle", "statementRevision"])
    delete data[key];
  return aiContractDigest(data);
}
