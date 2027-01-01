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

/**
 * PostgreSQL keywords that are not unreserved (reserved, type/function-name and column-name
 * keywords, as of PostgreSQL 17). Unquoted, they cannot start a qualified type name such as
 * `user.mood`. Quoting a lowercase name never changes its meaning, so this may over-quote.
 */
const NON_UNRESERVED_KEYWORDS = new Set(
  (
    "all analyse analyze and any array as asc asymmetric both case cast check collate column " +
    "constraint create current_catalog current_date current_role current_time current_timestamp " +
    "current_user default deferrable desc distinct do else end except false fetch for foreign from " +
    "grant group having in initially intersect into lateral leading limit localtime localtimestamp " +
    "not null offset on only or order placing primary references returning select session_user " +
    "some symmetric system_user table then to trailing true union unique user using variadic when " +
    "where window with " +
    "authorization binary collation concurrently cross current_schema freeze full ilike inner is " +
    "isnull join left like natural notnull outer overlaps right similar tablesample verbose " +
    "between bigint bit boolean char character coalesce dec decimal exists extract float greatest " +
    "grouping inout int integer interval json json_array json_arrayagg json_exists json_object " +
    "json_objectagg json_query json_scalar json_serialize json_table json_value least merge_action " +
    "national nchar none normalize nullif numeric out overlay position precision real row setof " +
    "smallint substring time timestamp treat trim values varchar xmlattributes xmlconcat " +
    "xmlelement xmlexists xmlforest xmlnamespaces xmlparse xmlpi xmlroot xmlserialize xmltable"
  ).split(" "),
);

function quoteIdentifierPart(part: string): string {
  return PLAIN_IDENTIFIER.test(part) && !NON_UNRESERVED_KEYWORDS.has(part)
    ? part
    : `"${part.replaceAll('"', '""')}"`;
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
