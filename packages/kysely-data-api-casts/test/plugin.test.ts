// キャストが SQL のどこに付くかを、コンパイル結果の文字列で確かめる。
//
// PGlite やドライバ経由では文字列が暗黙に変換されて通ってしまうので、
// 組み立てた SQL そのものを見るしかない。kysely を上げてノードの形が
// 変わったときも、ここで落ちる。

import {
  DummyDriver,
  expressionBuilder,
  type Generated,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import { describe, expect, it } from "vite-plus/test";
import { AmbiguousColumnError, createCastPlugin, type ColumnTypes } from "../src/index.js";

const types: ColumnTypes = {
  person: { id: "uuid", name: null, born_on: "date", profile: "jsonb", mood: "public.mood" },
  pet: { id: null, owner_id: "uuid", name: null, adopted_at: "timestamptz" },
  Orders: { userId: "uuid" },
  toy: { code: "date" },
  box: { code: "timestamptz" },
};

interface Person {
  id: string;
  name: string;
  born_on: string | Date | null;
  profile: string | null;
  mood: string | null;
}

interface Pet {
  id: Generated<number>;
  owner_id: string;
  name: string | null;
  adopted_at: string;
}

interface DB {
  person: Person;
  "public.person": Person;
  "other_schema.person": Person;
  "app.person": Person;
  pet: Pet;
  Orders: { userId: string };
  orders: { userId: string };
  unknown_table: { id: string };
  toy: { code: string };
  box: { code: string };
}

function dialect() {
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db: Kysely<unknown>) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
}

/** 実行はせず、SQL を組み立てるだけの Kysely。 */
const k = new Kysely<DB>({ dialect: dialect(), plugins: [createCastPlugin(types)] });
/** 比べるための、Plugin なしの Kysely。 */
const plain = new Kysely<DB>({ dialect: dialect() });

const ID = "00000000-0000-0000-0000-000000000000";

describe("キャストが付く", () => {
  it("uuid 列との比較", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("id", "=", ID).compile();
    expect(text).toContain('where "id" = cast($1 as uuid)');
  });

  it("修飾された参照でも付く", () => {
    const { sql: text } = k
      .selectFrom("pet as pt")
      .innerJoin("person as p", "p.id", "pt.owner_id")
      .select("p.name")
      .where("pt.owner_id", "=", ID)
      .compile();
    expect(text).toContain('"pt"."owner_id" = cast($1 as uuid)');
  });

  it("IN のリストは 1 つずつ包む", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("id", "in", [ID, ID]).compile();
    expect(text).toContain('where "id" in (cast($1 as uuid), cast($2 as uuid))');
  });

  it("timestamptz 列への UPDATE", () => {
    const { sql: text } = k
      .updateTable("pet")
      .set({ adopted_at: "2026-10-15T09:00:00Z" })
      .where("id", "=", 1)
      .compile();
    expect(text).toContain('set "adopted_at" = cast($1 as timestamptz)');
  });

  it("INSERT の各列", () => {
    const { sql: text } = k
      .insertInto("pet")
      .values({ owner_id: ID, name: "Pochi", adopted_at: "2026-10-15T09:00:00Z" })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as timestamptz))");
  });

  it("複数行 INSERT はどの行にも付く", () => {
    const { sql: text } = k
      .insertInto("pet")
      .values([
        { owner_id: ID, adopted_at: "2026-10-15T09:00:00Z" },
        { owner_id: ID, adopted_at: "2026-10-16T09:00:00Z" },
      ])
      .compile();
    expect(text).toContain(
      "values (cast($1 as uuid), cast($2 as timestamptz)), (cast($3 as uuid), cast($4 as timestamptz))",
    );
  });

  it("jsonb 列", () => {
    // 値は呼び出し側で JSON.stringify 済みのテキストを渡す。ここでは
    // キャストが付くことと、値に触れないことだけを見る。
    const { sql: text, parameters } = k
      .insertInto("person")
      .values({ id: ID, name: "Taro", profile: JSON.stringify({ from: "a", to: "b" }) })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as jsonb))");
    expect(parameters[2]).toBe('{"from":"a","to":"b"}');
  });

  it("jsonb 列への null", () => {
    const { sql: text } = k
      .insertInto("person")
      .values({ id: ID, name: "Taro", profile: null })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as jsonb))");
  });

  it("date 列", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("id")
      .where("born_on", "=", new Date("2026-10-15"))
      .compile();
    expect(text).toContain('"born_on" = cast($1 as date)');
  });
});

