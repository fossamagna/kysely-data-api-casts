# e2e results (real Aurora PostgreSQL, Data API)

Run on 2026-12-28. This summarizes the results of `e2e/data-api.e2e.test.ts`.

## Environment

- Aurora PostgreSQL 17.9 (the default version), Serverless v2 (min 0 ACU, max 1 ACU), with Data API. Region ap-northeast-1. Created temporarily with `bash e2e/cluster.sh up` and deleted with `down` after the run.
- kysely 0.29.10
- Two Dialects:
  - **cdk-blocks**: `Database` and `DatabaseCluster.fromExisting({ dataApi })` from `aws-cdk-blocks` 1.0.1, and `DatabaseDialect` from `@aws-cdk-blocks/bb-database` 1.0.0. In local mode (without the `aws-runtime` condition), it calls the Data API with local credentials. No app scaffold was needed. Only one `Database` id is allowed per app, so the Kysely instances with and without the Plugin shared one `Database`.
  - **kysely-data-api**: `DataApiDialect` from 2.0.0 (`mode: "postgres"`). Its kysely peer is `^0.27.4`, but 0.29 is used through overrides in `pnpm-workspace.yaml`. 0.29 moved `DEFAULT_MIGRATION_TABLE` and others to `kysely/migration`, so `e2e/patches/kysely-data-api@2.0.0.patch` fixes the import paths (used only by e2e).
- The column type map (`COLUMN_TYPES`) was generated from this cluster with `main(['generate', ...])` at the start of the test.

## What was run

For each type and each Dialect, `where =`, `in`, `insert`, `update`, and `on conflict do update` were run both with and without the Plugin. For `on conflict do update`, VALUES contained only the id, and the typed value was placed only in `DO UPDATE SET`. A JOIN and a correlated subquery across two tables (on a uuid column) were also run.

Values were passed as follows. Besides strings, `Date` was also tried for date/time types (cdk-blocks sends it as an ISO string; kysely-data-api sends it with `typeHint: "TIMESTAMP"`).

| Row | Value |
|---|---|
| uuid | `'7f1c2a3b-…'` |
| timestamptz / timestamp / date / time | strings (`'2026-01-02T03:04:05.000Z'`, `'2026-01-02 03:04:05'`, `'2026-01-02'`, `'03:04:05'`) |
| rows marked `(Date)` | `new Date(...)` |
| json / jsonb | JSON string `'{"a":1}'` |
| enum | `'happy'` |
| text / int4 / bool | `'hello'` / `42` / `true` |
| numeric | `12.5` (number) |
| numeric (string) | `'12.5'` (string) |

json has no `=` operator, so `where =` and `in` were not run for it (`-` in the table).

## Without the Plugin

Each cell is "cdk-blocks / kysely-data-api".

| Type | where = | in | insert | update | on conflict do update |
|---|---|---|---|---|---|
| uuid | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamptz | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamptz (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| timestamp | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamp (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| date | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| date (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| time | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| json | - | - | NG / NG | NG / NG | NG / NG |
| jsonb | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| enum | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| text | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| int4 | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| numeric | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| numeric (string) | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| bool | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |

| Two tables (uuid) | join | correlated subquery |
|---|---|---|
| | NG / NG | NG / NG |

There were only two kinds of errors, and they were the same for both Dialects (cdk-blocks holds the PostgreSQL error in the `cause` of `QueryFailed`).

- Comparisons (`where =`, `in`, JOIN, correlated subquery): `ERROR: operator does not exist: uuid = text` (SQLState 42883). The type name varies by column: `timestamp with time zone`, `date`, `time without time zone`, `jsonb`, `mood`, `numeric`, and so on.
- Writes (`insert`, `update`, `on conflict do update`): `ERROR: column "c_uuid" is of type uuid but expression is of type text` (SQLState 42804).

`Date` works with kysely-data-api because it is sent as a timestamp with `typeHint: "TIMESTAMP"`, and PostgreSQL itself converts timestamp to timestamptz or date. cdk-blocks sends `Date` as a string without a typeHint, so it fails.

## With the Plugin

Everything above (including the JOIN and the correlated subquery) passed with both Dialects. For `where =` and `in`, the test also confirmed that the inserted row is returned. Adding `::numeric` to `numeric` (number) also works.

```
Test Files  1 passed (1)
     Tests  322 passed | 8 skipped (330)
```

The 8 skipped tests are json's `where =` and `in` (2 Dialects × with/without the Plugin).

## Final CAST_UDT

Every type that failed without the Plugin on either Dialect was kept. None of the types in the initial list passed everything on both Dialects (i.e. none could be removed).

| udt | Cast target | Reason |
|---|---|---|
| uuid | uuid | All operations NG on both Dialects |
| timestamptz | timestamptz | Strings NG on both. `Date` also NG on cdk-blocks |
| timestamp | timestamp | Same as above |
| date | date | Same as above |
| time | time | NG on both |
| json | json | Writes NG on both |
| jsonb | jsonb | NG on both |
| numeric | numeric | **Added.** Works when passed as a number, but NG on both Dialects when passed as a string. Kysely over the pg driver returns numeric as a string, so that value may be passed back as is. Confirmed that adding `::numeric` to a number also works |

Enums are handled not by `CAST_UDT` but by `castTargetFor` as `schema.type_name` (NG on both, confirming that a cast is needed). text, int4, bool, and numeric passed as a number work without a cast.

## Not tested

- Types such as int8, float, interval, bytea, and arrays.
- int4 passed as a string (`'42'`). Apps that handle int8 as strings likely have the same gap as numeric, but this has not been verified.
