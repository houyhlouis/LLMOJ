import { createHash, randomUUID } from "crypto";

import { Injectable, OnModuleInit } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { Repository, type EntityManager } from "typeorm";

import { loadAiEncryptionKey, encryptAiConfiguration, decryptAiConfiguration } from "./ai-crypto";

import { AiConfigurationEntity } from "./ai.entity";
import { AiConfiguration, AiError, defaultConfiguration } from "./ai.types";
import {
  initialSettings,
  modelBinding,
  reconcileRoles,
  roleModel,
  roles,
  snapshot,
  type Settings
} from "./model/settings";

import { stricterRetention } from "./model/retention";
import { signAiAttachment, readAiAttachment } from "./ai-attachment";

import { UserEntity } from "../user/user.entity";

type Stored = AiConfiguration & { modelSettings?: Settings };
// A rollback can detect protected preferences without decrypting any configuration.
const preferenceEnvelope = "models1:";

/**
 * Each user's AI provider configuration, stored encrypted with the site's AI key, and the attachment tokens signed
 * with the same key.
 */
@Injectable()
export class AiConfigurationService implements OnModuleInit {
  private key: Buffer;

  private keyLoading: Promise<Buffer>;

  constructor(
    @InjectRepository(AiConfigurationEntity) private readonly configurations: Repository<AiConfigurationEntity>
  ) {}

  async onModuleInit() {
    await this.loadKey();
  }

  /** The site's AI key, loaded once. Everything that reads configurations waits for it. */
  async loadKey(): Promise<Buffer> {
    if (this.key) return this.key;
    this.keyLoading ||= (async () => {
      const directory = process.env.HYHOJ_AI_STATE_DIR || "/opt/LLMOJ/data/ai";
      return await loadAiEncryptionKey(directory, (await this.configurations.count()) > 0);
    })();
    this.key = await this.keyLoading;
    return this.key;
  }

  private encrypt(value: Stored) {
    const marker = Object.keys(value.modelSettings?.preferences ?? {}).length ? preferenceEnvelope : "";
    return marker + encryptAiConfiguration(this.key, value);
  }

  private decrypt(value: string): AiConfiguration {
    return decryptAiConfiguration(
      this.key,
      value.startsWith(preferenceEnvelope) ? value.slice(preferenceEnvelope.length) : value
    );
  }

  private unpack(stored: AiConfigurationEntity | null) {
    const { modelSettings, ...config }: Stored = stored
      ? this.decrypt(stored.encrypted)
      : structuredClone(defaultConfiguration);
    config.maxConcurrentJobs =
      Number.isInteger(config.maxConcurrentJobs) && config.maxConcurrentJobs >= 1 && config.maxConcurrentJobs <= 8
        ? config.maxConcurrentJobs
        : 3;
    config.llm.responsesRecovery ||= "auto";
    const settings = modelSettings ?? {
      ...initialSettings(),
      revision: createHash("sha256")
        .update(stored?.encrypted ?? "")
        .digest("hex")
    };
    if (settings.version !== 1) throw new AiError("INVALID_MODEL_SETTINGS");
    reconcileRoles(config, settings);
    return { config, settings };
  }

  async modelSettings(userId: number, manager?: EntityManager) {
    return this.unpack(
      await (manager?.getRepository(AiConfigurationEntity) ?? this.configurations).findOneBy({ userId })
    );
  }

  async config(userId: number, manager?: EntityManager, workflow = false): Promise<AiConfiguration> {
    const { config, settings } = await this.modelSettings(userId, manager);
    return workflow
      ? {
          ...config,
          workflowLimits: settings.preferences.budgets,
          providerRetention: stricterRetention(settings.preferences.retention ?? "background")
        }
      : config;
  }

  async invalidateProof(userId: number, binding: string, proofId: string) {
    await this.changeModels(userId, (_config, settings) => {
      const proofs = Object.values(settings.proofs).filter(proof => proof.binding === binding && !proof.revoked);
      if (proofs.some(proof => proof.id === proofId)) for (const proof of proofs) proof.revoked = true;
    });
  }

