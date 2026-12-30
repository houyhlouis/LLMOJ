import { Body, Controller, ForbiddenException, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiProperty } from "@nestjs/swagger";

import { JudgeTaskType } from "@libreoj/judge-protocol";
import { IsEnum, IsIn, IsOptional } from "class-validator";

import { CapacityService } from "./capacity.service";

import { Locale } from "../common/locale.type";
import { CurrentUser } from "../common/user.decorator";
import { UserEntity } from "../user/user.entity";

export class CapacityHintRequest {
  @ApiProperty({ enum: JudgeTaskType })
  @IsEnum(JudgeTaskType)
  role: JudgeTaskType;

  @ApiProperty({ required: false, enum: ["32", "64"] })
  @IsOptional()
  @IsIn(["32", "64"])
  architecture?: "32" | "64";

  @ApiProperty({ required: false, enum: Locale })
  @IsOptional()
  @IsEnum(Locale)
  locale?: Locale;
}

export class CapacityHint {
  @ApiProperty({ enum: ["unknown", "unavailable", "waiting", "available"] })
  state: "unknown" | "unavailable" | "waiting" | "available";
  @ApiProperty({ required: false })
  queued?: number;
  @ApiProperty({ required: false })
  message?: string;
}

export class CapacityRow {
  @ApiProperty({ enum: JudgeTaskType })
  role: JudgeTaskType;
  @ApiProperty({ enum: ["32", "64"] })
  architecture: string;
  @ApiProperty()
  requiredProtocol: number;
  @ApiProperty()
  compatibleJudges: number;
  @ApiProperty()
  slots: number;
  @ApiProperty({ type: [Number] })
  protocols: number[];
  @ApiProperty({ type: [String] })
  hosts: string[];
  @ApiProperty()
  queued: number;
  @ApiProperty({ nullable: true, type: Date })
  oldestEligibleAt: Date | null;
  @ApiProperty({ nullable: true, type: Number })
  ageSeconds: number | null;
}

export class CapacityStatus {
  @ApiProperty({ enum: ["ok", "unknown"] })
  status: "ok" | "unknown";
  @ApiProperty({ required: false })
  checkedAt?: Date;
  @ApiProperty({ required: false })
  onlineJudges?: number;
  @ApiProperty({ type: [CapacityRow], required: false })
  rows?: CapacityRow[];
}

// Keep this outside the unauthenticated /health routes. The site access guard also applies.
@Controller("capacity")
@ApiBearerAuth()
export class CapacityController {
  constructor(private readonly capacity: CapacityService) {}

  @Post("status")
  status(@CurrentUser() viewer: UserEntity): CapacityStatus {
    if (!viewer?.isAdmin) throw new ForbiddenException();
    const sample = this.capacity.read();
    return sample ? { status: "ok", ...sample } : { status: "unknown" };
  }

  @Post("hint")
  hint(@CurrentUser() viewer: UserEntity, @Body() data: CapacityHintRequest): CapacityHint {
    if (!viewer) throw new ForbiddenException();
    const row = this.capacity
      .read()
      ?.rows.find(r => r.role === data.role && r.architecture === (data.architecture ?? "64"));
    const zh = data.locale === Locale.zh_CN;
    if (!row)
      return {
        state: "unknown",
        message: zh ? "暂时无法查看评测机状态。" : "Judge status is temporarily unavailable."
      };
    if (!row.compatibleJudges)
      return {
        state: "unavailable",
        message: zh ? "目前没有评测机能运行这类任务。" : "At the moment no judge can run this kind of task."
      };
    const { queued } = row;
    if (!queued) return { state: "available", queued };
    return {
      state: "waiting",
      queued,
      message: zh
        ? `目前有 ${queued} 个同类任务正在等待。`
        : queued === 1
          ? "1 task of this kind is waiting."
          : `${queued} tasks of this kind are waiting.`
    };
  }
}
