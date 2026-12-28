import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["*.e2e.test.ts"],
    testTimeout: 120000,
    hookTimeout: 300000,
  },
  run: {
    tasks: {
      // 実際の Aurora に流すので、結果をキャッシュしない。E2E_* と AWS_* をそのまま渡す。
      e2e: {
        command: "vp test",
        cache: false,
        dependsOn: ["kysely-data-api-casts#build"],
      },
    },
  },
});