  async modelPolicy(
    userId: number,
    task: Parameters<typeof snapshot>[2],
    role: Parameters<typeof snapshot>[3],
    job?: Parameters<typeof snapshot>[4]
  ) {
    const { config, settings } = await this.modelSettings(userId);
    return snapshot(config, settings, task, role, job);
  }

  /** Persist only policy. The resolved provider config stays inside the authenticated worker. */
  async selectModel(
    userId: number,
    task: Parameters<typeof snapshot>[2],
    role: Parameters<typeof snapshot>[3],
    job?: Parameters<typeof snapshot>[4],
    manager?: EntityManager
  ) {
    const { config, settings } = await this.modelSettings(userId, manager);
    const model = roleModel(config, settings, role);
    const policy = snapshot(config, settings, task, role, job);
    const outputLimit = Math.min(model.maxTokens ?? 16384, policy.limits.outputTokens);
    return { model, policy, outputLimit, reasoningBudget: model.reasoning?.trim() ?? "" };
  }

  /** Serialize old and new settings writers with probe claims. Never hold a database lock during network I/O. */
  async changeModels<T>(userId: number, change: (config: AiConfiguration, settings: Settings) => T) {
    return await this.configurations.manager.transaction(async manager => {
      if (
        !(await manager.findOne(UserEntity, {
          where: { id: userId },
          select: ["id"],
          lock: { mode: "pessimistic_write" }
        }))
      )
        throw new AiError("PERMISSION_DENIED");
      const repository = manager.getRepository(AiConfigurationEntity);
      const { config, settings } = this.unpack(await repository.findOneBy({ userId }));
      const value = change(config, settings);
      settings.revision = randomUUID();
      for (const role of roles) {
        const proof = settings.proofs[role];
        if (proof && proof.binding !== modelBinding(roleModel(config, settings, role))) proof.revoked = true;
      }
      const stored: Stored = { ...config, modelSettings: settings };
      await repository.save({ userId, encrypted: this.encrypt(stored) });
      return value;
    });
  }

  /** The provider and search addresses every account saved, for the site administrators' review. */
  async savedEndpoints(): Promise<
    Array<{ userId: number; llm: { type: string; baseUrl: string }; search: { type: string; baseUrl: string } | null }>
  > {
    const rows = await this.configurations.find();
    return rows.flatMap(row => {
      let config: AiConfiguration;
      try {
        config = this.decrypt(row.encrypted);
      } catch {
        return [];
      }
      // Search is in use once it has a key, or is an MCP server (which may need none)
      const searchUsed = !!config.search?.apiKey || config.search?.type === "mcp";
      return [
        {
          userId: row.userId,
          llm: { type: config.llm.type, baseUrl: config.llm.baseUrl },
          search: searchUsed ? { type: config.search.type, baseUrl: config.search.baseUrl } : null
        }
      ];
    });
  }

  /** Stores the user's configuration, encrypted. */
  async save(userId: number, config: AiConfiguration) {
    return await this.changeModels(userId, (previous, settings) => {
      const changed = previous.llm.type !== config.llm.type || previous.llm.baseUrl !== config.llm.baseUrl;
      Object.assign(previous, config);
      reconcileRoles(previous, settings, changed);
      delete settings.running;
      return settings.resetRoles ?? [];
    });
  }

  /** A token for an attachment the user uploads, valid for a day. */
  signAttachment(value: Parameters<typeof signAiAttachment>[1]) {
    const attachmentToken = signAiAttachment(this.key, value);
    readAiAttachment(this.key, attachmentToken, value.ownerId);
    return attachmentToken;
  }

  validateAttachmentToken(user: UserEntity, token: string, admittedAt?: Date) {
    return readAiAttachment(this.key, token, user.id, admittedAt ? new Date(admittedAt).getTime() : Date.now());
  }
}
