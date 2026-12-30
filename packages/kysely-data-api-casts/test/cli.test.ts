import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RDSDataClient } from "@aws-sdk/client-rds-data";
import { describe, expect, it, vi } from "vite-plus/test";
import { main } from "../src/cli-main.js";
import { renderColumnTypes } from "../src/generate.js";

const types = { orders: { id: "uuid" } } as never;
const base = ["generate", "--cluster-arn", "A", "--secret-arn", "S", "--database", "D"];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const out = join(dir, "c.ts");
  const readColumnTypes = vi.fn(async () => types);
  const o: string[] = [];
  const e: string[] = [];
  const deps = {
    client: {} as never,
    readColumnTypes,
    stdout: (s: string) => void o.push(s),
    stderr: (s: string) => void e.push(s),
  };
  return { dir, out, readColumnTypes, o, e, deps };
}

describe("cli main", () => {
  it("writes the file", async () => {
    const t = setup();
    expect(await main([...base, "--out", t.out], t.deps)).toBe(0);
    expect(readFileSync(t.out, "utf8")).toBe(renderColumnTypes(types));
  });

  it("--check passes when up to date and does not rewrite", async () => {
    const t = setup();
    writeFileSync(t.out, renderColumnTypes(types));
    expect(await main([...base, "--out", t.out, "--check"], t.deps)).toBe(0);
    expect(readFileSync(t.out, "utf8")).toBe(renderColumnTypes(types));
  });

  it("--check fails when out of date", async () => {
    const t = setup();
    writeFileSync(t.out, "old");
    expect(await main([...base, "--out", t.out, "--check"], t.deps)).toBe(1);
    expect(t.e.join("")).toContain("is out of date");
    expect(readFileSync(t.out, "utf8")).toBe("old");
  });

  it("--check fails when the file is missing", async () => {
    const t = setup();
    expect(await main([...base, "--out", t.out, "--check"], t.deps)).toBe(1);
    expect(t.e.join("")).toContain("does not exist");
    expect(existsSync(t.out)).toBe(false);
  });

  it("--check reports other read errors instead of calling the file out of date", async () => {
    const t = setup();
    // If the output path is a directory, reading it fails with EISDIR.
    expect(await main([...base, "--out", t.dir, "--check"], t.deps)).toBe(1);
    expect(t.e.join("")).toContain("EISDIR");
    expect(t.e.join("")).not.toContain("out of date");
  });

  it("returns 2 with usage when --cluster-arn is missing", async () => {
    const t = setup();
    expect(await main(["generate", "--secret-arn", "S", "--database", "D"], t.deps)).toBe(2);
    expect(t.e.join("")).toContain("Usage");
  });

  it("returns 2 for unknown flags", async () => {
    const t = setup();
    expect(await main([...base, "--nope"], t.deps)).toBe(2);
    expect(t.e.join("")).toContain("Usage");
  });

  it("--help prints usage to stdout", async () => {
    const t = setup();
    expect(await main(["--help"], t.deps)).toBe(0);
    expect(t.o.join("")).toContain("Usage");
  });

  it("passes schema and exclude to readColumnTypes", async () => {
    const t = setup();
    await main(
      [
        ...base,
        "--out",
        t.out,
        "--schema",
        "app",
        "--exclude",
        "_migrations, _migration_progress,",
      ],
      t.deps,
    );
    expect(t.readColumnTypes).toHaveBeenCalledWith(
      expect.anything(),
      { resourceArn: "A", secretArn: "S", database: "D" },
      { schema: "app", exclude: ["_migrations", "_migration_progress"] },
    );
  });

  it("defaults schema to public and out to ./column-types.ts", async () => {
    const t = setup();
    const cwd = process.cwd();
    process.chdir(t.dir);
    try {
      expect(await main(base, t.deps)).toBe(0);
    } finally {
      process.chdir(cwd);
    }
    expect(existsSync(join(t.dir, "column-types.ts"))).toBe(true);
    expect(t.readColumnTypes).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      schema: "public",
      exclude: [],
    });
  });

  it("--profile also takes the region from that profile", async () => {
    const t = setup();
    const config = join(t.dir, "config");
    writeFileSync(config, "[profile dev]\nregion = eu-west-3\n");
    const credentials = join(t.dir, "credentials");
    writeFileSync(credentials, "[dev]\naws_access_key_id = AKID\naws_secret_access_key = SECRET\n");
    vi.stubEnv("AWS_CONFIG_FILE", config);
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentials);
    vi.stubEnv("AWS_REGION", undefined);
    vi.stubEnv("AWS_DEFAULT_REGION", undefined);
    vi.stubEnv("AWS_PROFILE", undefined);
    try {
      const { client: _client, ...deps } = t.deps;
      expect(await main([...base, "--out", t.out, "--profile", "dev"], deps)).toBe(0);
      const [client] = t.readColumnTypes.mock.calls[0] as unknown as [RDSDataClient];
      expect(await client.config.region()).toBe("eu-west-3");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("prints AWS errors and returns 1", async () => {
    const t = setup();
    t.deps.readColumnTypes.mockRejectedValue(new Error("boom"));
    expect(await main([...base, "--out", t.out], t.deps)).toBe(1);
    expect(t.e.join("")).toContain("boom");
  });
});
