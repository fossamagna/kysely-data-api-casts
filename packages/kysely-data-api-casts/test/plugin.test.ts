// Check where casts are added in the SQL by looking at the compiled string.
//
// Through PGlite or a driver, strings are implicitly converted and pass anyway,
// so the only option is to inspect the built SQL itself. These tests also fail
// when a kysely upgrade changes the shape of the nodes.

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

/** A Kysely that only builds SQL without executing it. */
const k = new Kysely<DB>({ dialect: dialect(), plugins: [createCastPlugin(types)] });
/** A Kysely without the Plugin, for comparison. */
const plain = new Kysely<DB>({ dialect: dialect() });

const ID = "00000000-0000-0000-0000-000000000000";

describe("adds casts", () => {
  it("comparison with a uuid column", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("id", "=", ID).compile();
    expect(text).toContain('where "id" = cast($1 as uuid)');
  });

  it("also for qualified references", () => {
    const { sql: text } = k
      .selectFrom("pet as pt")
      .innerJoin("person as p", "p.id", "pt.owner_id")
      .select("p.name")
      .where("pt.owner_id", "=", ID)
      .compile();
    expect(text).toContain('"pt"."owner_id" = cast($1 as uuid)');
  });

  it("wraps each value in an IN list", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("id", "in", [ID, ID]).compile();
    expect(text).toContain('where "id" in (cast($1 as uuid), cast($2 as uuid))');
  });

  it("UPDATE of a timestamptz column", () => {
    const { sql: text } = k
      .updateTable("pet")
      .set({ adopted_at: "2026-10-15T09:00:00Z" })
      .where("id", "=", 1)
      .compile();
    expect(text).toContain('set "adopted_at" = cast($1 as timestamptz)');
  });

  it("each column of an INSERT", () => {
    const { sql: text } = k
      .insertInto("pet")
      .values({ owner_id: ID, name: "Pochi", adopted_at: "2026-10-15T09:00:00Z" })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as timestamptz))");
  });

  it("every row of a multi-row INSERT", () => {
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

  it("jsonb column", () => {
    // The caller passes text already processed by JSON.stringify. This only checks
    // that a cast is added and that the value is left untouched.
    const { sql: text, parameters } = k
      .insertInto("person")
      .values({ id: ID, name: "Taro", profile: JSON.stringify({ from: "a", to: "b" }) })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as jsonb))");
    expect(parameters[2]).toBe('{"from":"a","to":"b"}');
  });

  it("null to a jsonb column", () => {
    const { sql: text } = k
      .insertInto("person")
      .values({ id: ID, name: "Taro", profile: null })
      .compile();
    expect(text).toContain("values (cast($1 as uuid), $2, cast($3 as jsonb))");
  });

  it("date column", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("id")
      .where("born_on", "=", new Date("2026-10-15"))
      .compile();
    expect(text).toContain('"born_on" = cast($1 as date)');
  });
});

