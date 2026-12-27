import { ApiProperty } from "@nestjs/swagger";

import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Max,
  Min,
  ValidateIf,
  ValidateNested
} from "class-validator";

export const workClasses = ["import", "tutorial", "data", "solve", "protocol"] as const;
export type Work = (typeof workClasses)[number];
export const engines = ["legacy", "graph"] as const;
export const targets = ["agent", "graph"] as const;
export const incidents = ["incorrectActivation", "publicationCheck"] as const;
export const rates = ["errors", "cost", "time", "submissions"] as const;
export const reasons = ["manual", ...incidents, ...rates] as const;

export class AiRolloutChoiceDto {
  @ApiProperty({ enum: [...engines] }) @IsIn(engines) engine: (typeof engines)[number];
  @IsBoolean() agent: boolean;
}
export class AiRolloutRuleDto {
  @ApiProperty({ enum: [...workClasses] }) @IsIn(workClasses) work: Work;
  @IsBoolean() enabled: boolean;
  @ApiProperty({ type: AiRolloutChoiceDto, nullable: true })
  @ValidateIf((_, v) => v !== null)
  @IsObject()
  @ValidateNested()
  @Type(() => AiRolloutChoiceDto)
  administrators: AiRolloutChoiceDto | null;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(1000)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(Number.MAX_SAFE_INTEGER, { each: true })
  accountIds: number[];
  @ApiProperty({ type: AiRolloutChoiceDto, nullable: true })
  @ValidateIf((_, v) => v !== null)
  @IsObject()
  @ValidateNested()
  @Type(() => AiRolloutChoiceDto)
  listed: AiRolloutChoiceDto | null;
  @ApiProperty({ enum: [0, 5, 25, 50, 100] }) @IsIn([0, 5, 25, 50, 100]) share: number;
  @IsObject() @ValidateNested() @Type(() => AiRolloutChoiceDto) sample: AiRolloutChoiceDto;
  @IsBoolean() review: boolean;
}
export class UpdateAiRolloutDto {
  @IsString() revision: string;
  @IsBoolean() paused: boolean;
  @IsBoolean() stopAgent: boolean;
  @IsBoolean() stopGraph: boolean;
  @IsArray()
  @ArrayMinSize(5)
  @ArrayMaxSize(5)
  @ArrayUnique(r => r?.work)
  @ValidateNested({ each: true })
  @Type(() => AiRolloutRuleDto)
  rules: AiRolloutRuleDto[];
}
export class ReportAiIncidentDto {
  @IsString() revision: string;
  @ApiProperty({ enum: [...incidents] }) @IsIn(incidents) reason: (typeof incidents)[number];
}
export class AiRolloutStopDto {
  @ApiProperty({ enum: [...targets] }) target: (typeof targets)[number];
  at: string;
  @ApiProperty({ enum: [...reasons] }) reason: (typeof reasons)[number];
}
export class AiRolloutSignalDto {
  @ApiProperty({ enum: [...targets] }) target: (typeof targets)[number];
  @ApiProperty({ enum: [...rates] }) reason: (typeof rates)[number];
  count: number;
  total: number;
  excluded: number;
  accounts: number;
  minimumAccounts: number;
  minimum: number;
  percent: number;
  windowSeconds: number;
}
export class AiTaskLimitDto {
  task: string;
  turns: number;
  toolCalls: number;
  wallSeconds: number;
  tokens: number;
  outputTokens: number;
  @ApiProperty({ type: Number, nullable: true }) cost: number | null;
}
export class AiRolloutLimitsDto {
  @ApiProperty({ enum: [...engines] }) engine: (typeof engines)[number];
  agent: boolean;
  @ApiProperty({ type: Number, nullable: true }) turns: number | null;
  @ApiProperty({ type: Number, nullable: true }) toolCalls: number | null;
  @ApiProperty({ type: Number, nullable: true }) context: number | null;
  workspaceBytes: number;
  @ApiProperty({ enum: ["default", "independent"] }) verification: string;
  @ApiProperty({ type: Number, nullable: true }) jobSeconds: number | null;
  artifactDays: number;
  traceDays: number;
  @ApiProperty({ enum: ["local", "judges"] }) execution: string;
  @ApiProperty({ enum: ["none", "continuation", "background"] }) providerRetention: string;
  jobRequests: number;
  tasks: AiTaskLimitDto[];
}
export class AiRolloutDto extends UpdateAiRolloutDto {
  stops: AiRolloutStopDto[];
  signals: AiRolloutSignalDto[];
  limits: AiRolloutLimitsDto;
}
