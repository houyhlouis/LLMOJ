import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource } from "typeorm";

import { repairsFor } from "./goals-plan";
import { reportResponse, goalEstimate, goalStart, approval } from "./goals-schema";

import { SolutionAdmission } from "../agent/admission";
import { AiJobCoordinator } from "../ai-job-coordinator.service";
import { AiTestdataManifestService } from "../ai-testdata-manifest.service";
import { AiJobEntity } from "../ai.entity";
import { AiError } from "../ai.types";
import { AiArtifactStore } from "../artifact/artifact-store";
import { ref } from "../v2/contracts";
import { check, object, uuid } from "../v2/schema";
import { FileService } from "../../file/file.service";
import type { UserEntity } from "../../user/user.entity";
import { UserPrivilegeType } from "../../user/user-privilege.service";

@Injectable()
export class VerificationGoals {
  constructor(
    private readonly jobs: SolutionAdmission,
    @InjectDataSource() private readonly db: DataSource,
    private readonly coordinator: AiJobCoordinator,
    private readonly manifests: AiTestdataManifestService,
    private readonly files: FileService
  ) {}
  estimate(user: UserEntity, body: unknown) {
    return this.jobs.estimate(user, goalEstimate.parse(body));
  }
  start(user: UserEntity, body: unknown) {
    return this.jobs.start(user, goalStart.parse(body));
  }
  private async read(user: UserEntity, id: string) {
    if (!user) throw new AiError("PERMISSION_DENIED");
    const job = await this.db.manager.findOneBy(AiJobEntity, { id: uuid.parse(id), ownerId: user.id });
    if (!job?.input.verification) throw new AiError("NO_SUCH_JOB");
    await this.coordinator.requirePrivilege(user, UserPrivilegeType.ViewSite);
    await this.coordinator.assertEvidenceAccess(user, job);
    return job;
  }
  async report(user: UserEntity, id: string) {
    const job = await this.read(user, id);
    const saved = job.state.verificationReport;
    let helper = null;
    if (saved?.helper && !job.input.verification.helper[saved.helper.role]) {
      const store = new AiArtifactStore(this.db, this.files, job.input.task.budget.storedBytes);
      const { bytes, info } = await store.read(
        { jobId: id, ownerId: user.id },
        ref.parse(saved.helper.ref),
        "verifier"
      );
      check(
        info.origin === "model" &&
          info.role === saved.helper.role &&
          ["validator", "checker", "interactor", "manager"].includes(info.role)
      );
      helper = { role: info.role, source: bytes.toString() };
    }
    return reportResponse.parse({
      version: 1,
      id,
      revision: job.revision,
      goal: job.input.verification.goal,
      repairs: repairsFor(job),
      report: saved
        ? {
            ...(job.input.protocol && { protocol: saved.protocol }),
            state: saved.state,
            similar: saved.similar,
            obligations: saved.obligations,
            coverage: saved.coverage,
            targets: saved.targets,
            changes: saved.changes,
            ...(saved.uncoveredFamilies && { uncoveredFamilies: saved.uncoveredFamilies }),
            ...(saved.mutations && { mutations: saved.mutations }),
            helper
          }
        : null
    });
  }
  async candidate(user: UserEntity, id: string, action: "get" | "approve" | "discard", body?: unknown) {
    await this.read(user, id);
    if (action === "approve") {
      const { digest, waiver } = approval.parse(body);
      return await this.manifests.candidate(user, id, action, digest, waiver);
    }
    if (action === "discard") object({}).parse(body);
    return await this.manifests.candidate(user, id, action);
  }
}
