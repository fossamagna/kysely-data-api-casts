import type { ColumnTypes } from "./column-types.js";

/**
 * What an item in FROM (and similar clauses) refers to.
 *
 * `table` is a table that can be looked up in the map (it may be absent from it). `opaque` is
 * something whose columns are unknown, such as a CTE, a derived table, or raw SQL.
 */
export type Source = { kind: "table"; name: string } | { kind: "opaque" };

/** Return the column map of `table` if it is in the map. Inherited properties are ignored. */
export function columnsOf(
  types: ColumnTypes,
  table: string,
): Readonly<Record<string, string | null>> | undefined {
  return Object.hasOwn(types, table) ? types[table] : undefined;
}

/** Look up a column's cast target in the map. undefined if not in the map, null if no cast is needed. */
export function lookupColumn(
  types: ColumnTypes,
  table: string,
  column: string,
): string | null | undefined {
  const columns = columnsOf(types, table);
  if (!columns || !Object.hasOwn(columns, column)) return undefined;
  return columns[column];
}

type Entry = { alias: string | undefined; source: Source };

/**
 * The FROM items visible to one query (SELECT, UPDATE, DELETE, INSERT).
 * A subquery has the outer query's scope as its parent.
 */
export class Scope {
  readonly #parent: Scope | undefined;
  readonly #entries: Entry[] = [];
  readonly #ctes = new Set<string>();

  constructor(parent?: Scope) {
    this.#parent = parent;
  }

  /** Add a FROM item. alias is undefined for things without an alias, such as raw SQL. */
  add(alias: string | undefined, source: Source): void {
    this.#entries.push({ alias, source });
  }

  /** Add the name of a CTE defined in this query's WITH. */
  addCte(name: string): void {
    this.#ctes.add(name);
  }

  /** Whether an unqualified table name refers to a CTE in this scope or an outer one. */
  isCte(name: string): boolean {
    return this.#ctes.has(name) || (this.#parent?.isCte(name) ?? false);
  }

  /** Resolve a qualified reference (the `p` in `p.id`), searching from the innermost scope outward. */
  resolveQualified(alias: string): Source | undefined {
    for (const entry of this.#entries) {
      if (entry.alias === alias) return entry.source;
    }
    return this.#parent?.resolveQualified(alias);
  }

  /**
   * Resolve an unqualified column, like PostgreSQL does, in the innermost scope that has a table
   * with that column.
   *
   * - If there are two or more candidates with differing cast targets, list them in `ambiguous`.
   *   Otherwise, use the first one.
   * - If this scope has no candidate but contains something with unknown columns (a CTE, a derived
   *   table, or a table not in the map), the column may belong to it, so return undefined without
   *   searching outward.
   */
  resolveUnqualified(
    column: string,
    types: ColumnTypes,
  ): { table: string } | { ambiguous: { table: string; alias: string | undefined }[] } | undefined {
    const candidates: { table: string; alias: string | undefined; cast: string | null }[] = [];
    let hasOpaque = false;
    for (const entry of this.#entries) {
      if (entry.source.kind !== "table" || !columnsOf(types, entry.source.name)) {
        hasOpaque = true;
        continue;
      }
      const cast = lookupColumn(types, entry.source.name, column);
      if (cast !== undefined) {
        candidates.push({ table: entry.source.name, alias: entry.alias, cast });
      }
    }
    if (candidates.length > 0) {
      const first = candidates[0]!;
      if (candidates.some((candidate) => candidate.cast !== first.cast)) {
        return {
          ambiguous: candidates.map(({ table, alias }) => ({ table, alias })),
        };
      }
      return { table: first.table };
    }
    if (hasOpaque) return undefined;
    return this.#parent?.resolveUnqualified(column, types);
  }
}
