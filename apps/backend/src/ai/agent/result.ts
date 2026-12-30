import { aiContractDigest } from "@libreoj/judge-protocol";
import type { DataSource } from "typeorm";

import type { Development } from "./loop";

import type { ProtocolView } from "../protocol/schema";

import { AiError } from "../ai.types";
import type { AiJobEntity } from "../ai.entity";
import { AiArtifactStore, sameRef } from "../artifact/artifact-store";
import { AiOperationEntity } from "../operation/operation.entity";
import { ref, type Ref } from "../v2/contracts";
import { check } from "../v2/schema";
import type { FileService } from "../../file/file.service";

export type SolutionReport = Awaited<ReturnType<Development["run"]>> & { protocol?: ProtocolView };

/** Access has been checked by the caller. A private result is reachable only from this job's committed seal. */
export class SolutionResult {
  readonly scope: { jobId: string; ownerId: number };
  readonly store: AiArtifactStore;
  constructor(
    db: DataSource,
    files: FileService,
    private readonly job: AiJobEntity,
    private readonly manager = db.manager,
    private readonly prepared?: ReadonlyMap<string, Buffer>
  ) {
    if (!["solve", "verify"].includes(job.action) || !job.input.task || job.state.graphRetired)
      throw new AiError("SOLUTION_UNAVAILABLE");
    this.scope = { jobId: job.id, ownerId: job.ownerId };
    this.store = new AiArtifactStore(db, files, job.input.task.budget.storedBytes);
  }
  readonly reads = new Map<string, Buffer>();

  private async load(handle: Ref) {
    const data = this.prepared?.get(handle.id);
    if (this.prepared && !data) throw new AiError("SOLUTION_UNAVAILABLE");
    const result = await this.store.read(this.scope, handle, "verifier", this.manager, data);
    this.reads.set(handle.id, result.bytes);
    return result;
  }

  async report() {
    const { job } = this;
    const summary = job.state.solutionResult;
    if (!summary) throw new AiError("SOLUTION_UNAVAILABLE");
    const { info, bytes } = await this.load(ref.parse(summary.ref));
    const report: SolutionReport = JSON.parse(bytes.toString());
    const seal = await this.manager.findOneBy(AiOperationEntity, {
      ...this.scope,
      kind: "seal",
      status: "completed",
      outputArtifactId: info.ref.id
    });
    check(
      info.role === "manifest" &&
        info.visibility === "holdout" &&
        info.origin === "verifier" &&
        report.version === 1 &&
        report.goal === job.action &&
        report.assurance === summary.assurance &&
        report.outcome.verdict === summary.verdict &&
        seal?.budget.node === "solution.result" &&
        seal.policyHash === aiContractDigest([1, "seal", "hybrid", aiContractDigest([job.input.task, report])])
    );
    return report;
  }
  async source(handle: Ref) {
    const { info, bytes } = await this.load(ref.parse(handle));
    check(
      info.role === "solution" &&
        (this.job.action === "verify"
          ? info.visibility === "holdout" && info.origin === "snapshot"
          : ["development", "author"].includes(info.visibility))
    );
    return bytes;
  }
  async accepted(digest: string) {
    const report = await this.report();
    if (
      this.job.status !== "completed" ||
      report.outcome.verdict !== "passed" ||
      !report.accepted ||
      report.assurance === "none" ||
      report.accepted.digest !== digest ||
      !sameRef(report.accepted, report.candidate)
    )
      throw new AiError("SOLUTION_UNAVAILABLE");
    return await this.source(report.accepted);
  }
}
