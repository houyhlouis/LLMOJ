import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";

import { EntityManager, FindOptionsWhere, Like, Repository } from "typeorm";

import { AuditLogEntity, AuditLogObjectType } from "./audit-log.entity";

import { AuditLogQueryResult } from "./audit-log-query-result.interface";

import { logger } from "../logger";
import { getCurrentRequest } from "../auth/auth.middleware";
import { ListPage, listPage, trimPage } from "../user/list-page";
import { UserEntity } from "../user/user.entity";
import { Locale } from "../common/locale.type";
import { escapeLike } from "../database/database.utils";

export { AuditLogObjectType } from "./audit-log.entity";

/**
 * This struct is used to describe object passed to log()
 */
export interface AuditLogObject {
  type: AuditLogObjectType;
  id: number;
}

type AuditLogObjectTypeQueryHandler<T> = (
  ids: number[],
  locale: Locale,
  currentUser: UserEntity
) => Promise<Map<number, T>>;
interface AuditFilter {
  from?: string;
  until?: string;
  detailId?: number;
}

const summaryFields: (keyof AuditLogEntity)[] = [
  "id",
  "userId",
  "ip",
  "time",
  "action",
  "firstObjectType",
  "firstObjectId",
  "secondObjectType",
  "secondObjectId"
];

/** People can read their own audit history after their access to a problem ends. Older repair
 * and correction entries included source fingerprints. Keep their identity and action only. */
function visibleDetails({ action, details }: AuditLogEntity) {
  if (action !== "ai.job.repair" && action !== "ai.tutorial.correct") return details;
  if (!details || typeof details !== "object") return null;
  const fields = ["origin", "jobId", "action", "role", "by", "round", "observationId", "discussionId", "locale"];
  return Object.fromEntries(Object.entries(details).filter(([key]) => fields.includes(key)));
}

@Injectable()
export class AuditService {
  /**
   * Each function should be registered via registerObjectQueryHandler()
   */
  objectTypeQueryHandlers: Partial<Record<AuditLogObjectType, AuditLogObjectTypeQueryHandler<unknown>>> = {};

  constructor(
    @InjectRepository(AuditLogEntity)
    private readonly auditLogRepository: Repository<AuditLogEntity>
  ) {}

  /** Each handler applies current viewer permissions to one page of distinct IDs. */
  registerObjectTypeQueryHandler<T>(type: AuditLogObjectType, handler: AuditLogObjectTypeQueryHandler<T>): void {
    this.objectTypeQueryHandlers[type] = handler;
  }

  async log(userId: number, action: string, details?: unknown): Promise<void>;

  async log(
    userId: number,
    action: string,
    objectType: AuditLogObjectType,
    objectId: number,
    details?: unknown
  ): Promise<void>;

  async log(
    userId: number,
    action: string,
    firstObjectType: AuditLogObjectType,
    firstObjectId: number,
    secondObjectType: AuditLogObjectType,
    secondObjectId: number,
    details?: unknown
  ): Promise<void>;

  async log(action: string, details?: unknown): Promise<void>;

  async log(action: string, objectType: AuditLogObjectType, objectId: number, details?: unknown): Promise<void>;

  async log(
    action: string,
    firstObjectType: AuditLogObjectType,
    firstObjectId: number,
    secondObjectType: AuditLogObjectType,
    secondObjectId: number,
    details?: unknown
  ): Promise<void>;

  async log(...argumentsArray: unknown[]): Promise<void> {
    await this.writeLog(this.auditLogRepository, argumentsArray);
  }

  /** Record a change through the same connection holding the actor's row lock. */
  async logInTransaction(
    manager: EntityManager,
    userId: number,
    action: string,
    details: unknown,
    object?: AuditLogObject
  ) {
    const args = object ? [userId, action, object.type, object.id, details] : [userId, action, details];
    await this.writeLog(manager.getRepository(AuditLogEntity), args);
  }

