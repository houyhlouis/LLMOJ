import { createHmac, randomUUID } from "crypto";

import { Body, Controller, Post } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { InjectDataSource } from "@nestjs/typeorm";

import { IsIn, IsInt, IsObject, IsOptional, IsString, Length, Min } from "class-validator";
import { DataSource } from "typeorm";

import { AiConfigurationService } from "./ai-configuration.service";
import { AiJobCoordinator } from "./ai-job-coordinator.service";
import { AiError, type AiConfiguration } from "./ai.types";
import { currentAiRuntime, withAiRuntime } from "./ai-runtime";
import { preview, probe } from "./model/probe";
import {
  parsePreferences,
  modelBinding,
  roleModel,
  roles,
  settingsView,
  stricterRetention,
  type Role,
  type Settings
} from "./model/settings";

import { refreshRequestAccess } from "../access/access-transaction";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";
import { UserPrivilegeType } from "../user/user-privilege.service";

export class ModelPreferencesDto {
  @IsString() @Length(36, 64) revision: string;
  @IsObject() preferences: Record<string, unknown>;
}
export class ModelCheckPreviewDto {
  @IsOptional() @IsInt() @Min(1) ownerId?: number;
  @IsIn(roles) role: Role;
}
export class ModelCheckDto extends ModelCheckPreviewDto {
  @IsInt() @Min(1) expiresAt: number;
  @IsString() @Length(64, 64) confirmation: string;
}

function changed(): never {
  throw new AiError("MODEL_SETTINGS_CHANGED");
}
function signature(
  key: Buffer,
  actor: number,
  owner: number,
  role: Role,
  expiresAt: number,
  config: AiConfiguration,
  settings: Settings
) {
  const model = roleModel(config, settings, role);
  const plan = preview(model, stricterRetention(settings.preferences.retention ?? "background"));
  const confirmation = createHmac("sha256", key)
    .update(JSON.stringify(["model-check", actor, owner, role, expiresAt, settings.revision, plan]))
    .digest("hex");
  return { plan, expiresAt, confirmation };
}

@ApiTags("AI")
@Controller("ai")
export class AiModelSettingsController {
  constructor(
    private readonly configuration: AiConfigurationService,
    private readonly coordinator: AiJobCoordinator,
    @InjectDataSource() private readonly db: DataSource
  ) {}

  private async authorize(user: UserEntity, ownerId?: number) {
    if (!user?.id) throw new AiError("PERMISSION_DENIED");
    refreshRequestAccess();
    const actor = await this.db.getRepository(UserEntity).findOneBy({ id: user.id });
    if (!actor || (ownerId != null && ownerId !== actor.id && !actor.isAdmin)) throw new AiError("PERMISSION_DENIED");
    await this.coordinator.requirePrivilege(actor, UserPrivilegeType.ViewSite);
    if (!actor.isAdmin) await this.coordinator.requirePrivilege(actor, UserPrivilegeType.ManageAiConfiguration);
    return ownerId ?? actor.id;
  }
  private async call<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AiError)) throw error;
      return { error: error.code, message: error.code };
    }
  }
  private async view(userId: number) {
    const { config, settings } = await this.configuration.modelSettings(userId);
    return settingsView(config, settings);
  }

  @Post("modelSettings")
  modelSettings(@CurrentUser() user: UserEntity) {
    return this.call(async () => await this.view(await this.authorize(user)));
  }

  @Post("saveModelSettings")
  saveModelSettings(@CurrentUser() user: UserEntity, @Body() body: ModelPreferencesDto) {
    return this.call(async () => {
      const owner = await this.authorize(user);
      const preferences = parsePreferences(body.preferences);
      await this.configuration.changeModels(owner, (config, settings) => {
        if (body.revision !== settings.revision) changed();
        settings.preferences = preferences;
        delete settings.resetRoles;
        delete settings.running;
        settingsView(config, settings);
      });
      await this.coordinator.recordAiAudit(user, "models.save");
      return await this.view(owner);
    });
  }

  @Post("previewModelCheck")
  previewModelCheck(@CurrentUser() user: UserEntity, @Body() body: ModelCheckPreviewDto) {
    return this.call(async () => {
      const owner = await this.authorize(user, body.ownerId);
      const { config, settings } = await this.configuration.modelSettings(owner);
      if (settings.running?.until > Date.now()) throw new AiError("AI_BUSY");
      return signature(
        await this.configuration.loadKey(),
        user.id,
        owner,
        body.role,
        Date.now() + 300000,
        config,
        settings
      );
    });
  }

  @Post("checkModel")
  checkModel(@CurrentUser() user: UserEntity, @Body() body: ModelCheckDto) {
    return this.call(async () => {
      const owner = await this.authorize(user, body.ownerId);
      const { expiresAt, role, confirmation } = body;
      const id = randomUUID();
      const key = await this.configuration.loadKey();
      const claim = await this.configuration.changeModels(owner, (config, settings) => {
        if (settings.running?.until > Date.now()) throw new AiError("AI_BUSY");
        const signed = signature(key, user.id, owner, role, expiresAt, config, settings);
        if (!(expiresAt > Date.now()) || confirmation !== signed.confirmation) changed();
        settings.running = { id, until: Date.now() + 90000 };
        return { model: roleModel(config, settings, role), retention: signed.plan.retention };
      });
      const active = async () => {
        await this.authorize(user, owner);
        const { settings } = await this.configuration.modelSettings(owner);
        if (settings.running?.id !== id || settings.running.until <= Date.now()) changed();
      };
      try {
        await this.coordinator.recordAiAudit(user, "models.check", undefined, { ownerId: owner, role });
        const proof = await this.coordinator.withRuntime(owner, undefined, async () => {
          const runtime = currentAiRuntime();
          return await withAiRuntime({ ...runtime, checkActive: active }, () =>
            probe(claim.model, claim.retention, id)
          );
        });
        await active();
        await this.configuration.changeModels(owner, (_config, settings) => {
          if (settings.running?.id !== id) changed();
          delete settings.running;
          for (const prior of Object.values(settings.proofs)) if (prior.binding === proof.binding) prior.revoked = true;
          settings.proofs[role] = proof;
        });
        const { results, checkedAt, revision, retention } = proof;
        return { results, checkedAt, revision, retention, expiresAt: proof.expiresAt };
      } catch (error) {
        await this.configuration.changeModels(owner, (_config, settings) => {
          if (settings.running?.id === id) delete settings.running;
          if (error instanceof AiError && error.code === "PROVIDER_MODEL_CHANGED")
            for (const prior of Object.values(settings.proofs))
              if (prior.binding === modelBinding(claim.model)) prior.revoked = true;
        });
        throw error;
      }
    });
  }
}
