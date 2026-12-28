export type { ColumnTypes } from "./column-types.js";
export { CAST_UDT, castTargetFor } from "./column-types.js";

export function createCastPlugin(): never {
  throw new Error("not implemented");
}
