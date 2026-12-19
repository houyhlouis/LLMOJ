import { createHash } from "crypto";

import { Injectable, Inject, forwardRef } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { EntityManager, In, Repository } from "typeorm";

import { canonicalJson } from "./canonical-json";

import { ProblemDataVersionEntity, ProblemDataVersionFile } from "./problem-data-version.entity";
import { ProblemEntity } from "./problem.entity";
import { ProblemService } from "./problem.service";

import { ConfigService } from "../config/config.service";
import { FileService } from "../file/file.service";

export { canonicalJson } from "./canonical-json";

export type ProblemDataVersionContent = Pick<
  ProblemDataVersionEntity,
  "problemType" | "judgeInfo" | "testData" | "samples"
>;

export function dataVersionDigest(content: ProblemDataVersionContent): string {
  const testData = content.testData.map(({ filename, uuid }) => ({ filename, uuid }));
  return createHash("sha256")
    .update(canonicalJson([content.problemType, content.judgeInfo, testData, content.samples]))
    .digest("hex");
}

const isDuplicateEntry = (error: unknown) =>
  (error as { code?: string })?.code === "ER_DUP_ENTRY" ||
  (error as { driverError?: { code?: string } })?.driverError?.code === "ER_DUP_ENTRY";

@Injectable()
export class ProblemDataVersionService {
  constructor(
    @InjectRepository(ProblemDataVersionEntity)
    private readonly problemDataVersionRepository: Repository<ProblemDataVersionEntity>,
    @Inject(forwardRef(() => ProblemService))
    private readonly problemService: ProblemService,
    private readonly fileService: FileService,
    private readonly configService: ConfigService
  ) {}

  /** What the problem is judged with now, consistently with the file set the judge info was preprocessed against. */
  private async currentContent(problem: ProblemEntity, manager: EntityManager): Promise<ProblemDataVersionContent> {
    const { problemType, judgeInfo, files, samples } = await this.problemService.readJudgingInputs(problem.id, manager);
    const hashes = await this.fileService.getContentHashes(
      files.map(file => file.uuid),
      manager
    );
    const testData: ProblemDataVersionFile[] = files
      .map(({ filename, uuid }) => (hashes[uuid] ? { filename, uuid, sha256: hashes[uuid] } : { filename, uuid }))
      .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
    return {
      problemType,
      judgeInfo,
      testData,
      samples: samples?.slice(0, this.configService.config.resourceLimit.problemSamplesToRun) ?? null
    };
  }

  /** When a submission is being queued its new version, pin, submission and queue job all use its transaction. */
  async current(problem: ProblemEntity, manager?: EntityManager): Promise<ProblemDataVersionEntity> {
    if (!manager)
      return await this.problemDataVersionRepository.manager.transaction("READ COMMITTED", tx =>
        this.current(problem, tx)
      );
    const content = await this.currentContent(problem, manager);
    const digest = dataVersionDigest(content);
    const repository = manager.getRepository(ProblemDataVersionEntity);
    for (let attempt = 1; ; attempt++) {
      // eslint-disable-next-line no-await-in-loop -- Retried after a concurrent insert.
      const existing = await repository.findOneBy({ problemId: problem.id, digest });
      if (existing) return existing;
      // eslint-disable-next-line no-await-in-loop -- Retried after a concurrent insert.
      const latest: { version: string } = await repository
        .createQueryBuilder()
        .select("MAX(version)", "version")
        .where({ problemId: problem.id })
        .getRawOne();
      const version = repository.create({
        problemId: problem.id,
        version: Number(latest?.version || 0) + 1,
        digest,
        ...content,
        createdAt: new Date()
      });
      try {
        // eslint-disable-next-line no-await-in-loop -- A concurrent submitter may insert the same digest/number.
        await repository.insert(version);
        return version;
      } catch (e) {
        if (attempt >= 5 || !isDuplicateEntry(e)) throw e;
      }
    }
  }

  async findById(id: number): Promise<ProblemDataVersionEntity> {
    return id ? await this.problemDataVersionRepository.findOneBy({ id }) : null;
  }

  async findByNumber(problemId: number, version: number): Promise<ProblemDataVersionEntity> {
    return await this.problemDataVersionRepository.findOneBy({ problemId, version });
  }

  async findVersionNumbers(ids: number[]): Promise<Map<number, number>> {
    const unique = [...new Set(ids.filter(id => id))];
    if (unique.length === 0) return new Map();
    const versions = await this.problemDataVersionRepository.find({
      where: { id: In(unique) },
      select: ["id", "version"]
    });
    return new Map(versions.map(({ id, version }) => [id, version]));
  }

  /** Whether the version still has the problem's current content (also after edits nobody submitted since). */
  async isCurrent(
    problem: ProblemEntity,
    version: ProblemDataVersionEntity,
    manager?: EntityManager
  ): Promise<boolean> {
    if (manager) return dataVersionDigest(await this.currentContent(problem, manager)) === version.digest;
    return await this.problemDataVersionRepository.manager.transaction("READ COMMITTED", tx =>
      this.isCurrent(problem, version, tx)
    );
  }
}
