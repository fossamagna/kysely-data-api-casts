import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/cli.ts"],
    format: ["esm"],
    dts: true,
    fixedExtension: false,
    sourcemap: true,
    deps: { neverBundle: true },
    banner: (chunk) => (chunk.fileName === "cli.js" ? "#!/usr/bin/env node" : ""),
  },
});
