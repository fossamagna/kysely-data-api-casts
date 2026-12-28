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
 */
export function createCastPlugin(columnTypes: ColumnTypes): KyselyPlugin {
  return {
    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
      // スコープの状態を持つので、クエリごとに作る。
      return new CastTransformer(columnTypes).transformNode(args.node, args.queryId);
    },
    async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
      return args.result;
    },
  };
}
