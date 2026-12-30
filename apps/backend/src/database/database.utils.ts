export function escapeLike(str: string): string {
  return str.split("\\").join("\\\\").split("_").join("\\_").split("%").join("\\%");
}

// SQL expressions only. IDs can come from legacy columns, ASCII columns or JSON_TABLE on the current connection.
export function sqlTextId(expression: string): string {
  return `CONVERT(${expression} USING utf8mb4) COLLATE utf8mb4_bin`;
}

// UUIDs and task IDs are ASCII. A binary operand forces byte equality while leaving the indexed column bare.
export function sqlIdEquals(indexed: string, other: string): string {
  return `${indexed} = CAST(${other} AS BINARY)`;
}
