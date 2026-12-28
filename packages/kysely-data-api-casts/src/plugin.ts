import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from "kysely";
import type { ColumnTypes } from "./column-types.js";
import { CastTransformer } from "./transformer.js";

export { AmbiguousColumnError } from "./transformer.js";

/**
 * 型のある列へのパラメータに、キャストを自動で付ける Plugin を作る。
 *
 * @param columnTypes テーブル名 → 列名 → キャスト先。CLI が生成する `COLUMN_TYPES` を渡す。
 * @param options.schema 表を作ったスキーマ（CLI の `--schema`）。既定は `public`。これと違う
 *   スキーマで修飾したテーブルの列には触れない。
 */
export function createCastPlugin(
  columnTypes: ColumnTypes,
  options: { schema?: string } = {},
): KyselyPlugin {
  const schema = options.schema ?? "public";
  return {
    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
      // スコープの状態を持つので、クエリごとに作る。
      return new CastTransformer(columnTypes, schema).transformNode(args.node, args.queryId);
    },
    async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
      return args.result;
    },
  };
}
