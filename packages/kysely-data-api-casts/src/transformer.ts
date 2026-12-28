// 型のある列へ渡すパラメータを、CastNode で包む。
//
// CastNode / DataTypeNode / OperationNodeTransformer は kysely のルートから
// 公開されているが、型定義では @internal と注記されている。kysely は peer で
// 0.29 系に限り、コンパイル結果の SQL を検査するテストを安全網に置いている。

import {
  AliasNode,
  type BinaryOperationNode,
  CastNode,
  type ColumnDataType,
  ColumnNode,
  type ColumnUpdateNode,
  DataTypeNode,
  type DeleteQueryNode,
  IdentifierNode,
  type InsertQueryNode,
  type JoinNode,
  type JoinType,
  type MergeQueryNode,
  type OperationNode,
  OperationNodeTransformer,
  OperatorNode,
  PrimitiveValueListNode,
  type QueryId,
  ReferenceNode,
  type SelectQueryNode,
  TableNode,
  type UpdateQueryNode,
  ValueListNode,
  ValueNode,
  ValuesNode,
  type WithNode,
} from "kysely";
import type { ColumnTypes } from "./column-types.js";
import { lookupColumn, Scope, type Source } from "./scope.js";

/**
 * 修飾されていない列名が、スコープにある 2 つ以上のテーブルにあり、キャスト先が割れているときに投げる。
 * PostgreSQL 自身も、この書き方は ambiguous として断る。
 */
export class AmbiguousColumnError extends Error {
  readonly column: string;
  readonly tables: string[];

  constructor(column: string, candidates: { table: string; alias: string | undefined }[]) {
    const tables = candidates.map((candidate) => candidate.table);
    const example = candidates[0]!.alias ?? candidates[0]!.table;
    super(
      `Column "${column}" is ambiguous between ${tables.join(", ")} and needs a cast for at least one of them; qualify it (e.g. "${example}.${column}").`,
    );
    this.name = "AmbiguousColumnError";
    this.column = column;
    this.tables = tables;
  }
}

/**
 * キャストを付ける比較の演算子。
 *
 * `?`（jsonb ? text）や `->>`、`like` などは右辺の型が列の型と違うので、包むと
 * 通っているクエリを壊す。左右が同じ型になる比較だけに絞る。
 */
const COMPARISON_OPERATORS = new Set([
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "in",
  "not in",
  "is distinct from",
  "is not distinct from",
]);

/** パラメータとして束縛される値か。immediate な値（`IS NULL` の null など）は SQL に直接書き出される。 */
function isParameter(node: OperationNode): node is ValueNode {
  return ValueNode.is(node) && !node.immediate;
}

/** パラメータだけを包む。関数呼び出し、既に包んだもの、immediate な値には触れない。 */
function wrap(node: OperationNode, cast: string): OperationNode {
  if (!isParameter(node)) return node;
  // DataTypeNode は文字列をそのまま SQL に書き出す。enum（`public.mood`）も同じように通る。
  return CastNode.create(node, DataTypeNode.create(cast as ColumnDataType));
}

/** 右辺に包めるパラメータがあるか。 */
function hasParameter(node: OperationNode): boolean {
  if (isParameter(node)) return true;
  if (PrimitiveValueListNode.is(node)) return node.values.length > 0;
  if (ValueListNode.is(node)) return node.values.some(isParameter);
  return false;
}

type Frame = {
  /** このクエリの FROM などが見えるスコープ。WHERE、SET、ON などはここで決める。 */
  scope: Scope;
  /**
   * このクエリの CTE の名前だけを持ち、FROM などは持たないスコープ（`scope` の親）。
   * LATERAL でない FROM の中のサブクエリ、UNION などの 2 つ目以降の枝、INSERT の
   * VALUES や SELECT は、同じクエリの FROM が見えないので、ここを親にする。
   */
  cteScope: Scope;
  /** UPDATE と INSERT の対象。SET と INSERT の列は、これで決まる。 */
  target?: Source;
};

/** 同じ FROM に並ぶ、左のものが見える JOIN。 */
const LATERAL_JOIN_TYPES: ReadonlySet<JoinType> = new Set<JoinType>([
  "LateralInnerJoin",
  "LateralLeftJoin",
  "LateralCrossJoin",
  "CrossApply",
  "OuterApply",
]);

