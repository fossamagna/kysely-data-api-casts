// 実際の Aurora PostgreSQL（Data API）に、2 つの Dialect で、Plugin あり・なしのクエリを流す。
// 前もって `bash e2e/cluster.sh up` と `eval "$(bash e2e/cluster.sh env)"` が要る。
//   Plugin あり：すべて成功すること（expect する）。
//   Plugin なし：成功・失敗を記録するだけ。結果の表を最後に出力し、e2e/.generated/results.md に書く。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { DatabaseDialect } from "@aws-cdk-blocks/bb-database/kysely";
import { ExecuteStatementCommand, RDSData, RDSDataClient } from "@aws-sdk/client-rds-data";
import { Database, DatabaseCluster, Scope } from "aws-cdk-blocks";
import { type Dialect, Kysely } from "kysely";
import { DataApiDialect } from "kysely-data-api";
import { type ColumnTypes, createCastPlugin } from "kysely-data-api-casts";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { main } from "../packages/kysely-data-api-casts/src/cli-main.ts";

const clusterArn = process.env.E2E_CLUSTER_ARN ?? "";
const secretArn = process.env.E2E_SECRET_ARN ?? "";
const database = process.env.E2E_DATABASE ?? "";
const region = process.env.AWS_REGION ?? "ap-northeast-1";
if (!clusterArn || !secretArn || !database) {
  throw new Error('Run `eval "$(bash e2e/cluster.sh env)"` first: E2E_* is not set.');
}

const GENERATED_DIR = new URL("./.generated/", import.meta.url);
const COLUMN_TYPES_FILE = new URL("column-types.ts", GENERATED_DIR);
const RESULTS_FILE = new URL("results.md", GENERATED_DIR);

// 列名や表名は実行時に選ぶので、表の型はゆるく持つ
type Tables = Record<string, Record<string, unknown>>;

type Case = {
  /** 結果の表の行の名前 */
  name: string;
  column: string;
  value: unknown;
  /** json には = の演算子がないので、where と in は流さない */
  comparable: boolean;
};

const UUID = "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const INSTANT = "2026-01-02T03:04:05.000Z";

const CASES: Case[] = [
  { name: "uuid", column: "c_uuid", value: UUID, comparable: true },
  { name: "timestamptz", column: "c_timestamptz", value: INSTANT, comparable: true },
  {
    name: "timestamptz (Date)",
    column: "c_timestamptz",
    value: new Date(INSTANT),
    comparable: true,
  },
  { name: "timestamp", column: "c_timestamp", value: "2026-01-02 03:04:05", comparable: true },
  { name: "timestamp (Date)", column: "c_timestamp", value: new Date(INSTANT), comparable: true },
  { name: "date", column: "c_date", value: "2026-01-02", comparable: true },
  {
    name: "date (Date)",
    column: "c_date",
    value: new Date("2026-01-02T00:00:00.000Z"),
    comparable: true,
  },
  { name: "time", column: "c_time", value: "03:04:05", comparable: true },
  { name: "json", column: "c_json", value: '{"a":1}', comparable: false },
  { name: "jsonb", column: "c_jsonb", value: '{"a":1}', comparable: true },
  { name: "enum", column: "c_enum", value: "happy", comparable: true },
  { name: "text", column: "c_text", value: "hello", comparable: true },
  { name: "int4", column: "c_int4", value: 42, comparable: true },
  { name: "numeric", column: "c_numeric", value: 12.5, comparable: true },
  { name: "numeric (string)", column: "c_numeric", value: "12.5", comparable: true },
  { name: "bool", column: "c_bool", value: true, comparable: true },
];

const OPERATIONS = ["where =", "in", "insert", "update", "on conflict do update"] as const;
type Operation = (typeof OPERATIONS)[number] | "join" | "correlated subquery";

type DialectName = "cdk-blocks" | "kysely-data-api";
const DIALECTS: DialectName[] = ["cdk-blocks", "kysely-data-api"];

type Result = {
  dialect: DialectName;
  plugin: boolean;
  caseName: string;
  op: Operation;
  error?: string;
};
const results: Result[] = [];

