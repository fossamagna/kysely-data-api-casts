import { describe, expect, it } from "vite-plus/test";
import { CAST_UDT, castTargetFor, type ColumnTypes } from "../src/column-types.js";

describe("castTargetFor", () => {
  it("returns the cast for a mapped built-in type", () => {
    expect(
      castTargetFor({ udtName: "uuid", dataType: "uuid", isEnum: false, udtSchema: "pg_catalog" }),
    ).toBe("uuid");
    expect(
      castTargetFor({
        udtName: "timestamptz",
        dataType: "timestamp with time zone",
        isEnum: false,
        udtSchema: "pg_catalog",
      }),
    ).toBe("timestamptz");
  });

  it("casts numeric, which fails when the value is sent as a string", () => {
    expect(
      castTargetFor({
        udtName: "numeric",
        dataType: "numeric",
        isEnum: false,
        udtSchema: "pg_catalog",
      }),
    ).toBe("numeric");
  });

  it("returns null for types that need no cast", () => {
    expect(
      castTargetFor({ udtName: "text", dataType: "text", isEnum: false, udtSchema: "pg_catalog" }),
    ).toBeNull();
    expect(
      castTargetFor({
        udtName: "int4",
        dataType: "integer",
        isEnum: false,
        udtSchema: "pg_catalog",
      }),
    ).toBeNull();
  });

  it("qualifies an enum with its schema", () => {
    expect(
      castTargetFor({
        udtName: "mood",
        dataType: "USER-DEFINED",
        isEnum: true,
        udtSchema: "public",
      }),
    ).toBe("public.mood");
  });

  it("double-quotes enum name parts that are not plain lowercase identifiers", () => {
    expect(
      castTargetFor({
        udtName: "Mood",
        dataType: "USER-DEFINED",
        isEnum: true,
        udtSchema: "public",
      }),
    ).toBe('public."Mood"');
    expect(
      castTargetFor({
        udtName: 'we"ird',
        dataType: "USER-DEFINED",
        isEnum: true,
        udtSchema: "my schema",
      }),
    ).toBe('"my schema"."we""ird"');
  });

  it("double-quotes enum name parts that are PostgreSQL keywords", () => {
    // `cast($1 as user.mood)` is a syntax error: a type name cannot start with a reserved keyword.
    expect(
      castTargetFor({
        udtName: "order",
        dataType: "USER-DEFINED",
        isEnum: true,
        udtSchema: "user",
      }),
    ).toBe('"user"."order"');
  });

  it("does not treat inherited properties as mapped types", () => {
    expect(
      castTargetFor({
        udtName: "constructor",
        dataType: "USER-DEFINED",
        isEnum: false,
        udtSchema: "public",
      }),
    ).toBeNull();
  });

  it("returns null for arrays, even of a castable element type", () => {
    expect(
      castTargetFor({
        udtName: "_uuid",
        dataType: "ARRAY",
        isEnum: false,
        udtSchema: "pg_catalog",
      }),
    ).toBeNull();
  });
});

describe("CAST_UDT", () => {
  it("has the types that failed without a cast on Aurora's Data API", () => {
    expect(CAST_UDT).toEqual({
      uuid: "uuid",
      timestamptz: "timestamptz",
      timestamp: "timestamp",
      date: "date",
      time: "time",
      json: "json",
      jsonb: "jsonb",
      numeric: "numeric",
    });
  });
});

describe("ColumnTypes", () => {
  it("is a table → column → cast target map", () => {
    const types: ColumnTypes = { orders: { id: "uuid", note: null } };
    expect(types.orders.id).toBe("uuid");
  });
});