/** 同じクエリの FROM が見えないところを変換する関数。 */
type Outside = <R>(transform: () => R) => R;

export class CastTransformer extends OperationNodeTransformer {
  readonly #types: ColumnTypes;
  readonly #schema: string;
  readonly #frames: Frame[] = [];

  /** @param schema 表を作ったスキーマ。これと違うスキーマで修飾したテーブルには触れない。 */
  constructor(types: ColumnTypes, schema: string) {
    super();
    this.#types = types;
    this.#schema = schema;
  }

  protected override transformSelectQuery(
    node: SelectQueryNode,
    queryId?: QueryId,
  ): SelectQueryNode {
    return this.#inScope(
      node,
      queryId,
      (scope) => {
        for (const from of node.from?.froms ?? []) this.#addSource(scope, from);
        for (const join of node.joins ?? []) this.#addSource(scope, join.table);
        return undefined;
      },
      (n, outside) => {
        const from = outside(() => this.transformNode(n.from, queryId));
        const joins = this.#transformJoins(n.joins, queryId, outside);
        const setOperations = outside(() => this.transformNodeList(n.setOperations, queryId));
        const rest = super.transformSelectQuery(
          { ...n, from: undefined, joins: undefined, setOperations: undefined },
          queryId,
        );
        return { ...rest, from, joins, setOperations };
      },
    );
  }

  protected override transformUpdateQuery(
    node: UpdateQueryNode,
    queryId?: QueryId,
  ): UpdateQueryNode {
    return this.#inScope(
      node,
      queryId,
      (scope) => {
        const target = node.table ? this.#addSource(scope, node.table) : undefined;
        for (const from of node.from?.froms ?? []) this.#addSource(scope, from);
        for (const join of node.joins ?? []) this.#addSource(scope, join.table);
        return target;
      },
      (n, outside) => {
        const from = outside(() => this.transformNode(n.from, queryId));
        const joins = this.#transformJoins(n.joins, queryId, outside);
        const rest = super.transformUpdateQuery(
          { ...n, from: undefined, joins: undefined },
          queryId,
        );
        return { ...rest, from, joins };
      },
    );
  }

  protected override transformDeleteQuery(
    node: DeleteQueryNode,
    queryId?: QueryId,
  ): DeleteQueryNode {
    return this.#inScope(
      node,
      queryId,
      (scope) => {
        for (const from of node.from.froms) this.#addSource(scope, from);
        for (const using of node.using?.tables ?? []) this.#addSource(scope, using);
        for (const join of node.joins ?? []) this.#addSource(scope, join.table);
        return undefined;
      },
      (n, outside) => {
        const using = outside(() => this.transformNode(n.using, queryId));
        const joins = this.#transformJoins(n.joins, queryId, outside);
        const rest = super.transformDeleteQuery(
          { ...n, using: undefined, joins: undefined },
          queryId,
        );
        return { ...rest, using, joins };
      },
    );
  }

  /** `INSERT INTO t (a, b) VALUES ($1, $2), ($3, $4)`。列と値を位置で突き合わせる。 */
  protected override transformInsertQuery(
    node: InsertQueryNode,
    queryId?: QueryId,
  ): InsertQueryNode {
    return this.#inScope(
      node,
      queryId,
      (scope) => (node.into ? this.#addSource(scope, node.into) : undefined),
      (n, outside) => {
        // VALUES や INSERT ... SELECT の中からは、挿入先のテーブルの列は見えない。
        const values = outside(() => this.transformNode(n.values, queryId));
        const rest = super.transformInsertQuery({ ...n, values: undefined }, queryId);
        return this.#castInsertValues({ ...rest, values });
      },
    );
  }

  /** MERGE は扱わない。中の列が外側のテーブルに決まらないよう、何も見えないスコープで囲む。 */
  protected override transformMergeQuery(node: MergeQueryNode, queryId?: QueryId): MergeQueryNode {
    const scope = new Scope();
    scope.add(undefined, { kind: "opaque" });
    this.#frames.push({ scope, cteScope: scope });
    try {
      return super.transformMergeQuery(node, queryId);
    } finally {
      this.#frames.pop();
    }
  }

  /**
   * CTE の名前を、いまのクエリのスコープに足しながら中身を変換する。
   * 再帰でない CTE の中からは、自分の名前は見えない（同じ名前のテーブルを指す）。
   */
  protected override transformWith(node: WithNode, queryId?: QueryId): WithNode {
    const scope = this.#frames.at(-1)?.cteScope;
    if (!scope) return super.transformWith(node, queryId);
    const expressions = node.expressions.map((expression) => {
      const name = expression.name.table.table.identifier.name;
      if (node.recursive) scope.addCte(name);
      const transformed = this.transformNode(expression, queryId);
      scope.addCte(name);
      return transformed;
    });
    return { kind: "WithNode", expressions, recursive: node.recursive };
  }

  /** `WHERE id = $1` と `WHERE id IN ($1, $2)`。 */
  protected override transformBinaryOperation(
    node: BinaryOperationNode,
    queryId?: QueryId,
  ): BinaryOperationNode {
    const transformed = super.transformBinaryOperation(node, queryId);

    const operator = transformed.operator;
    if (!OperatorNode.is(operator) || !COMPARISON_OPERATORS.has(operator.operator)) {
      return transformed;
    }
    const right = transformed.rightOperand;
    if (!hasParameter(right)) return transformed;

    const cast = this.#castForReference(transformed.leftOperand);
    if (!cast) return transformed;

    // IN のリストは PrimitiveValueListNode にまとまっている。1 つずつ包むため開く。
    if (PrimitiveValueListNode.is(right)) {
      return {
        ...transformed,
        rightOperand: ValueListNode.create(
          right.values.map((value) => wrap(ValueNode.create(value), cast)),
        ),
      };
    }
    if (ValueListNode.is(right)) {
      return {
        ...transformed,
        rightOperand: ValueListNode.create(right.values.map((value) => wrap(value, cast))),
      };
    }
    return { ...transformed, rightOperand: wrap(right, cast) };
  }

  /** `UPDATE ... SET col = $1` と `ON CONFLICT DO UPDATE SET col = $1`。 */
  protected override transformColumnUpdate(
    node: ColumnUpdateNode,
    queryId?: QueryId,
  ): ColumnUpdateNode {
    const transformed = super.transformColumnUpdate(node, queryId);
    if (!isParameter(transformed.value)) return transformed;

    const cast = this.#castForTargetColumn(transformed.column);
    if (!cast) return transformed;

    return { ...transformed, value: wrap(transformed.value, cast) };
  }

  #castInsertValues(node: InsertQueryNode): InsertQueryNode {
    const columns = node.columns;
    const values = node.values;
    if (!columns || !values || !ValuesNode.is(values)) return node;

    const casts = columns.map((column) => this.#castForTargetColumn(column));
    if (casts.every((cast) => !cast)) return node;

    const rows = values.values.map((row) => {
      if (PrimitiveValueListNode.is(row)) {
        return ValueListNode.create(
          row.values.map((value, index) => {
            const cast = casts[index];
            const valueNode = ValueNode.create(value);
            return cast ? wrap(valueNode, cast) : valueNode;
          }),
        );
      }
      if (ValueListNode.is(row)) {
        return ValueListNode.create(
          row.values.map((value, index) => {
            const cast = casts[index];
            return cast ? wrap(value, cast) : value;
          }),
        );
      }
      return row;
    });

    return { ...node, values: ValuesNode.create(rows) };
  }

  /**
   * スコープを積んで、クエリを変換する。
   *
   * WITH を先に変換して CTE の名前を登録し、それから FROM などを足す。こうすると、
   * FROM に並ぶ名前が CTE を指すのかテーブルを指すのかが分かり、CTE の中からは
   * まだ FROM が見えない。
   */
  #inScope<T extends { readonly with?: WithNode }>(
    node: T,
    queryId: QueryId | undefined,
    collect: (scope: Scope) => Source | undefined,
    transform: (node: T, outside: Outside) => T,
  ): T {
    const cteScope = new Scope(this.#frames.at(-1)?.scope);
    const frame: Frame = { scope: new Scope(cteScope), cteScope };
    const outside: Outside = (run) => {
      this.#frames.push({ scope: cteScope, cteScope });
      try {
        return run();
      } finally {
        this.#frames.pop();
      }
    };
    this.#frames.push(frame);
    try {
      const withNode = node.with
        ? outside(() => this.transformNode(node.with, queryId))
        : undefined;
      frame.target = collect(frame.scope);
      const transformed = transform({ ...node, with: undefined }, outside);
      return withNode ? { ...transformed, with: withNode } : transformed;
    } finally {
      this.#frames.pop();
    }
  }

  /**
   * JOIN を変換する。LATERAL でない JOIN の表（派生テーブルなど）からは同じクエリの FROM が
   * 見えないので外で変換し、ON はこのクエリのスコープで変換する。
   */
  #transformJoins(
    joins: ReadonlyArray<JoinNode> | undefined,
    queryId: QueryId | undefined,
    outside: Outside,
  ): ReadonlyArray<JoinNode> | undefined {
    return joins?.map((join) => {
      if (LATERAL_JOIN_TYPES.has(join.joinType)) return this.transformNode(join, queryId);
      return {
        kind: "JoinNode",
        joinType: join.joinType,
        table: outside(() => this.transformNode(join.table, queryId)),
        on: this.transformNode(join.on, queryId),
      };
    });
  }

  /** FROM などに並ぶものをスコープに足し、その正体を返す。 */
  #addSource(scope: Scope, node: OperationNode): Source {
    if (TableNode.is(node)) {
      const source = this.#tableSource(scope, node);
      scope.add(node.table.identifier.name, source);
      return source;
    }
    if (AliasNode.is(node)) {
      const alias = IdentifierNode.is(node.alias) ? node.alias.name : undefined;
      const source: Source = TableNode.is(node.node)
        ? this.#tableSource(scope, node.node)
        : { kind: "opaque" };
      scope.add(alias, source);
      return source;
    }
    const source: Source = { kind: "opaque" };
    scope.add(undefined, source);
    return source;
  }

  /**
   * スキーマで修飾していない名前が CTE を指していれば opaque。表のスキーマと違うスキーマで
   * 修飾していても、表の同じ名前のテーブルとは別物なので opaque。同じスキーマなら外して表を引く。
   */
  #tableSource(scope: Scope, node: TableNode): Source {
    const name = node.table.identifier.name;
    if (!this.#isOwnSchema(node)) return { kind: "opaque" };
    if (!node.table.schema && scope.isCte(name)) return { kind: "opaque" };
    return { kind: "table", name };
  }

  /** スキーマで修飾していないか、表のスキーマで修飾しているか。 */
  #isOwnSchema(node: TableNode): boolean {
    const schema = node.table.schema;
    return !schema || schema.name === this.#schema;
  }

  /** 比較の左辺の列のキャスト先。列でないもの、決まらないものは undefined。 */
  #castForReference(node: OperationNode): string | null | undefined {
    if (ColumnNode.is(node)) return this.#castForUnqualified(node.column.name);
    if (ReferenceNode.is(node) && ColumnNode.is(node.column)) {
      const column = node.column.column.name;
      return node.table
        ? this.#castForQualified(node.table, column)
        : this.#castForUnqualified(column);
    }
    return undefined;
  }

  /** SET と INSERT の列のキャスト先。修飾されていなければ、対象のテーブルの列。 */
  #castForTargetColumn(node: OperationNode): string | null | undefined {
    if (ReferenceNode.is(node) && node.table) return this.#castForReference(node);
    const column = ColumnNode.is(node)
      ? node.column.name
      : ReferenceNode.is(node) && ColumnNode.is(node.column)
        ? node.column.column.name
        : undefined;
    const target = this.#frames.at(-1)?.target;
    if (column === undefined || target?.kind !== "table") return undefined;
    return lookupColumn(this.#types, target.name, column);
  }

  #castForQualified(table: TableNode, column: string): string | null | undefined {
    if (!this.#isOwnSchema(table)) return undefined;
    const source = this.#frames.at(-1)?.scope.resolveQualified(table.table.identifier.name);
    if (source?.kind !== "table") return undefined;
    return lookupColumn(this.#types, source.name, column);
  }

  #castForUnqualified(column: string): string | null | undefined {
    const resolved = this.#frames.at(-1)?.scope.resolveUnqualified(column, this.#types);
    if (!resolved) return undefined;
    if ("ambiguous" in resolved) throw new AmbiguousColumnError(column, resolved.ambiguous);
    return lookupColumn(this.#types, resolved.table, column);
  }
}
