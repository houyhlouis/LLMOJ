import type { EntityManager } from "typeorm";

import { publishAuthoring } from "./authoring";
import { currentGraph } from "./context";
import { use } from "./dependencies";

import type { AiArtifactPublisher, AiProblemSnapshot } from "../ai-artifact-publisher.service";
import type { AiJobCoordinator } from "../ai-job-coordinator.service";
import type { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import type { TranslationReview } from "../ai-translation";
import type { AiTestdataManifestService } from "../ai-testdata-manifest.service";
import type { TaskAction } from "../ai-task-definition";
import type { ProblemTagEntity } from "../../problem/problem-tag.entity";
import type { ProblemTagService } from "../../problem/problem-tag.service";
import type { ProblemService } from "../../problem/problem.service";
import type { UserEntity } from "../../user/user.entity";

export type Metadata = {
  difficulty?: number;
  tags?: (
    manager: EntityManager,
    actor: UserEntity
  ) => Promise<{ selectedTags: ProblemTagEntity[]; problemTagIds: number[] }>;
  translation?: {
    changed: boolean;
    review: Omit<TranslationReview, "revision">;
    content: AiProblemSnapshot["statements"][number];
    localizedContents: AiProblemSnapshot["statements"];
    state: AiJobEntity["state"];
  };
};

export const metadataStep = (name: TaskAction) => ["tags", "difficulty", "translate"].includes(name);

export async function metadataNodes(
  job: AiJobEntity,
  snapshot: AiProblemSnapshot,
  names: TaskAction[],
  prepare: (name: TaskAction, proposals: Metadata) => Promise<void>,
  publisher: AiArtifactPublisher,
  coordinator: AiJobCoordinator,
  tags: ProblemTagService,
  problems: ProblemService,
  manifests: AiTestdataManifestService
) {
  const proposals: Metadata = {};
  const results = await Promise.allSettled(names.map(name => prepare(name, proposals)));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const { translation, difficulty } = proposals;
  const graph = currentGraph();
  const parents = [use(graph.source, "source")];
  for (const name of names) {
    const link = graph.links[`turn.${name}`];
    if (link) parents.push(use(link, "prerequisite"));
  }
  if (graph.links.provenance) parents.push(use(graph.links.provenance, "evidence"));
  await graph.value(
    "metadata",
    "report",
    Buffer.from(JSON.stringify({ names, revision: snapshot.statementRevision, difficulty })),
    parents
  );
  const { saved: committed, selected } = await publishAuthoring("apply.metadata", ["metadata"], finish =>
    publisher.commitProblem(job, snapshot, async (manager, current, owner) => {
      if (job.state.provenanceRequired && job.state.workflow?.provenance?.status !== "verified")
        throw new AiError("AI_PROVENANCE_POLICY");
      const chosen = await proposals.tags?.(manager, owner);
      const patch = {
        ...(difficulty != null ? { difficulty } : {}),
        ...(chosen ? { problemTagIds: chosen.problemTagIds } : {}),
        ...(translation?.changed ? { localizedContents: translation.localizedContents } : {})
      };
      const revision = Object.keys(patch).length
        ? await publisher.applyStatement(job, snapshot, manager, current, patch)
        : snapshot.statementRevision;
      const saved: AiJobEntity["state"] = {
        ...job.state,
        sourceRevision: revision,
        completed: [...job.state.completed, ...names]
      };
      if (translation) {
        saved.translationReview = { ...translation.review, revision };
        if (translation.changed) {
          Object.assign(saved, translation.state);
          saved.translationReceipt.after = revision;
          if (job.state.testdataManifestId)
            await manifests.recordTranslation(manager, job, current, snapshot, translation.content);
        }
      }
      return await finish(manager, async () => {
        await coordinator.saveInTransaction(manager, job, { state: saved });
        return { saved, selected: chosen?.selectedTags };
      });
    })
  );
  Object.assign(job.state, committed);
  if (selected) await tags.invalidateProblemTagCaches(selected);
  if (translation?.changed)
    await problems.invalidateStatement(
      snapshot.id,
      translation.localizedContents.map(entry => entry.locale)
    );
}