describe("キャストが付かない", () => {
  it("text 列", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("name", "=", "Taro").compile();
    expect(text).toContain('where "name" = $1');
    expect(text).not.toContain("cast(");
  });

  it("関数呼び出しは包まない", () => {
    const { sql: text } = k
      .updateTable("pet")
      .set({ adopted_at: sql<string>`now()`, name: "Tama" })
      .where("id", "=", 1)
      .compile();
    expect(text).toContain('set "adopted_at" = now()');
    expect(text).not.toContain("cast(");
  });

  it("IS NULL は包まない", () => {
    // `is cast(null as timestamptz)` は Postgres の構文から外れる。
    const { sql: text } = k
      .selectFrom("person")
      .select("id")
      .where("born_on", "is", null)
      .where("profile", "is not", null)
      .compile();
    expect(text).toContain('"born_on" is null');
    expect(text).toContain('"profile" is not null');
    expect(text).not.toContain("cast(");
  });

  it("SQL 文へ直接書き出される値は包まない", () => {
    // immediate な値は文字列として SQL に埋まる。キャストが要るのは、型を
    // 伴わずに束縛されるパラメータだけ。
    const { sql: text, parameters } = k
      .selectFrom("person")
      .select("id")
      .where("born_on", "=", sql.lit("2026-10-15"))
      .compile();
    expect(text).toContain(`"born_on" = '2026-10-15'`);
    expect(text).not.toContain("cast(");
    expect(parameters).toEqual([]);
  });

  it("列どうしの比較は包まない", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.id")
      .whereRef("pet.adopted_at", "<", "person.born_on")
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("パラメータの個数と順序は変わらない", () => {
    const compiled = k
      .insertInto("pet")
      .values({ owner_id: ID, name: "Pochi", adopted_at: "2026-10-15T09:00:00Z" })
      .compile();
    expect(compiled.parameters).toEqual([ID, "Pochi", "2026-10-15T09:00:00Z"]);
  });
});

