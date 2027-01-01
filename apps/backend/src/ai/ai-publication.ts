import { EntityManager, In } from "typeorm";

import type { AiArtifactPublisher, AiProblemSnapshot } from "./ai-artifact-publisher.service";
import {
  AiTestdataManifestEntity as Manifest,
  AiManifestFileEntity,
  ManifestFile
} from "./ai-testdata-manifest.entity";
import { reviewedCount } from "./ai-reviewed-installation";
import { compatibleLegacyJudging, matchesPublicationBase } from "./ai-testdata-plan";
import type { AiJobEntity } from "./ai.entity";

import { LocalizedContentEntity, LocalizedContentType } from "../localized-content/localized-content.entity";
import { dataVersionDigest } from "../problem/problem-data-version.service";
import { ProblemFileEntity, ProblemFileType } from "../problem/problem-file.entity";
import { ProblemJudgeInfoEntity } from "../problem/problem-judge-info.entity";
import { ProblemSampleEntity } from "../problem/problem-sample.entity";
import { ProblemEntity } from "../problem/problem.entity";
import type { ProblemTypeFactoryService } from "../problem-type/problem-type-factory.service";

export type Publication = {
  state: "none" | "pending" | "active" | "stale" | "superseded" | "discarded" | "expired" | "unknown";
  activated: number | null;
};
export type PublicationJob = Pick<AiJobEntity, "id" | "problemId" | "state"> & Partial<Pick<AiJobEntity, "status">>;
export type PublicationEvidence = {
  publication: Publication;
  reference: string | null;
  tutorial?: PublicationEvidence;
};

function inactive(state: Exclude<Publication["state"], "active">): PublicationEvidence {
  return { publication: { state, activated: state === "unknown" ? null : 0 }, reference: null };
}

/** A checkpoint without an exact attempt cannot establish a historical installation. */
export function unverifiedPublication(state: AiJobEntity["state"]) {
  return inactive(state?.generated || state?.testdataManifestId ? "unknown" : "none");
}

/** The same preprocessed settings, immutable files and runnable samples as a queued submission. No version insert. */
export function judgingIdentity(
  types: ProblemTypeFactoryService,
  sampleLimit: number,
  problem: ProblemEntity,
  settings: Manifest["judgeInfo"],
  rows: ProblemFileEntity[],
  samples: ProblemSampleEntity["data"]
) {
  const files = rows.filter(file => file.type === ProblemFileType.TestData);
  const judgeInfo = types.type(problem.type).preprocessJudgeInfo(settings, files) as Manifest["judgeInfo"];
  const testData = files
    .map(({ filename, uuid }) => ({ filename, uuid }))
    .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  const dataVersion = dataVersionDigest({
    problemType: problem.type,
    judgeInfo,
    testData,
    samples: settings.runSamples ? samples.slice(0, sampleLimit) : null
  });
  const count = judgeInfo.subtasks.reduce((n, group) => n + group.testcases.length, 0);
  return { dataVersion, count };
}

export function installationProof(
  row: Manifest,
  entries: ManifestFile[],
  identity: ReturnType<typeof judgingIdentity>
) {
  // This is the sealed program used by the generation runner, even if a later retry changes the job's source.
  const reference = entries.find(file => file.type === ProblemFileType.TestData && file.filename === "std.cpp");
  return {
    manifestId: row.id,
    jobId: row.jobId,
    problemId: row.problemId,
    digest: row.digest,
    ...identity,
    reference: reference?.sha256 ?? null
  };
}

export function manifestPublication(
  row: Manifest,
  current?: ReturnType<typeof judgingIdentity>,
  pendingMatches = true
): PublicationEvidence {
  if (row.state === "approved") {
    if (!row.installed) return inactive("superseded");
    const proof = row.evidence?.installation;
    if (
      !proof ||
      proof.manifestId !== row.id ||
      proof.jobId !== row.jobId ||
      proof.problemId !== row.problemId ||
      proof.digest !== row.digest ||
      !Number.isSafeInteger(proof.count) ||
      proof.count < 0
    )
      return inactive("unknown");
    if (!current) return inactive("superseded");
    const count = current.dataVersion === proof.dataVersion ? proof.count : reviewedCount(row, current.dataVersion);
    if (count === null) return inactive("superseded");
    if (current.count !== count) return inactive("unknown");
    return { publication: { state: "active", activated: current.count }, reference: proof.reference };
  }
  if (row.installed) return inactive("unknown");
  if (row.state === "staging" || row.state === "sealed" || row.state === "pending") {
    if (+row.expiresAt <= Date.now()) return inactive("expired");
    if (row.state !== "pending") return inactive("none");
    return inactive(pendingMatches ? "pending" : "stale");
  }
  return inactive(row.state);
}

