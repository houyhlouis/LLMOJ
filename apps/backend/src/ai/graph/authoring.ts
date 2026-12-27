import { aiContractDigest } from "@libreoj/judge-protocol";
import type { EntityManager } from "typeorm";

import { currentGraph } from "./context";
import { use } from "./dependencies";
import { outputOf, stableSnapshot } from "./state";

import type { AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { inspectProviderData } from "../ai-source-safety";

export function acceptAuthoring<T>(role: string, verify: () => T) {
  try {
    return verify();
  } catch (error) {
    currentGraph()?.rejectProposal(role);
    throw error;
  }
}

// A verified source and its documents belong to the statement that was reviewed.
// Only revisions returned by this job's own publication transactions can advance that binding.
export function checkStatement(job: AiJobEntity, snapshot: AiProblemSnapshot) {
  const verified = job.state.workflow?.provenance?.status === "verified";
  if (job.input?.authoring !== 1 && !job.state.provenanceRequired) return;
  if (job.state.retrySampleMode && !verified && !job.state.provenanceRequired) return;
  const expected =
    job.state.sourceRevision ??
    job.state.draftRevision ??
    job.input.confirmedRevision ??
    currentGraph()?.original?.statementRevision;
  if ((expected && expected !== snapshot.statementRevision) || (verified && !job.state.sourceRevision))
    throw new AiError("PROBLEM_CHANGED_DURING_AI");
}

export async function draftSnapshot(job: AiJobEntity, snapshot: AiProblemSnapshot) {
  const graph = currentGraph();
  if (!graph || job.action !== "import" || graph.original.id) return;
  const saved = graph.links.draft;
  if (saved) {
    graph.original = JSON.parse(
      (await graph.runner.artifacts.read(graph.runner.run, saved.ref, "verifier")).bytes.toString()
    );
    graph.source = saved;
  } else {
    if (job.state.draftRevision && snapshot.statementRevision !== job.state.draftRevision)
      throw new AiError("PROBLEM_CHANGED_DURING_AI");
    const { extraction } = graph.links;
    graph.source = await graph.value("draft", "statement", Buffer.from(JSON.stringify(snapshot)), [
      use(extraction || graph.source, "source")
    ]);
    graph.original = snapshot;
  }
}

const searches = new WeakMap<AiJobEntity, Map<string, Promise<string>>>();
async function lookup(query: string, work: () => Promise<string>) {
  const graph = currentGraph();
  if (!graph) return await work();
  const name = `search.${aiContractDigest(query).slice(0, 32)}`;
  const value = await graph.runner.execute(
    {
      name,
      role: "evidence",
      kind: "search",
      origin: "model",
      basis: query,
      parents: [use(graph.source, "source"), use(graph.settings, "settings")]
    },
    async () => {
      const result = await work();
      inspectProviderData(result);
      return { bytes: Buffer.from(result) };
    }
  );
  graph.links[name] = outputOf(value);
  return value.bytes.toString();
}

export async function graphSearch(query: string, work: () => Promise<string>) {
  const graph = currentGraph();
  if (!graph) return await work();
  const { job } = graph.runner;
  const cache = searches.get(job) ?? new Map<string, Promise<string>>();
  searches.set(job, cache);
  if (!cache.has(query))
    cache.set(
      query,
      lookup(query, work).finally(() => cache.delete(query))
    );
  return await cache.get(query);
}
export function authoringParents(role: string) {
  const graph = currentGraph();
  const selected = Object.keys(graph.links)
    .sort()
    .filter(name => {
      if (name.startsWith("search.")) return role === "source.review";
      if (name === "turn.import.extract") return role === "import.file-io" || role === "import.field-repair";
      if (name === "turn.tutorial") return role === "tutorial.translate";
      if (name === "provenance") return ["tutorial", "tags", "difficulty"].includes(role);
      if (name === "reference" || name === "final")
        return ["tutorial", "difficulty", "tutorial.correct"].includes(role);
      return false;
    });
  return selected.map(name => use(graph.links[name], "evidence"));
}

export async function publishAuthoring<T>(
  name: string,
  keys: string[],
  work: (finish: <V>(manager: EntityManager, apply: () => Promise<V>) => Promise<V>) => Promise<T>
) {
  const graph = currentGraph();
  if (!graph) return await work((_manager, apply) => apply());
  const parents = keys.filter(key => graph.links[key]).map(key => use(graph.links[key], "publication"));
  if (!parents.length) parents.push(use(graph.source, "source"));
  let saved: T;
  const result = await graph.runner.execute(
    {
      name,
      kind: "publish",
      role: "report",
      head: graph.runner.job.state.workspace?.digest,
      parents,
      basis: [name, stableSnapshot(graph.original)]
    },
    async () => {
      saved = await work(async (manager, apply) => {
        const value = await graph.install(manager, apply);
        graph.publicationPending = true;
        return value;
      });
      graph.publicationPending = false;
      return { bytes: Buffer.alloc(0) };
    }
  );
  if (result.reused) {
    graph.publicationPending = true;
    throw new AiError("PROBLEM_CHANGED_DURING_AI");
  }
  return saved;
}
