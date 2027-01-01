---
"kysely-data-api-casts": patch
---

Fix three bugs found in review:

- `generate --profile <name>` now takes the region from that profile too, not only its credentials. `@aws-sdk/credential-providers` is no longer a dependency.
- In `WITH RECURSIVE`, a CTE that refers to a CTE defined later in the same list no longer resolves that name to a real table.
- Enum cast targets now double-quote schema and type names that are PostgreSQL keywords (for example `"user".mood`), which were a syntax error unquoted.
