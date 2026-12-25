import { BadRequestException, ForbiddenException, HttpException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";

import { DataSource, EntityManager } from "typeorm";

import { ContestAccessService } from "./contest-access.service";
import {
  ClarificationTexts,
  ContestClarificationAnswerEntity as Answer,
  ContestClarificationEntity as Item,
  ContestClarificationReadEntity as Receipt
} from "./contest-clarification.entity";
import {
  AnnounceDto,
  AnswerClarificationDto,
  AskClarificationDto,
  SetClarificationHiddenDto
} from "./contest-clarification.dto";
import { contestEnded, contestStarted } from "./contest-policy";
import { ContestProblemEntity } from "./contest-problem.entity";

import { AccessTransaction } from "../access/access-transaction";
import { AuditLogEntity } from "../audit/audit-log.entity";
import { getCurrentRequest } from "../auth/auth.middleware";
import { Locale } from "../common/locale.type";
import { UserPreferenceEntity } from "../user/user-preference.entity";
import { UserEntity } from "../user/user.entity";

type Access = Awaited<ReturnType<ContestAccessService["get"]>>;
interface ClarificationRow {
  id: number;
  kind: "question" | "announcement";
  problemId: number | null;
  contents: string;
  createdAt: Date;
  authorId: number;
  authorName: string;
  hidden: number;
  revision: number;
  answerId: number | null;
  answerContents: string;
  visibility: "private" | "public";
  answeredAt: Date;
  jurorId: number;
  jurorName: string;
  unread: number;
}
type Audience = { userId: number; access: Access; canAsk: boolean; canRead: boolean };

export function clarificationsEnabled() {
  return process.env.LLMOJ_CONTEST_CLARIFICATIONS === "1";
}

function requireClarifications() {
  if (!clarificationsEnabled()) throw new ForbiddenException({ error: "CLARIFICATIONS_DISABLED" });
}

function cleanText(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new BadRequestException();
  if (value.length > 8000 || Array.from(value).length > 4000)
    throw new BadRequestException({ error: "CLARIFICATION_TOO_LONG" });
  return value.trim();
}

function texts(contents: ClarificationTexts) {
  if (
    !contents ||
    !Object.keys(contents).length ||
    Object.keys(contents).some(k => !Object.values(Locale).includes(k as Locale))
  )
    throw new BadRequestException();
  return Object.fromEntries(Object.entries(contents).map(([key, value]) => [key, cleanText(value)]));
}

function localized(raw: string | ClarificationTexts, locale: Locale) {
  const contents: ClarificationTexts = typeof raw === "string" ? JSON.parse(raw) : raw;
  return contents[locale] ?? contents[Locale.en_US] ?? contents[Locale.zh_CN];
}

const unreadSql = "(r.userId IS NULL OR r.revision < c.revision OR r.answerId <> COALESCE(a.id, 0))";

@Injectable()
export class ContestClarificationService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly access: ContestAccessService
  ) {}

  private async audience(
    user: UserEntity,
    access: Access,
    canSubmit: boolean,
    tx?: AccessTransaction
  ): Promise<Audience> {
    const { contest, manager, now, virtualRun } = access;
    const canRead =
      manager ||
      canSubmit ||
      contestEnded(contest, now) ||
      (contestStarted(contest, now) && (await this.access.canParticipate(user, tx)));
    return { userId: user?.id ?? 0, access, canAsk: !!user && (manager || (!virtualRun && canSubmit)), canRead };
  }

  private async authorize(tx: EntityManager, user: UserEntity, id: number) {
    const access = await this.access.get(user, id, false, tx);
    const canSubmit = await this.access.canSubmit(user, access.contest, access.manager, access.now, tx);
    return await this.audience(user, access, canSubmit, tx);
  }

  // Counts, lists and single-item responses use the same audience and publication cutoff before pagination.
  private visible(tx: EntityManager, { userId, access, canRead }: Audience) {
    const query = tx
      .createQueryBuilder(Item, "c")
      .where("c.contestId = :contestId", { contestId: access.contest.id })
      .leftJoin(Receipt, "r", "r.clarificationId = c.id AND r.userId = :viewer", { viewer: userId });
    if (!canRead) query.andWhere("1 = 0");
    if (!access.manager) {
      // Drive the badge/list from two disjoint indexed ranges. A large jury inbox full of other
      // participants' unanswered questions contributes no work proportional to its size on each poll.
      const publication = access.virtualRun ? "publicSince <= :cutoff" : "publicSince IS NOT NULL";
      const mine =
        userId && !access.virtualRun
          ? " UNION ALL SELECT id FROM contest_clarification WHERE authorId=:viewer AND contestId=:contestId AND hidden=0 AND publicSince IS NULL"
          : "";
      query.innerJoin(
        `(SELECT id FROM contest_clarification WHERE contestId=:contestId AND hidden=0 AND ${publication}${mine})`,
        "visibleItem",
        "visibleItem.id=c.id"
      );
    }
    if (access.virtualRun) {
      // The latest answer controls revocation. Only the last version actually published by this elapsed time can be shown.
      query
        .leftJoin(Answer, "latest", "latest.id = c.latestAnswerId")
        .leftJoin(
          Answer,
          "a",
          `a.id = (SELECT version.id FROM contest_clarification_answer version
          WHERE version.clarificationId = c.id AND version.answeredAt <= :cutoff
          ORDER BY version.answeredAt DESC, version.id DESC LIMIT 1)`
        )
        .andWhere("c.publicSince <= :cutoff", { cutoff: new Date(access.now) })
        .andWhere("(c.kind = 'announcement' OR (latest.visibility = 'public' AND a.visibility = 'public'))");
    } else {
      query.leftJoin(Answer, "a", "a.id = c.latestAnswerId");
    }
    if (!access.manager)
      query
        .andWhere("c.hidden = 0")
        .andWhere("(c.authorId = :viewer OR c.kind = 'announcement' OR a.visibility = 'public')");
    return query;
  }

  private async counts(tx: EntityManager, viewer: Audience) {
    const row = await this.visible(tx, viewer)
      .select("COUNT(*)", "total")
      .addSelect(viewer.userId ? `COALESCE(SUM(${unreadSql}), 0)` : "0", "unread")
      .getRawOne();
    return { total: Number(row.total), unread: Number(row.unread) };
  }

  async detail(user: UserEntity, access: Access, canSubmit: boolean, snapshot?: EntityManager) {
    return await this.counts(
      snapshot ?? this.db.manager,
      await this.audience(user, access, canSubmit, snapshot && { snapshot })
    );
  }

  private async viewerLocale(tx: EntityManager, userId: number, selected?: Locale) {
    if (selected) return selected;
    const preference = userId ? await tx.findOneBy(UserPreferenceEntity, { userId }) : null;
    const language = getCurrentRequest()?.acceptsLanguages?.("en-US", "zh-CN", "en", "zh");
    return (
      preference?.preference.locale?.content ??
      preference?.preference.locale?.system ??
      (language && language.startsWith("zh") ? Locale.zh_CN : Locale.en_US)
    );
  }

  private items(tx: EntityManager, viewer: Audience) {
    return this.visible(tx, viewer)
      .innerJoin(UserEntity, "author", "author.id = c.authorId")
      .leftJoin(UserEntity, "juror", "juror.id = a.authorId")
      .select("c.id", "id")
      .addSelect("c.kind", "kind")
      .addSelect("c.problemId", "problemId")
      .addSelect("c.contents", "contents")
      .addSelect("c.createdAt", "createdAt")
      .addSelect("c.authorId", "authorId")
      .addSelect("author.username", "authorName")
      .addSelect("c.hidden", "hidden")
      .addSelect("c.revision", "revision")
      .addSelect("a.id", "answerId")
      .addSelect("a.contents", "answerContents")
      .addSelect("a.visibility", "visibility")
      .addSelect("a.answeredAt", "answeredAt")
      .addSelect("juror.id", "jurorId")
      .addSelect("juror.username", "jurorName")
      .addSelect(viewer.userId ? unreadSql : "0", "unread");
  }

  private present(row: ClarificationRow, viewer: Audience, locale: Locale) {
    const { manager } = viewer.access;
    return {
      id: row.id,
      kind: row.kind,
      problemId: row.problemId,
      author: manager || row.authorId === viewer.userId ? { id: row.authorId, username: row.authorName } : null,
      content: localized(row.contents, locale),
      ...(manager && row.kind === "announcement"
        ? {
            contents: (typeof row.contents === "string" ? JSON.parse(row.contents) : row.contents) as ClarificationTexts
          }
        : {}),
      createdAt: new Date(row.createdAt).toISOString(),
      answer: row.answerId
        ? {
            content: localized(row.answerContents, locale),
            visibility: row.visibility,
            answeredAt: new Date(row.answeredAt).toISOString(),
            ...(manager ? { answeredBy: { id: row.jurorId, username: row.jurorName } } : {})
          }
        : null,
      hidden: !!row.hidden,
      unread: !!Number(row.unread)
    };
  }

  private async markRead(
    tx: EntityManager,
    userId: number,
    rows: { id: number; revision: number; answerId: number }[]
  ) {
    if (!userId || !rows.length) return;
    await tx.query(
      `INSERT INTO contest_clarification_read (clarificationId,userId,revision,answerId)
      VALUES ${rows.map(() => "(?,?,?,?)").join(",")}
      ON DUPLICATE KEY UPDATE revision=GREATEST(revision,VALUES(revision)), answerId=VALUES(answerId)`,
      rows.map(row => [row.id, userId, row.revision, row.answerId ?? 0]).flat()
    );
  }

  async list(user: UserEntity, id: number, cursor?: string, selectedLocale?: Locale) {
    requireClarifications();
    return await this.db.transaction("READ COMMITTED", async tx => {
      // Serialize this viewer's receipts, including a transition into a virtual run at an earlier contest time.
      const actor = user
        ? await tx.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_write" } })
        : null;
      const viewer = await this.authorize(tx, actor, id);
      const query = this.items(tx, viewer);
      if (cursor) query.andWhere("c.id < :cursor", { cursor: Number(cursor) });
      const rows = await query.orderBy("c.id", "DESC").limit(51).getRawMany<ClarificationRow>();
      const page = rows.slice(0, 50);
      const locale = await this.viewerLocale(tx, viewer.userId, selectedLocale);
      await this.markRead(tx, viewer.userId, page);
      return {
        clarifications: page.map(row => this.present(row, viewer, locale)),
        nextCursor: rows.length > 50 ? String(page[49].id) : null,
        canAsk: viewer.canAsk,
        canAnswer: viewer.access.manager,
        unread: (await this.counts(tx, viewer)).unread
      };
    });
  }

  private async mutate(
    user: UserEntity,
    id: number,
    action: string,
    write: (tx: EntityManager, viewer: Audience, locale: Locale) => Promise<number>
  ) {
    requireClarifications();
    if (!user) throw new ForbiddenException({ error: "LOGIN_REQUIRED" });
    return await this.db.transaction("READ COMMITTED", async tx => {
      const actor = await tx.findOne(UserEntity, { where: { id: user.id }, lock: { mode: "pessimistic_write" } });
      if (!actor) throw new ForbiddenException({ error: "LOGIN_REQUIRED" });
      const viewer = await this.authorize(tx, actor, id);
      if (action === "ask" && !viewer.canAsk) throw new ForbiddenException({ error: "CLARIFICATIONS_CLOSED" });
      if (action !== "ask" && !viewer.access.manager) throw new ForbiddenException({ error: "PERMISSION_DENIED" });
      const locale = await this.viewerLocale(tx, actor.id);
      const clarificationId = await write(tx, viewer, locale);
      const row = await this.items(tx, viewer)
        .andWhere("c.id = :clarificationId", { clarificationId })
        .getRawOne<ClarificationRow>();
      await tx.insert(AuditLogEntity, {
        userId: actor.id,
        action: `contest.clarification.${action}`,
        time: new Date(),
        ip: getCurrentRequest()?.ip || "127.0.0.1",
        details: {
          contestId: id,
          clarificationId,
          revision: row.revision,
          answerId: row.answerId,
          visibility: row.visibility,
          hidden: !!row.hidden
        }
      });
      await this.markRead(tx, actor.id, [row]);
      return { clarification: this.present({ ...row, unread: 0 }, viewer, locale) };
    });
  }

  async ask(user: UserEntity, request: AskClarificationDto) {
    const { id, problemId } = request;
    return await this.mutate(user, id, "ask", async (tx, viewer, locale) => {
      const content = cleanText(request.content);
      if (
        problemId != null &&
        !(await tx.findOne(ContestProblemEntity, {
          select: { id: true },
          where: { contestId: id, problemId },
          lock: { mode: "pessimistic_read" }
        }))
      )
        throw new NotFoundException({ error: "NO_SUCH_PROBLEM" });
      const createdAt = new Date(Date.now());
      if (!viewer.access.manager) {
        const previous = await tx
          .createQueryBuilder(Item, "c")
          .select("COUNT(*)", "count")
          .addSelect("MAX(c.createdAt)", "last")
          .where("c.contestId = :id AND c.authorId = :authorId AND c.kind = 'question'", { id, authorId: user.id })
          .getRawOne();
        if (Number(previous.count) >= 30) throw new BadRequestException({ error: "CLARIFICATION_LIMIT" });
        if (previous.last && +createdAt - +new Date(previous.last) < 30000)
          throw new HttpException({ error: "RATE_LIMITED" }, 429);
      }
      const item = await tx.save(Item, {
        kind: "question",
        contents: { [locale]: content },
        createdAt,
        authorId: user.id,
        contestId: id,
        problemId: problemId ?? null,
        hidden: false,
        revision: 1,
        latestAnswerId: null
      });
      return item.id;
    });
  }

  async announce(user: UserEntity, { id, contents }: AnnounceDto) {
    return await this.mutate(user, id, "announce", async tx => {
      const createdAt = new Date(Date.now());
      const item = await tx.save(Item, {
        kind: "announcement",
        contents: texts(contents),
        createdAt,
        publicSince: createdAt,
        authorId: user.id,
        contestId: id,
        problemId: null,
        hidden: false,
        revision: 1,
        latestAnswerId: null
      });
      return item.id;
    });
  }

  private async lockItem(tx: EntityManager, contestId: number, id: number) {
    const item = await tx.findOne(Item, { where: { contestId, id }, lock: { mode: "pessimistic_write" } });
    if (!item) throw new NotFoundException({ error: "NO_SUCH_CLARIFICATION" });
    return item;
  }

  async answer(user: UserEntity, { id, clarificationId, content, visibility, locale }: AnswerClarificationDto) {
    return await this.mutate(user, id, "answer", async (tx, _viewer, preferred) => {
      const item = await this.lockItem(tx, id, clarificationId);
      if (item.kind !== "question") throw new NotFoundException({ error: "NO_SUCH_CLARIFICATION" });
      const prior = item.latestAnswerId ? await tx.findOneBy(Answer, { id: item.latestAnswerId }) : null;
      // Changing visibility starts fresh. Publishing a translation must never publish an earlier private reply.
      const contents = {
        ...(prior?.visibility === visibility ? prior.contents : {}),
        [locale ?? preferred]: cleanText(content)
      };
      const answer = await tx.save(Answer, {
        clarificationId,
        authorId: user.id,
        contents,
        visibility,
        answeredAt: new Date(Date.now())
      });
      const publicSince =
        !item.hidden && visibility === "public"
          ? (prior?.visibility === "public" && item.publicSince) || answer.answeredAt
          : null;
      await tx.update(Item, item.id, { latestAnswerId: answer.id, publicSince });
      return item.id;
    });
  }

  async setHidden(user: UserEntity, { id, clarificationId, hidden }: SetClarificationHiddenDto) {
    return await this.mutate(user, id, hidden ? "hide" : "unhide", async tx => {
      const item = await this.lockItem(tx, id, clarificationId);
      if (item.hidden !== hidden) {
        const published =
          !hidden &&
          (item.kind === "announcement" ||
            (item.latestAnswerId && (await tx.existsBy(Answer, { id: item.latestAnswerId, visibility: "public" }))));
        await tx.update(Item, item.id, {
          hidden,
          publicSince: published ? new Date(Date.now()) : null,
          revision: item.revision + 1
        });
      }
      return item.id;
    });
  }
}
