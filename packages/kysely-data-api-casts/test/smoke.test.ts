import { expect, it } from "vite-plus/test";
import * as lib from "../src/index.js";

it("exports createCastPlugin", () => {
  expect(typeof lib.createCastPlugin).toBe("function");
});