async function executeWithResume(client: RDSDataClient, sql: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.send(
        new ExecuteStatementCommand({ resourceArn: clusterArn, secretArn, database, sql }),
      );
    } catch (error) {
      if ((error as Error).name !== "DatabaseResumingException" || attempt >= 12) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

// cdk-blocks は Database の id をアプリで 1 つに限るので、Plugin あり・なしの Dialect で 1 つを共有する
let blocksDatabase: Database | undefined;

function createDialect(name: DialectName): Dialect {
  if (name === "cdk-blocks") {
    // ローカルモード（aws-runtime の条件なし）では、手元の認証情報でこのクラスタの Data API を呼ぶ
    blocksDatabase ??= new Database(new Scope("e2e"), "db", {
      cluster: DatabaseCluster.fromExisting({ dataApi: { clusterArn, secretArn, database } }),
    });
    return new DatabaseDialect(blocksDatabase);
  }
  return new DataApiDialect({
    mode: "postgres",
    driver: { client: new RDSData({ region }), secretArn, resourceArn: clusterArn, database },
  });
}

/** Dialect ごと、Plugin あり・なしごとに、ぶつからない id の範囲を割り当てる。 */
function idBase(dialect: DialectName, plugin: boolean, caseIndex: number): number {
  return DIALECTS.indexOf(dialect) * 10000 + (plugin ? 5000 : 0) + caseIndex * 10 + 10;
}

let columnTypes: ColumnTypes;

beforeAll(async () => {
  const admin = new RDSDataClient({ region });
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  const statements = schema
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  for (const statement of statements) {
    await executeWithResume(admin, statement);
  }

  await mkdir(GENERATED_DIR, { recursive: true });
  const errors: string[] = [];
  const code = await main(
    [
      "generate",
      "--cluster-arn",
      clusterArn,
      "--secret-arn",
      secretArn,
      "--database",
      database,
      "--region",
      region,
      "--out",
      COLUMN_TYPES_FILE.pathname,
    ],
    { stderr: (s) => void errors.push(s) },
  );
  expect(errors.join(""), "generate").toBe("");
  expect(code).toBe(0);
  ({ COLUMN_TYPES: columnTypes } = (await import(COLUMN_TYPES_FILE.pathname)) as {
    COLUMN_TYPES: ColumnTypes;
  });
});

afterAll(async () => {
  const report = renderResults();
  await mkdir(GENERATED_DIR, { recursive: true });
  await writeFile(RESULTS_FILE, report);
  process.stdout.write(`\n${report}\n`);
});

describe.each(DIALECTS)("%s", (dialectName) => {
  let withPlugin: Kysely<Tables>;
  let withoutPlugin: Kysely<Tables>;

  beforeAll(() => {
    withPlugin = new Kysely<Tables>({
      dialect: createDialect(dialectName),
      plugins: [createCastPlugin(columnTypes)],
    });
    withoutPlugin = new Kysely<Tables>({ dialect: createDialect(dialectName) });
  });

  it("generated column types for the e2e schema", () => {
    expect(columnTypes.items).toMatchObject({ c_enum: "public.mood", c_text: null, c_int4: null });
  });

  describe.each([true, false])("plugin: %s", (plugin) => {
    const db = () => (plugin ? withPlugin : withoutPlugin);

    /** Plugin ありなら成功を expect する。なしなら結果を記録するだけ。 */
    async function attempt(caseName: string, op: Operation, run: () => Promise<unknown>) {
      try {
        await run();
        results.push({ dialect: dialectName, plugin, caseName, op });
      } catch (error) {
        // cdk-blocks は PostgreSQL のエラーを cause に入れる
        const cause = (error as Error).cause;
        const message = (cause instanceof Error ? cause : (error as Error)).message.split("\n")[0]!;
        results.push({ dialect: dialectName, plugin, caseName, op, error: message });
        if (plugin) {
          throw error;
        }
      }
    }

    describe.each(CASES.map((c, i) => [c.name, c, i] as const))("%s", (_name, c, caseIndex) => {
      const seedId = idBase(dialectName, plugin, caseIndex);

      beforeAll(async () => {
        // 比べる相手の行。Plugin ありの Kysely で入れる。
        await withPlugin
          .insertInto("items")
          .values({ id: seedId, [c.column]: c.value })
          .execute();
      });

      it.runIf(c.comparable)("where =", async () => {
        await attempt(c.name, "where =", async () => {
          const rows = await db()
            .selectFrom("items")
            .select("id")
            .where(c.column, "=", c.value)
            .where("id", "=", seedId)
            .execute();
          if (plugin) {
            expect(rows).toEqual([{ id: seedId }]);
          }
        });
      });

      it.runIf(c.comparable)("in", async () => {
        await attempt(c.name, "in", async () => {
          const rows = await db()
            .selectFrom("items")
            .select("id")
            .where(c.column, "in", [c.value, c.value])
            .where("id", "=", seedId)
            .execute();
          if (plugin) {
            expect(rows).toEqual([{ id: seedId }]);
          }
        });
      });

      it("insert", async () => {
        await attempt(c.name, "insert", () =>
          db()
            .insertInto("items")
            .values({ id: seedId + 1, [c.column]: c.value })
            .execute(),
        );
      });

      it("update", async () => {
        await attempt(c.name, "update", () =>
          db()
            .updateTable("items")
            .set({ [c.column]: c.value })
            .where("id", "=", seedId)
            .execute(),
        );
      });

      it("on conflict do update", async () => {
        // VALUES には型のある値を入れず、DO UPDATE SET だけを試す
        await attempt(c.name, "on conflict do update", () =>
          db()
            .insertInto("items")
            .values({ id: seedId })
            .onConflict((oc) => oc.column("id").doUpdateSet({ [c.column]: c.value }))
            .execute(),
        );
      });
    });

    describe("two tables", () => {
      const itemId = idBase(dialectName, plugin, 900);

      beforeAll(async () => {
        await withPlugin.insertInto("items").values({ id: itemId }).execute();
        await withPlugin
          .insertInto("tags")
          .values({ id: itemId, item_id: itemId, c_uuid: UUID, label: "t" })
          .execute();
      });

      it("join", async () => {
        await attempt("uuid (two tables)", "join", async () => {
          const rows = await db()
            .selectFrom("items")
            .innerJoin("tags", "tags.item_id", "items.id")
            .select("items.id")
            .where("tags.c_uuid", "=", UUID)
            .where("items.id", "=", itemId)
            .execute();
          if (plugin) {
            expect(rows).toEqual([{ id: itemId }]);
          }
        });
      });

      it("correlated subquery", async () => {
        await attempt("uuid (two tables)", "correlated subquery", async () => {
          const rows = await db()
            .selectFrom("items")
            .select("id")
            .where("id", "=", itemId)
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("tags")
                  .select("tags.id")
                  .whereRef("tags.item_id", "=", "items.id")
                  .where("c_uuid", "=", UUID),
              ),
            )
            .execute();
          if (plugin) {
            expect(rows).toEqual([{ id: itemId }]);
          }
        });
      });
    });
  });
});

