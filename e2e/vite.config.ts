import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["*.e2e.test.ts"],
    testTimeout: 120000,
    hookTimeout: 300000,
  },
  run: {
    tasks: {
      // Runs against a real Aurora, so results are not cached. E2E_* and AWS_* are passed through as is.
      e2e: {
        command: "vp test",
        cache: false,
        dependsOn: ["kysely-data-api-casts#build"],
      },
    },
  },
});