  private async writeLog(repository: Repository<AuditLogEntity>, argumentsArray: unknown[]): Promise<void> {
    let userId: number = typeof argumentsArray[0] === "number" ? (argumentsArray.shift() as number) : null;
    const details: unknown = argumentsArray.length % 2 === 0 ? argumentsArray.pop() : null;
    const [action, firstObjectType, firstObjectId, secondObjectType, secondObjectId] = argumentsArray as [
      string,
      AuditLogObjectType,
      number,
      AuditLogObjectType,
      number
    ];

    const req = getCurrentRequest();
    if (userId == null) {
      if (!req?.session) {
        logger.warn(
          `Failed to get the current request session for audit logging { action: ${JSON.stringify(
            action
          )}, firstObject: <${firstObjectType} ${firstObjectId}>, secondObject: <${secondObjectType} ${secondObjectId}> }`
        );

        return;
      }

      userId = req.session.user.id;
    }

    const auditLog = new AuditLogEntity();
    auditLog.userId = userId;
    auditLog.ip = req?.ip || "127.0.0.1";
    auditLog.time = new Date();
    auditLog.action = action;

    if (firstObjectType) {
      auditLog.firstObjectType = firstObjectType;
      auditLog.firstObjectId = firstObjectId;
    }

    if (secondObjectType) {
      auditLog.secondObjectType = secondObjectType;
      auditLog.secondObjectId = secondObjectId;
    }

    auditLog.details = details;

    await repository.save(auditLog);
  }

  async query(
    userId: number,
    actionQuery: string,
    ip: string,
    firstObjectId: number,
    secondObjectId: number,
    locale: Locale,
    currentUser: UserEntity,
    skipCount: number,
    takeCount: number,
    cursor?: string,
    filter: AuditFilter = {}
  ): Promise<ListPage<AuditLogQueryResult>> {
    const where: FindOptionsWhere<AuditLogEntity> = {};
    if (userId != null) where.userId = userId;
    if (actionQuery != null) where.action = Like(`${escapeLike(actionQuery)}%`);
    if (ip != null) where.ip = ip;
    if (firstObjectId != null) where.firstObjectId = firstObjectId;
    if (secondObjectId != null) where.secondObjectId = secondObjectId;

    const { from, until, detailId } = filter;
    if (detailId != null) {
      if (!currentUser?.isAdmin) throw new ForbiddenException();
      where.id = detailId;
    }
    if (from && until && +new Date(from) >= +new Date(until)) throw new BadRequestException();
    const fields = detailId != null ? [...summaryFields, "details" as const] : summaryFields;
    let results: AuditLogEntity[];
    let count: number;
    let nextCursor: string | null;
    let previousCursor: string | null;
    if (cursor == null && !from && !until) {
      [results, count] = await this.auditLogRepository.findAndCount({
        where,
        select: fields,
        skip: skipCount,
        take: takeCount + 1,
        order: { time: "DESC", id: "DESC" }
      });
      [nextCursor, previousCursor] = trimPage(results, "time", takeCount, skipCount > 0);
    } else {
      const query = this.auditLogRepository
        .createQueryBuilder("a")
        .select(fields.map(name => `a.${name}`))
        .where(where);
      if (from) query.andWhere("a.time >= :start", { start: new Date(from) });
      if (until) query.andWhere("a.time < :end", { end: new Date(until) });
      [results, count, nextCursor, previousCursor] = await listPage(query, "time", skipCount, takeCount, cursor);
    }
    const byType = new Map<AuditLogObjectType, Set<number>>();
    const add = (type: AuditLogObjectType, id: number) => {
      if (type && id != null) byType.set(type, (byType.get(type) ?? new Set()).add(id));
    };
    for (const row of results) {
      add(row.firstObjectType, row.firstObjectId);
      add(row.secondObjectType, row.secondObjectId);
    }
    const objects = new Map<AuditLogObjectType, Map<number, unknown>>();
    await Promise.all(
      [...byType].map(async ([type, ids]) => {
        const read = this.objectTypeQueryHandlers[type];
        if (read) objects.set(type, await read([...ids], locale, currentUser));
      })
    );
    return [
      results.map<AuditLogQueryResult>(row => {
        const {
          id,
          userId: actorId,
          ip: address,
          time,
          action,
          firstObjectType,
          firstObjectId: first,
          secondObjectType,
          secondObjectId: second
        } = row;
        const firstObject = objects.get(firstObjectType)?.get(first) ?? null;
        const secondObject = objects.get(secondObjectType)?.get(second) ?? null;
        const canViewDetails =
          !!currentUser?.isAdmin && (!firstObjectType || !!firstObject) && (!secondObjectType || !!secondObject);
        return {
          id,
          userId: actorId,
          ip: address,
          time,
          action,
          firstObjectType,
          firstObjectId: first,
          firstObject,
          secondObjectType,
          secondObjectId: second,
          secondObject,
          canViewDetails,
          details:
            detailId == null
              ? row.action.startsWith("ai.")
                ? visibleDetails(row)
                : null
              : canViewDetails
                ? visibleDetails(row)
                : null
        };
      }),
      count,
      nextCursor,
      previousCursor
    ];
  }
}
