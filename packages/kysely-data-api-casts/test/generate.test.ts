import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ExecuteStatementCommand, type RDSDataClient } from "@aws-sdk/client-rds-data";
import { describe, expect, it, vi } from "vite-plus/test";
import { readColumnTypes, renderColumnTypes } from "../src/generate.js";

const target = { resourceArn: "arn:cluster", secretArn: "arn:secret", database: "app" };

function row(
  table: string,
  column: string,
  dataType: string,
  udt: string,
  schema = "pg_catalog",
  isEnum = false,
) {
  return [
    { stringValue: table },
    { stringValue: column },
    { stringValue: dataType },
    { stringValue: udt },
    { stringValue: schema },
    { booleanValue: isEnum },
  ];
}

function clientWith(send: ReturnType<typeof vi.fn>) {
  return { send } as unknown as RDSDataClient;
}

describe("readColumnTypes", () => {
  it("sends a parameterized query and maps records to cast targets", async () => {
    const send = vi.fn().mockResolvedValue({
      records: [
        row("person", "id", "uuid", "uuid"),
        row("person", "name", "text", "text"),
        row("_migrations", "id", "uuid", "uuid"),
        row("Orders", "userId", "uuid", "uuid"),
        row("Orders", "status", "USER-DEFINED", "order_status", "public", true),
      ],
    });
    const types = await readColumnTypes(clientWith(send), target, {
      schema: "public",
      exclude: ["_migrations"],
    });
    expect(types).toEqual({
      person: { id: "uuid", name: null },
      Orders: { userId: "uuid", status: "public.order_status" },
    });
    const command = send.mock.calls[0]![0] as ExecuteStatementCommand;
    expect(command).toBeInstanceOf(ExecuteStatementCommand);
    expect(command.input.sql).toContain("information_schema.columns");
    expect(command.input.sql).toContain("pg_type");
    expect(command.input.sql).toContain("typtype = 'e'");
    expect(command.input.parameters).toEqual([
      { name: "schema", value: { stringValue: "public" } },
    ]);
    expect(command.input.resourceArn).toBe("arn:cluster");
    expect(command.input.secretArn).toBe("arn:secret");
    expect(command.input.database).toBe("app");
  });

  it("keeps tables and columns named like Object.prototype members as own properties", async () => {
    const send = vi.fn().mockResolvedValue({
      records: [
        row("constructor", "id", "uuid", "uuid"),
        row("__proto__", "id", "uuid", "uuid"),
        row("person", "__proto__", "uuid", "uuid"),
        row("person", "constructor", "date", "date"),
        row("person", "toString", "text", "text"),
      ],
    });
    const types = await readColumnTypes(clientWith(send), target, {
      schema: "public",
      exclude: [],
    });
    expect(Object.keys(types).sort()).toEqual(["__proto__", "constructor", "person"]);
    expect(Object.hasOwn(types, "__proto__")).toBe(true);
    expect(Object.hasOwn(types["__proto__"]!, "id")).toBe(true);
    expect(Object.keys(types["constructor"]!)).toEqual(["id"]);
    expect(Object.hasOwn(types.person!, "__proto__")).toBe(true);
    expect(types.person!["__proto__"]).toBe("uuid");
    expect(types.person!["constructor"]).toBe("date");
    expect(types.person!["toString"]).toBeNull();
    // Does not pollute Object.prototype.
    expect(Object.hasOwn(Object.prototype, "id")).toBe(false);
    expect(({} as Record<string, unknown>)["id"]).toBeUndefined();
  });

  it("retries on DatabaseResumingException", async () => {
    const err = Object.assign(new Error("resuming"), { name: "DatabaseResumingException" });
    const send = vi
      .fn()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce({ records: [row("t", "c", "uuid", "uuid")] });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const types = await readColumnTypes(clientWith(send), target, {
      schema: "public",
      exclude: [],
      sleep,
    });
    expect(types).toEqual({ t: { c: "uuid" } });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(5000);
  });

  it("gives up after 6 attempts", async () => {
    const err = Object.assign(new Error("resuming"), { name: "DatabaseResumingException" });
    const send = vi.fn().mockRejectedValue(err);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(
      readColumnTypes(clientWith(send), target, { schema: "public", exclude: [], sleep }),
    ).rejects.toBe(err);
    expect(send).toHaveBeenCalledTimes(6);
    expect(sleep).toHaveBeenCalledTimes(5);
  });

  it("throws other errors immediately", async () => {
    const err = new Error("boom");
    const send = vi.fn().mockRejectedValue(err);
    const sleep = vi.fn();
    await expect(
      readColumnTypes(clientWith(send), target, { schema: "public", exclude: [], sleep }),
    ).rejects.toBe(err);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("renderColumnTypes", () => {
  const types = { b: { z: null, a: "uuid" }, B: { x: "jsonb" }, a: { 'q"r': null } };

  it("renders header, import and sorted table", () => {
    const out = renderColumnTypes(types);
    expect(
      out.startsWith(
        '// Generated by kysely-data-api-casts. Do not edit: run "kysely-data-api-casts generate" again.\n',
      ),
    ).toBe(true);
    expect(out).toContain('import type { ColumnTypes } from "kysely-data-api-casts";');
    // --check fails if a formatter rewrites the file, so the header asks formatters to exclude it.
    expect(out.split("\n")[1]).toMatch(/^\/\/ .*formatter/i);
    // Only double quotes.
    expect(out).not.toContain("'");
    expect(out).toContain("export const COLUMN_TYPES = {");
    expect(out).toContain("} satisfies ColumnTypes;");
    // code point order: "B" < "a" < "b"
    expect(out.indexOf('"B"')).toBeLessThan(out.indexOf('"a"'));
    expect(out.indexOf('"a"')).toBeLessThan(out.indexOf('"b"'));
    expect(out.indexOf('"a": "uuid"')).toBeLessThan(out.indexOf('"z": null'));
    expect(out).toContain(JSON.stringify('q"r'));
  });

  it("evaluates to own properties even for __proto__ and constructor", async () => {
    // JSON.parse creates __proto__ as an own property (the same shape as readColumnTypes' result).
    const input = JSON.parse(
      '{"__proto__":{"id":"uuid"},"constructor":{"id":"uuid"},"person":{"__proto__":"uuid","constructor":"date"}}',
    ) as Record<string, Record<string, string>>;
    expect(Object.hasOwn(input, "__proto__")).toBe(true);
    // Strip only the type annotations to get a JavaScript module, and actually import it.
    const js = renderColumnTypes(input)
      .split("\n")
      .filter((line) => !line.startsWith("import type "))
      .join("\n")
      .replace("} satisfies ColumnTypes;", "};");
    const file = join(mkdtempSync(join(tmpdir(), "render-")), "column-types.mjs");
    writeFileSync(file, js);
    const { COLUMN_TYPES: evaluated } = (await import(pathToFileURL(file).href)) as {
      COLUMN_TYPES: Record<string, Record<string, string>>;
    };
    expect(Object.getPrototypeOf(evaluated)).toBe(Object.prototype);
    expect(Object.hasOwn(evaluated, "__proto__")).toBe(true);
    expect(Object.hasOwn(evaluated, "constructor")).toBe(true);
    expect(evaluated["__proto__"]).toEqual({ id: "uuid" });
    const person = evaluated.person!;
    expect(Object.getPrototypeOf(person)).toBe(Object.prototype);
    expect(Object.hasOwn(person, "__proto__")).toBe(true);
    expect(person["__proto__"]).toBe("uuid");
    expect(person["constructor"]).toBe("date");
  });

  it("is deterministic regardless of input order", () => {
    const reordered = { a: { 'q"r': null }, B: { x: "jsonb" }, b: { a: "uuid", z: null } };
    expect(renderColumnTypes(reordered)).toBe(renderColumnTypes(types));
  });
});
