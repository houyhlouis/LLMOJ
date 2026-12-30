import { BadRequestException } from "@nestjs/common";

import type { SelectQueryBuilder } from "typeorm";

type SortKey = "time" | "sortTime" | "startTime" | "acceptedProblemCount" | "rating";
export type ListPage<T> = [rows: T[], total: number, nextCursor: string | null, previousCursor: string | null];

export function trimPage<K extends SortKey, T extends { id: number } & Record<K, Date | number>>(
  rows: T[],
  key: K,
  take: number,
  hasOriginPage: boolean,
  backwards = false
): [next: string | null, previous: string | null] {
  if (!rows.length) return [null, null];
  const more = rows.length > take;
  if (more) rows.length = take;
  if (backwards) rows.reverse();
  const position = (row: T) => `${key}:${+row[key]}:${row.id}`;
  return [
    (backwards ? hasOriginPage : more) ? position(rows[rows.length - 1]) : null,
    (backwards ? more : hasOriginPage) ? `before:${position(rows[0])}` : null
  ];
}

/** The cursor is a position only. Seek in reverse for the closest preceding rows, then restore display order. */
export function readPage<K extends SortKey, T extends { id: number } & Record<K, Date | number>>(
  query: SelectQueryBuilder<T>,
  key: K,
  skip: number,
  take: number,
  cursor?: string
): Promise<[T[], string | null, string | null]> {
  const column = `${query.alias}.${key}`;
  const id = `${query.alias}.id`;
  const backwards = typeof cursor === "string" && cursor.startsWith("before:");
  if (cursor != null) {
    const match = typeof cursor === "string" && /^(?:before:)?([a-zA-Z]+):(-?\d{1,16}):([1-9]\d{0,9})$/.exec(cursor);
    if (!match || match[1] !== key) throw new BadRequestException("Invalid cursor");
    const number = Number(match[2]);
    const value = key === "acceptedProblemCount" || key === "rating" ? number : new Date(number);
    const inRange =
      typeof value === "number"
        ? value >= -2147483648 && value <= 2147483647
        : value.getFullYear() >= 1000 && value.getFullYear() <= 9999;
    if (!inRange || Number(match[3]) > 2147483647) throw new BadRequestException("Invalid cursor");
    const op = backwards ? ">" : "<";
    query.andWhere(`(${column} ${op} :position OR (${column} = :position AND ${id} ${op} :positionId))`, {
      position: value,
      positionId: Number(match[3])
    });
  }
  const order = backwards ? "ASC" : "DESC";
  return query
    .orderBy(column, order)
    .addOrderBy(id, order)
    .offset(cursor == null ? skip : 0)
    .limit(take + 1)
    .getMany()
    .then(rows => [rows, ...trimPage(rows, key, take, cursor != null || skip > 0, backwards)]);
}

export async function listPage<K extends SortKey, T extends { id: number } & Record<K, Date | number>>(
  query: SelectQueryBuilder<T>,
  key: K,
  skip: number,
  take: number,
  cursor?: string
): Promise<ListPage<T>> {
  const countQuery = query.clone();
  const [[rows, next, previous], total] = await Promise.all([
    readPage(query, key, skip, take, cursor),
    countQuery.getCount()
  ]);
  return [rows, total, next, previous];
}
