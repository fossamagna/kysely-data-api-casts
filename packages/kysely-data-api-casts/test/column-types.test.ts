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
  it("has the initial mapping", () => {
    expect(CAST_UDT).toEqual({
      uuid: "uuid",
      timestamptz: "timestamptz",
      timestamp: "timestamp",
      date: "date",
      time: "time",
      json: "json",
      jsonb: "jsonb",
    });
  });
});

describe("ColumnTypes", () => {
  it("is a table → column → cast target map", () => {
    const types: ColumnTypes = { orders: { id: "uuid", note: null } };
    expect(types.orders.id).toBe("uuid");
  });
});