describe("does not add casts", () => {
  it("text column", () => {
    const { sql: text } = k.selectFrom("person").select("id").where("name", "=", "Taro").compile();
    expect(text).toContain('where "name" = $1');
    expect(text).not.toContain("cast(");
  });

  it("does not wrap function calls", () => {
    const { sql: text } = k
      .updateTable("pet")
      .set({ adopted_at: sql<string>`now()`, name: "Tama" })
      .where("id", "=", 1)
      .compile();
    expect(text).toContain('set "adopted_at" = now()');
    expect(text).not.toContain("cast(");
  });

  it("does not wrap IS NULL", () => {
    // `is cast(null as timestamptz)` is not valid Postgres syntax.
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

  it("does not wrap values written directly into the SQL", () => {
    // Immediate values are embedded in the SQL as strings. Only parameters bound
    // without a type need a cast.
    const { sql: text, parameters } = k
      .selectFrom("person")
      .select("id")
      .where("born_on", "=", sql.lit("2026-10-15"))
      .compile();
    expect(text).toContain(`"born_on" = '2026-10-15'`);
    expect(text).not.toContain("cast(");
    expect(parameters).toEqual([]);
  });

  it("does not wrap column-to-column comparisons", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.id")
      .whereRef("pet.adopted_at", "<", "person.born_on")
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("keeps the number and order of parameters", () => {
    const compiled = k
      .insertInto("pet")
      .values({ owner_id: ID, name: "Pochi", adopted_at: "2026-10-15T09:00:00Z" })
      .compile();
    expect(compiled.parameters).toEqual([ID, "Pochi", "2026-10-15T09:00:00Z"]);
  });
});

describe("column resolution", () => {
  it("follows an alias to the real table", () => {
    const { sql: text } = k
      .selectFrom("person as p")
      .select("p.id")
      .where("p.id", "=", ID)
      .compile();
    expect(text).toContain('"p"."id" = cast($1 as uuid)');
  });

  it("a column of a joined table that needs no cast", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.id")
      .where("pet.id", "=", 1)
      .compile();
    expect(text).toContain('"pet"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("throws for a column in two tables with differing cast targets", () => {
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

  it("adds a cast with a JOIN if there is only one candidate", () => {
    const { sql: text } = k
      .selectFrom("person")
      .innerJoin("pet", "pet.owner_id", "person.id")
      .select("person.name")
      .where("owner_id", "=", ID)
      .compile();
    expect(text).toContain('"owner_id" = cast($1 as uuid)');
  });

  it("resolves columns in a correlated subquery against the inner table", () => {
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

  it("compares a qualified outer table column from inside a correlated subquery", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(eb.selectFrom("pet").select("pet.id").where("person.born_on", "=", "2026-10-15")),
      )
      .compile();
    expect(text).toContain('"person"."born_on" = cast($1 as date)');
  });

  it("a non-LATERAL derived table cannot see tables in the same FROM", () => {
    // code belongs to the outer toy (date), not box (timestamptz).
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

  it("a non-LATERAL JOIN derived table cannot see the table to its left either", () => {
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

  it("a LATERAL JOIN derived table can see the table to its left", () => {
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

  it("the second UNION branch cannot see the first branch's tables", () => {
    // The id in the second branch belongs to the outer person.id (uuid), not the first branch's pet.id (null).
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

  it("the target table is not visible from inside INSERT ... SELECT", () => {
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

  it("leaves CTE columns untouched", () => {
    const { sql: text } = k
      .with("c", (db) => db.selectFrom("person").select("id"))
      .selectFrom("c")
      .select("c.id")
      .where("id", "=", ID)
      .compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("a CTE name shadows a table of the same name", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("pet").select("pet.id"))
      .selectFrom("person")
      .select("person.id")
      .where("person.id", "=", ID as never)
      .compile();
    expect(text).toContain('"person"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("resolves a query inside a CTE against its own tables", () => {
    const { sql: text } = k
      .with("c", (db) => db.selectFrom("person").select("id").where("id", "=", ID))
      .selectFrom("c")
      .select("c.id")
      .compile();
    expect(text).toContain('"id" = cast($1 as uuid)');
  });

  it("a non-recursive CTE sees the table of the same name", () => {
    const { sql: text } = k
      .with("person", (db) => db.selectFrom("person").select("id").where("id", "=", ID))
      .selectFrom("person")
      .select("person.id")
      .where("person.id", "=", ID)
      .compile();
    expect(text).toContain('where "id" = cast($1 as uuid)');
    expect(text).toContain('"person"."id" = $2');
  });

  it("inside a recursive CTE, its own name refers to the CTE", () => {
    const { sql: text } = k
      .withRecursive("person", (db) =>
        db.selectFrom("person").select("person.id").where("person.id", "=", ID),
      )
      .selectFrom("person")
      .select("person.id")
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("in WITH RECURSIVE, a CTE sees a CTE defined after it", () => {
    // PostgreSQL lets RECURSIVE CTEs refer to each other regardless of order, so `person`
    // inside `a` is the later CTE, not the table.
    const { sql: text } = k
      .withRecursive("a", (db) =>
        db.selectFrom("person").select("person.id").where("person.id", "=", ID),
      )
      .withRecursive("person", (db) => db.selectFrom("pet").select("pet.id"))
      .selectFrom("a" as never)
      .selectAll()
      .compile();
    expect(text).toContain('"person"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("leaves derived table columns untouched", () => {
    const { sql: text } = k
      .selectFrom((db) => db.selectFrom("person").select("person.id").as("person"))
      .select("person.id")
      .where("person.id", "=", ID)
      .compile();
    expect(text).toContain('"person"."id" = $1');
    expect(text).not.toContain("= cast(");
  });

  it("table not in the map", () => {
    const { sql: text } = k.selectFrom("unknown_table").select("id").where("id", "=", ID).compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("a subquery inside a table not in the map does not resolve to outer columns", () => {
    // The inner id may belong to unknown_table, so it is not treated as the outer person.id.
    const { sql: text } = k
      .selectFrom("person")
      .select("person.name")
      .where((eb) =>
        eb.exists(eb.selectFrom("unknown_table").select("unknown_table.id").where("id", "=", ID)),
      )
      .compile();
    expect(text).not.toContain("cast(");
  });

  it("schema-qualified reference", () => {
    const { sql: text } = k
      .selectFrom("public.person")
      .select("public.person.id")
      .where("public.person.id", "=", ID)
      .compile();
    expect(text).toContain('"public"."person"."id" = cast($1 as uuid)');
  });

  it("leaves tables qualified with a different schema untouched", () => {
    const { sql: text } = k
      .selectFrom("other_schema.person")
      .select("other_schema.person.id")
      .where("other_schema.person.id", "=", ID)
      .compile();
    expect(text).toContain('"other_schema"."person"."id" = $1');
    expect(text).not.toContain("cast(");
  });

  it("a table in a different schema is not a candidate for unqualified columns", () => {
    // person.id (uuid) and pet.id (null) would conflict, but other_schema.person differs
    // from the person in the map, so it is not a candidate and nothing is thrown.
    const { sql: text } = k
      .selectFrom("other_schema.person")
      .innerJoin("pet", "pet.owner_id", "other_schema.person.id")
      .select("pet.name")
      .where("id", "=", 1 as never)
      .compile();
    expect(text).toContain('where "id" = $1');
    expect(text).not.toContain("= cast(");
  });

  it("with schema set, only tables qualified with that schema are looked up", () => {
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

  it("empty IN and single-element IN", () => {
    const empty = k.selectFrom("person").select("id").where("id", "in", []).compile();
    expect(empty.parameters).toHaveLength(0);
    const one = k.selectFrom("person").select("id").where("id", "in", [ID]).compile();
    expect(one.parameters).toHaveLength(1);
    expect(one.sql).toContain('"id" in (cast($1 as uuid))');
  });

  it("a value with typeHint is wrapped but stays the same object", () => {
    const value = { typeHint: "UUID", value: { stringValue: ID } };
    const { sql: text, parameters } = k
      .selectFrom("person")
      .select("id")
      .where("id", "=", value as never)
      .compile();
    expect(text).toContain('"id" = cast($1 as uuid)');
    expect(parameters[0]).toBe(value);
  });

  it("identifiers with uppercase letters are looked up as is", () => {
    const { sql: text } = k
      .selectFrom("Orders")
      .select("userId")
      .where("userId", "=", ID)
      .compile();
    expect(text).toContain('"userId" = cast($1 as uuid)');
    const lower = k.selectFrom("orders").select("userId").where("userId", "=", ID).compile();
    expect(lower.sql).not.toContain("cast(");
  });

  it("enum column", () => {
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

  it("resolves SET columns in UPDATE ... FROM against the target table", () => {
    // pet.id needs no cast. It conflicts with person.id in FROM, but SET columns resolve to the target.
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

  it("does not treat columns or tables named constructor or __proto__ as inherited properties", () => {
    const { sql: text } = k
      .selectFrom("person")
      .select("id")
      .where("constructor" as never, "=", ID as never)
      .compile();
    expect(text).not.toContain("cast(");
    // Object.prototype has constructor as an own property.
    const other = k
      .selectFrom("__proto__" as never)
      .where("constructor" as never, "=", ID as never)
      .selectAll()
      .compile();
    expect(other.sql).not.toContain("cast(");
  });
});

describe("unhandled forms produce the same SQL as without the Plugin", () => {
  const cases: Array<[string, (db: Kysely<DB>) => { sql: string }]> = [
    [
      "reversed comparison",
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
      "jsonb ? operator",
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
      "== operator (not in PostgreSQL)",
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

describe("visibility across FROM and JOIN items", () => {
  // status needs no cast in person and pet, and is an enum in toy.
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

  it("ON cannot see tables joined later", () => {
    // PostgreSQL resolves status in the first ON to pet. toy is not visible yet.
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

  it("a LATERAL derived table cannot see tables joined later", () => {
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

  it("ON of a JOIN after FROM cannot see earlier FROM items", () => {
    // from shelf, pet join box on code = $1 parses as shelf, (pet join box), so code belongs to box.
    const { sql: text } = o
      .selectFrom(["shelf", "pet"])
      .innerJoin("box", (join) => join.on("code", "=", "2026-10-15T00:00:00Z"))
      .select("pet.id")
      .compile();
    expect(text).toContain('on "code" = cast($1 as timestamptz)');
  });

  it("function arguments in FROM can see items to the left", () => {
    // Functions are implicitly LATERAL. p is the inner pet (no cast), not the outer person (uuid).
    const { sql: text } = o
      .selectFrom("person as p")
      .select("p.id")
      .where((eb) => eb.exists(eb.selectFrom(["pet as p", someFn()]).select("p.id" as never)))
      .compile();
    expect(text).toContain('some_fn("p"."id" = $1)');
    expect(text).not.toContain("cast(");
  });

  it("does not add casts inside raw SQL in FROM and JOIN", () => {
    // A raw SQL derived table cannot see p (person, uuid) to its left. Its contents are not read or touched.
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

  it("function arguments in JOIN can also see items to the left", () => {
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

describe("UPDATE, INSERT, and DELETE targets are tables even if a CTE has the same name", () => {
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
