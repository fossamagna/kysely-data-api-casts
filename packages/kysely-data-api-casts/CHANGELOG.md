# kysely-data-api-casts

## 0.1.1

### Patch Changes

- [#11](https://github.com/fossamagna/kysely-data-api-casts/pull/11) [`704ffee`](https://github.com/fossamagna/kysely-data-api-casts/commit/704ffee4854e5f7b6662baffaaad6c0c76c278c2) Thanks [@fossamagna](https://github.com/fossamagna)! - Fix three bugs found in review:
  
  - `generate --profile <name>` now takes the region from that profile too, not only its credentials. `@aws-sdk/credential-providers` is no longer a dependency.
  - In `WITH RECURSIVE`, a CTE that refers to a CTE defined later in the same list no longer resolves that name to a real table.
  - Enum cast targets now double-quote schema and type names that are PostgreSQL keywords (for example `"user".mood`), which were a syntax error unquoted.

## 0.1.0

### Minor Changes

- [#2](https://github.com/fossamagna/kysely-data-api-casts/pull/2) [`1867330`](https://github.com/fossamagna/kysely-data-api-casts/commit/18673305110ef8b312fa5e2bad82818876e8ad84) Thanks [@fossamagna](https://github.com/fossamagna)! - First release: a Kysely plugin that adds PostgreSQL casts to parameters for the Aurora Data API, and a CLI that generates the column type table from the live schema.
