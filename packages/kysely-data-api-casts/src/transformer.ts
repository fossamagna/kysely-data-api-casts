// Wrap parameters passed to typed columns in a CastNode.
//
// CastNode / DataTypeNode / OperationNodeTransformer are exported from the kysely root,
// but are marked @internal in the type definitions. kysely is pinned to 0.29.x as a peer,
// and tests that inspect the compiled SQL serve as a safety net.

import {
  AliasNode,
  type BinaryOperationNode,
  CastNode,
  type ColumnDataType,
  ColumnNode,
  type ColumnUpdateNode,
  DataTypeNode,
  type DeleteQueryNode,
  type FromNode,
  IdentifierNode,
  type InsertQueryNode,
  type JoinNode,
  type JoinType,
  type MergeQueryNode,
  type OperationNode,
  OperationNodeTransformer,
  OperatorNode,
  PrimitiveValueListNode,
  RawNode,
  type QueryId,
  ReferenceNode,
  SelectQueryNode,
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
 * Thrown when an unqualified column name exists in two or more tables in scope with differing cast
 * targets. PostgreSQL itself also rejects this as ambiguous.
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
 * Comparison operators that get casts.
 *
 * For `?` (jsonb ? text), `->>`, `like`, etc. the right-hand type differs from the column type, so
 * wrapping would break working queries. Limit to comparisons where both sides have the same type.
 */
const COMPARISON_OPERATORS = new Set([
  "=",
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

/** Whether the value is bound as a parameter. Immediate values (such as the null in `IS NULL`) are written directly into the SQL. */
function isParameter(node: OperationNode): node is ValueNode {
  return ValueNode.is(node) && !node.immediate;
}

/** Wrap parameters only. Function calls, already wrapped nodes, and immediate values are left untouched. */
function wrap(node: OperationNode, cast: string): OperationNode {
  if (!isParameter(node)) return node;
  // DataTypeNode writes the string into the SQL as is. Enums (`public.mood`) pass through the same way.
  return CastNode.create(node, DataTypeNode.create(cast as ColumnDataType));
}

/** Whether the right-hand side has a parameter that can be wrapped. */
function hasParameter(node: OperationNode): boolean {
  if (isParameter(node)) return true;
  if (PrimitiveValueListNode.is(node)) return node.values.length > 0;
  if (ValueListNode.is(node)) return node.values.some(isParameter);
  return false;
}

type Frame = {
  /** Scope that sees this query's FROM items. WHERE, SET, etc. are resolved here (ON is resolved within the JOIN). */
  scope: Scope;
  /**
   * Scope holding only this query's CTE names, without FROM items (the parent of `scope`).
   * Non-LATERAL subqueries in FROM, the second and later branches of UNION etc., and INSERT's
   * VALUES or SELECT cannot see the same query's FROM, so they use this as their parent.
   */
  cteScope: Scope;
  /** The UPDATE or INSERT target. SET and INSERT columns are resolved against it. */
  target?: Source;
};

/** A JOIN in the same FROM that can see the items to its left. */
const LATERAL_JOIN_TYPES: ReadonlySet<JoinType> = new Set<JoinType>([
  "LateralInnerJoin",
  "LateralLeftJoin",
  "LateralCrossJoin",
  "CrossApply",
  "OuterApply",
]);

/** Function that transforms a part that cannot see the same query's FROM. */
type Outside = <R>(transform: () => R) => R;

/** One FROM item. */
type Entry = { alias: string | undefined; source: Source };

/** State while transforming one query. */
type Query = {
  frame: Frame;
  outside: Outside;
  /**
   * Items listed so far in FROM (UPDATE's FROM, DELETE's USING) and JOIN. Implicitly LATERAL
   * function calls and LATERAL derived tables see only these. UPDATE and DELETE targets are not
   * included (PostgreSQL rejects references to them from inside FROM or USING).
   */
  listed: Scope;
  /** The last FROM item. It becomes the leftmost item of the JOINs that follow. */
  last?: Entry;
};

/** Whether it is a derived table (subquery). Unless LATERAL, it cannot see the same query's FROM. */
function isDerivedTable(node: OperationNode): boolean {
  return SelectQueryNode.is(node) || (AliasNode.is(node) && SelectQueryNode.is(node.node));
}

/** Whether it is raw SQL. What it sees cannot be known, so raw SQL in FROM or JOIN is transformed in an empty scope. */
function isRawSql(node: OperationNode): boolean {
  return RawNode.is(node) || (AliasNode.is(node) && RawNode.is(node.node));
}

export class CastTransformer extends OperationNodeTransformer {
  readonly #types: ColumnTypes;
  readonly #schema: string;
  readonly #frames: Frame[] = [];

  /** @param schema The schema the map was generated from. Tables qualified with a different schema are left untouched. */
  constructor(types: ColumnTypes, schema: string) {
    super();
    this.#types = types;
    this.#schema = schema;
  }

  protected override transformSelectQuery(
    node: SelectQueryNode,
    queryId?: QueryId,
  ): SelectQueryNode {
    return this.#inScope(node, queryId, (n, query) => {
      const from = this.#transformFrom(n.from, queryId, query);
      const joins = this.#transformJoins(n.joins, queryId, query, query.last);
      const setOperations = query.outside(() => this.transformNodeList(n.setOperations, queryId));
      const rest = super.transformSelectQuery(
        { ...n, from: undefined, joins: undefined, setOperations: undefined },
        queryId,
      );
      return { ...rest, from, joins, setOperations };
    });
  }

  protected override transformUpdateQuery(
    node: UpdateQueryNode,
    queryId?: QueryId,
  ): UpdateQueryNode {
    return this.#inScope(node, queryId, (n, query) => {
      const target = n.table ? this.#addTarget(query, n.table) : undefined;
      const from = this.#transformFrom(n.from, queryId, query);
      const joins = this.#transformJoins(n.joins, queryId, query, query.last ?? target);
      const rest = super.transformUpdateQuery({ ...n, from: undefined, joins: undefined }, queryId);
      return { ...rest, from, joins };
    });
  }

  protected override transformDeleteQuery(
    node: DeleteQueryNode,
    queryId?: QueryId,
  ): DeleteQueryNode {
    return this.#inScope(node, queryId, (n, query) => {
      const targets = n.from.froms.map((from) => this.#addTarget(query, from));
      const using = n.using && {
        ...n.using,
        tables: this.#transformListed(n.using.tables, queryId, query),
      };
      const joins = this.#transformJoins(n.joins, queryId, query, query.last ?? targets.at(-1));
      const rest = super.transformDeleteQuery(
        { ...n, using: undefined, joins: undefined },
        queryId,
      );
      return { ...rest, using, joins };
    });
  }

  /** `INSERT INTO t (a, b) VALUES ($1, $2), ($3, $4)`. Columns and values are matched by position. */
  protected override transformInsertQuery(
    node: InsertQueryNode,
    queryId?: QueryId,
  ): InsertQueryNode {
    return this.#inScope(node, queryId, (n, query) => {
      if (n.into) this.#addTarget(query, n.into);
      // The target table's columns are not visible from inside VALUES or INSERT ... SELECT.
      const values = query.outside(() => this.transformNode(n.values, queryId));
      const rest = super.transformInsertQuery({ ...n, values: undefined }, queryId);
      return this.#castInsertValues({ ...rest, values });
    });
  }

  /** MERGE is not handled. Wrap it in an empty scope so its columns do not resolve to outer tables. */
  protected override transformMergeQuery(node: MergeQueryNode, queryId?: QueryId): MergeQueryNode {
    return this.#opaque(() => super.transformMergeQuery(node, queryId));
  }

  /**
   * Transform CTE bodies while adding their names to the current query's scope.
   * Inside a non-recursive CTE, its own name and later CTEs are not visible (a name refers to the
   * table of that name). With RECURSIVE, every CTE in the list is visible from every other one.
   */
  protected override transformWith(node: WithNode, queryId?: QueryId): WithNode {
    const scope = this.#frames.at(-1)?.cteScope;
    if (!scope) return super.transformWith(node, queryId);
    const nameOf = (expression: WithNode["expressions"][number]) =>
      expression.name.table.table.identifier.name;
    if (node.recursive) {
      for (const expression of node.expressions) scope.addCte(nameOf(expression));
    }
    const expressions = node.expressions.map((expression) => {
      const transformed = this.transformNode(expression, queryId);
      scope.addCte(nameOf(expression));
      return transformed;
    });
    return { kind: "WithNode", expressions, recursive: node.recursive };
  }

  /** `WHERE id = $1` and `WHERE id IN ($1, $2)`. */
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

    // An IN list is grouped in a PrimitiveValueListNode. Unpack it to wrap each value.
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

  /** `UPDATE ... SET col = $1` and `ON CONFLICT DO UPDATE SET col = $1`. */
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
   * Push a scope and transform the query.
   *
   * Transform WITH first to register CTE names, then transform FROM items from left to right,
   * adding each to the scope. This way, names in FROM resolve to either a CTE or a table, FROM is
   * not yet visible inside CTEs, and items to the right are not visible inside FROM or JOIN.
   */
  #inScope<T extends { readonly with?: WithNode }>(
    node: T,
    queryId: QueryId | undefined,
    transform: (node: T, query: Query) => T,
  ): T {
    const cteScope = new Scope(this.#frames.at(-1)?.scope);
    const frame: Frame = { scope: new Scope(cteScope), cteScope };
    const outside: Outside = (run) => this.#within(cteScope, cteScope, undefined, run);
    this.#frames.push(frame);
    try {
      const withNode = node.with
        ? outside(() => this.transformNode(node.with, queryId))
        : undefined;
      const query: Query = { frame, outside, listed: new Scope(cteScope) };
      const transformed = transform({ ...node, with: undefined }, query);
      return withNode ? { ...transformed, with: withNode } : transformed;
    } finally {
      this.#frames.pop();
    }
  }

  /** Transform in an empty scope. Columns inside resolve to no table and get no cast. */
  #opaque<R>(run: () => R): R {
    const scope = new Scope();
    scope.add(undefined, { kind: "opaque" });
    return this.#within(scope, scope, undefined, run);
  }

  /** Transform with the scope replaced by `scope`. */
  #within<R>(scope: Scope, cteScope: Scope, target: Source | undefined, run: () => R): R {
    this.#frames.push({ scope, cteScope, target });
    try {
      return run();
    } finally {
      this.#frames.pop();
    }
  }

  /** Add the UPDATE, INSERT, or DELETE target. SET and INSERT columns are resolved against it. */
  #addTarget(query: Query, node: OperationNode): Entry {
    const entry = this.#entryOf(query.frame.scope, node, true);
    query.frame.scope.add(entry.alias, entry.source);
    query.frame.target = entry.source;
    return entry;
  }

  #transformFrom(
    from: FromNode | undefined,
    queryId: QueryId | undefined,
    query: Query,
  ): FromNode | undefined {
    return from && { ...from, froms: this.#transformListed(from.froms, queryId, query) };
  }

  /**
   * Transform FROM items from left to right, adding each to the scope. Derived tables cannot see
   * the same query's FROM, so they are transformed outside it. Raw SQL cannot be read, so it is
   * transformed in an empty scope. Function calls etc. are implicitly LATERAL and see items to the left.
   */
  #transformListed(
    items: ReadonlyArray<OperationNode>,
    queryId: QueryId | undefined,
    query: Query,
  ): ReadonlyArray<OperationNode> {
    return items.map((item) => {
      const transformed = isDerivedTable(item)
        ? query.outside(() => this.transformNode(item, queryId))
        : isRawSql(item)
          ? this.#opaque(() => this.transformNode(item, queryId))
          : this.#within(query.listed, query.frame.cteScope, undefined, () =>
              this.transformNode(item, queryId),
            );
      const entry = this.#entryOf(query.frame.scope, item, false);
      query.frame.scope.add(entry.alias, entry.source);
      query.listed.add(entry.alias, entry.source);
      query.last = entry;
      return transformed;
    });
  }

  /**
   * Transform JOINs from left to right. `FROM a, b JOIN c ON ...` parses as `a, (b JOIN c)`, and ON
   * sees only the leftmost `b` and what has been joined so far (neither later joins nor `a`).
   * Non-LATERAL derived tables are transformed outside, raw SQL in an empty scope, and LATERAL
   * items and function calls where the items to the left are visible.
   */
  #transformJoins(
    joins: ReadonlyArray<JoinNode> | undefined,
    queryId: QueryId | undefined,
    query: Query,
    left: Entry | undefined,
  ): ReadonlyArray<JoinNode> | undefined {
    if (!joins) return undefined;
    const cteScope = query.frame.cteScope;
    const tree = new Scope(cteScope);
    if (left) tree.add(left.alias, left.source);
    return joins.map((join) => {
      const table =
        isDerivedTable(join.table) && !LATERAL_JOIN_TYPES.has(join.joinType)
          ? query.outside(() => this.transformNode(join.table, queryId))
          : isRawSql(join.table)
            ? this.#opaque(() => this.transformNode(join.table, queryId))
            : this.#within(query.listed, cteScope, undefined, () =>
                this.transformNode(join.table, queryId),
              );
      const entry = this.#entryOf(query.frame.scope, join.table, false);
      for (const scope of [query.frame.scope, query.listed, tree]) {
        scope.add(entry.alias, entry.source);
      }
      const on = this.#within(tree, cteScope, undefined, () =>
        this.transformNode(join.on, queryId),
      );
      return { ...join, table, on };
    });
  }

  /**
   * Name and kind of a FROM item. `target` is the UPDATE, INSERT, or DELETE target, which
   * PostgreSQL treats as a table even if a CTE of the same name exists.
   */
  #entryOf(scope: Scope, node: OperationNode, target: boolean): Entry {
    if (TableNode.is(node)) {
      return { alias: node.table.identifier.name, source: this.#tableSource(scope, node, target) };
    }
    if (AliasNode.is(node)) {
      const alias = IdentifierNode.is(node.alias) ? node.alias.name : undefined;
      const source: Source = TableNode.is(node.node)
        ? this.#tableSource(scope, node.node, target)
        : { kind: "opaque" };
      return { alias, source };
    }
    return { alias: undefined, source: { kind: "opaque" } };
  }

  /**
   * An unqualified name that refers to a CTE is opaque (except for UPDATE etc. targets).
   * A name qualified with a schema other than the map's is a different table from the one in the
   * map, so it is opaque too. If the schema matches, strip it and look up the map.
   */
  #tableSource(scope: Scope, node: TableNode, target: boolean): Source {
    const name = node.table.identifier.name;
    if (!this.#isOwnSchema(node)) return { kind: "opaque" };
    if (!target && !node.table.schema && scope.isCte(name)) return { kind: "opaque" };
    return { kind: "table", name };
  }

  /** Whether the name is unqualified or qualified with the map's schema. */
  #isOwnSchema(node: TableNode): boolean {
    const schema = node.table.schema;
    return !schema || schema.name === this.#schema;
  }

  /** Cast target of the column on the left of a comparison. undefined if it is not a column or cannot be resolved. */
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

  /** Cast target of a SET or INSERT column. If unqualified, it is a column of the target table. */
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
