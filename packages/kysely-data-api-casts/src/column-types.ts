/** テーブル名 → 列名 → キャスト先の型。キャストの要らない列は null。全テーブルの全列を持つ。 */
export type ColumnTypes = Readonly<Record<string, Readonly<Record<string, string | null>>>>;

/** udt 名 → キャスト先の型名。Task 6 で実際の Aurora の結果に合わせて確定する。 */
export const CAST_UDT: Readonly<Record<string, string>> = {
  uuid: "uuid",
  timestamptz: "timestamptz",
  timestamp: "timestamp",
  date: "date",
  time: "time",
  json: "json",
  jsonb: "jsonb",
};

const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function quoteIdentifierPart(part: string): string {
  return PLAIN_IDENTIFIER.test(part) ? part : `"${part.replaceAll('"', '""')}"`;
}

/** 列の情報から、Data API に渡すキャスト先の型を決める。キャストの要らない列は null。 */
export function castTargetFor(column: {
  udtName: string;
  dataType: string;
  isEnum: boolean;
  udtSchema: string;
}): string | null {
  // 配列は Data API に配列のパラメータがないので対象外
  if (column.dataType === "ARRAY") {
    return null;
  }
  if (column.isEnum) {
    return `${quoteIdentifierPart(column.udtSchema)}.${quoteIdentifierPart(column.udtName)}`;
  }
  // toString や constructor などの継承したプロパティを型とみなさない
  return Object.hasOwn(CAST_UDT, column.udtName) ? CAST_UDT[column.udtName]! : null;
}