function renderResults(): string {
  const lines: string[] = [];
  for (const plugin of [false, true]) {
    lines.push(`### Plugin ${plugin ? "あり" : "なし"}`, "");
    for (const dialect of DIALECTS) {
      const rows = results.filter((r) => r.dialect === dialect && r.plugin === plugin);
      const ops = [...OPERATIONS, "join", "correlated subquery"].filter((op) =>
        rows.some((r) => r.op === op),
      );
      const names = [...new Set(rows.map((r) => r.caseName))];
      lines.push(
        `#### ${dialect}`,
        "",
        `| 型 | ${ops.join(" | ")} |`,
        `|---|${ops.map(() => "---|").join("")}`,
      );
      for (const name of names) {
        const cells = ops.map((op) => {
          const r = rows.find((x) => x.caseName === name && x.op === op);
          return r === undefined ? "-" : r.error === undefined ? "ok" : "NG";
        });
        lines.push(`| ${name} | ${cells.join(" | ")} |`);
      }
      lines.push("");
      const failures = rows.filter((r) => r.error !== undefined);
      if (failures.length > 0) {
        lines.push("失敗したときのエラー：", "");
        for (const f of failures) {
          lines.push(`- ${f.caseName} / ${f.op}: ${f.error}`);
        }
        lines.push("");
      }
    }
  }
  return lines.join("\n");
}
