import type { ColumnTypes } from "./column-types.js";

/**
 * FROM などに並ぶものの正体。
 *
 * `table` は表を引けるテーブル（表にないこともある）。`opaque` は CTE、派生テーブル、
 * 生の SQL など、列が分からないもの。
 */
export type Source = { kind: "table"; name: string } | { kind: "opaque" };

/** 表に `table` があれば、その列の表を返す。継承したプロパティは見ない。 */
export function columnsOf(
  types: ColumnTypes,
  table: string,
): Readonly<Record<string, string | null>> | undefined {
  return Object.hasOwn(types, table) ? types[table] : undefined;
}

/** 表から列のキャスト先を引く。表にない列は undefined、キャストの要らない列は null。 */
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
 * 1 つのクエリ（SELECT、UPDATE、DELETE、INSERT）が見ている FROM の並び。
 * サブクエリは、外側のクエリのスコープを親に持つ。
 */
export class Scope {
  readonly #parent: Scope | undefined;
  readonly #entries: Entry[] = [];
  readonly #ctes = new Set<string>();

  constructor(parent?: Scope) {
    this.#parent = parent;
  }

  /** FROM などに並ぶものを足す。エイリアスのない生の SQL などは alias を undefined にする。 */
  add(alias: string | undefined, source: Source): void {
    this.#entries.push({ alias, source });
  }

  /** このクエリの WITH で定義した CTE の名前を足す。 */
  addCte(name: string): void {
    this.#ctes.add(name);
  }

  /** スキーマで修飾していないテーブル名が、このスコープか外側の CTE を指すか。 */
  isCte(name: string): boolean {
    return this.#ctes.has(name) || (this.#parent?.isCte(name) ?? false);
  }

  /** 修飾された参照（`p.id` の `p`）を、内側のスコープから外へ向かって探す。 */
  resolveQualified(alias: string): Source | undefined {
    for (const entry of this.#entries) {
      if (entry.alias === alias) return entry.source;
    }
    return this.#parent?.resolveQualified(alias);
  }

  /**
   * 修飾されていない列を、PostgreSQL と同じく、その列を持つテーブルがある最も内側の
   * スコープで決める。
   *
   * - 候補が 2 つ以上あり、キャスト先が割れていれば `ambiguous` に候補を並べる。割れていなければ
   *   最初の 1 つ。
   * - このスコープに候補がなく、列の分からないもの（CTE、派生テーブル、表にないテーブル）が
   *   あれば、列はそちらのものかもしれないので、外へは探さずに undefined を返す。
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