function statementsFor(problem: ProblemEntity, rows: LocalizedContentEntity[]): AiProblemSnapshot["statements"] {
  return problem.locales.map(locale => {
    const value = (type: LocalizedContentType) =>
      rows.find(row => row.objectId === problem.id && row.locale === locale && row.type === type)?.data;
    return {
      locale,
      title: value(LocalizedContentType.ProblemTitle) ?? "",
      contentSections: JSON.parse(value(LocalizedContentType.ProblemContent) ?? "[]")
    };
  });
}

/** Read an owner page in one consistent snapshot, using the exact attempt even when jobs have been retried. */
export async function readPublications(
  manager: EntityManager,
  jobs: PublicationJob[],
  types: ProblemTypeFactoryService,
  sampleLimit: number,
  publisher: AiArtifactPublisher
) {
  const byJob = new Map(jobs.map(job => [job.id, job]));
  const result = new Map(jobs.map(job => [job.id, unverifiedPublication(job.state)]));
  const ids = jobs.map(job => job.state?.testdataManifestId).filter(id => typeof id === "string" && id);
  if (!ids.length) return result;
  const manifests = (await manager.findBy(Manifest, { id: In(ids) })).filter(row => {
    const job = byJob.get(row.jobId);
    return job?.problemId === row.problemId && job.state.testdataManifestId === row.id;
  });
  const live = manifests.filter(row => row.state === "pending" || (row.state === "approved" && row.installed));
  const problemIds = [...new Set(live.map(row => row.problemId))];
  const pending = live.filter(row => row.state === "pending" && row.evidence.baseVersion !== undefined);
  const legacy = live.filter(row => row.state === "pending" && row.evidence.baseVersion === undefined);
  const staged = legacy.length
    ? await manager.findBy(AiManifestFileEntity, { manifestId: In(legacy.map(row => row.id)) })
    : [];
  const problems = new Map(
    (problemIds.length ? await manager.findBy(ProblemEntity, { id: In(problemIds) }) : []).map(problem => [
      problem.id,
      problem
    ])
  );
  const where = { problemId: In(problemIds) };
  const settings = new Map(
    (problemIds.length ? await manager.findBy(ProblemJudgeInfoEntity, where) : []).map(item => [item.problemId, item])
  );
  const samples = new Map(
    (problemIds.length ? await manager.findBy(ProblemSampleEntity, where) : []).map(item => [item.problemId, item.data])
  );
  const files = problemIds.length ? await manager.findBy(ProblemFileEntity, where) : [];
  const contents = pending.length
    ? await manager.findBy(LocalizedContentEntity, {
        objectId: In(pending.map(row => row.problemId)),
        type: In([LocalizedContentType.ProblemTitle, LocalizedContentType.ProblemContent])
      })
    : [];
  for (const row of manifests) {
    const problem = problems.get(row.problemId);
    const info = settings.get(row.problemId);
    const sample = samples.get(row.problemId);
    const rows = files.filter(file => file.problemId === row.problemId);
    let identity: ReturnType<typeof judgingIdentity>;
    let matches = false;
    if (problem && info && sample) {
      if (row.state === "approved" && row.installed && info.submittable)
        identity = judgingIdentity(types, sampleLimit, problem, info.judgeInfo as Manifest["judgeInfo"], rows, sample);
      if (row.state === "pending" && byJob.get(row.jobId).status !== "cancelled") {
        const snapshot: AiProblemSnapshot =
          row.evidence.baseVersion !== undefined
            ? {
                id: problem.id,
                type: problem.type,
                ownerId: problem.ownerId,
                isPublic: problem.isPublic,
                statements: statementsFor(problem, contents),
                judgeInfo: info.judgeInfo as AiProblemSnapshot["judgeInfo"],
                submittable: info.submittable,
                samples: sample,
                tagIds: [],
                statementRevision: null,
                difficulty: problem.difficulty,
                originalProblem: problem.originalProblem,
                originalProblemTitle: problem.originalProblemTitle
              }
            : // eslint-disable-next-line no-await-in-loop -- Legacy proofs include the full historical editor image.
              await publisher.snapshot(problem, manager);
        matches =
          matchesPublicationBase(row, snapshot, rows, problem) &&
          compatibleLegacyJudging(
            row,
            snapshot,
            staged.filter(file => file.manifestId === row.id)
          );
      }
    }
    result.set(row.jobId, manifestPublication(row, identity, matches));
  }
  return result;
}
