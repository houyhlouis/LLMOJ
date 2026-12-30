import { ApiProperty } from "@nestjs/swagger";

import { KINDS, REUSE, CAUSES } from "./trace";

const measured = { type: Number, nullable: true };
const text = { type: String, nullable: true };

class AiPathItemDto {
  @ApiProperty() id: string;
  @ApiProperty({ enum: [...KINDS] }) kind: string;
  @ApiProperty({ required: false }) role?: string;
  @ApiProperty() logicalId: string;
  @ApiProperty() durationMs: number;
}
class AiSpanDto extends AiPathItemDto {
  @ApiProperty() jobId: string;
  @ApiProperty(text) parent: string;
  @ApiProperty(text) after: string;
  @ApiProperty() attempt: number;
  @ApiProperty() attemptId: string;
  @ApiProperty({ required: false }) leaseId?: string;
  @ApiProperty({ required: false }) leaseTask?: string;
  @ApiProperty({ required: false }) leaseCount?: number;
  @ApiProperty({ required: false }) leaseFence?: number;
  @ApiProperty({ enum: ["local", "judge", "backend"] }) worker: string;
  @ApiProperty(text) runtime: string;
  @ApiProperty() startedAt: number;
  @ApiProperty() endedAt: number;
  @ApiProperty(measured) startMs: number;
  @ApiProperty(measured) endMs: number;
  @ApiProperty({ enum: ["ok", "error"] }) outcome: string;
  @ApiProperty({ required: false, enum: [...CAUSES] }) cause?: string;
  @ApiProperty({ required: false, enum: [...REUSE] }) reuse?: string;
  @ApiProperty({ required: false }) bytes?: number;
  @ApiProperty({ required: false }) stateBytes?: number;
  @ApiProperty({ required: false }) statements?: number;
  @ApiProperty({ required: false }) sqlBytes?: number;
  @ApiProperty({ required: false }) sqlMs?: number;
  @ApiProperty({ required: false }) lockingStatementMs?: number;
  @ApiProperty({ required: false }) rows?: number;
  @ApiProperty({ required: false }) cpuMs?: number;
  @ApiProperty({ required: false }) memoryBytes?: number;
  @ApiProperty({ required: false }) failed?: number;
  @ApiProperty({ required: false }) count?: number;
  @ApiProperty({ required: false }) retry?: number;
  @ApiProperty({ required: false }) missingTelemetry?: number;
  @ApiProperty({ required: false }) promptBytes?: number;
  @ApiProperty({ required: false }) responseBytes?: number;
}

class AiAccountingDto {
  @ApiProperty() requests: number;
  @ApiProperty() covered: number;
  @ApiProperty() complete: boolean;
  @ApiProperty() truncated: boolean;
  @ApiProperty(measured) input: number;
  @ApiProperty(measured) uncached: number;
  @ApiProperty(measured) read: number;
  @ApiProperty(measured) write: number;
  @ApiProperty(measured) output: number;
  @ApiProperty(measured) reasoning: number;
  @ApiProperty(measured) searchCredits: number;
  @ApiProperty(measured) cost: number;
  @ApiProperty(text) currency: string;
  @ApiProperty(text) priceTableVersion: string;
}

export class AiMeasurementsDto {
  @ApiProperty() version: number;
  @ApiProperty() complete: boolean;
  @ApiProperty() retentionDays: number;
  @ApiProperty() omitted: number;
  @ApiProperty() sequenceGaps: number;
  @ApiProperty() interrupted: boolean;
  @ApiProperty() broken: boolean;
  @ApiProperty(measured) wallMs: number;
  @ApiProperty(measured) unattributedMs: number;
  @ApiProperty(measured) criticalPathMs: number;
  @ApiProperty(measured) serviceMs: number;
  @ApiProperty({ type: [AiPathItemDto], required: false }) criticalPath?: AiPathItemDto[];
  @ApiProperty() pathOmitted: number;
  @ApiProperty({ type: AiPathItemDto, nullable: true }) slowest: AiPathItemDto;
  @ApiProperty({ type: "object", additionalProperties: { type: "number", nullable: true } }) counters: Record<
    string,
    number | null
  >;
  @ApiProperty({ type: "object", additionalProperties: { type: "number", nullable: true } }) durationsMs: Record<
    string,
    number | null
  >;
  @ApiProperty({ type: "object", additionalProperties: { type: "string", format: "date-time", nullable: true } })
  milestones: Record<string, string | null>;
  @ApiProperty({ type: AiAccountingDto }) accounting: AiAccountingDto;
  @ApiProperty(measured) reviewWaitMs: number;
  @ApiProperty(measured) pendingInvalidations: number;
  @ApiProperty(measured) firstTokenMs: number;
  @ApiProperty(measured) firstToolCallMs: number;
  @ApiProperty(measured) decodeMs: number;
  @ApiProperty({ type: [AiSpanDto], required: false }) operations?: AiSpanDto[];
  @ApiProperty() operationsOmitted: number;
  @ApiProperty({ type: [AiSpanDto], required: false }) spans?: AiSpanDto[];
  @ApiProperty() spansOmitted: number;
}
