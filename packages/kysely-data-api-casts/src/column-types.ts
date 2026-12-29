/** Table name → column name → cast target type. null for columns that need no cast. Holds every column of every table. */
export type ColumnTypes = Readonly<Record<string, Readonly<Record<string, string | null>>>>;

/**
 * udt name → cast target type name. Contains only the types that failed without the Plugin on a real
 * Aurora Data API (docs/e2e-results.md). numeric works with numbers but fails when passed as a string,
 * so it is included.
 */
export const CAST_UDT: Readonly<Record<string, string>> = {
  uuid: "uuid",
  timestamptz: "timestamptz",
  timestamp: "timestamp",
  date: "date",
  time: "time",
  json: "json",
  jsonb: "jsonb",
  numeric: "numeric",
};

const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function quoteIdentifierPart(part: string): string {
  return PLAIN_IDENTIFIER.test(part) ? part : `"${part.replaceAll('"', '""')}"`;
}

/** Determine the cast target type to pass to the Data API from column info. null for columns that need no cast. */
export function castTargetFor(column: {
  udtName: string;
  dataType: string;
  isEnum: boolean;
  udtSchema: string;
}): string | null {
  // Arrays are excluded because the Data API has no array parameters
  if (column.dataType === "ARRAY") {
    return null;
  }
  if (column.isEnum) {
    return `${quoteIdentifierPart(column.udtSchema)}.${quoteIdentifierPart(column.udtName)}`;
  }
  // Do not treat inherited properties such as toString or constructor as types
  return Object.hasOwn(CAST_UDT, column.udtName) ? CAST_UDT[column.udtName]! : null;
}