describe("列の特定", () => {
  it("エイリアスを実テーブルへたどる", () => {
    const { sql: text } = k
      .selectFrom("person as p")
      .select("p.id")
      .where("p.id", "=", ID)
      .compile();
    expect(text).toContain('"p"."id" = cast($1 as uuid)');
  });

  it("JOIN したテーブルの、キャストの要らない列", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.id")
      .where("pet.id", "=", 1)
      .compile();
    expect(text).toContain('"pet"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("2 つのテーブルにあり、キャスト先が割れる列は例外", () => {
    const build = () =>
      k
        .selectFrom("person")
        .innerJoin("pet", "pet.owner_id", "person.id")
        .select("person.name")
        .where("id", "=", ID as never)
        .compile();
    expect(build).toThrow(AmbiguousColumnError);
    expect(build).toThrow(
      'Column "id" is ambiguous between person, pet and needs a cast for at least one of them; qualify it (e.g. "person.id").',
    );
    try {
      build();
    } catch (error) {
      expect(error).toBeInstanceOf(AmbiguousColumnError);
      const e = error as AmbiguousColumnError;
      expect(e.column).toBe("id");
      expect(e.tables).toEqual(["person", "pet"]);
    }
  });

  it("候補が 1 つなら、JOIN していても付く", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.name")
      .where("owner_id", "=", ID)
      .compile();
    expect(text).toContain('"owner_id" = cast($1 as uuid)');
  });

  it("相関サブクエリの中の列は、内側のテーブルで決める", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("pet")
            .select("pet.id")
            .whereRef("pet.owner_id", "=", "person.id")
            .where("id", "=", 1),
        ),
      )
      .compile();
    expect(text).toContain('"id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("相関サブクエリの中から、外側のテーブルの列を修飾して比べる", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(eb.selectFrom("pet").select("pet.id").where("person.born_on", "=", "2026-10-15")),
      )
      .compile();
    expect(text).toContain('"person"."born_on" = cast($1 as date)');
  });

  it("LATERAL でない派生テーブルからは、同じ FROM に並ぶテーブルは見えない", () => {
    // code は box（timestamptz）ではなく、外側の toy（date）のもの。
    const { sql: text } = k
      .selectFrom("toy")
      .select("toy.code")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom([
              "box",
              eb
                .selectFrom("pet")
                .select("pet.name")
                .where("code" as never, "=", "2026-10-15" as never)
                .as("d"),
            ])
            .select("box.code"),
        ),
      )
      .compile();
    expect(text).toContain('where "code" = cast($1 as date)');
  });

  it("LATERAL でない JOIN の派生テーブルからも、左のテーブルは見えない", () => {
    const { sql: text } = k
      .selectFrom("toy")
      .select("toy.code")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("box")
            .innerJoin(
              (db) =>
                db
                  .selectFrom("pet")
                  .select("pet.name")
                  .where("code" as never, "=", "2026-10-15" as never)
                  .as("d"),
              (join) => join.onTrue(),
            )
            .select("box.code"),
        ),
      )
      .compile();
    expect(text).toContain('where "code" = cast($1 as date)');
  });

  it("LATERAL JOIN の派生テーブルからは、左のテーブルが見える", () => {
    const { sql: text } = k
      .selectFrom("toy")
      .select("toy.code")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("box")
            .innerJoinLateral(
              (db) =>
                db
                  .selectFrom("pet")
                  .select("pet.name")
                  .where("code" as never, "=", "2026-10-15T00:00:00Z" as never)
                  .as("d"),
              (join) => join.onTrue(),
            )
            .select("box.code"),
        ),
      )
      .compile();
    expect(text).toContain('where "code" = cast($1 as timestamptz)');
  });

  it("UNION の 2 つ目の枝からは、1 つ目の枝のテーブルは見えない", () => {
    // 2 つ目の枝の id は、1 つ目の pet.id（null）ではなく、外側の person.id（uuid）のもの。
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("pet")
            .select("pet.name")
            .where("pet.id", "=", 1)
            .union(
              eb
                .selectFrom("Orders")
                .select("userId as name")
                .where("id" as never, "=", ID as never),
            ),
        ),
      )
      .compile();
    expect(text).toContain('"pet"."id" = $1');
    expect(text).toContain('where "id" = cast($2 as uuid)');
  });

  it("INSERT ... SELECT の中からは、挿入先のテーブルは見えない", () => {
    const { sql: text } = k
      .insertInto("pet")
      .columns(["name"])
      .expression((eb) =>
        eb
          .selectFrom("toy")
          .select("toy.code as name")
          .where("owner_id" as never, "=", ID as never),
      )
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("CTE の列には触れない", () => {
    const { sql: text } = k
      .with("c", (db) => db.selectFrom("person").select("id"))
      .selectFrom("c")
      .select("c.id")
      .where("id", "=", ID)
      .compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("CTE の名前は、同じ名前のテーブルを覆い隠す", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("pet").select("pet.id"))
      .selectFrom("person")
      .select("person.id")
      .where("person.id", "=", ID as never)
      .compile();
    expect(text).toContain('"person"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("CTE の中のクエリは、そのテーブルで決める", () => {
    const { sql: text } = k
      .with("c", (db) => db.selectFrom("person").select("id").where("id", "=", ID))
      .selectFrom("c")
      .select("c.id")
      .compile();
    expect(text).toContain('"id" = cast($1 as uuid)');
  });

  it("再帰でない CTE の中からは、同じ名前のテーブルが見える", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("person").select("id").where("id", "=", ID))
      .selectFrom("person")
      .select("person.id")
      .where("person.id", "=", ID)
      .compile();
    expect(text).toContain('where "id" = cast($1 as uuid)');
    expect(text).toContain('"person"."id" = $2');
  });

  it("再帰する CTE の中からは、自分の名前は CTE を指す", () => {
    const { sql: text } = k
      .withRecursive("person", (db) =>
        db.selectFrom("person").select("person.id").where("person.id", "=", ID),
      )
      .selectFrom("person")
      .select("person.id")
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("派生テーブルの列には触れない", () => {
    const { sql: text } = k
      .selectFrom((db) => db.selectFrom("person").select("person.id").as("person"))
      .select("person.id")
      .where("person.id", "=", ID)
      .compile();
    expect(text).toContain('"person"."id" = $1');
    expect(text).not.toContain("= cast(");
  });

  it("表にないテーブル", () => {
    const { sql: text } = k.selectFrom("unknown_table").select("id").where("id", "=", ID).compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("表にないテーブルの中のサブクエリから、外側の列へは広がらない", () => {
    // 内側の id は unknown_table のものかもしれないので、外側の person.id とみなさない。
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(eb.selectFrom("unknown_table").select("unknown_table.id").where("id", "=", ID)),
      )
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("スキーマで修飾した参照", () => {
    const { sql: text } = k
      .selectFrom("public.person")
      .select("public.person.id")
      .where("public.person.id", "=", ID)
      .compile();
    expect(text).toContain('"public"."person"."id" = cast($1 as uuid)');
  });

  it("表と違うスキーマで修飾したテーブルには触れない", () => {
    const { sql: text } = k
      .selectFrom("other_schema.person")
      .select("other_schema.person.id")
      .where("other_schema.person.id", "=", ID)
      .compile();
    expect(text).toContain('"other_schema"."person"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("表と違うスキーマのテーブルは、修飾しない列の候補にもならない", () => {
    // person.id（uuid）と pet.id（null）で割れるはずのところ、other_schema.person は
    // 表の person とは別物なので候補にならず、例外も投げない。
    const { sql: text } = k
      .selectFrom("other_schema.person")
      .innerJoin("pet", "pet.owner_id", "other_schema.person.id")
      .select("pet.name")
      .where("id", "=", 1 as never)
      .compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("= cast(");
  });

  it("schema を指定すると、そのスキーマで修飾したテーブルだけを表で引く", () => {
    const app = new Kysely<DB>({
      dialect: dialect(),
      plugins: [createCastPlugin(types, { schema: "app" })],
    });
    const own = app
      .selectFrom("app.person")
      .select("app.person.id")
      .where("app.person.id", "=", ID)
      .compile();
    expect(own.sql).toContain('"app"."person"."id" = cast($1 as uuid)');
    const other = app
      .selectFrom("public.person")
      .select("public.person.id")
      .where("public.person.id", "=", ID)
      .compile();
    expect(other.sql).not.toContain("cast(");
    const unqualified = app.selectFrom("person").select("id").where("id", "=", ID).compile();
    expect(unqualified.sql).toContain('"id" = cast($1 as uuid)');
  });

  it("空の IN と、要素が 1 つの IN", () => {
    const empty = k.selectFrom("person").select("id").where("id", "in", []).compile();
    expect(empty.parameters).toHaveLength(0);
    const one = k.selectFrom("person").select("id").where("id", "in", [ID]).compile();
    expect(one.parameters).toHaveLength(1);
    expect(one.sql).toContain('"id" in (cast($1 as uuid))');
  });

  it("typeHint 付きの値は、包むだけで同じオブジェクトのまま", () => {
    const value = { typeHint: "UUID", value: { stringValue: ID } };
    const { sql: text, parameters } = k
      .selectFrom("person")
      .select("id")
      .where("id", "=", value as never)
      .compile();
    expect(text).toContain('"id" = cast($1 as uuid)');
    expect(parameters[0]).toBe(value);
  });

  it("大文字を含む識別子は、そのままの名前で引く", () => {
    const { sql: text } = k
      .selectFrom("Orders")
      .select("userId")
      .where("userId", "=", ID)
      .compile();
    expect(text).toContain('"userId" = cast($1 as uuid)');
    const lower = k.selectFrom("orders").select("userId").where("userId", "=", ID).compile();
    expect(lower.sql).not.toContain("cast(");
  });

  it("enum 列", () => {
    const { sql: text } = k.updateTable("person").set({ mood: "happy" }).compile();
    expect(text).toContain('set "mood" = cast($1 as public.mood)');
  });

  it("UPDATE ... FROM", () => {
    const { sql: text } = k
      .updateTable("pet")
      .from("person")
      .set({ owner_id: ID })
      .whereRef("pet.name", "=", "person.name")
      .compile();
    expect(text).toContain('set "owner_id" = cast($1 as uuid)');
  });

  it("UPDATE ... FROM の SET の列は、対象のテーブルで決める", () => {
    // pet.id はキャストが要らない。FROM の person.id と割れるが、SET の列は対象のものに決まる。
    const { sql: text } = k
      .updateTable("pet")
      .from("person")
      .set({ id: 1 })
      .whereRef("pet.name", "=", "person.name")
      .compile();
    expect(text).toContain('set "id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("DELETE ... USING", () => {
    const { sql: text } = k
      .deleteFrom("pet")
      .using("person")
      .whereRef("pet.owner_id", "=", "person.id")
      .where("person.born_on", "<", "2000-01-01")
      .compile();
    expect(text).toContain('"person"."born_on" < cast($1 as date)');
  });

  it("ON CONFLICT DO UPDATE SET", () => {
    const { sql: text } = k
      .insertInto("person")
      .values({ id: ID, name: "Taro" })
      .onConflict((oc) => oc.column("id").doUpdateSet({ born_on: "2000-01-01" }))
      .compile();
    expect(text).toContain('set "born_on" = cast($3 as date)');
  });

  it("constructor や __proto__ という名前の列やテーブルを、継承したプロパティとみなさない", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("id")
      .where("constructor" as never, "=", ID as never)
      .compile();
    expect(text).not.toContain("cast(");
    // Object.prototype は constructor を自分のプロパティに持つ。
    const other = k
      .selectFrom("__proto__" as never)
      .where("constructor" as never, "=", ID as never)
      .selectAll()
      .compile();
    expect(other.sql).not.toContain("cast(");
  });
});

describe("扱わない書き方は、Plugin なしと同じ SQL になる", () => {
  const cases: Array<[string, (db: Kysely<DB>) => { sql: string }]> = [
    [
      "左右が逆の比較",
      (db) =>
        db
          .selectFrom("person")
          .select("id")
          .where(sql.val(ID), "=", sql.ref<string>("id"))
          .compile(),
    ],
    [
      "BETWEEN",
      (db) =>
        db
          .selectFrom("person")
          .select("id")
          .where((eb) => eb.between("born_on", "2000-01-01", "2001-01-01"))
          .compile(),
    ],
    [
      "= ANY(...)",
      (db) =>
        db
          .selectFrom("person")
          .select("id")
          .where((eb) => eb("id", "=", eb.fn.any(eb.val([ID]))))
          .compile(),
    ],
    [
      "jsonb の ? 演算子",
      (db) => db.selectFrom("person").select("id").where("profile", "?", "key").compile(),
    ],
    ["LIKE", (db) => db.selectFrom("person").select("id").where("id", "like", "0000%").compile()],
    [
      "coalesce",
      (db) =>
        db
          .selectFrom("person")
          .select("id")
          .where((eb) => eb(eb.fn.coalesce("born_on", eb.val("2000-01-01")), "=", "2000-01-01"))
          .compile(),
    ],
    [
      "MERGE",
      (db) =>
        db
          .mergeInto("person")
          .using("pet", "pet.owner_id", "person.id")
          .whenMatched()
          .thenUpdateSet({ born_on: "2000-01-01" })
          .compile(),
    ],
    [
      "== 演算子（PostgreSQL にない）",
      (db) => db.selectFrom("person").select("id").where("id", "==", ID).compile(),
    ],
    [
      "INSERT ... SELECT",
      (db) =>
        db
          .insertInto("pet")
          .columns(["owner_id", "name"])
          .expression((eb) => eb.selectFrom("person").select(["person.name", "person.name"]))
          .compile(),
    ],
  ];

  for (const [name, build] of cases) {
    it(name, () => {
      expect(build(k).sql).toBe(build(plain).sql);
    });
  }
});

describe("FROM と JOIN の並びで見えるもの", () => {
  // status は person と pet ではキャストが要らず、toy では enum。
  const orderTypes: ColumnTypes = {
    person: { id: "uuid", status: null },
    pet: { id: null, owner_id: "uuid", status: null },
    toy: { id: null, pet_id: null, status: "public.mood" },
    box: { code: "timestamptz" },
    shelf: { code: "date" },
  };
  interface OrderDB {
    person: { id: string; status: string };
    pet: { id: number; owner_id: string; status: string };
    toy: { id: number; pet_id: number; status: string };
    box: { code: string };
    shelf: { code: string };
  }
  /** `some_fn("p"."id" = $1) as "f"`。 */
  const someFn = () => {
    const eb = expressionBuilder<OrderDB, never>();
    return eb.fn("some_fn", [eb("p.id" as never, "=", 1 as never)]).as("f");
  };
  const o = new Kysely<OrderDB>({ dialect: dialect(), plugins: [createCastPlugin(orderTypes)] });

  it("ON からは、後で JOIN するテーブルは見えない", () => {
    // PostgreSQL は 1 つ目の ON の status を pet のものに決める。toy はまだ見えない。
    const { sql: text } = o
      .selectFrom("person")
      .innerJoin("pet", (join) =>
        join.onRef("pet.owner_id", "=", "person.id").on("status", "=", "x"),
      )
      .innerJoin("toy", "toy.pet_id", "pet.id")
      .select("pet.id")
      .compile();
    expect(text).toContain('and "status" = $1');
    expect(text).not.toContain("cast(");
  });

  it("LATERAL の派生テーブルからは、後で JOIN するテーブルは見えない", () => {
    const { sql: text } = o
      .selectFrom("pet")
      .innerJoinLateral(
        (db) =>
          db
            .selectFrom("box")
            .select("box.code")
            .where("status" as never, "=", "x" as never)
            .as("d"),
        (join) => join.onTrue(),
      )
      .innerJoin("toy", "toy.pet_id", "pet.id")
      .select("pet.id")
      .compile();
    expect(text).toContain('where "status" = $1');
    expect(text).not.toContain("cast(");
  });

  it("FROM の後の JOIN の ON からは、FROM のそれより前のものは見えない", () => {
    // from shelf, pet join box on code = $1 は shelf, (pet join box) と読まれ、code は box のもの。
    const { sql: text } = o
      .selectFrom(["shelf", "pet"])
      .innerJoin("box", (join) => join.on("code", "=", "2026-10-15T00:00:00Z"))
      .select("pet.id")
      .compile();
    expect(text).toContain('on "code" = cast($1 as timestamptz)');
  });

  it("FROM の関数の引数からは、左に並ぶものが見える", () => {
    // 関数は暗に LATERAL。p は外側の person（uuid）ではなく、内側の pet（キャストなし）。
    const { sql: text } = o
      .selectFrom("person as p")
      .select("p.id")
      .where((eb) => eb.exists(eb.selectFrom(["pet as p", someFn()]).select("p.id" as never)))
      .compile();
    expect(text).toContain('some_fn("p"."id" = $1)');
    expect(text).not.toContain("cast(");
  });

  it("FROM と JOIN の生の SQL の中には、キャストを付けない", () => {
    // 生の SQL の派生テーブルからは、左に並ぶ p（person、uuid）は見えない。中は読まずに触れない。
    const eb = expressionBuilder<OrderDB, "person">();
    const raw = () => sql`(select 1 as x where ${eb("p.id" as never, "=", 1 as never)})`;
    const { sql: fromText } = o
      .selectFrom(["person as p", raw().as("d")])
      .select("p.id")
      .compile();
    expect(fromText).toContain('where "p"."id" = $1)');
    expect(fromText).not.toContain("cast(");
    const { sql: joinText } = o
      .selectFrom("person as p")
      .innerJoin(raw().as("d"), (join) => join.onTrue())
      .select("p.id")
      .compile();
    expect(joinText).toContain('where "p"."id" = $1)');
    expect(joinText).not.toContain("cast(");
  });

  it("JOIN の関数の引数からも、左に並ぶものが見える", () => {
    const { sql: text } = o
      .selectFrom("person as p")
      .select("p.id")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("pet as p")
            .innerJoin(someFn(), (join) => join.onTrue())
            .select("p.id" as never),
        ),
      )
      .compile();
    expect(text).toContain('some_fn("p"."id" = $1)');
    expect(text).not.toContain("cast(");
  });
});

describe("同じ名前の CTE があっても、UPDATE、INSERT、DELETE の対象はテーブル", () => {
  it("UPDATE", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("pet").select("pet.id"))
      .updateTable("person")
      .set({ id: ID as never })
      .compile();
    expect(text).toContain('set "id" = cast($1 as uuid)');
  });

  it("INSERT", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("pet").select("pet.id"))
      .insertInto("person")
      .values({ id: ID, name: "Taro" } as never)
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2)");
  });

  it("DELETE", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("pet").select("pet.id"))
      .deleteFrom("person")
      .where("id", "=", ID as never)
      .compile();
    expect(text).toContain('where "id" = cast($1 as uuid)');
  });
});
